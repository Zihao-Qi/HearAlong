import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MeetingStore } from '../src/store.ts';
import { startServer } from '../src/server.ts';

test('commits are flushed to the disk itself, like the audio files they name', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'full-flush-')), store = new MeetingStore(directory);
  try {
    const value = (name: string) => Object.values(store.db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];
    assert.equal(value('fullfsync'), 1); assert.equal(value('synchronous'), 2); assert.equal(value('journal_mode'), 'wal');
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('a second of live audio writes its own row and nothing else, so it costs one flush', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'frame-commits-'));
  const app = await startServer({ directory, port: 0, quick: null, heavy: null, drafts: null,
    recognizer: { async transcribe() { throw new Error('nothing is sealed here'); }, close() {} } });
  try {
    const cookie = (await fetch(app.url)).headers.get('set-cookie')!.split(';')[0];
    const meeting = app.store.createMeeting('Live'), source = `mic:${randomUUID()}`, page = randomUUID();
    const written = () => (app.store.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    const send = async (sequence: number, room: boolean, from = page) => {
      const before = written();
      const reply = await fetch(`${app.url}/api/meetings/${meeting.id}/pcm`, { method: 'POST', body: Buffer.alloc(16_000 * 4), headers: { Cookie: cookie, Origin: app.url,
        'X-Audio-Source': source, 'X-Sequence': String(sequence), 'X-Sample-Rate': '16000', 'X-Start-Ms': String(sequence * 1000), 'X-Page': from,
        'X-Capture-Settings': JSON.stringify({ roomMode: room }) } });
      assert.equal(reply.status, 201, await reply.text());
      return written() - before;
    };
    assert.ok(await send(0, true) > 1, 'the first also opens the source and saves its settings');
    assert.equal(await send(1, true), 1);
    assert.equal(await send(2, true), 1);
    assert.equal(await send(3, false), 2, 'changed settings are saved');
    assert.deepEqual(app.store.sourceSettings(meeting.id)[source], { roomMode: false });
    const other = randomUUID();
    assert.equal(await send(4, false, other), 2, 'and so is a source taken over by another page');
    assert.equal(app.store.recordingSourceOpen(meeting.id, source, other), true);
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});
