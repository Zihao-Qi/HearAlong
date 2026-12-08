import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, stat, realpath, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { startServer } from '../src/server.ts';
import { type SetupOptions } from '../src/setup/service.ts';
import { SPEECH_DOWNLOADS } from '../src/setup/model-download.ts';
import { SpeechModels } from '../src/setup/speech-models.ts';
import { passOptions } from '../src/pass-options.ts';
import { Truncated, untruncated, transcribeRecovering, dropLoops } from '../src/recovery.ts';
import { gguf, model } from './helpers/gguf.ts';

async function fixture(t: any, setup: SetupOptions = {}, prepare?: (directory: string) => Promise<void>) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'cohere-support-')));
  await prepare?.(directory);
  const saved = JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8').catch(() => '{}'));
  await writeFile(join(directory, 'settings.json'), JSON.stringify({ aiMode: 'cloud', cloudConsent: { providers: ['example'], time: 1 }, ...saved }));
  const options = { directory, port: 0, quick: null, heavy: null, drafts: null,
    setup: { worker: { workerScript: new URL('./fixtures/switch-worker.ts', import.meta.url) }, ...setup, scan: { home: join(directory, 'home'), envModelPath: null, hfHome: null },
      ffmpeg: async () => ({ found: true, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }) } };
  const app = await startServer(options);
  const cookie = (await fetch(app.url)).headers.get('set-cookie')!.split(';')[0];
  const request = (path: string, init: RequestInit = {}) => fetch(`${app.url}${path}`, { ...init, headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json', ...init.headers } });
  await request('/api/setup/ai/models');
  const get = async (path = '/api/setup') => { const response = await request(path); assert.equal(response.status, 200); return response.json(); };
  const post = (path: string, value: unknown = {}) => request(path, { method: 'POST', body: JSON.stringify(value) });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, app, options, get, post };
}
async function waitFor(check: () => Promise<boolean>) { const deadline = Date.now() + 10_000; while (!await check()) { if (Date.now() > deadline) throw new Error('Did not settle.'); await new Promise(r => setTimeout(r, 10)); } }
/** Serves `content`, slowly when `slow` (so a download can be caught part-way). Counts requests. */
async function host(t: any, content: Buffer, slow = false) {
  const served = { requests: 0, url: '' };
  const server = createServer((req, res) => {
    served.requests++;
    let offset = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
    res.writeHead(offset ? 206 : 200, { 'Content-Length': content.length - offset,
      ...(offset ? { 'Content-Range': `bytes ${offset}-${content.length - 1}/${content.length}` } : {}) });
    if (!slow) { res.end(content.subarray(offset)); return; }
    const timer = setInterval(() => { const end = Math.min(content.length, offset + 512); res.write(content.subarray(offset, end)); offset = end; if (offset === content.length) { clearInterval(timer); res.end(); } }, 20);
    res.on('close', () => clearInterval(timer));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  served.url = `http://127.0.0.1:${address.port}`;
  return served;
}
const hash = (content: Buffer) => createHash('sha256').update(content).digest('hex');

test('Cohere Transcribe 2 GGUF files are speech models (cohere_v2), not streaming', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cohere-scan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await model(join(directory, 'models/cohere.gguf'), { family: 'cohere_v2', name: 'Cohere Transcribe 2', streaming: false });
  const scan = await new SpeechModels().scan({ directory, home: join(directory, 'home'), envModelPath: null, hfHome: null });
  assert.deepEqual(scan.models.map(m => [m.family, m.name, m.streaming]), [['cohere_v2', 'Cohere Transcribe 2', false]]);
  assert.equal(scan.config.available, true);
});

test('the catalog pins each download to a commit, a size and a hash', () => {
  for (const entry of Object.values(SPEECH_DOWNLOADS)) {
    assert.match(entry.url, /^https:\/\/huggingface\.co\/handy-computer\/[^/]+\/resolve\/[0-9a-f]{40}\//);
    assert.equal(basename(entry.url), entry.file);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/); assert.ok(entry.bytes > 100_000_000);
  }
  assert.equal(SPEECH_DOWNLOADS.cohere.bytes, 2_352_361_856);
});

test('downloading Cohere pauses Parakeet, uses the finished file, and the status follows the active download', async t => {
  const parakeet = gguf({ name: 'Example parakeet', padding: 400_000 });
  const cohere = gguf({ family: 'cohere_v2', name: 'Example cohere', streaming: false, padding: 16_384 });
  const slow = await host(t, parakeet, true), fast = await host(t, cohere);
  const f = await fixture(t, {
    download: { url: slow.url, bytes: parakeet.length, sha256: hash(parakeet), freeSpace: async () => 1e12 },
    downloads: { cohere: { url: fast.url, bytes: cohere.length, sha256: hash(cohere) } },
  });
  let row = (await f.get()).rows[0];
  assert.equal(row.downloadId, 'parakeet');
  assert.deepEqual(Object.keys(row.downloadTargets), ['parakeet', 'cohere']);
  assert.equal(basename(row.downloadTargets.cohere), 'cohere-transcribe-2.0-Q8_0.gguf');
  assert.equal((await f.post('/api/setup/speech/download', { model: 'other' })).status, 400);
  await f.post('/api/setup/speech/download', { use: true });
  await waitFor(async () => (await f.get()).rows[0].download.bytes > 0);
  const response = await f.post('/api/setup/speech/download', { use: true, model: 'cohere' });
  assert.equal(response.status, 200);
  await waitFor(async () => (await f.get()).rows[0].download.state === 'done');
  await waitFor(async () => (await f.get('/api/settings')).speechModelPath === join(f.directory, 'models/cohere-transcribe-2.0-Q8_0.gguf'));
  row = (await f.get()).rows[0];
  assert.equal(row.downloadId, 'cohere'); assert.equal(row.label, 'Example cohere'); assert.equal(row.streaming, false);
  assert.ok((await stat(join(f.directory, 'models/parakeet-unified-en-0.6b-Q8_0.gguf.part'))).size > 0, 'Parakeet stays paused part-way');
  // Resuming Parakeet makes it the shown download again.
  await f.post('/api/setup/speech/download', { model: 'parakeet' });
  assert.equal((await f.get()).rows[0].downloadId, 'parakeet');
  await f.post('/api/setup/speech/pause');
});

test('after a restart, a Cohere download left part-way is shown paused', async t => {
  const f = await fixture(t, {}, async directory => {
    await mkdir(join(directory, 'models'), { recursive: true });
    await writeFile(join(directory, 'models/cohere-transcribe-2.0-Q8_0.gguf.part'), Buffer.alloc(1000));
  });
  const row = (await f.get()).rows[0];
  assert.equal(row.downloadId, 'cohere'); assert.equal(row.state, 'paused'); assert.equal(row.download.bytes, 1000);
});

test('pass options: a multilingual model that detects language runs without one and in clean style; an English model stays English', () => {
  const fake = (languages: string[], detect: boolean, style: boolean) => ({ capabilities: { languages, supportsLanguageDetect: detect } as any, supports: (f: string) => style && f === 'transcript_style' });
  assert.deepEqual(passOptions(fake(['en', 'fr', 'de'], true, true), 'cohere_v2'), { timestamps: 'auto', transcriptStyle: 'clean' });
  assert.deepEqual(passOptions(fake(['en', 'fr', 'de'], true, true), 'whisper'), { language: 'en', timestamps: 'auto' }, 'other families keep English');
  assert.deepEqual(passOptions(fake(['en'], false, false), 'parakeet'), { language: 'en', timestamps: 'auto' });
  assert.deepEqual(passOptions(fake(['en', 'fr'], false, false), 'cohere_v2'), { language: 'en', timestamps: 'auto' });
  assert.deepEqual(passOptions(fake(['ja'], false, false), 'whisper'), { language: 'ja', timestamps: 'auto' });
});

test('a truncated pass (a repetition loop) is retried as halves down to 4 s pieces, with word times shifted', async () => {
  const calls: number[] = [];
  const pcm = new Float32Array(16_000 * 20).map((_, i) => Math.sin(i / 10) * (Math.floor(i / 16_000) === 10 ? 0.001 : 0.3));
  const run = async (part: Float32Array) => {
    calls.push(part.length / 16_000);
    if (part.length > 16_000 * 12) throw new Truncated('loop');
    return { text: `piece${calls.length}`, words: [{ text: `piece${calls.length}`, t0Ms: 0, t1Ms: 500 }] };
  };
  const pass = await untruncated(pcm, run);
  assert.equal(calls.length, 3);
  assert.equal(pass.text, 'piece2 piece3');
  assert.equal(pass.words[1].t0Ms, calls[1] * 1000, 'the second half starts where the first ended');
  await assert.rejects(untruncated(new Float32Array(16_000 * 6), async () => { throw new Truncated('loop'); }), Truncated, 'too short to split');
  const words = ['so', 'we', 'F.', 'F.', 'F.', 'F.', 'f'].map((text, i) => ({ text, t0Ms: i * 100, t1Ms: i * 100 + 90 }));
  const partial = await untruncated(new Float32Array(16_000 * 6), async () => { throw new Truncated('loop', { text: 'x', words }); });
  assert.equal(partial.text, 'so we F. F.', 'too short to split: the partial text, loop dropped');
  assert.equal(dropLoops({ text: 'a b', words: words.slice(0, 2) }).text, 'a b', 'no loop: unchanged');
  assert.equal(dropLoops({ text: 'Bad Bad Bad Bad idea', words: [] }).text, 'Bad Bad idea', 'without word times, the text itself');
  await assert.rejects(untruncated(pcm, async () => { throw new Error('other'); }), /other/, 'other errors pass through');
  const recovered = await transcribeRecovering(pcm, part => untruncated(part, run));
  assert.equal(recovered.retries, 0); assert.match(recovered.text, /piece\d piece\d/);
});
