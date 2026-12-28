// Listens for the voices of a meeting in a room, about 10 s behind it, with the helper built from native/voices.swift.
// It reads the audio already saved for the meeting, so a live recording, an import and an interrupted run all go the same way:
// from the first sound on. A second pass over what was heard before only finds out which voice is which again.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { setPriority } from 'node:os';
import { decodeChunk, readRecordingChunk, SAMPLE_RATE } from './audio.ts';
import { isRemote } from './speakers.ts';
import { VOICES, VOICE_STEP_MS, VoiceTimeline, type VoiceSpan } from './voices.ts';
import type { MeetingStore } from './store.ts';
import type { VoiceNames } from './voice-names.ts';

const STEP_SAMPLES = VOICE_STEP_MS * SAMPLE_RATE / 1000;
/** With this much more sound than it has answered for, an answer is due: 10.24 s and 0.32 s ahead, and a little. */
const ANSWER_STEPS = 140;
/** During a recording the helper starts when there is enough for a first answer, and ends when the room is silent for so long: a call was joined. */
const START_MS = 10_000, QUIET_MS = 30_000;
/** Less than this of the room in a recording with a call is what the microphone heard before the call was there. */
const LEAD_IN_MS = 30_000;
type Sound = { startMs: number; endMs: number; read: (fromMs: number, signal: AbortSignal) => Promise<Float32Array> };

const lasting = (sounds: Sound[], from = -Infinity) => sounds.reduce((ms, s) => ms + Math.max(0, s.endMs - Math.max(s.startMs, from)), 0);

/** Where in the meeting each step of the stream was: recordings and imports follow each other in it, without their gaps. */
class StreamClock {
  private spans: { sample: number; startMs: number; samples: number }[] = [];
  samples = 0;
  add(startMs: number, samples: number) {
    const last = this.spans.at(-1);
    if (last && Math.abs(last.startMs + last.samples / SAMPLE_RATE * 1000 - startMs) < 2) last.samples += samples;
    else this.spans.push({ sample: this.samples, startMs, samples });
    this.samples += samples;
  }
  place(step: number): { startMs: number; span: number } | null {
    const middle = (step + 0.5) * STEP_SAMPLES, i = this.spans.findLastIndex(s => s.sample <= middle), span = this.spans[i];
    return !span || middle >= span.sample + span.samples ? null : { startMs: span.startMs + (step * STEP_SAMPLES - span.sample) / SAMPLE_RATE * 1000, span: i };
  }
}

export class VoiceJobs {
  private store: MeetingStore;
  private names: VoiceNames;
  private options: {
    /** The helper and its arguments, or null while it (or its model) is not there or switched off. */
    command: () => { file: string; args: string[] } | null;
    /** The meeting being recorded now, if any. */
    recording: () => string | null;
    log?: (message: string) => void; pollMs?: number; retryMs?: number;
    /** So long without an answer that is due, and the helper is taken to hang. Its first start prepares the model, which can take a minute. */
    stallMs?: number;
    quietMs?: number;
  };
  private current: { id: string; live: boolean; stop: AbortController; done: Promise<void> } | null = null;
  private failures = new Map<string, { count: number; at: number }>();
  private closed = false;
  constructor(store: MeetingStore, names: VoiceNames, options: VoiceJobs['options']) { this.store = store; this.names = names; this.options = options; }

