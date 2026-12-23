import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AUDIO_RETENTION } from '../src/audio-retention.ts';
import { openSettings } from '../src/settings.ts';
import { startServer } from '../src/server.ts';

const START = Date.UTC(2031, 0, 6, 9);
const result = { text: 'Fictional words.', backend: 'fixture', computeMs: 0, decodeMs: 0, audioSeconds: 1, processRssBytes: 0, words: [], timestampKind: 'none' as const };
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'audio-kept-'));
  let now = START, app: Awaited<ReturnType<typeof startServer>> | undefined;
  const f = {
    directory, settings: join(directory, 'settings.json'), advance(ms: number) { now += ms; },
    get app() { return app!; },
    async start() {
      app = await startServer({ directory, port: 0, quick: null, heavy: null, recognizer: { available: () => true, close() {}, async transcribe() { return result; } }, drafts: null, clock: () => now });
      await app.audioRetention.run(); // joins the sweep started with the server
    },
    async stop() { await app?.close(); app = undefined; },
    async request(path: string, method: string, body: BodyInit, headers: Record<string, string> = {}) {
      const cookie = (await fetch(app!.url)).headers.get('set-cookie')!.split(';')[0];
      return fetch(app!.url + path, { method, body, headers: { Cookie: cookie, Origin: app!.url, 'Content-Type': 'application/json', ...headers } });
    },
    async record() {
      const meeting = app!.store.createMeeting('Fictional'), chunk = await app!.store.addPcm(meeting.id, 'mic:take', 0, 0, 16000, Buffer.alloc(64000));
      app!.store.completeChunk(chunk.id, result);
      return { meeting, path: join(directory, 'audio', meeting.id, chunk.path.split('/').at(-1)!) };
    },
    async retention() { return JSON.parse(await readFile(f.settings, 'utf8')).audioRetention; },
    async close() { await f.stop(); await rm(directory, { recursive: true, force: true }); },
  };
  return f;
}
const exists = (path: string) => stat(path).then(() => true, () => false);
const aside = async (directory: string) => (await readdir(directory)).filter(name => name.startsWith('settings.unreadable-'));

test('a new installation keeps audio for 1 day, also after a restart without any change of settings', async () => {
  const f = await fixture();
  try {
    await f.start(); assert.equal(await f.retention(), 'day');
    const { path } = await f.record();
    await f.stop(); await f.start();
    assert.equal(await f.retention(), 'day');
    f.advance(AUDIO_RETENTION.day + 1); await f.app.audioRetention.run();
    assert.equal(await exists(path), false);
  } finally { await f.close(); }
});

const lost: Record<string, string | null> = {
  missing: null, empty: '', 'cut short': '{"audioRetention":"alw', 'not an object': '[]', 'null': 'null',
  'without the choice': '{"setupSeen":true}', 'with an unknown choice': '{"audioRetention":"year"}',
};
for (const [name, content] of Object.entries(lost)) test(`settings ${name}: recordings stay until a choice is made again`, async () => {
  const f = await fixture();
  try {
    await f.start(); const { path } = await f.record(); await f.stop();
    if (content === null) await rm(f.settings); else await writeFile(f.settings, content);
    f.advance(3 * AUDIO_RETENTION.month);
    await f.start(); assert.ok(await exists(path));
    // Kept through other saves and further starts.
    assert.equal((await f.request('/api/settings', 'PUT', JSON.stringify({ autoAnswers: false }))).status, 200);
    await f.stop(); f.advance(3 * AUDIO_RETENTION.month); await f.start();
    assert.ok(await exists(path)); assert.equal(await f.retention(), 'always');
    const kept = await aside(f.directory), unreadable = content !== null && !content.startsWith('{"') || name === 'cut short';
    assert.equal(kept.length, unreadable ? 1 : 0);
    if (unreadable) assert.equal(await readFile(join(f.directory, kept[0]), 'utf8'), content);
    if (name === 'without the choice') assert.equal(JSON.parse(await readFile(f.settings, 'utf8')).setupSeen, true, 'what could be read stays');
    // The new choice counts.
    assert.equal((await f.request('/api/settings', 'PUT', JSON.stringify({ audioRetention: 'day' }))).status, 200);
    await f.app.audioRetention.run(); assert.equal(await exists(path), false);
  } finally { await f.close(); }
});

