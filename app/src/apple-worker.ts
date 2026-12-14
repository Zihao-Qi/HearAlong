// Isolated adapter for both LocalRecognizer and LiveDrafts. A draft never publishes a final.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { nativeWorker, APPLE_CHINESE, APPLE_BILINGUAL, ULTRA } from './apple-speech.ts';
import { bilingualTokens, type SpeechToken } from './bilingual.ts';
import { decodeChunk, readRecordingChunk, SAMPLE_RATE } from './audio.ts';
import type { Word } from './recovery.ts';
import { timedWords } from '../public/preview-composition.js';

type Update = { final: boolean; segment: Word; tokens: SpeechToken[] };
type Message = { kind: 'transcribe'; id: string; path: string; decodeStart: number; seconds: number; sampleRate?: number }
  | { kind: 'begin'; window: string } | { kind: 'feed'; window: string; pcm: Float32Array }
  | { kind: 'end'; window: string } | { kind: 'shutdown' };
const send = (message: unknown) => { if (process.connected) process.send?.(message); };
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const model = nativeWorker(process.argv[2]);
if (!model) throw new Error('Unknown native speech selection.');
const { executable, inputs, name } = model;
const chinese = model.id === APPLE_CHINESE, bilingual = model.id === APPLE_BILINGUAL;
const controller = new AbortController();
const children = new Set<ReturnType<typeof spawn>>();
let active: ReturnType<typeof start> | undefined;
type Preview = { window: string; frames: Buffer[]; bytes: number; sent: number; busy: boolean };
let preview: Preview | undefined;

function samples(pcm: Float32Array) {
  const data = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) data[i] = Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32768)));
  return Buffer.from(data.buffer);
}

function start(argument: string, window?: string) {
  const mode = bilingual ? 'aligned' : window === undefined ? 'final' : 'preview';
  const child = spawn(executable, [argument, mode], { timeout: bilingual ? 30_000 : 120_000 });
  children.add(child);
  const tokens: SpeechToken[] = [], segments: Word[] = [];
  let stderr = '', failure: Error | undefined;
  const fail = (error: Error) => { failure ??= error; child.kill(); };
  child.stderr.on('data', part => { stderr = (stderr + part).slice(-2048); });
  child.on('error', fail);
  // A helper that exits before reading (an asset missing) breaks the pipe; its own message on stderr is the one to report.
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    try {
      const update: Update = JSON.parse(line);
      // Apple sometimes prefixes Chinese punctuation with a space. Keep punctuation on its phrase.
      if (chinese) {
        for (const token of [update.segment, ...update.tokens]) token.text = token.text.replace(/\s+([，。！？；：、])/gu, '$1');
      }
      if (update.final) {
        segments.push(update.segment);
        tokens.push(...update.tokens);
      }
      if (window !== undefined && active?.child === child) {
        // Volatile results replace the uncommitted suffix, not the confirmed prefix.
        const snapshot = update.final ? tokens : tokens.concat(update.tokens);
        send({ kind: 'partial', window, tokens: snapshot, text: snapshot.map(t => t.text).join('').trim(),
          committedMs: segments.at(-1)?.t1Ms ?? 0 });
      }
    } catch (error) { fail(new Error(`Invalid ${name} output: ${errorText(error)}`)); }
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once('close', code => {
      children.delete(child);
      if (failure || code !== 0) reject(failure ?? new Error(stderr.trim() || `${name} exited (${code}).`));
      else resolve();
    });
  });
  return { child, window, done, segments, tokens };
}

async function recognize(data: Buffer) {
  // Nothing was heard: no helper needed (and none waits for audio that never comes).
  if (!data.length) return { tokens: [] as SpeechToken[], segments: [] as Word[] };
  const sessions = inputs.map(input => start(input));
  try {
    for (const session of sessions) session.child.stdin.end(data);
    await Promise.all(sessions.map(s => s.done));
    if (!bilingual) return sessions[0];
    const tokens = bilingualTokens(sessions[0].tokens, sessions[1].tokens);
    const segments = tokens.length ? [{ text: tokens.map(t => t.text).join('').trim(),
      t0Ms: tokens[0].t0Ms, t1Ms: tokens.at(-1)!.t1Ms }] : [];
    return { tokens, segments };
  } finally {
    for (const session of sessions) if (children.has(session.child)) session.child.kill();
  }
}

