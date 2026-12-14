import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APPLE_SPEECH, APPLE_NAME, APPLE_CHINESE, APPLE_BILINGUAL, ULTRA, nativeWorker, ultraDirectory } from '../src/apple-speech.ts';
import { SpeechSetup, type SetupSettings, type SetupOptions } from '../src/setup/service.ts';
import { model } from './helpers/gguf.ts';

async function fixture(t: TestContext, appleSpeech: SetupOptions['appleSpeech'], initial: string | null = null, override: string | null = null, ultra?: SetupOptions['ultra']) {
  const root = await mkdtemp(join(tmpdir(), 'ha-apple-'));
  const settings: SetupSettings = { speechModelPath: initial, setupSeen: false };
  const setup = new SpeechSetup(root, () => settings, async change => { Object.assign(settings, change); }, {
    scan: { home: root, hfHome: null, envModelPath: override }, appleSpeech, ultra,
    ffmpeg: async () => ({ found: false, error: 'No FFmpeg' }),
  });
  t.after(async () => { await setup.close(); await rm(root, { recursive: true, force: true }); });
  await setup.initialize();
  return { setup, settings, root };
}

test('Apple Speech is opt-in, selectable without a GGUF, and restored without downloading', async t => {
  const requests: string[] = [];
  const { setup, settings } = await fixture(t, async mode => { requests.push(mode); });
  assert.equal(setup.scan.config.available, false);
  assert.equal(setup.models().native?.find(m => m.id === APPLE_SPEECH)?.inUse, false);
  assert.deepEqual(requests, []);
  await setup.use(APPLE_SPEECH);
  assert.equal(settings.speechModelPath, APPLE_SPEECH);
  assert.equal(setup.scan.config.name, APPLE_NAME);
  assert.equal(setup.scan.config.streaming, true);
  assert.deepEqual(requests, ['install', 'check']);
  const restored = await fixture(t, async mode => { assert.equal(mode, 'check'); }, settings.speechModelPath);
  assert.equal(restored.setup.models().native?.find(m => m.id === APPLE_SPEECH)?.inUse, true);
  assert.equal(restored.setup.runningConfig.source, 'macOS');
});

test('unavailable system assets never trigger an automatic download or a false ready status', async t => {
  const { setup } = await fixture(t, async () => { throw new Error('offline'); }, APPLE_SPEECH);
  assert.equal(setup.status().rows[0].state, 'missing');
  assert.equal(setup.runningPath, null);
  await assert.rejects(setup.use(APPLE_SPEECH), /offline/);
});

test('a newer GGUF choice wins over a slow macOS install', async t => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const { setup, settings, root } = await fixture(t, () => pending);
  await model(join(root, 'models/example.gguf'));
  await setup.recheck();
  const apple = setup.use(APPLE_SPEECH);
  const file = setup.models().models[0];
  await setup.use(file.id);
  finish();
  assert.deepEqual(await apple, { cancelled: true });
  assert.equal(settings.speechModelPath, file.chosenFile.path);
});

test('MEETING_MODEL_PATH overrides a saved Apple choice and cannot install assets', async t => {
  const { setup } = await fixture(t, async () => assert.fail('unexpected native action'), APPLE_SPEECH, '/missing.gguf');
  assert.equal(setup.models().native, undefined);
  assert.equal(setup.scan.config.source, 'MEETING_MODEL_PATH');
  await assert.rejects(setup.use(APPLE_SPEECH), /not available/);
  await assert.rejects(setup.use(ULTRA, true), /not available/);
});

test('Mandarin and English are separate Apple choices; only the selected locale installs', async t => {
  const requests: string[] = [];
  const { setup, settings } = await fixture(t, async (mode, locale) => { requests.push(`${mode}:${locale}`); });
  await setup.use(APPLE_CHINESE);
  assert.equal(settings.speechModelPath, APPLE_CHINESE);
  assert.deepEqual(nativeWorker(setup.scan.config.path!)?.inputs, ['zh-CN']);
  await setup.use(APPLE_SPEECH);
  assert.deepEqual(requests, ['install:zh-CN', 'check:zh-CN', 'install:en-US', 'check:en-US']);
  assert.equal(nativeWorker('apple-speech:other'), undefined);
});