test('without its database, audio stays, and putting the database back restores the meeting', async () => {
  const f = await fixture();
  try {
    await f.start(); const { meeting, path } = await f.record(); await f.stop();
    const database = join(f.directory, 'meetings.sqlite'), away = join(f.directory, 'away.sqlite');
    await rename(database, away); await rm(f.settings);
    await f.start(); assert.equal(f.app.store.meetings().length, 0);
    assert.ok(await exists(path)); assert.equal(await f.retention(), 'always', 'audio without a meeting also counts as recordings');
    await f.stop(); await rm(database); await rename(away, database);
    await f.start(); assert.deepEqual(await f.app.store.verifyAudioFiles(meeting.id), []);
  } finally { await f.close(); }
});

test('a file a crash left beside recorded audio stays with it, and goes with it', async () => {
  const f = await fixture();
  try {
    await f.start(); const { meeting, path } = await f.record(), left = join(f.directory, 'audio', meeting.id, `${randomUUID()}.f32`);
    await writeFile(left, Buffer.alloc(64000));
    await f.stop(); await f.start(); assert.ok(await exists(left));
    f.advance(AUDIO_RETENTION.day + 1); await f.app.audioRetention.run();
    assert.equal(await exists(path), false); assert.equal(await exists(left), false);
  } finally { await f.close(); }
});

for (const [name, offset, generation, kept] of [
  ['an hour ago', -3_600_000, '', true], ['a moment ahead of a clock that was set back', 60_000, '', true],
  ['far in the future', 365 * AUDIO_RETENTION.day, '', false], ['by a later recording after a removal', -3_600_000, 'g1-', true],
] as const) test(`audio an older copy of the database does not know, written ${name}`, async () => {
  const f = await fixture();
  try {
    await f.start(); const { meeting, path } = await f.record(), newer = join(f.directory, 'audio', meeting.id, `${generation}${randomUUID()}.f32`);
    await f.stop(); // the database knows only the first recording, done long ago
    f.advance(3 * AUDIO_RETENTION.day); await writeFile(newer, Buffer.alloc(64000));
    const nonsense = join(f.directory, 'audio', meeting.id, `${randomUUID()}.f32`); // a senseless date beside it hides nothing
    await writeFile(nonsense, ''); await utimes(nonsense, START / 1000 + 9e8, START / 1000 + 9e8);
    const written = (START + 3 * AUDIO_RETENTION.day + offset) / 1000; await utimes(newer, written, written);
    await f.start(); assert.equal(await exists(newer), kept);
    // A later generation is not this one's: it neither holds back the removal of the known audio nor goes with it.
    assert.equal(await exists(path), kept && !generation);
    f.advance(AUDIO_RETENTION.day + 120_000); await f.app.audioRetention.run();
    assert.equal(await exists(newer), Boolean(generation), 'removed after its full time');
  } finally { await f.close(); }
});

test('a file left by a crash before the first recording row does not mark the meeting as removed; it goes with the meeting', async () => {
  const f = await fixture();
  try {
    await f.start(); const meeting = f.app.store.createMeeting('Fictional'), folder = join(f.directory, 'audio', meeting.id), left = join(folder, `${randomUUID()}.frame.f32`);
    await mkdir(folder, { recursive: true }); await writeFile(left, Buffer.alloc(64000));
    await f.stop(); f.advance(3 * AUDIO_RETENTION.day); await f.start();
    const { audioRemovedAt, audioEmpty } = f.app.store.meeting(meeting.id);
    assert.deepEqual([audioRemovedAt, audioEmpty], [null, 1]); assert.ok(await exists(left));
    f.app.store.deleteMeeting(meeting.id); assert.equal(await exists(folder), false);
  } finally { await f.close(); }
});