  /** The sound of the room, in the meeting's order: not what was said on a call, where the channels tell who speaks. */
  private sounds(id: string): Sound[] {
    const speakers = this.store.speakers(id), called = new Set<string>(); // called: the recordings a call was joined in
    const mine = (source: string, ms: number) => speakers.roleOf(source, ms, ms) !== undefined;
    const room = (r: { source: string; startMs: number }) => {
      if (isRemote(r.source)) return false;
      if (!mine(r.source, r.startMs)) return true;
      called.add(r.source); return false;
    };
    /** A piece in which a call is joined ends there. */
    const until = (source: string, sound: Sound): Sound => {
      if (!mine(source, sound.endMs)) return sound;
      called.add(source);
      let low = sound.startMs, high = sound.endMs;
      while (high - low > 1) { const middle = (low + high) / 2; if (mine(source, middle)) high = middle; else low = middle; }
      return { ...sound, endMs: low, read: async (from, signal) => (await sound.read(from, signal)).subarray(0, Math.max(0, Math.round((low - from) / 1000 * SAMPLE_RATE))) };
    };
    const chunks = (this.store.db.prepare("SELECT source,path,decodeStart,startMs,seconds,sampleRate FROM chunks WHERE meetingId=? AND path<>'' ORDER BY startMs").all(id) as
      { source: string; path: string; decodeStart: number; startMs: number; seconds: number; sampleRate: number | null }[]).filter(room).map(c => ({ source: c.source, sound: until(c.source, {
      startMs: c.startMs, endMs: c.startMs + c.seconds * 1000,
      read: (fromMs, signal) => {
        const skip = Math.max(0, (fromMs - c.startMs) / 1000), path = this.store.resolvePath(c.path);
        return c.sampleRate === null ? decodeChunk(path, c.decodeStart + skip, c.seconds - skip, undefined, signal) : readRecordingChunk(path, c.decodeStart + skip, c.seconds - skip, signal);
      } }) }));
    const held = this.store.heldFrames(id).filter(f => f.path && room(f)).map(f => ({ source: f.source, sound: until(f.source, {
      startMs: f.startMs, endMs: f.startMs + f.samples / SAMPLE_RATE * 1000,
      read: async fromMs => {
        const pcm = await readFile(this.store.resolvePath(f.path));
        return new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength)).subarray(Math.max(0, Math.round((fromMs - f.startMs) / 1000 * SAMPLE_RATE)));
      } }) }));
    const all = [...chunks, ...held], leadIn = new Set([...called].filter(source => lasting(all.filter(s => s.source === source).map(s => s.sound)) < LEAD_IN_MS));
    return all.filter(s => !leadIn.has(s.source)).map(s => s.sound).sort((a, b) => a.startMs - b.startMs);
  }
  /** How much of the room was not listened to yet. */
  private unheard(id: string): number { return lasting(this.sounds(id), this.names.heardUntil(id)); }
  /** The meeting has sound of a room that can still be listened to. */
  possible(id: string): boolean { return this.sounds(id).length > 0; }
  ready(): boolean { return !this.closed && this.options.command() !== null; }
  busy(id: string): boolean { return this.current?.id === id; }
  /** Voices are being looked for, or still will be: the app stays, and the audio with it. */
  working(id?: string): boolean {
    if (id === undefined ? this.current !== null : this.busy(id)) return true;
    return this.ready() && (id === undefined ? this.names.unfinished().length > 0 : this.names.run(id)?.state === 'running');
  }
  prune(existing: Set<string>) { for (const id of this.failures.keys()) if (!existing.has(id)) this.failures.delete(id); }
  state(id: string): 'live' | 'finding' | 'done' | 'failed' | 'new' | null {
    const run = this.names.run(id);
    // The seconds before a call was joined: nothing of the room to listen to after all.
    if (run?.state === 'running' && !this.possible(id) && this.names.heardUntil(id) === -Infinity) return null;
    // Continued while this was switched off: there is more to find.
    if (run?.state === 'done' && this.ready() && this.options.recording() !== id && this.unheard(id) >= START_MS) return 'new';
    // Switched off on the way: what was found so far stays.
    return !run ? null : run.state !== 'running' ? run.state : !this.ready() ? 'done' : this.options.recording() === id ? 'live' : 'finding';
  }
  /** Look for the voices of this meeting (again, after it went wrong). */
  want(id: string) {
    this.store.meeting(id);
    if (!this.ready() || !this.possible(id)) return false;
    this.failures.delete(id);
    this.names.setRun(id, 'running');
    this.sweep();
    return true;
  }
  /** Called every 2 s: starts what is due, the meeting being recorded before anything else. */
  sweep() {
    if (!this.ready()) { this.current?.stop.abort(); return; } // switched off: what was found so far stays
    const live = this.options.recording();
    if (live && this.current && this.current.id !== live) { this.current.stop.abort(); return; } // another meeting waits, whatever is recorded
    if (live && !this.current && this.unheard(live) > 1000) {
      if ((this.failures.get(live)?.at ?? 0) > Date.now()) return;
      this.names.setRun(live, 'running');
      if (this.unheard(live) < START_MS) return;
      this.start(live, true);
      return;
    }
    if (this.current || live) return;
    // The transcript first: both read the same audio, and names stand on its lines.
    const id = this.names.unfinished().find(m => !this.store.transcribing(m) && (this.failures.get(m)?.at ?? 0) <= Date.now());
    if (id && this.possible(id)) this.start(id, false); else if (id) this.names.setRun(id, 'done');
  }
  private start(id: string, live: boolean) {
    const stop = new AbortController();
    const done = this.listen(id, stop.signal, live).then(() => { this.failures.delete(id); if (!stop.signal.aborted) this.names.setRun(id, 'done'); })
      .catch(error => {
        if (stop.signal.aborted || this.closed) return;
        const count = (this.failures.get(id)?.count ?? 0) + 1;
        this.options.log?.(`Telling voices apart failed: ${(error as Error).message}`);
        this.failures.set(id, { count, at: Date.now() + (this.options.retryMs ?? 15_000) * count });
        if (count >= 3 && this.options.recording() !== id) this.names.setRun(id, 'failed', (error as Error).message.slice(0, 300));
      }).catch(error => this.options.log?.(`Voices could not be saved: ${(error as Error).message}`))
      .finally(() => { if (this.current?.done === done) this.current = null; });
    this.current = { id, live, stop, done };
  }
  private async listen(id: string, signal: AbortSignal, live: boolean) {
    const command = this.options.command();
    if (!command) throw new Error('The voices model is not there.');
    const child = spawn(command.file, command.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    // Never in the way of the recording or its transcript.
    if (child.pid !== undefined) try { setPriority(child.pid, live ? 5 : 15); } catch { /* it has ended */ }
    const kill = () => { child.kill('SIGKILL'); };
    signal.addEventListener('abort', kill, { once: true });
    const clock = new StreamClock(), voices = new Matching(id, this.names);
    let stderr = '', failure: Error | undefined, step = 0;
    child.stderr.on('data', part => { stderr = (stderr + part).slice(-2048); });
    child.stdin.on('error', () => {}); // its exit reports why
    child.on('error', error => { failure ??= error; });
    createInterface({ input: child.stdout }).on('line', line => {
      if (failure || signal.aborted) return;
      try {
        const data = new Uint8Array(Buffer.from((JSON.parse(line) as { p: string }).p, 'base64')), spans: { startMs: number; span: number; bytes: number[] }[] = [];
        for (let i = 0; i < data.length / VOICES; i++, step++) {
          const place = clock.place(step), last = spans.at(-1);
          if (!place) continue;
          if (!last || last.span !== place.span) spans.push({ ...place, bytes: [] });
          spans.at(-1)!.bytes.push(...data.subarray(i * VOICES, (i + 1) * VOICES));
        }
        voices.add(spans.map(s => ({ startMs: s.startMs, data: Uint8Array.from(s.bytes) })));
      } catch (error) { failure = error as Error; kill(); }
    });
    let over = false, waiting = false, still = 0, seen = -1; // waiting: for it to take what is written, or to finish
    // Counted in turns of the timer, so that the time the Mac was asleep is not held against it.
    const limit = this.options.stallMs ?? 180_000, every = Math.min(5000, limit / 4), watch = setInterval(() => {
      const due = waiting || clock.samples / STEP_SAMPLES - step > ANSWER_STEPS;
      still = due && step === seen ? still + every : 0; seen = step;
      if (still >= limit) { failure ??= new Error('It stopped answering.'); kill(); }
    }, every);
    const ended = new Promise<number | null>(resolve => { child.once('close', code => { over = true; resolve(code); }); });
    try {
      let heard = -Infinity, misses = 0, quiet = 0;
      for (;;) {
        signal.throwIfAborted();
        if (over || failure) break;
        const next = this.sounds(id).find(s => s.endMs > heard + 1);
        if (!next) {
          const poll = this.options.pollMs ?? 1000;
          if (this.options.recording() !== id || (quiet += poll) > (this.options.quietMs ?? QUIET_MS)) break;
          await Promise.race([ended, new Promise(resolve => setTimeout(resolve, poll))]);
          continue;
        }
        const from = Math.max(next.startMs, heard);
        let pcm: Float32Array;
        try { pcm = await next.read(from, signal); }
        catch (error) {
          // A second of live audio moves into its 16 to 24 s piece while it is read: found there the next time.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !this.sounds(id).some(s => s.startMs <= next.startMs + 5 && s.endMs >= next.endMs - 5)) throw error;
          await new Promise(resolve => setTimeout(resolve, 50));
          if (++misses > 100) throw error;
          continue;
        }
        misses = quiet = 0;
        clock.add(from, pcm.length);
        heard = next.endMs;
        const bytes = Buffer.alloc(pcm.length * 2);
        for (let i = 0; i < pcm.length; i++) bytes.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32768))), i * 2);
        if (child.stdin.write(bytes)) continue;
        waiting = true;
        await Promise.race([ended, new Promise(resolve => child.stdin.once('drain', resolve))]);
        waiting = false;
      }
      child.stdin.end(); waiting = true;
      const code = await ended;
      signal.throwIfAborted();
      if (failure || code !== 0) throw failure ?? new Error(stderr.trim() || `it stopped (${code})`);
    } finally { clearInterval(watch); signal.removeEventListener('abort', kill); kill(); await ended; }
  }
  /** Stops without marking anything done: the next start goes on with it. */
  async close() {
    this.closed = true;
    this.current?.stop.abort();
    await this.current?.done;
  }
}

