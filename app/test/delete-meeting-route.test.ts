import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startServer } from '../src/server.ts';

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-delete-route-'));
  const app = await startServer({ directory, port: 0, quick: null, heavy: null, recognizer: {
    async transcribe() { return { text: 'Test transcript', backend: 'test', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, words: [], timestampKind: 'none' }; },
    close() {},
  } });
  const page = await fetch(app.url);
  const cookie = page.headers.get('set-cookie')!.split(';')[0];
  const request = (path: string, options: RequestInit = {}) => fetch(`${app.url}${path}`, {
    ...options, headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json', ...options.headers },
  });
  const create = async () => (await (await request('/api/meetings', { method: 'POST', body: '{}' })).json()) as { id: string };
  const frame = (id: string, source: string, sequence = 0) => request(`/api/meetings/${id}/pcm`, { method: 'POST', body: Buffer.alloc(16000 * 4),
    headers: { 'X-Audio-Source': source, 'X-Sequence': String(sequence), 'X-Sample-Rate': '16000', 'X-Start-Ms': String(sequence * 1000) } });
  return { directory, app, request, create, frame, async close() { await app.close(); await rm(directory, { recursive: true, force: true }); } };
}

test('Delete this meeting: the preview names what it holds, then the meeting and its audio go while another stays', async () => {
  const f = await setup();
  try {
    const kept = await f.create(), doomed = await f.create();
    const source = `mic:${randomUUID()}`;
    assert.equal((await f.frame(doomed.id, source)).status, 201);
    assert.equal((await f.request(`/api/meetings/${doomed.id}/pcm/end`, { method: 'POST', body: JSON.stringify({ source, lastSequence: 0 }) })).status, 200);
    await f.app.jobs!.wait();
    assert.ok((await readdir(join(f.directory, 'audio'))).includes(doomed.id), 'the recording saved audio for the meeting');

    const preview = await (await f.request(`/api/meetings/${doomed.id}/deletion`)).json();
    assert.equal(preview.notes, false);
    assert.equal(preview.cards, 0);
    assert.equal(preview.refusal, null, 'nothing must finish first');
    assert.equal(preview.copies, 0);
    assert.ok(preview.durationMs > 0, 'the transcript length is known');

    const deleted = await f.request(`/api/meetings/${doomed.id}`, { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), { deleted: doomed.id });
    assert.deepEqual(f.app.store.meetings().map(m => m.id), [kept.id]);
    assert.equal((await f.request(`/api/meetings/${doomed.id}`)).status, 404, 'every route of a deleted meeting is gone');
    assert.equal((await readdir(join(f.directory, 'audio'))).includes(doomed.id), false, 'its audio left the data folder');
    assert.equal((await f.request(`/api/meetings/${kept.id}`)).status, 200);
    assert.equal((await f.request(`/api/meetings/${doomed.id}`, { method: 'DELETE' })).status, 404, 'a second delete finds nothing');
  } finally { await f.close(); }
});

test('Delete this meeting waits for the recording to finish', async () => {
  const f = await setup();
  try {
    const meeting = await f.create();
    const source = `mic:${randomUUID()}`;
    assert.equal((await f.frame(meeting.id, source)).status, 201); // recording, not ended

    const preview = await (await f.request(`/api/meetings/${meeting.id}/deletion`)).json();
    assert.equal(preview.refusal, 'Wait for the recording to finish before deleting this meeting.', 'the dialog says why it waits');
    const refused = await f.request(`/api/meetings/${meeting.id}`, { method: 'DELETE' });
    assert.equal(refused.status, 409);
    assert.match((await refused.json()).error, /^Wait for the recording to finish before deleting this meeting\.$/);
    assert.equal(f.app.store.meetings().length, 1, 'nothing was deleted');

    assert.equal((await f.request(`/api/meetings/${meeting.id}/pcm/end`, { method: 'POST', body: JSON.stringify({ source, lastSequence: 0 }) })).status, 200);
    await f.app.jobs!.wait();
    assert.equal((await f.request(`/api/meetings/${meeting.id}`, { method: 'DELETE' })).status, 200, 'after Stop it deletes');
    assert.equal(f.app.store.meetings().length, 0);
  } finally { await f.close(); }
});

test('a meeting whose transcription failed stays deletable; one still transcribing waits, in words', async () => {
  const f = await setup();
  try {
    const meeting = await f.create();
    const source = `mic:${randomUUID()}`;
    assert.equal((await f.frame(meeting.id, source)).status, 201);
    assert.equal((await f.request(`/api/meetings/${meeting.id}/pcm/end`, { method: 'POST', body: JSON.stringify({ source, lastSequence: 0 }) })).status, 200);
    await f.app.jobs!.wait();

    // A piece still waiting for transcription (as right after Stop): the preview and the deletion say to wait for it.
    f.app.store.db.prepare("UPDATE chunks SET status='queued' WHERE meetingId=?").run(meeting.id);
    const waiting = 'Wait for the transcription to finish before deleting this meeting.';
    assert.equal((await (await f.request(`/api/meetings/${meeting.id}/deletion`)).json()).refusal, waiting);
    const refused = await f.request(`/api/meetings/${meeting.id}`, { method: 'DELETE' });
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).error, waiting);

    // Failed for good (three tries): final, so nothing to wait for.
    f.app.store.db.prepare("UPDATE chunks SET status='failed' WHERE meetingId=?").run(meeting.id);
    assert.equal((await (await f.request(`/api/meetings/${meeting.id}/deletion`)).json()).refusal, null);
    assert.equal((await f.request(`/api/meetings/${meeting.id}`, { method: 'DELETE' })).status, 200);
    assert.equal(f.app.store.meetings().length, 0);
  } finally { await f.close(); }
});

test('deleting waits while a material is being added, from the moment its request arrives', async () => {
  const f = await setup();
  try {
    const meeting = await f.create();
    const cookie = (await fetch(f.app.url)).headers.get('set-cookie')!.split(';')[0];
    const body = Buffer.from(JSON.stringify({ path: f.directory, scope: 'meeting' }));
    // The headers and half the body arrive; the rest is held back.
    const { request } = await import('node:http');
    const adding = new Promise<number>((resolve, reject) => {
      const req = request(`${f.app.url}/api/meetings/${meeting.id}/materials`, { method: 'POST', headers: {
        Cookie: cookie, Origin: f.app.url, 'Content-Type': 'application/json', 'Content-Length': body.length } }, res => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject);
      req.write(body.subarray(0, 5));
      setTimeout(() => req.end(body.subarray(5)), 600);
    });
    await new Promise(r => setTimeout(r, 200));
    const refused = await f.request(`/api/meetings/${meeting.id}`, { method: 'DELETE' });
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).error, 'Wait for the material being added to finish before deleting this meeting.');
    assert.equal(await adding, 201);
    assert.equal((await f.request(`/api/meetings/${meeting.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((f.app.store.db.prepare('SELECT COUNT(*) AS n FROM material_roots WHERE scope=?').get(`meeting:${meeting.id}`) as { n: number }).n, 0,
      'no material row is left');
  } finally { await f.close(); }
});