test('a resumed recording that never reached the database is not taken for the removed one before it', async () => {
  const f = await fixture();
  try {
    await f.start(); const { meeting, path } = await f.record();
    f.advance(AUDIO_RETENTION.day + 1000); await f.app.audioRetention.run();
    f.advance(AUDIO_RETENTION.day + 1000); await f.app.audioRetention.run(); assert.equal(await exists(path), false);
    f.app.store.recordingStarted(meeting.id); f.app.store.recordingEnded(meeting.id, START); // as an import or a cut-off recording does
    const folder = join(f.directory, 'audio', meeting.id), left = join(folder, `g1-${randomUUID()}.frame.f32`);
    await mkdir(folder, { recursive: true }); await writeFile(left, Buffer.alloc(64000));
    f.advance(3 * AUDIO_RETENTION.day); await f.app.audioRetention.run();
    const { audioRemovedAt, audioEmpty, audioGeneration } = f.app.store.meeting(meeting.id);
    assert.deepEqual([audioRemovedAt, audioEmpty, audioGeneration], [null, 1, 1]); assert.ok(await exists(left));
  } finally { await f.close(); }
});

test('a file that cannot be examined ends the sweep instead of counting as absent', async t => {
  if (process.getuid?.() === 0) return t.skip('root ignores folder permissions');
  const f = await fixture();
  try {
    await f.start(); const { meeting, path } = await f.record(), folder = join(f.directory, 'audio', meeting.id);
    f.app.audioRetention.observe(); await chmod(folder, 0o400);
    try { f.advance(3 * AUDIO_RETENTION.day); await f.app.audioRetention.run(); } finally { await chmod(folder, 0o700); }
    const { audioRemovedAt, audioEmpty } = f.app.store.meeting(meeting.id); assert.deepEqual([audioRemovedAt, audioEmpty], [null, 0]);
    // The live loop, every 2 s, does not try again at once; an hour later it does.
    f.app.audioRetention.observe(); await delay(50); assert.ok(await exists(path));
    f.advance(3_600_000); f.app.audioRetention.observe(); for (let i = 0; i < 100 && await exists(path); i++) await delay(20);
    assert.equal(await exists(path), false);
  } finally { await f.close(); }
});

test('a recordings folder that cannot be read counts as recordings', async t => {
  if (process.getuid?.() === 0) return t.skip('root ignores folder permissions');
  for (const inner of [false, true]) {
    const f = await fixture(), audio = join(f.directory, 'audio'), locked = inner ? join(audio, randomUUID()) : audio;
    try {
      await mkdir(locked, { recursive: true }); await chmod(locked, 0o000);
      await f.start(); assert.equal(await f.retention(), 'always');
    } finally { await chmod(locked, 0o700); await f.close(); }
  }
});

test('an unreadable settings file is never overwritten while it cannot be moved aside', async t => {
  if (process.getuid?.() === 0) return t.skip('root ignores folder permissions');
  const directory = await mkdtemp(join(tmpdir(), 'settings-')), path = join(directory, 'settings.json'), log: string[] = [];
  try {
    await writeFile(path, '{"cut'); await chmod(directory, 0o500);
    const settings = await openSettings(directory, { hasRecordings: true, log: message => log.push(message) });
    assert.equal(settings.current().audioRetention, 'always'); assert.ok(log.some(line => /could not be saved/.test(line)));
    await assert.rejects(settings.save({ audioRetention: 'day' }));
    assert.equal(settings.current().audioRetention, 'always', 'a choice that was not saved does not count');
    assert.equal(await readFile(path, 'utf8'), '{"cut');
    await chmod(directory, 0o700); await settings.save({ audioRetention: 'week' });
    assert.equal(JSON.parse(await readFile(path, 'utf8')).audioRetention, 'week'); assert.equal((await aside(directory)).length, 1);
    // Removed by hand meanwhile: nothing to keep, and saving works.
    await writeFile(path, '{"cut'); await chmod(directory, 0o500);
    const again = await openSettings(directory, { hasRecordings: true, log: () => {} });
    await chmod(directory, 0o700); await rm(path); await again.save({ audioRetention: 'month' });
    assert.equal(JSON.parse(await readFile(path, 'utf8')).audioRetention, 'month'); assert.equal((await aside(directory)).length, 1);
  } finally { await chmod(directory, 0o700); await rm(directory, { recursive: true, force: true }); }
});

