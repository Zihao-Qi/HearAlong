import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { MeetingStore } from '../src/store.ts';
import { AudioRetention } from '../src/audio-retention.ts';
import { Projects } from '../src/projects.ts';
import { startServer } from '../src/server.ts';

async function withStore(work: (store: MeetingStore, directory: string) => void | Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'status-checks-'));
  const store = new MeetingStore(directory);
  try { await work(store, directory); } finally { if (store.db.isOpen) store.close(); await rm(directory, { recursive: true, force: true }); }
}
const STATUSES = ['queued', 'running', 'failed', 'cancelled', 'completed', 'a status of a later version', ''];
/** A meeting with one block per status and, per source, one sealed frame and optionally one waiting. */
function meeting(store: MeetingStore, statuses: string[], held: string[] = [], sealed: string[] = []) {
  const id = store.createMeeting('Fictional').id;
  statuses.forEach((status, i) => store.db.prepare(`INSERT INTO chunks (id,meetingId,source,sequence,path,decodeStart,startMs,seconds,status,hash)
    VALUES (?,?,'mic:a',?,'x',0,?,1,?,'h')`).run(`${id}:${i}`, id, i, i * 1000, status));
  const frame = (source: string, sequence: number, chunk: string | null) => store.db.prepare(`INSERT INTO frames (id,meetingId,source,sequence,path,startMs,samples,hash,windowChunkId)
    VALUES (?,?,?,?,'x',?,16000,'h',?)`).run(randomUUID(), id, source, sequence, sequence * 1000, chunk);
  for (const source of sealed) frame(source, 0, `${id}:0`);
  for (const source of held) frame(source, 1, null);
  return id;
}

test('each small check answers as reading all the rows does', () => withStore(store => {
  const ids = [meeting(store, [])];
  for (const a of STATUSES) for (const b of STATUSES) ids.push(meeting(store, ['completed', a, b], a === b ? ['mic:a'] : [], a < b ? ['mic:a', 'tab:b'] : []));
  ids.push(meeting(store, [], ['tab:b']), meeting(store, ['completed'], ['mic:a', 'tab:b'], ['mic:a']));
  let unfinished = 0, transcribing = 0, held = 0;
  for (const id of ids) {
    const chunks = store.chunks(id);
    assert.equal(store.hasChunk(id), chunks.length > 0);
    assert.equal(store.transcribing(id), chunks.some(c => c.status === 'queued' || c.status === 'running'));
    assert.equal(store.hasUnfinishedChunk(id), chunks.some(c => c.status !== 'completed'));
    assert.equal(store.hasHeldFrame(id), store.heldFrames(id).length > 0);
    for (const source of ['mic:a', 'tab:b', 'none']) assert.equal(store.hasHeldFrame(id, source), store.heldFrames(id, source).length > 0);
    unfinished += Number(store.hasUnfinishedChunk(id)); transcribing += Number(store.transcribing(id)); held += Number(store.hasHeldFrame(id));
  }
  for (const n of [unfinished, transcribing, held]) assert.ok(n > 0 && n < ids.length, 'both answers were seen');
  assert.equal(store.hasHeldFrame(), true);
  store.db.exec(`UPDATE frames SET windowChunkId=(SELECT id FROM chunks LIMIT 1) WHERE windowChunkId IS NULL`);
  assert.equal(store.hasHeldFrame(), false);
  assert.deepEqual(store.heldSources(), []);
}));

test('retention sees any block that is not completed, and saved audio not yet in one', () => withStore(store => {
  const retention = new AudioRetention(store, { setting: () => 'always', active: () => false });
  const done = (id: string) => { store.db.prepare('UPDATE meetings SET audioDoneAt=NULL WHERE id=?').run(id); retention.observe(true); return store.meeting(id).audioDoneAt !== null; };
  for (const status of STATUSES) assert.equal(done(meeting(store, ['completed', status, 'completed'])), status === 'completed', JSON.stringify(status));
  assert.equal(done(meeting(store, ['completed'], ['mic:a'])), false);
  assert.equal(done(meeting(store, ['completed'], [], ['mic:a'])), true);
  assert.equal(done(meeting(store, [])), false, 'nothing recorded: no clock');
}));