// Apple's volatile hypotheses often have one timestamp for the entire utterance.
// Only a finished pass gives reliable boundaries for mixing scripts. Refresh the
// current (at most 24 s) window, coalescing new frames while a pair is running.
const previewStepBytes = 2 * SAMPLE_RATE * Int16Array.BYTES_PER_ELEMENT;
function refresh(p: Preview) {
  if (p.busy || !p.bytes || (p.sent && p.bytes - p.sent < previewStepBytes)) return;
  p.busy = true;
  p.sent = p.bytes;
  recognize(Buffer.concat(p.frames)).then(({ tokens }) => {
    if (preview !== p) return;
    send({ kind: 'partial', window: p.window, tokens, text: tokens.map(t => t.text).join('').trim(), committedMs: 0 });
    p.busy = false;
    if (p.bytes > p.sent) refresh(p);
  }).catch(error => {
    if (preview !== p) return;
    preview = undefined;
    send({ kind: 'error', window: p.window, error: errorText(error) });
  });
}

async function transcribe(job: Extract<Message, { kind: 'transcribe' }>) {
  const decoding = performance.now();
  if (job.sampleRate && job.sampleRate !== SAMPLE_RATE) throw new Error('Recorded audio must be 16 kHz mono.');
  const pcm = job.sampleRate
    ? await readRecordingChunk(job.path, job.decodeStart, job.seconds, controller.signal)
    : await decodeChunk(job.path, job.decodeStart, job.seconds, undefined, controller.signal);
  controller.signal.throwIfAborted();
  const begin = performance.now();
  const session = await recognize(samples(pcm));
  const words = timedWords(session.tokens).map(w => ({ text: w.text, t0Ms: w.startMs, t1Ms: w.endMs }));
  send({ kind: 'result', id: job.id, result: {
    text: session.segments.map(s => s.text).join('').trim(), words, segments: session.segments,
    backend: name, timestampKind: 'word', audioSeconds: pcm.length / SAMPLE_RATE,
    computeMs: performance.now() - begin, decodeMs: begin - decoding, processRssBytes: process.memoryUsage().rss,
  } });
}

function stop() {
  for (const child of children) child.kill();
  active = undefined;
  preview = undefined;
}
function shutdown() {
  controller.abort(); stop();
  if (process.connected) process.disconnect();
}
process.on('disconnect', shutdown);
process.on('message', (message: Message) => {
  switch (message.kind) {
    case 'shutdown': shutdown(); break;
    case 'transcribe':
      transcribe(message).catch(error => send({ kind: 'error', id: message.id, error: errorText(error) }));
      break;
    case 'begin': {
      stop();
      if (bilingual) {
        preview = { window: message.window, frames: [], bytes: 0, sent: 0, busy: false };
        break;
      }
      const session = active = start(inputs[0], message.window);
      session.done.catch(error => {
        if (active !== session) return;
        active = undefined;
        send({ kind: 'error', window: message.window, error: errorText(error) });
      });
      break;
    }
    case 'feed': {
      // SpeechAnalyzer may emit zero or many updates per buffer. Acknowledge exactly once per write.
      const ack = () => send({ kind: 'ack' });
      if (preview?.window === message.window) {
        const frame = samples(message.pcm);
        preview.frames.push(frame);
        preview.bytes += frame.length;
        ack();
        refresh(preview);
      } else if (active?.window === message.window) active.child.stdin.write(samples(message.pcm), ack);
      else ack();
      break;
    }
    case 'end': if (active?.window === message.window || preview?.window === message.window) stop(); break;
  }
});
/** Loads the model once before this worker says it is ready; shutdown stops it like any other helper. */
function check(input: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(executable, [input, 'check'], { timeout: model!.id === ULTRA ? 50_000 : 10_000, stdio: ['ignore', 'ignore', 'pipe'] });
    children.add(child);
    let stderr = '';
    child.stderr.on('data', part => { stderr = (stderr + part).slice(-2048); });
    child.once('error', reject);
    child.once('close', code => {
      children.delete(child);
      if (code === 0 || controller.signal.aborted) resolve(); else reject(new Error(stderr.trim() || `${name} could not load (${code}).`));
    });
  });
}
for (const input of inputs) {
  if (controller.signal.aborted) process.exit(0);
  await check(input);
}
if (!controller.signal.aborted) send({ kind: 'ready', backend: name });