test('bilingual installs and checks both Apple locales, then restores without downloads', async t => {
  const requests: string[] = [];
  const prepare = async (mode: string, locale: string) => { requests.push(`${mode}:${locale}`); };
  const { setup, settings } = await fixture(t, prepare);
  await setup.use(APPLE_BILINGUAL);
  assert.deepEqual(requests, ['install:zh-CN', 'install:en-US', 'check:zh-CN', 'check:en-US']);
  requests.length = 0;
  const restored = await fixture(t, prepare, settings.speechModelPath);
  assert.equal(restored.setup.runningPath, APPLE_BILINGUAL);
  assert.deepEqual(nativeWorker(restored.setup.runningPath!)?.inputs, ['zh-CN', 'en-US']);
  assert.deepEqual(requests, ['check:zh-CN', 'check:en-US']);
});

test('failure preparing the second locale leaves single-language recognition selected', async t => {
  const { setup, settings } = await fixture(t, async (_, locale) => {
    if (locale === 'en-US') throw new Error('English not ready');
  }, APPLE_CHINESE);
  await assert.rejects(setup.use(APPLE_BILINGUAL), /English not ready/);
  assert.equal(settings.speechModelPath, APPLE_CHINESE);
  assert.equal(setup.runningPath, APPLE_CHINESE);
});

test('Ultra requires explicit download and resolves its worker directory per library on restart', async t => {
  const calls: string[] = [];
  let installed = false;
  const ultra = async (mode: 'check' | 'install') => {
    calls.push(mode);
    if (mode === 'install') installed = true;
    if (!installed) throw new Error('no bundle');
  };
  const { setup, settings } = await fixture(t, async () => {}, APPLE_CHINESE, null, ultra);
  await assert.rejects(setup.use(ULTRA), /no bundle/);
  assert.equal(settings.speechModelPath, APPLE_CHINESE);
  await setup.use(ULTRA, true);
  assert.equal(settings.speechModelPath, ULTRA);
  const restored = await fixture(t, undefined, ULTRA, null, ultra);
  assert.deepEqual(nativeWorker(restored.setup.runningPath!)?.inputs, [ultraDirectory(restored.root)]);
  assert.equal(restored.setup.models().native?.find(m => m.id === ULTRA)?.inUse, true);
  assert.deepEqual(calls, ['check', 'install', 'check', 'check']);
});

test('cancelling the optional download leaves Apple selected', async t => {
  const { setup, settings } = await fixture(t, async () => {}, APPLE_SPEECH, null, async (_, signal) => {
    await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  const abort = new AbortController();
  const operation = setup.use(ULTRA, true, abort.signal);
  abort.abort();
  await assert.rejects(operation, /abort/i);
  assert.equal(settings.speechModelPath, APPLE_SPEECH);
  assert.equal(setup.preparingSpeech, false);
});

test('choosing a GGUF model stops an Ultra download still running for the older choice', async t => {
  let aborted = false;
  const { setup, settings, root } = await fixture(t, async () => {}, APPLE_SPEECH, null, async (mode, signal) => {
    if (mode === 'check') return;
    await new Promise<void>((_, reject) => signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }));
  });
  await model(join(root, 'models/example.gguf'));
  await setup.recheck();
  const ultra = setup.use(ULTRA, true);
  assert.equal(setup.preparingSpeech, true);
  const file = setup.models().models[0];
  await setup.use(file.id);
  assert.deepEqual(await ultra, { cancelled: true });
  assert.equal(aborted, true, 'the download saw the abort');
  assert.equal(setup.preparingSpeech, false);
  assert.equal(settings.speechModelPath, file.chosenFile.path);
});