test('a damaged settings file means Always even without recordings: it is no new installation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'settings-'));
  try {
    await writeFile(join(directory, 'settings.json'), '{"cut');
    assert.equal((await openSettings(directory, { hasRecordings: false, log: () => {} })).current().audioRetention, 'always');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('changes made together are all saved, privately, and leave no temporary file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'settings-')), path = join(directory, 'settings.json');
  try {
    const settings = await openSettings(directory, { hasRecordings: false });
    await Promise.all([settings.save({ autoAnswers: false }), settings.save({ boardModel: 'main' }), settings.save({ audioRetention: 'month' })]);
    const saved = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual([saved.autoAnswers, saved.boardModel, saved.audioRetention], [false, 'main', 'month']);
    assert.deepEqual(saved, settings.current()); assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(directory), ['settings.json']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a meeting continued past 8 hours keeps recording; a nonsense start is still refused', async () => {
  const f = await fixture();
  try {
    await f.start(); const meeting = f.app.store.createMeeting('Fictional'), source = `mic:${randomUUID()}`, hours = 3_600_000;
    const frame = (sequence: number, startMs: number, from = source) => f.request(`/api/meetings/${meeting.id}/pcm`, 'POST', Buffer.alloc(64000),
      { 'Content-Type': 'application/octet-stream', 'X-Audio-Source': from, 'X-Sequence': String(sequence), 'X-Sample-Rate': '16000', 'X-Start-Ms': String(startMs) });
    for (const [sequence, start] of [[0, 8 * hours - 1000], [1, 8 * hours], [2, 8 * hours + 1000]]) { const reply = await frame(sequence, start); assert.equal(reply.status, 201, await reply.text()); }
    assert.equal(f.app.store.audioEndMs(meeting.id), 8 * hours + 2000);
    assert.equal((await frame(3, 1e12)).status, 400);
    // Past a day the export counts on, and past what a WAV header can state (37 hours) the audio still plays.
    const later = `mic:${randomUUID()}`, end = (from: string, lastSequence: number) => f.request(`/api/meetings/${meeting.id}/pcm/end`, 'POST', JSON.stringify({ source: from, lastSequence }));
    assert.equal((await end(source, 2)).status, 200); assert.equal((await frame(0, 38 * hours, later)).status, 201); assert.equal((await end(later, 0)).status, 200);
    await f.app.jobs!.wait(); assert.match(f.app.store.markdown(meeting.id), /\[38:00:00\]/); assert.match(f.app.store.markdown(meeting.id), /\[07:59:59\]/);
    const cookie = (await fetch(f.app.url)).headers.get('set-cookie')!.split(';')[0];
    const audio = await fetch(`${f.app.url}/api/meetings/${meeting.id}/audio`, { headers: { Cookie: cookie, Range: 'bytes=0-43' } });
    assert.equal(audio.status, 206); const header = Buffer.from(await audio.arrayBuffer());
    assert.deepEqual([header.length, header.readUInt32LE(4), header.readUInt32LE(40)], [44, 0xFFFFFFFE, 0xFFFFFFFE - 36]);
  } finally { await f.close(); }
});
