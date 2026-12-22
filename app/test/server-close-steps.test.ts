import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../src/server.ts';
import { piLaunch } from '../src/pi-command.ts';
import { MeetingStore } from '../src/store.ts';
import { ActionJobs } from '../src/actions.ts';
import { AudioRetention } from '../src/audio-retention.ts';
import { Boards } from '../src/board.ts';
import { Explorations } from '../src/explorations.ts';
import { JobManager } from '../src/jobs.ts';
import { LiveCapture } from '../src/live.ts';
import { AiSetup } from '../src/setup/ai.ts';
import { dataFolderFree } from './helpers/data-lock.ts';

const recognizer = { available: () => true, close() {}, async transcribe() {
  return { text: 'We met the Castral team today.', backend: 'test', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, words: [], timestampKind: 'none' as const }; } };
async function start(t: TestContext, extra: Parameters<typeof startServer>[0] = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'close-steps-'));
  let app: Awaited<ReturnType<typeof startServer>> | undefined;
  t.after(async () => { await app?.close().catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  app = await startServer({ directory, port: 0, quick: null, heavy: null, drafts: null, recognizer,
    setup: { scan: { home: directory, hfHome: null, envModelPath: null }, ffmpeg: async () => ({ found: true }) }, ...extra });
  return { app, directory };
}

test('a shutdown step that fails does not skip the ones after it, and close still reports it', async t => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (message: string) => { warnings.push(message); });
  const { app, directory } = await start(t);
  const ran: string[] = [];
  // The real close runs in both, so that nothing outlives the test; `fail` then reports a failure.
  const watch = (name: string, prototype: { close(): unknown }, failure?: string) => {
    const close = prototype.close;
    t.mock.method(prototype, 'close', async function (this: unknown) {
      ran.push(name); await sleep(2); await close.call(this as { close(): unknown }); // a real step takes a moment
      if (failure) throw new Error(failure);
    });
  };
  const fail = (name: string, prototype: { close(): unknown }) => watch(name, prototype, `fictional ${name} failure`);
  // Several fail along the way. Closing the AI setup starts, and fails, long before its own step: it must not go unhandled until then.
  const closeAi = AiSetup.prototype.close;
  t.mock.method(AiSetup.prototype, 'close', async function (this: AiSetup) { ran.push('ai'); closeAi.call(this).catch(() => {}); throw new Error('fictional ai failure'); });
  fail('explorations', Explorations.prototype); fail('boards', Boards.prototype);
  t.mock.method(AudioRetention.prototype, 'observe', () => { throw new Error('fictional full disk'); });
  watch('capture', LiveCapture.prototype); watch('actions', ActionJobs.prototype); watch('jobs', JobManager.prototype);

  const unhandled: unknown[] = [], record = (error: unknown) => { unhandled.push(error); };
  process.on('unhandledRejection', record); t.after(() => { process.off('unhandledRejection', record); });
  await assert.rejects(app.close(), /fictional explorations failure/, 'the first failure, once everything is closed');
  assert.deepEqual(unhandled, []);
  assert.deepEqual(ran, ['ai', 'explorations', 'capture', 'boards', 'actions', 'jobs']);
  assert.throws(() => app.store.db.prepare('SELECT 1'), 'the database is closed');
  assert.equal(dataFolderFree(directory), true);
  assert.doesNotThrow(() => piLaunch([], { model: 'fictional/model', env: {} }), 'Pi admission is released');
  for (const what of ['ai failure', 'explorations failure', 'boards failure', 'full disk']) assert.ok(warnings.includes(`Shutdown: fictional ${what}`), what);
  await assert.rejects(app.close(), /fictional explorations failure/, 'a second close gets the same answer');
  assert.equal(ran.length, 6, 'and closes nothing twice');
});

test('a correction under way at quit is saved before the database closes', async t => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (message: string) => { warnings.push(message); });
  let asked!: () => void, answer!: (reply: { text: string }) => void;
  const asking = new Promise<void>(resolve => { asked = resolve; });
  const reply = new Promise<{ text: string }>(resolve => { answer = resolve; });
  let line = '';
  // The accepted request is answered a moment after its lane has closed: only waiting for the correction itself saves it.
  const { app, directory } = await start(t, { correctionTickMs: 10, board: null, titles: null, quick: {
    async ask(prompt: string) { line = /\[([^\]]+)\] We met the Castral/.exec(prompt)?.[1] ?? ''; asked(); return reply; },
    async close() { setTimeout(answer, 100, { text: JSON.stringify({ edits: [{ id: line, from: 'Castral', to: 'Kestrel' }] }) }); },
  } });
  const cookie = (await fetch(app.url)).headers.get('set-cookie')!.split(';')[0];
  const meeting = app.store.createMeeting('Fictional bird survey'), source = `mic:${randomUUID()}`;
  const request = (path: string, method: string, body: BodyInit, headers = {}) => fetch(`${app.url}/api/meetings/${meeting.id}/${path}`, { method, body, headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json', ...headers } });
  assert.equal((await request('glossary', 'PUT', JSON.stringify({ terms: [{ term: 'Kestrel', spokenVariants: ['Castral'] }] }))).status, 200);
  assert.equal((await request('pcm', 'POST', Buffer.alloc(16_000 * 4), { 'X-Audio-Source': source, 'X-Sequence': '0', 'X-Sample-Rate': '16000', 'X-Start-Ms': '0' })).status, 201);
  assert.equal((await request('pcm/end', 'POST', JSON.stringify({ source, lastSequence: 0 }))).status, 200);
  await asking;
  assert.notEqual(line, '');
  await app.close();
  assert.deepEqual(warnings.filter(w => /Correction|Shutdown/.test(w)), []);
  const saved = new MeetingStore(directory);
  try {
    assert.equal(saved.segments(meeting.id)[0].text, 'We met the Kestrel team today.');
    assert.equal(saved.correctionState<{ failures: number }>(meeting.id)!.failures, 0);
  } finally { saved.close(); }
});