// These run several times a second for every meeting, so what they read must not grow with what was recorded.
test('looking for waiting audio and blocks reads only those, also in a database of an earlier version', async () => {
  await withStore(async (store, directory) => {
    const id = meeting(store, ['completed', 'queued'], ['mic:a'], ['mic:a']);
    // The earlier version's index, as an update (or a step back to that version) leaves it.
    store.db.exec('DROP INDEX frames_waiting; CREATE INDEX frames_held ON frames(meetingId, source, windowChunkId)');
    store.close();
    const again = new MeetingStore(directory);
    try {
      const indexes = (again.db.prepare("SELECT name FROM pragma_index_list('frames')").all() as { name: string }[]).map(row => row.name);
      assert.ok(indexes.includes('frames_waiting') && !indexes.includes('frames_held'));
      assert.equal(again.heldFrames(id).length, 1);
      const asked: string[] = [], prepare = again.db.prepare;
      again.db.prepare = function (this: DatabaseSync, sql: string) { asked.push(sql); return prepare.call(again.db, sql); };
      again.hasHeldFrame(); again.hasHeldFrame(id); again.hasHeldFrame(id, 'mic:a'); again.heldSources(); again.heldFrames(id); again.heldFrames(id, 'mic:a');
      const frames = asked.splice(0);
      again.transcribing(id); again.hasUnfinishedChunk(id); again.queuedCount();
      again.db.prepare = prepare;
      const plan = (sql: string) => (again.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(sql.match(/\?/g) ?? []).map(() => 'x')) as { detail: string }[]).map(row => row.detail).join('; ');
      assert.equal(frames.length, 6); assert.equal(asked.length, 3);
      for (const sql of frames) assert.match(plan(sql), /^(SCAN|SEARCH) frames USING (COVERING )?INDEX frames_waiting\b[^;]*$/, sql);
      assert.match(plan(asked[0]), /^SEARCH chunks USING (COVERING )?INDEX chunks_unfinished \(meetingId=\?\)$/);
      assert.match(plan(asked[1]), /^SEARCH chunks USING (COVERING )?INDEX chunks_unfinished \(meetingId=\?\)$/);
      assert.match(plan(asked[2]), /^SEARCH chunks USING COVERING INDEX chunk_queue \(status=\?\)$/);
      // What SQLite itself looks up for every block it deletes.
      assert.match(plan('SELECT 1 FROM frames WHERE windowChunkId=?'), /^SEARCH frames USING COVERING INDEX frames_window\b/);
    } finally { again.close(); }
  });
});