/** Gives the voices of this pass the numbers they had in an earlier one, by what both heard at the same time. */
class Matching {
  private id: string;
  private names: VoiceNames;
  private before: VoiceTimeline;
  private until: number;
  private run: number;
  private numbers: number[] | null = null;
  private compared = 0;
  private overlap = Array.from({ length: VOICES }, () => new Float64Array(VOICES));
  constructor(id: string, names: VoiceNames) {
    this.id = id; this.names = names;
    const saved = names.spans(id);
    this.before = new VoiceTimeline(saved);
    this.until = this.before.untilMs;
    this.run = saved.reduce((run, s) => Math.max(run, s.run), 0);
  }
  add(spans: { startMs: number; data: Uint8Array }[]) {
    const fresh: VoiceSpan[] = [];
    for (const span of spans) {
      const count = span.data.length / VOICES;
      let first = 0;
      for (; first < count; first++) {
        const startMs = span.startMs + first * VOICE_STEP_MS;
        if (startMs + VOICE_STEP_MS / 2 >= this.until) break;
        const old = this.before.during({ text: '', startMs: startMs + VOICE_STEP_MS / 2, endMs: startMs + VOICE_STEP_MS / 2 });
        if (!old || old.run !== this.run) continue;
        this.compared++;
        for (let k = 0; k < VOICES; k++) for (let o = 0; o < VOICES; o++) this.overlap[k][o] += Math.min(span.data[first * VOICES + k] / 255, old.voice[o]);
      }
      if (first === count) continue;
      const numbers = this.numbers ??= this.decide(), data = new Uint8Array((count - first) * VOICES);
      for (let i = first; i < count; i++) for (let k = 0; k < VOICES; k++) data[(i - first) * VOICES + numbers[k]] = span.data[i * VOICES + k];
      fresh.push({ startMs: span.startMs + first * VOICE_STEP_MS, run: this.run, data });
    }
    this.names.addSpans(this.id, fresh);
  }
  private decide(): number[] {
    const same = Array.from({ length: VOICES }, (_, k) => k);
    if (this.until === -Infinity) return same;
    // The earlier sound is gone (its audio was removed): these voices cannot be matched, so they count anew.
    if (!this.compared) { this.run++; return same; }
    const pairs = same.flatMap(k => same.map(o => ({ k, o, score: this.overlap[k][o] }))).filter(p => p.score >= 1).sort((a, b) => b.score - a.score);
    const numbers = new Array<number>(VOICES).fill(-1), taken = new Set<number>();
    for (const { k, o } of pairs) if (numbers[k] < 0 && !taken.has(o)) { numbers[k] = o; taken.add(o); }
    for (const k of same) if (numbers[k] < 0) { numbers[k] = !taken.has(k) ? k : same.find(o => !taken.has(o))!; taken.add(numbers[k]); }
    return numbers;
  }
}
