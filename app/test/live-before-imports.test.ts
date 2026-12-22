import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MeetingStore } from '../src/store.ts';
import { startServer } from '../src/server.ts';

const second = Buffer.alloc(16_000 * 4);
async function sealed(store: MeetingStore, meetingId: string) {
  const { frame } = await store.addFrame(meetingId, `mic:${randomUUID()}`, 0, 0, second);
  return store.sealWindow(meetingId, [frame], second);
}

test('a meeting recorded during a long import is transcribed first; each kind keeps its own order', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'live-first-')), store = new MeetingStore(directory);
  try {
    const imported = store.createMeeting('Imported'), live = store.createMeeting('Live');
    store.addMedia(imported.id, join(directory, 'long.wav'), 60);
    const first = await sealed(store, live.id), next = await sealed(store, live.id);
    const order: string[] = [];
    for (let chunk = store.nextChunk(); chunk; chunk = store.nextChunk()) {
      order.push(chunk.id);
      store.db.prepare("UPDATE chunks SET status='completed' WHERE id=?").run(chunk.id);
    }
    assert.deepEqual(order, [first.id, next.id, ...store.chunks(imported.id).map(c => c.id)]);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('a recorded block waiting for its retry does not hold up the import', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'live-retry-')), store = new MeetingStore(directory);
  try {
    const imported = store.createMeeting('Imported'), live = store.createMeeting('Live');
    store.addMedia(imported.id, join(directory, 'long.wav'), 20);
    const waiting = await sealed(store, live.id);
    store.db.prepare('UPDATE chunks SET attempts=1, retryAt=? WHERE id=?').run(5000, waiting.id);
    assert.equal(store.nextChunk(4999)!.meetingId, imported.id);
    assert.equal(store.nextChunk(5000)!.id, waiting.id);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('live audio is saved however many blocks wait for transcription', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'live-backlog-'));
  // A recognizer that never answers: nothing leaves the queue.
  let stop!: (error: Error) => void;
  const stalled = new Promise<never>((_resolve, reject) => { stop = reject; }); stalled.catch(() => {});
  const asked: string[] = [];
  const app = await startServer({ directory, port: 0, quick: null, heavy: null, drafts: null,
    recognizer: { transcribe: chunk => { asked.push(chunk.meetingId); return stalled; }, close() { stop(new Error('stopped')); } } });
  try {
    const cookie = (await fetch(app.url)).headers.get('set-cookie')!.split(';')[0];
    const imported = app.store.createMeeting('Imported'), live = app.store.createMeeting('Live'), source = `mic:${randomUUID()}`;
    app.store.addMedia(imported.id, join(directory, 'long.wav'), 1000 * 20);
    assert.equal(app.store.queuedCount(), 1000);
    const post = (path: string, headers: Record<string, string>, body: Buffer | string) => fetch(`${app.url}/api/meetings/${live.id}/${path}`, {
      method: 'POST', headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json', ...headers }, body: body as BodyInit });
    for (const sequence of [0, 1]) {
      const saved = await post('pcm', { 'X-Audio-Source': source, 'X-Sequence': String(sequence), 'X-Sample-Rate': '16000', 'X-Start-Ms': String(sequence * 1000) }, second);
      assert.equal(saved.status, 201, await saved.text());
    }
    const ended = await post('pcm/end', {}, JSON.stringify({ source, lastSequence: 1 }));
    assert.deepEqual(await ended.json(), { sealed: 1 });
    assert.equal(app.store.queuedCount(), 1001);
    for (let i = 0; i < 100 && !asked.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(asked, [live.id], 'and it is the next one transcribed');
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('commits are flushed to the disk itself, like the audio files they name', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'full-flush-')), store = new MeetingStore(directory);
  try {
    const value = (name: string) => Object.values(store.db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];
    assert.equal(value('fullfsync'), 1); assert.equal(value('synchronous'), 2); assert.equal(value('journal_mode'), 'wal');
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});