test('working: recent audio, waiting audio, a transcription and a replay count; a source left open in silence does not', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'status-working-'));
  let now = Date.now();
  const app = await startServer({ directory, port: 0, quick: null, heavy: null, actions: null, board: null, drafts: null, clock: () => now,
    recognizer: { async transcribe() { throw new Error('not used'); }, close() {} } });
  try {
    await app.jobs!.close();
    const cookie = (await fetch(app.url)).headers.get('set-cookie')!.split(';')[0], headers = { Cookie: cookie, Origin: app.url };
    const working = async () => (await (await fetch(`${app.url}/api/helper/status`, { headers })).json()).working as boolean;
    // The live loop seals quiet audio by itself every two seconds, so what waits is put there by hand, on the row alone.
    const wait = (id: string, waiting: boolean) => app.store.db.prepare('UPDATE frames SET windowChunkId=? WHERE meetingId=?')
      .run(waiting ? null : (app.store.db.prepare('SELECT id FROM chunks WHERE meetingId=? LIMIT 1').get(id) as { id: string }).id, id);
    assert.equal(await working(), false);
    const { id } = app.store.createMeeting('Weekly sync');
    const sent = await fetch(`${app.url}/api/meetings/${id}/pcm`, { method: 'POST', body: Buffer.alloc(64000),
      headers: { ...headers, 'X-Audio-Source': `mic:${randomUUID()}`, 'X-Sequence': '0', 'X-Sample-Rate': '16000', 'X-Start-Ms': '0' } });
    assert.equal(sent.status, 201);
    const held = app.store.heldFrames(id);
    if (held.length) await app.store.sealWindow(id, held);
    const [chunk] = app.store.chunks(id);
    app.store.setStatus(chunk.id, 'completed', 'Fictional.');
    assert.equal(await working(), true, 'audio came a moment ago');
    now += 61_000;
    assert.ok(app.store.recordingUnended(id), 'its page never ended it');
    assert.equal(await working(), false, 'silent for a minute');
    wait(id, true);
    assert.equal(app.store.hasHeldFrame(), true);
    assert.equal(await working(), true, 'saved audio waits for its block');
    wait(id, false);
    assert.equal(await working(), false);
    for (const [status, expected] of [['queued', true], ['running', true], ['failed', false], ['cancelled', false], ['completed', false]] as const) {
      app.store.setStatus(chunk.id, status);
      assert.equal(await working(), expected, status);
    }
    app.store.db.prepare('UPDATE meetings SET replay=? WHERE id=?').run(JSON.stringify({ sourceId: chunk.source, startedAt: now, speed: 1, baseMs: 0, durationMs: 5000 }), id);
    assert.equal(await working(), true, 'the replay plays');
    now += 5000;
    assert.equal(await working(), false, 'the replay ended');
    for (const none of ['', 'null']) {
      app.store.db.prepare('UPDATE meetings SET replay=? WHERE id=?').run(none, id);
      assert.equal(await working(), false, `no replay: ${JSON.stringify(none)}`);
    }
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('working: a running glossary build counts; a failed one does not, and looks up no meeting', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'status-build-')), materials = await mkdtemp(join(tmpdir(), 'status-materials-'));
  let fail: (() => void) | undefined;
  const app = await startServer({ directory, port: 0, recognizer: null, drafts: null, quick: null, actions: null, board: null,
    heavy: () => new Promise((_, reject) => { fail = () => reject(new Error('fixture failed')); }) });
  try {
    const cookie = (await fetch(app.url)).headers.get('set-cookie')!.split(';')[0];
    const call = (path: string, body?: unknown) => fetch(app.url + path, { method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' } });
    const working = async () => (await (await call('/api/helper/status')).json()).working as boolean;
    const until = async (done: () => boolean | Promise<boolean>) => { for (let i = 0; i < 300 && !await done(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(await done()); };
    const { id: other } = app.store.createMeeting('Weekly sync'), { id } = app.store.createMeeting('Planning');
    const build = async (meetingId: string) => {
      fail = undefined;
      assert.equal((await call(`/api/meetings/${meetingId}/materials`, { path: materials })).status, 201);
      assert.equal((await call(`/api/meetings/${meetingId}/glossary/build`, {})).status, 202);
      await until(() => Boolean(fail));
    };
    await build(id);
    assert.equal(await working(), true);
    fail!();
    await until(async () => !await working());
    const scope = t.mock.method(Projects.prototype, 'scope');
    assert.equal(await working(), false);
    assert.equal(scope.mock.callCount(), 0);
    assert.ok((await (await call(`/api/meetings/${id}/glossary`)).json()).building?.error, 'the failed build is still listed');
    await build(other);
    app.store.db.prepare('UPDATE meetings SET createdAt=createdAt+1000 WHERE id=?').run(id); // the failed one is asked first
    assert.equal((await (await call('/api/helper/status')).json()).title, 'Weekly sync');
  } finally { fail?.(); await app.close(); for (const path of [directory, materials]) await rm(path, { recursive: true, force: true }); }
});
