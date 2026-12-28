import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LiveCapture } from '../src/live.ts';
import { MeetingStore } from '../src/store.ts';
import { VoiceNames } from '../src/voice-names.ts';
import { VoiceJobs } from '../src/voice-jobs.ts';
import { VOICES } from '../src/voices.ts';

const MIC = 'mic:00000000-0000-0000-0000-000000000001', helper = fileURLToPath(new URL('./helpers/stand-in-voices.mjs', import.meta.url));
const second = (level: number) => Buffer.from(new Float32Array(16000).fill(level).buffer);
async function until(what: string, done: () => boolean) {
  for (const from = Date.now(); !done();) { if (Date.now() - from > 15_000) assert.fail(`waited 15 s for ${what}`); await new Promise(r => setTimeout(r, 20)); }
}
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'voice-jobs-')), store = new MeetingStore(directory), names = new VoiceNames(store);
  const log = join(directory, 'starts'), fail = join(directory, 'fail');
  let on = true, recording: string | null = null, n = 0;
  const live = new LiveCapture(store, { drafts: null, clock: () => 1_000_000 } as any), id = store.createMeeting('Fictional').id;
  const make = (stallMs?: number, quietMs?: number) => new VoiceJobs(store, names, { command: () => on ? { file: process.execPath, args: [helper, log, fail] } : null, recording: () => recording, pollMs: 10, retryMs: 0, ...(stallMs ? { stallMs } : {}), ...(quietMs ? { quietMs } : {}) });
  const all: VoiceJobs[] = [];
  const jobs = (stallMs?: number, quietMs?: number) => { const j = make(stallMs, quietMs); all.push(j); return j; };
  t.after(async () => { for (const j of all) await j.close(); await live.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return { store, names, live, id, log, fail, jobs, set: (r: string | null) => { recording = r; }, turn: (v: boolean) => { on = v; },
    hear: async (seconds: number, level: number) => { for (let i = 0; i < seconds; i++, n++) await live.accept(id, MIC, n, n * 1000, second(level)); },
    /** Speech recognition has done its part: only then are voices looked for in a meeting that is over. */
    transcribed: () => { store.db.exec("UPDATE chunks SET status='completed'"); },
    end: () => live.end(id, MIC, n - 1), starts: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').length - 1,
    /** The voice heard at each of these seconds. */
    voices: (...at: number[]) => { const spans = names.spans(id); return at.map(s => { const span = spans.findLast(x => x.startMs <= s * 1000)!, i = Math.floor((s * 1000 - span.startMs) / 80) * VOICES; const row = span.data.slice(i, i + VOICES); return row.length && Math.max(...row) ? span.run * VOICES + row.indexOf(Math.max(...row)) : null; }); } };
}

test('a recording is followed while it runs, through its sealed pieces, and finished after Stop', async t => {
  const f = await fixture(t), jobs = f.jobs();
  f.set(f.id);
  await f.hear(12, .1); jobs.sweep();
  await until('the first 10 s', () => f.names.heardUntil(f.id) >= 10_240);
  assert.equal(jobs.state(f.id), 'live');
  await f.hear(20, .2); await f.hear(9, .1);
  await until('40 s', () => f.names.heardUntil(f.id) >= 40_960);
  await f.end(); f.set(null);
  await until('the end', () => jobs.state(f.id) === 'done');
  assert.deepEqual(f.voices(1, 11, 13, 30, 33, 40), [0, 0, 1, 1, 0, 0]);
  assert.equal(await f.starts(), 1); assert.equal(jobs.working(), false);
  // "Continue": the voices keep their numbers though the helper starts anew.
  f.set(f.id); for (let n = 0; n < 11; n++) await f.live.accept(f.id, MIC.replace(/1$/, '2'), n, 60_000 + n * 1000, second(.2));
  jobs.sweep(); await until('the second start', () => jobs.busy(f.id));
  f.set(null); await until('the end again', () => jobs.state(f.id) === 'done');
  assert.deepEqual(f.voices(60.5), [1]);
});

test('after a stop in the middle the next start goes on, with the same people', async t => {
  const f = await fixture(t);
  await f.hear(11, .2); await f.hear(11, .1); await f.end();
  const first = f.jobs(); f.set(f.id);
  first.sweep(); await until('some voices', () => f.names.heardUntil(f.id) >= 10_240);
  await first.close();
  const before = f.names.spans(f.id).length;
  assert.equal(f.names.run(f.id)?.state, 'running'); f.set(null);
  await f.live.accept(f.id, MIC.replace(/1$/, '3'), 0, 30_000, second(.1));
  await f.live.end(f.id, MIC.replace(/1$/, '3'), 0);
  const second_ = f.jobs(); second_.sweep();
  assert.equal(second_.busy(f.id), false, 'the transcript first'); f.transcribed(); second_.sweep();
  await until('the rest', () => second_.state(f.id) === 'done');
  assert.ok(f.names.spans(f.id).length > before);
  assert.deepEqual(f.voices(1, 12, 30.5), [0, 1, 1]);
});

test('earlier sound that is gone: whoever is heard now counts anew', async t => {
  const f = await fixture(t);
  f.names.addSpans(f.id, [{ startMs: 0, run: 0, data: new Uint8Array(100 * VOICES).fill(0) }]); f.names.setRun(f.id, 'done');
  await f.live.accept(f.id, MIC, 0, 60_000, second(.1)); await f.live.end(f.id, MIC, 0); f.transcribed();
  const jobs = f.jobs(); assert.equal(jobs.want(f.id), true);
  await until('the end', () => jobs.state(f.id) === 'done');
  assert.deepEqual(f.voices(60.5), [VOICES]);
});

test('it tries three times, then says so, and another try works', async t => {
  const f = await fixture(t), jobs = f.jobs();
  await f.hear(3, .1); await f.end(); f.transcribed(); await writeFile(f.fail, 'fail');
  jobs.want(f.id);
  await until('giving up', () => { jobs.sweep(); return jobs.state(f.id) === 'failed'; });
  assert.equal(await f.starts(), 3); assert.equal(f.names.run(f.id)?.error, 'No model here.'); assert.equal(jobs.working(), false);
  await rm(f.fail); jobs.want(f.id);
  await until('the voices', () => jobs.state(f.id) === 'done');
  assert.deepEqual(f.voices(1), [0]);
});

test('a helper that no longer answers is ended, and counts as a failed try', async t => {
  const f = await fixture(t), jobs = f.jobs(100);
  await f.hear(3, .1); await f.end(); f.transcribed(); await writeFile(f.fail, 'hang');
  jobs.want(f.id);
  await until('giving up', () => { jobs.sweep(); return jobs.state(f.id) === 'failed'; });
  assert.equal(f.names.run(f.id)?.error, 'It stopped answering.'); assert.equal(jobs.working(), false);
});

test('switched off during a recording: it stops listening, and goes on from there when it is on again', async t => {
  const f = await fixture(t), jobs = f.jobs();
  f.set(f.id); await f.hear(12, .1); jobs.sweep();
  await until('the first voices', () => f.names.heardUntil(f.id) > 10_000);
  f.turn(false); assert.equal(jobs.working(), true, 'its helper still runs'); jobs.sweep();
  await until('the stop', () => !jobs.working());
  const heard = f.names.heardUntil(f.id); await f.hear(12, .2); jobs.sweep(); await new Promise(r => setTimeout(r, 100));
  assert.deepEqual([f.names.heardUntil(f.id), jobs.busy(f.id), jobs.state(f.id)], [heard, false, 'done']);
  f.turn(true); jobs.sweep(); await until('the next voices', () => f.names.heardUntil(f.id) > 20_000);
  assert.deepEqual(f.voices(5, 15), [0, 1]);
});

test('continued while this was switched off: the rest is offered, and found when it is asked for', async t => {
  const f = await fixture(t), jobs = f.jobs();
  f.set(f.id); await f.hear(12, .1); jobs.sweep(); await f.live.end(f.id, MIC, 11); f.set(null);
  await until('the first end', () => jobs.state(f.id) === 'done');
  const later = MIC.replace(/1$/, '6');
  f.turn(false); for (let n = 0; n < 15; n++) await f.live.accept(f.id, later, n, 60_000 + n * 1000, second(.2));
  await f.live.end(f.id, later, 14); f.transcribed(); jobs.sweep(); assert.equal(jobs.state(f.id), 'done');
  f.turn(true); jobs.sweep(); assert.deepEqual([jobs.state(f.id), jobs.busy(f.id)], ['new', false]);
  assert.equal(jobs.want(f.id), true); await until('the rest', () => jobs.state(f.id) === 'done');
  assert.deepEqual(f.voices(5, 65), [0, 1]);
});

test('a call that is joined: what the microphone heard just before starts nothing, and a room before it is finished', async t => {
  const f = await fixture(t), jobs = f.jobs(0, 200), tab = 'tab:00000000-0000-0000-0000-000000000009';
  f.set(f.id); await f.hear(4, .1); jobs.sweep();
  assert.deepEqual([jobs.state(f.id), jobs.busy(f.id)], ['live', false], 'too little for an answer yet');
  await f.live.accept(f.id, tab, 0, 4000, second(.3)); await f.hear(9, .1); jobs.sweep();
  assert.deepEqual([jobs.busy(f.id), jobs.possible(f.id), jobs.state(f.id)], [false, false, null], 'a call like any other');
  const room = f.store.createMeeting('Room, then a call').id, mic = MIC.replace(/1$/, '5');
  f.set(room); for (let n = 0; n < 35; n++) await f.live.accept(room, mic, n, n * 1000, second(n < 20 ? .1 : .2));
  jobs.sweep(); assert.equal(jobs.busy(room), true);
  await f.live.accept(room, tab.replace(/9$/, '8'), 0, 35_000, second(.3)); for (let n = 35; n < 38; n++) await f.live.accept(room, mic, n, n * 1000, second(.1));
  await until('its end during the call', () => !jobs.busy(room));
  jobs.sweep(); assert.deepEqual([jobs.busy(room), jobs.state(room)], [false, 'done']); assert.equal(await f.starts(), 1);
  assert.equal(f.names.heardUntil(room) >= 34_900 && f.names.heardUntil(room) < 35_200, true);
  // Later in the same meeting, a short talk in the room without the call: that counts, however short.
  f.set(null); for (let n = 0; n < 5; n++) await f.live.accept(f.id, MIC.replace(/1$/, '7'), n, 60_000 + n * 1000, second(.1));
  assert.equal(jobs.possible(f.id), true);
});

test('a call joined in the middle of a sealed piece: only the room before it is listened to', async t => {
  const f = await fixture(t), jobs = f.jobs(), tab = 'tab:00000000-0000-0000-0000-000000000009';
  const pcm = Buffer.concat([...Array.from({ length: 35 }, () => second(.1)), ...Array.from({ length: 5 }, () => second(.2))]);
  await f.store.addPcm(f.id, MIC, 0, 0, 16000, pcm); await f.store.addPcm(f.id, tab, 0, 35_000, 16000, Buffer.concat(Array.from({ length: 5 }, () => second(.3))));
  f.transcribed(); jobs.want(f.id);
  await until('the end', () => jobs.state(f.id) === 'done');
  assert.ok(Math.abs(f.names.heardUntil(f.id) - 35_000) <= 80, String(f.names.heardUntil(f.id)));
  assert.deepEqual(f.voices(1, 34), [0, 0]);
});

test('an older meeting waits while anything is recorded, a call too', async t => {
  const f = await fixture(t), jobs = f.jobs(); await writeFile(f.fail, 'hang');
  await f.hear(12, .1); await f.end(); f.transcribed(); jobs.want(f.id); assert.equal(jobs.busy(f.id), true);
  const call = f.store.createMeeting('Call').id; await f.live.accept(call, 'tab:00000000-0000-0000-0000-000000000009', 0, 0, second(.3)); f.set(call);
  jobs.sweep(); await until('the stop', () => !jobs.busy(f.id));
  jobs.sweep(); assert.deepEqual([jobs.busy(f.id), jobs.busy(call), f.names.run(f.id)?.state], [false, false, 'running']);
  await rm(f.fail); f.set(null); jobs.sweep(); await until('the older one', () => jobs.state(f.id) === 'done');
});

test('a call is not listened to, nor anything while speaker names are off', async t => {
  const f = await fixture(t), jobs = f.jobs();
  await f.live.accept(f.id, 'tab:00000000-0000-0000-0000-000000000009', 0, 0, second(.1));
  assert.equal(jobs.possible(f.id), false); assert.equal(jobs.want(f.id), false);
  await f.hear(2, .1);
  assert.equal(jobs.possible(f.id), false, 'the microphone of a call is Me');
  f.turn(false); const room = f.store.createMeeting('Room').id;
  await f.live.accept(room, MIC.replace(/1$/, '4'), 0, 0, second(.1)); f.set(room); jobs.sweep();
  assert.equal(jobs.state(room), null); assert.equal(jobs.possible(room), true);
});
