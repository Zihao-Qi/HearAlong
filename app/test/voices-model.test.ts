import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installPinned, pinnedWhole, type PinnedModel } from '../src/setup/pinned-files.ts';
import { VoicesModel, voicesBytes, voicesDirectory } from '../src/setup/voices-model.ts';
import { startServer } from '../src/server.ts';
import { dashboardSetup } from './helpers/dashboard-setup.ts';

const helper = fileURLToPath(new URL('./helpers/stand-in-voices.mjs', import.meta.url));
async function folder(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'voices-model-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
async function until(what: string, done: () => boolean | Promise<boolean>) {
  for (const from = Date.now(); !await done();) { if (Date.now() - from > 15_000) assert.fail(`waited 15 s for ${what}`); await new Promise(r => setTimeout(r, 20)); }
}

test('a published folder is left out of the names on this Mac, and a file cut short counts as missing', async t => {
  const root = join(await folder(t), 'models', 'small'), abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const small: PinnedModel = { name: 'small', stage: '.small-', base: 'https://example.test/', folder: 'far/v2/', files: [['far/v2/Net/one.bin', 3, abc], ['two.bin', 3, abc]] };
  const asked: string[] = [];
  await installPinned(small, root, new AbortController().signal, async url => { asked.push(url); return new Response('abc'); });
  assert.deepEqual(asked, ['https://example.test/far/v2/Net/one.bin', 'https://example.test/two.bin']);
  assert.deepEqual((await readdir(root)).sort(), ['Net', 'two.bin']);
  assert.equal(pinnedWhole(small, root), true);
  await writeFile(join(root, 'two.bin'), 'ab');
  assert.equal(pinnedWhole(small, root), false);
  await assert.rejects(installPinned(small, root, new AbortController().signal, async () => new Response('abc')), /damaged/);
  await installPinned({ ...small, replace: true }, root, new AbortController().signal, async () => new Response('abc'));
  assert.equal(pinnedWhole(small, root), true);
});

test('the voices model: a download that is not the published one leaves nothing, says so, and turning off stops one', async t => {
  assert.equal(voicesBytes, 199_096_435);
  const directory = await folder(t);
  let on = true, wrong = true, started = 0;
  const model = new VoicesModel(directory, () => on, { helper: process.execPath, fetchFile: async (url, init) => {
    assert.match(url, /^https:\/\/huggingface\.co\/FluidInference\/nemotron-3-diarization-coreml\/resolve\/[a-f0-9]{40}\//);
    started++;
    if (wrong) return new Response(Buffer.alloc(2048));
    return new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('stopped')))) as Promise<Response>;
  } });
  t.after(() => model.close());
  model.apply(); assert.equal(model.downloading, true);
  await until('the refusal', () => !model.downloading);
  assert.match(model.status().error ?? '', /^The download stopped: /);
  assert.deepEqual([model.installed(), model.command()], [false, null]);
  assert.deepEqual(await readdir(join(directory, 'models')), []);
  wrong = false; model.apply(); await until('the next try', () => started === 2);
  assert.equal(model.status().error, null);
  on = false; model.apply(); await until('the stop', () => !model.downloading);
  assert.equal(model.status().error, null, 'stopped by the user: nothing to tell');
  assert.equal(voicesDirectory(directory).startsWith(directory), true);
});

test('through the server: turned on, a room meeting gets its people, their names, the exports and Undo', async t => {
  const directory = await folder(t), MIC = 'mic:00000000-0000-0000-0000-000000000001';
  // The second half of the meeting is the second person's; words are 0.5 s long.
  const recognizer = { async transcribe(chunk: any) {
    const words = Array.from({ length: Math.floor(chunk.seconds) * 2 }, (_, i) => ({ text: i % 8 === 7 ? 'word.' : 'word', t0Ms: i * 500, t1Ms: i * 500 + 480 }));
    return { text: words.map(w => w.text).join(' '), words, backend: 'test', computeMs: 1, decodeMs: 1, audioSeconds: chunk.seconds, processRssBytes: 0, timestampKind: 'word', retries: 0 };
  }, close() {} };
  const app = await startServer({ directory, port: 0, quick: null, heavy: null, drafts: null, notes: null, actions: null, board: null, setup: await dashboardSetup(directory, true),
    voices: { helper: process.execPath, helperArgs: [helper, join(directory, 'starts'), join(directory, 'fail')], root: directory, timing: { pollMs: 10, retryMs: 0 } }, recognizer } as any);
  t.after(() => app.close());
  const cookie = (await fetch(app.url + '/')).headers.get('set-cookie')!.split(';')[0];
  const call = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const r = await fetch(app.url + path, { method, headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text(); return { status: r.status, text, body: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };
  const { id } = app.store.createMeeting('Fictional planning'), segments = async () => (await call(`/api/meetings/${id}/segments`)).body;
  for (let n = 0; n < 40; n++) await app.capture.accept(id, MIC, n, n * 1000, Buffer.from(new Float32Array(16000).fill(n < 20 ? 0.1 : 0.2).buffer));
  await app.capture.end(id, MIC, 39);
  await until('the transcript', () => app.store.queuedCount() === 0);
  assert.equal((await segments()).voices, null, 'off: nothing about voices');
  assert.equal((await call('/api/setup/voices', { on: 'yes' }, 'PUT')).status, 400);
  assert.equal((await call('/api/setup/voices', { on: true }, 'PUT')).body.on, true);
  assert.equal((await segments()).voices.state, 'new', 'a meeting from before it was turned on can be asked for');
  assert.equal((await call(`/api/meetings/${id}/names`, { action: 'find' })).status, 202);
  await until('the voices', async () => (await segments()).voices.state === 'done');
  const read = await segments(), people = read.voices.people;
  assert.deepEqual([read.voices.show, people.map((p: any) => p.letter)], [true, ['A', 'B']]);
  assert.deepEqual([...new Set(read.segments.flatMap((s: any) => s.who.map((w: any) => w[1])))], people.map((p: any) => p.id));
  for (const bad of [{}, { action: 'name', who: people[0].id }, { action: 'said', parts: [], who: null }, { action: 'said', parts: [{ line: read.segments[0].id, from: 4, to: 4 }], who: null }, { action: 'other' }]) {
    assert.equal((await call(`/api/meetings/${id}/names`, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await call(`/api/meetings/${id}/names`, { action: 'name', who: people[1].id, name: 'Dana' })).status, 200);
  assert.match((await call(`/api/meetings/${id}/transcript.txt`)).text, /Speaker A: word[^]*Dana: word/);
  assert.equal((await segments()).voices.undo, true);
  assert.deepEqual((await call(`/api/meetings/${id}/names`, { action: 'undo' })).body, { undone: true });
  assert.match((await call(`/api/meetings/${id}/transcript.txt`)).text, /Speaker A: word[^]*Speaker B: word/);
});
