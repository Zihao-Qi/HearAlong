// The desktop hare's rules and its line to HearAlong. No Electron and no Swift: these run on Linux too; the hare program itself is
// checked by scripts/hare-check.ts on a Mac.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer, type Socket } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hareRecording, TALKING_MS } from '../src/hare-facts.ts';
const require = createRequire(import.meta.url);
const { hareState, sameState, pollDelay, windowDone, callNow, opensWindow, abovePlace, notMoved, HareLine, IDLE } = require('../desktop/hare.cjs');

const source = (name: string, over = {}) => ({ source: `${name}:1`, quiet: false, late: false, soundAt: null as number | null, ...over });
const nothing = { recording: null, writing: null, canWriteNotes: true, meeting: null, session: null, meetingId: null, work: { working: false, pageOpen: true, kind: null } };
const recording = (over = {}) => ({ ...nothing, session: 4, meetingId: 'm1', recording: { since: 1000, stopping: false, talking: false, quiet: false, note: null, ...over } });
const after = (state: object, live: object, options = {}) => hareState(state, { ...nothing, ...live }, { now: 61_000, ...options });

test('talking goes on through a short pause; a quiet microphone counts only when the call is quiet too', () => {
  const now = 1_000_000;
  assert.deepEqual(hareRecording(now, [source('mic', { soundAt: now - TALKING_MS + 1 })], false, false), { talking: true, quiet: false, note: null });
  assert.equal(hareRecording(now, [source('mic', { soundAt: now - TALKING_MS })], false, false).talking, false);
  assert.deepEqual(hareRecording(now, [source('mic', { quiet: true })], false, false), { talking: false, quiet: true, note: 'mic' });
  assert.deepEqual(hareRecording(now, [source('mic', { quiet: true }), source('app', { soundAt: now })], false, false), { talking: true, quiet: false, note: null }, 'only listening');
  assert.deepEqual(hareRecording(now, [source('mic', { quiet: true }), source('app', { quiet: true })], false, false), { talking: false, quiet: true, note: 'mic' });
  assert.deepEqual(hareRecording(now, [source('mic', { soundAt: now }), source('app', { quiet: true })], false, false), { talking: true, quiet: false, note: 'call' });
  assert.equal(hareRecording(now, [source('mic', { quiet: true })], true, true).note, 'saving', 'the most urgent one');
  assert.equal(hareRecording(now, [source('mic', { soundAt: now })], true, false).note, 'call-ended');
});
test('a recording from start to notes, as the hare shows it', () => {
  const preparing = { mode: 'preparing' };
  assert.equal(after(preparing, {}), preparing, 'getting ready until the engine has the first sound');
  const rec = after(preparing, recording({ talking: true }));
  assert.deepEqual(rec, { mode: 'rec', since: 1000, seconds: 60, session: 4, meeting: 'm1', talking: true, quiet: false, note: null, warn: false, calm: false });
  const quiet = after(rec, recording({ quiet: true, note: 'mic' })); assert.deepEqual([quiet.note, quiet.warn], ['Check the microphone. Quiet for 1 min.', true]);
  assert.equal(after(rec, recording({ talking: true, note: 'call' })).warn, false, 'a quiet call while the user talks: only a note');
  for (const note of ['call-ended', 'saving']) assert.equal(after(rec, recording({ talking: true, note })).warn, true, 'said even while someone talks');
  const stopping = { ...rec, mode: 'stopping' };
  assert.equal(after(stopping, recording()).mode, 'stopping', 'asked to stop: never back to recording');
  assert.equal(after(stopping, recording(), { now: 90_000 }).seconds, 60, 'its time stands still');
  assert.equal(after(stopping, { ...recording(), session: 5 }).mode, 'rec', 'a new recording is a new one');
  assert.equal(after(rec, recording({ stopping: true })).mode, 'stopping', 'stopped elsewhere');
  const stopped = after(stopping, {});
  assert.deepEqual(stopped, { mode: 'stopped', seconds: 60, notes: true, meeting: 'm1' });
  assert.equal(after(rec, { canWriteNotes: false }).notes, false);
  const lost = after(stopping, { unsaved: true }); assert.deepEqual(lost, { mode: 'problem', meeting: 'm1', note: 'Check the recording in HearAlong', brief: true, activity: true }, 'not "Saved" when its end is missing');
  assert.equal(windowDone(lost), false, 'its page says what happened'); assert.equal(after(lost, {}), lost); assert.deepEqual(after(stopping, { unsaved: true }, { front: true }), lost, 'said also with the page in front, which shows the reason in Activity only'); assert.equal(after(lost, {}, { front: true }), lost);
  assert.equal(after(lost, { writing: 'm2' }), lost, 'another meeting\'s notes do not hide it'); assert.equal(after(lost, recording()).mode, 'rec');
  for (const was of [rec, stopping]) assert.equal(after(was, { saving: true }).mode, 'stopping', 'not "Saved" while the call is still being saved'); assert.equal(after(stopped, { saving: true }), stopped);
  assert.deepEqual(after(stopping, { saving: true }, { late: true }), lost, 'nor for ever "Saving"'); assert.deepEqual(after(stopping, { saving: true, unsaved: true }), lost); assert.deepEqual(after(stopped, { unsaved: true }), lost, 'known only after "Saved"');
  assert.equal(after(stopped, { work: { working: true, pageOpen: false, kind: 'transcription' } }), stopped, 'its box stays while the words come in');
  const writing = after(stopped, {}, { waiting: 'm1' });
  assert.deepEqual(writing, { mode: 'notes', meeting: 'm1', note: 'Writing notes…', calm: false });
  assert.equal(after(writing, { writing: 'm1' }).mode, 'notes');
  assert.equal(after(writing, {}), writing, 'a reply without the meeting: asked again');
  const notes = (state: string | null) => ({ meeting: { id: 'm1', coming: false, notes: state } });
  const ready = after(writing, notes('written'));
  assert.deepEqual(ready, { mode: 'ready', meeting: 'm1' }); assert.equal(after(ready, {}), ready, 'until they are opened');
  assert.equal(after(writing, notes('failed')).mode, 'problem'); assert.equal(after(writing, notes(null)).mode, 'idle', 'cancelled');
});
test('with HearAlong in front nothing opens by itself; other work shows only once its window is closed', () => {
  const rec = after(IDLE, recording(), { front: true }); assert.equal(rec.calm, true);
  assert.equal(after(rec, {}, { front: true }).mode, 'idle');
  assert.equal(after({ mode: 'ready', meeting: 'm1' }, {}, { front: true }).mode, 'idle');
  assert.equal(after({ mode: 'notes', meeting: 'm1' }, { meeting: { id: 'm1', coming: false, notes: 'written' } }, { front: true }).mode, 'idle');
  assert.equal(after(IDLE, { work: { working: true, pageOpen: true, kind: 'transcription' } }).mode, 'idle');
  const work = after(IDLE, { work: { working: true, pageOpen: false, kind: 'transcription' } });
  assert.deepEqual(work, { mode: 'work', note: 'Transcribing…', calm: true }); assert.equal(after(work, {}).mode, 'idle');
  assert.equal(after(IDLE, { work: { working: true, pageOpen: false, kind: 'new kind' } }).note, 'Working…');
});
test('only what changes is said, and nothing is asked often without a reason', () => {
  const rec = after(IDLE, recording());
  assert.equal(sameState(rec, { ...rec, since: 1400, seconds: 75 }), true, 'the clock runs in the hare');
  assert.equal(sameState(rec, { ...rec, talking: true }), false); assert.equal(sameState(rec, { ...rec, since: 9000 }), false); assert.equal(sameState(rec, IDLE), false);
  assert.equal(sameState({ mode: 'stopped', seconds: 1 }, { mode: 'stopped', seconds: 2 }), false);
  assert.deepEqual(['rec', 'preparing', 'notes', 'idle', 'ready'].map(m => pollDelay(m, false)), [500, 500, 1000, 2000, 2000]); assert.equal(pollDelay('idle', true), 500);
  assert.deepEqual(['preparing', 'rec', 'stopping', 'stopped', 'notes', 'idle', 'ready'].map(mode => windowDone({ mode })), [false, false, false, false, true, true, true]);
  assert.equal(windowDone({ mode: 'problem', brief: true }), false); assert.equal(windowDone({ mode: 'problem' }), true);
  assert.equal(opensWindow({ do: 'open' }), true); assert.equal(opensWindow({ do: 'start' }), false); assert.equal(opensWindow(undefined), false);
});
test('a mini view pulled to another size is still where it was put; a moved one is not', () => {
  const was = { x: 500, y: 300, width: 360, height: 268 };
  for (const now of [{}, { y: 260, height: 308 }, { height: 248 }, { x: 460, width: 400 }, { width: 300 }, { x: 460, y: 260, width: 400, height: 308 }]) assert.equal(notMoved(was, { ...was, ...now }), true, JSON.stringify(now));
  for (const now of [{ x: 480 }, { y: 280 }, { x: 10, y: 20 }]) assert.equal(notMoved(was, { ...was, ...now }), false, JSON.stringify(now));
});
test('the mini view opens above the hare, on its screen, inside its edges', () => {
  const main = { height: 956 }, screen = { x: 0, y: 0, width: 1470, height: 956 }, size = { width: 360, height: 268 };
  assert.deepEqual(abovePlace({ middle: 700, above: 107, screen }, main, size), { x: 520, y: 581 });
  assert.equal(abovePlace({ middle: 1390, above: 107, screen }, main, size)?.x, 1470 - 12 - 360); assert.equal(abovePlace({ middle: 60, above: 107, screen }, main, size)?.x, 12);
  assert.deepEqual(abovePlace({ middle: 2000, above: 107, screen: { x: 1470, y: -100, width: 1920, height: 1080 } }, main, size), { x: 1820, y: 681 }, 'a second screen, lower than the first');
  assert.equal(abovePlace(null, main, size), null); assert.equal(abovePlace({ middle: 'x', above: 1, screen }, main, size), null);
});
test('the line: greeting first, nothing in between lost, and the end is noticed', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'hare-line-')), path = join(folder, 's'), heard: object[] = [];
  let hare: Socket | undefined;
  const server = createServer(socket => { hare = socket; socket.on('data', part => {
    for (const line of String(part).split('\n').filter(Boolean)) { heard.push(JSON.parse(line)); if (heard.length === 1) socket.write('{"version":"1.2.3","wants":{"do":"start"}}\nnot json\n{"do":"cal'); if (JSON.parse(line).quit) socket.end(); } }); });
  await new Promise<void>(done => server.listen(path, done));
  try {
    assert.equal(await HareLine.open(join(folder, 'nobody'), '1'), null, 'no hare there');
    const line = await HareLine.open(path, '1.2.3'); assert.deepEqual(line.greeting, { version: '1.2.3', wants: { do: 'start' } }); assert.deepEqual(heard, [{ hello: '1.2.3' }]);
    hare!.write('ls"}\n'); await new Promise(done => setTimeout(done, 30));
    const said: object[] = []; let closed = 0; line.listen((m: object) => said.push(m), () => closed++); assert.deepEqual(said, [{ do: 'calls' }]);
    line.send({ state: IDLE }); hare!.write('{"do":"stop"}\n'); await new Promise(done => setTimeout(done, 30)); assert.deepEqual(said.at(-1), { do: 'stop' }); assert.deepEqual(heard.at(-1), { state: { mode: 'idle' } });
    hare!.destroy(); await new Promise(done => setTimeout(done, 30)); assert.equal(closed, 1); line.send({ late: true });
    heard.length = 0; const again = await HareLine.open(path, '1.2.3'); let told = 0; again.listen(() => {}, () => told++); await again.quit(); assert.deepEqual(heard.at(-1), { quit: true }); assert.equal(told, 0, 'asked to leave: no surprise');
  } finally { server.close(); await rm(folder, { recursive: true, force: true }); }
});
test('Continue goes on with the call of the recording before, however that began', () => {
  const zoom = { id: 'z', name: 'Zoom' }, meet = { id: 'm', name: 'Meet' }, now = (session: number, call: object | null = null) => ({ session, meetingId: 'm1', recording: { call } });
  const asked = callNow(null, now(4), zoom); assert.deepEqual(asked, { session: 4, meeting: 'm1', call: zoom }, 'asked for by the hare, not there yet');
  assert.deepEqual(callNow(asked, now(4), null).call, zoom); assert.deepEqual(callNow(asked, now(4, meet), null).call, meet, 'another call was added in HearAlong');
  assert.equal(callNow(asked, { recording: null }, null), asked, 'kept until Continue');
  assert.equal(callNow(asked, now(5), null).call, null, 'the next recording began in HearAlong, in person');
});
