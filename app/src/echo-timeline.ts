// Worker-owned sample timeline. AEC's delayed output is NEVER used at its input position.
import type WebRtcAec3 from '@ennuicastr/webrtcaec3.js';
import { captureDiscontinuities, type CaptureTiming } from './capture-gaps.ts';
import type { DtlnKernel } from './dtln-aec.ts';
import { FarEndGate, type FarEndGateOptions } from './echo-gate.ts';

export const ECHO_RATE = 16_000;
export const ECHO_BLOCK = 160;
export const ECHO_FADE = 80; // <=5 ms, blending raw and cleaned values of the SAME input sample.
export const ECHO_FULL_RESET_GAP_MS = 2000; // wall-clock jump or missing-reference stretch longer than this resets DTLN + gate
const ECHO_FULL_RESET_GAP_SAMPLES = ECHO_FULL_RESET_GAP_MS * (ECHO_RATE / 1000);
const DTLN_PRE_ROLL = 512; // 32 ms (one full STFT window) fed when waking DTLN from idle.
export type TimedAudio = { pcm: Float32Array; timing?: CaptureTiming };
export type AudioSpan = { wallMs: number; pcm: Float32Array };
type Kernel = Pick<WebRtcAec3.AEC3, 'analyze' | 'process' | 'free'>;
export type EchoModule = { AEC3: new (rate: number, render: number, capture: number) => Kernel };

export function audioSpans(audio: TimedAudio, leadMs = 0): AudioSpan[] {
  if (!audio.timing || !Number.isFinite(audio.timing.captureWallMs)) return [];
  const cuts = captureDiscontinuities(audio.timing.discontinuities, audio.pcm.length);
  const spans: AudioSpan[] = [];
  let first = 0, wallMs = audio.timing.captureWallMs;
  for (const cut of [...cuts, { offsetSamples: audio.pcm.length, toWallMs: 0 }]) {
    spans.push({ wallMs: wallMs - leadMs, pcm: audio.pcm.subarray(first, cut.offsetSamples) });
    first = cut.offsetSamples; wallMs = cut.toWallMs;
  }
  return spans;
}
export function audioEnd(audio: TimedAudio): number {
  const last = audioSpans(audio).at(-1);
  return last ? last.wallMs + last.pcm.length / 16 : -Infinity;
}

/** Sorted spans; later starts win overlaps. Only CONFIRMED gaps <=5 ms are held from the preceding boundary. */
export function referenceBlock(spans: readonly AudioSpan[], wallMs: number, samples: number) {
  const pcm = new Float32Array(ECHO_BLOCK), covered = new Uint8Array(samples);
  const end = wallMs + samples / 16;
  for (let index = 0; index < spans.length; index++) {
    const span = spans[index], spanEnd = span.wallMs + span.pcm.length / 16, next = spans[index + 1];
    const bridge = next && next.wallMs > spanEnd && next.wallMs - spanEnd <= 5 ? next.wallMs : spanEnd;
    if (span.wallMs >= end || bridge <= wallMs) continue;
    const offset = Math.round((span.wallMs - wallMs) * 16);
    const first = Math.max(0, offset), last = Math.min(samples, Math.round((bridge - wallMs) * 16));
    for (let i = first; i < last; i++) { pcm[i] = span.pcm[Math.min(span.pcm.length - 1, i - offset)]; covered[i] = 1; }
  }
  return { pcm, missing: samples - covered.reduce((sum, value) => sum + value, 0) };
}

const delays = new WeakMap<EchoModule, number>();
/** Measure the pinned kernel's full 16->48->16 kHz impulse latency, including band split/merge.
 * A different/unsupported latency fails at worker startup and therefore passes raw, never guesses.
 */
export function processingDelay(module: EchoModule): number {
  const cached = delays.get(module);
  if (cached !== undefined) return cached;
  const aec = new module.AEC3(48_000, 1, 1), at = 720;
  let peak = 0, peakAt = -1;
  try {
    for (let pos = 0; pos < 3200; pos += ECHO_BLOCK) {
      const input = new Float32Array(ECHO_BLOCK), output = new Float32Array(ECHO_BLOCK);
      if (at >= pos && at < pos + ECHO_BLOCK) input[at - pos] = 0.5;
      aec.analyze([new Float32Array(ECHO_BLOCK)], { sampleRateIn: ECHO_RATE });
      aec.process([output], [input], { sampleRateIn: ECHO_RATE, sampleRateOut: ECHO_RATE });
      for (let i = 0; i < output.length; i++) if (Math.abs(output[i]) > peak) { peak = Math.abs(output[i]); peakAt = pos + i; }
    }
  } finally { aec.free(); }
  const delay = peakAt - at;
  if (peak < 0.01 || delay < ECHO_FADE || delay > 640) throw new Error('Unsupported AEC processing latency.');
  delays.set(module, delay);
  return delay;
}

type OutputFrame = { id: string; raw: Float32Array; pcm: Float32Array<ArrayBuffer>; written: number; appended: number; missingSamples: number; dtlnSamples: number; dtlnActiveSamples: number };
type Target = { frame: OutputFrame; offset: number; start: number; count: number };
export type EchoOutput = { id: string; pcm: Float32Array<ArrayBuffer>; missingSamples: number; dtlnSamples: number; dtlnActiveSamples: number };
export type EchoProcessorOptions = { dtln?: DtlnKernel | null; gate?: FarEndGateOptions };

function nextPow2(n: number): number {
  let size = 1;
  while (size < n) size <<= 1;
  return size;
}

/** Open a frame, append its spans in sample order, then takeReady(). Outputs can need the next
 * capture's first ~10 ms (~24 ms with DTLN enabled); flush() drains that tail with trailing input
 * at Stop/checkpoint/reset. Partial blocks carry across contiguous spans/frames; padding occurs
 * ONLY when draining/resetting.
 */
export class EchoProcessor {
  private module: EchoModule;
  readonly leadMs: number;
  readonly aecDelaySamples: number;
  readonly delaySamples: number;
  private aec: Kernel | null = null;
  private dtln: DtlnKernel | null;
  private dtlnDelay: number;
  private gate: FarEndGate;
  private ringMask: number;
  private rawInBuf: Float32Array;
  private rawRefBuf: Float32Array;
  private aecBuf: Float32Array;
  private dtlnBuf: Float32Array;
  private gateBuf: Uint8Array;
  private aecReady = 0;
  private dtlnRunning = false;
  private dtlnOrigin = 0;
  private dtlnProduced = 0;
  private dtlnReady = 0;
  private dtlnNeedUntil = 0;
  private emitted = 0;
  private dtlnComputeMs = 0;
  private referenceFrames: AudioSpan[][] = [];
  private spans: AudioSpan[] = [];
  referenceEndMs = -Infinity;
  private frames: OutputFrame[] = [];
  private byId = new Map<string, OutputFrame>();
  private targets: Target[] = [];
  private input = new Float32Array(ECHO_BLOCK);
  private render = new Float32Array(ECHO_BLOCK);
  private used = 0;
  private inputCount = 0;
  private processed = 0;
  private fadeOutAt = Infinity;
  private lastEndMs: number | null = null;
  private lastCoveredEndMs: number | null = null;
  private missingStretchSamples = 0;
  constructor(module: EchoModule, leadMs: number, options: EchoProcessorOptions = {}) {
    this.module = module;
    this.leadMs = leadMs;
    this.aecDelaySamples = processingDelay(module);
    this.dtln = options.dtln ?? null;
    this.dtln?.reset();
    this.dtlnDelay = this.dtln ? this.dtln.latencySamples : 0;
    this.delaySamples = this.dtln ? Math.max(this.aecDelaySamples, this.dtlnDelay) : this.aecDelaySamples;
    this.gate = new FarEndGate(options.gate);
    const ringSize = this.dtln ? nextPow2(Math.max(2048, this.delaySamples + DTLN_PRE_ROLL + 512)) : 0;
    this.ringMask = ringSize ? ringSize - 1 : 0;
    this.rawInBuf = new Float32Array(ringSize);
    this.rawRefBuf = new Float32Array(ringSize);
    this.aecBuf = new Float32Array(ringSize);
    this.dtlnBuf = new Float32Array(ringSize);
    this.gateBuf = new Uint8Array(ringSize);
  }
  get dtlnEnabled(): boolean { return this.dtln !== null; }
  takeDtlnComputeMs(): number {
    const ms = this.dtlnComputeMs;
    this.dtlnComputeMs = 0;
    return ms;
  }
  private resetFullState() {
    this.dtln?.reset();
    this.gate.reset();
    this.lastEndMs = null;
    this.lastCoveredEndMs = null;
    this.missingStretchSamples = 0;
  }
  willRestartReference(audio: TimedAudio): boolean {
    let endMs = this.referenceEndMs;
    for (const span of audioSpans(audio, this.leadMs)) {
      if (span.wallMs < endMs - 50) return true;
      endMs = span.wallMs + span.pcm.length / 16;
    }
    return false;
  }
  reference(audio: TimedAudio) {
    let frame: AudioSpan[] = [];
    let restarted = false;
    for (const span of audioSpans(audio, this.leadMs)) {
      if (span.wallMs < this.referenceEndMs - 50) {
        this.referenceFrames = []; frame = [];
        restarted = true;
      }
      frame.push(span); this.referenceEndMs = span.wallMs + span.pcm.length / 16;
    }
    if (restarted) {
      this.flush(true);
      this.resetFullState();
    }
    this.referenceFrames.push(frame);
    if (this.referenceFrames.length > 10) this.referenceFrames.shift();
    this.spans = this.referenceFrames.flat().sort((a, b) => a.wallMs - b.wallMs);
  }
  resetReference() {
    this.flush(true);
    this.resetFullState();
    this.referenceFrames = []; this.spans = []; this.referenceEndMs = -Infinity;
  }
  open(id: string, raw: Float32Array) {
    if (this.byId.has(id) || this.frames.length >= 32) throw new Error('AEC frame queue invalid or full.');
    const frame = { id, raw, pcm: raw.slice(), written: 0, appended: 0, missingSamples: 0, dtlnSamples: 0, dtlnActiveSamples: 0 };
    this.frames.push(frame); this.byId.set(id, frame);
  }
  append(id: string, offset: number, pcm: Float32Array, wallMs: number | null, allowReference = true) {
    const frame = this.byId.get(id);
    if (!frame || offset !== frame.appended || offset + pcm.length > frame.raw.length) throw new Error('AEC input sample order changed.');
    if (wallMs !== null && this.lastEndMs !== null) {
      const gapMs = Math.abs(wallMs - this.lastEndMs);
      if (gapMs > 50) {
        this.flush(true);
        if (gapMs > ECHO_FULL_RESET_GAP_MS) this.resetFullState();
      }
    }
    for (let pos = 0; pos < pcm.length;) {
      const count = Math.min(ECHO_BLOCK - this.used, pcm.length - pos);
      const chunkWallMs = wallMs === null ? null : wallMs + pos / 16;
      const reference = allowReference && chunkWallMs !== null ? referenceBlock(this.spans, chunkWallMs, count) : null;
      if (!reference || reference.missing) {
        this.flush(true); // Drain the delayed clean prefix BEFORE switching to same-position raw samples.
        const prevMissing = this.missingStretchSamples;
        this.missingStretchSamples += count;
        if (prevMissing <= ECHO_FULL_RESET_GAP_SAMPLES && this.missingStretchSamples > ECHO_FULL_RESET_GAP_SAMPLES) {
          this.resetFullState();
          this.missingStretchSamples = prevMissing + count;
        }
        frame.written += count; frame.missingSamples += count;
      } else {
        if (this.lastCoveredEndMs !== null && Math.abs(chunkWallMs! - this.lastCoveredEndMs) > ECHO_FULL_RESET_GAP_MS) {
          this.flush(true);
          this.resetFullState();
        }
        this.missingStretchSamples = 0;
        this.aec ??= new this.module.AEC3(48_000, 1, 1);
        this.targets.push({ frame, offset: offset + pos, start: this.inputCount, count });
        this.input.set(pcm.subarray(pos, pos + count), this.used); this.render.set(reference.pcm.subarray(0, count), this.used);
        this.used += count; this.inputCount += count;
        this.lastCoveredEndMs = chunkWallMs! + count / 16;
        if (this.used === ECHO_BLOCK) this.block();
      }
      pos += count;
    }
    frame.appended += pcm.length;
    this.lastEndMs = wallMs === null ? null : wallMs + pcm.length / 16;
  }
  /** Convenience for offline regressions; production worker appends as reference becomes available. */
  push(id: string, audio: TimedAudio) {
    this.open(id, audio.pcm);
    const spans = audioSpans(audio);
    let offset = 0;
    for (const span of spans) { this.append(id, offset, span.pcm, span.wallMs); offset += span.pcm.length; }
    if (!spans.length) this.append(id, 0, audio.pcm, null, false);
  }
  private block() {
    if (!this.aec) return;
    const cleaned = new Float32Array(ECHO_BLOCK);
    this.aec.analyze([this.render], { sampleRateIn: ECHO_RATE });
    this.aec.process([cleaned], [this.input], { sampleRateIn: ECHO_RATE, sampleRateOut: ECHO_RATE });
    if (!cleaned.every(Number.isFinite)) throw new Error('AEC produced nonfinite PCM.');

    if (!this.dtln) {
      const start = this.processed - this.aecDelaySamples, end = start + ECHO_BLOCK;
      while (this.targets.length && this.targets[0].start < end) {
        const target = this.targets[0], first = target.start, last = Math.min(first + target.count, end);
        if (first < Math.max(0, start)) throw new Error('AEC output skipped an input sample.');
        for (let i = first; i < last; i++) {
          const gain = Math.max(0, Math.min(1, (i + 1) / ECHO_FADE, (this.fadeOutAt + ECHO_FADE - i - 1) / ECHO_FADE));
          const at = target.offset + i - first, raw = target.frame.raw[at];
          target.frame.pcm[at] = raw + gain * (cleaned[i - start] - raw);
        }
        const count = last - first;
        target.frame.written += count; target.offset += count; target.start += count; target.count -= count;
        if (!target.count) this.targets.shift();
      }
      this.processed += ECHO_BLOCK; this.used = 0; this.input.fill(0); this.render.fill(0);
      return;
    }

    const mask = this.ringMask;
    for (let j = 0; j < ECHO_BLOCK; j++) {
      const idx = (this.processed + j) & mask;
      this.rawInBuf[idx] = this.input[j];
      this.rawRefBuf[idx] = this.render[j];
    }

    const aecStart = this.processed - this.aecDelaySamples;
    for (let j = 0; j < ECHO_BLOCK; j++) {
      const s = aecStart + j;
      if (s >= 0) this.aecBuf[s & mask] = cleaned[j];
    }
    this.aecReady = Math.max(0, aecStart + ECHO_BLOCK);

    const gateRef = this.used > 0 && this.used < ECHO_BLOCK ? this.render.subarray(0, this.used) : this.render;
    const active = this.processed < this.inputCount ? this.gate.detectBlock(gateRef) : false;
    const gateVal = active ? 1 : 0;
    for (let j = 0; j < ECHO_BLOCK; j++) this.gateBuf[(this.processed + j) & mask] = gateVal;
    if (active) {
      this.dtlnNeedUntil = Math.max(this.dtlnNeedUntil, this.processed + ECHO_BLOCK + this.gate.fadeSamples);
    }

    if (!this.dtlnRunning && active) {
      const wakeStart = Math.max(0, this.processed - DTLN_PRE_ROLL);
      const feedLen = this.processed + ECHO_BLOCK - wakeStart;
      const wakeIn = new Float32Array(feedLen);
      const wakeRef = new Float32Array(feedLen);
      for (let j = 0; j < feedLen; j++) {
        const idx = (wakeStart + j) & mask;
        wakeIn[j] = this.rawInBuf[idx];
        wakeRef[j] = this.rawRefBuf[idx];
      }
      if (this.dtln.clearBuffers) this.dtln.clearBuffers();
      else this.dtln.reset();
      this.dtlnOrigin = wakeStart;
      this.dtlnProduced = 0;
      this.dtlnRunning = true;
      const dtlnStart = performance.now();
      const dtlnOut = this.dtln.process(wakeIn, wakeRef);
      this.dtlnComputeMs += performance.now() - dtlnStart;
      if (!dtlnOut.every(Number.isFinite)) throw new Error('DTLN produced nonfinite PCM.');
      for (let j = 0; j < dtlnOut.length; j++) {
        const s = this.dtlnOrigin + j - this.dtlnDelay;
        if (s >= 0) this.dtlnBuf[s & mask] = dtlnOut[j];
      }
      this.dtlnProduced += dtlnOut.length;
      this.dtlnReady = Math.max(this.emitted, this.dtlnOrigin + this.dtlnProduced - this.dtlnDelay);
    } else if (this.dtlnRunning) {
      const dtlnStart = performance.now();
      const dtlnOut = this.dtln.process(this.input, this.render);
      this.dtlnComputeMs += performance.now() - dtlnStart;
      if (!dtlnOut.every(Number.isFinite)) throw new Error('DTLN produced nonfinite PCM.');
      for (let j = 0; j < dtlnOut.length; j++) {
        const s = this.dtlnOrigin + this.dtlnProduced + j - this.dtlnDelay;
        if (s >= 0) this.dtlnBuf[s & mask] = dtlnOut[j];
      }
      this.dtlnProduced += dtlnOut.length;
      this.dtlnReady = Math.max(0, this.dtlnOrigin + this.dtlnProduced - this.dtlnDelay);
    } else {
      this.dtlnReady = Math.max(0, this.processed + ECHO_BLOCK - this.dtlnDelay);
    }

    const ready = Math.min(this.aecReady, this.dtlnReady, this.processed + ECHO_BLOCK);
    while (this.targets.length && this.targets[0].start < ready) {
      const target = this.targets[0], first = target.start, last = Math.min(first + target.count, ready);
      if (first < this.emitted) throw new Error('AEC output skipped an input sample.');
      for (let i = first; i < last; i++) {
        const isActive = this.gateBuf[i & mask] === 1;
        target.frame.dtlnSamples++;
        if (isActive) target.frame.dtlnActiveSamples++;
        const mixed = this.gate.mixSample(this.aecBuf[i & mask], this.dtlnBuf[i & mask], isActive);
        const gain = Math.max(0, Math.min(1, (i + 1) / ECHO_FADE, (this.fadeOutAt + ECHO_FADE - i - 1) / ECHO_FADE));
        const at = target.offset + i - first, raw = target.frame.raw[at];
        target.frame.pcm[at] = raw + gain * (mixed - raw);
      }
      const count = last - first;
      target.frame.written += count; target.offset += count; target.start += count; target.count -= count;
      if (!target.count) this.targets.shift();
    }
    if (ready > this.emitted) this.emitted = ready;
    if (this.dtlnRunning && !active && this.emitted >= this.dtlnNeedUntil && this.gate.currentGain === 0 && this.processed + ECHO_BLOCK >= this.dtlnNeedUntil) {
      this.dtlnRunning = false;
      if (this.dtln.clearBuffers) this.dtln.clearBuffers();
      else this.dtln.reset();
    }
    this.processed += ECHO_BLOCK; this.used = 0; this.input.fill(0); this.render.fill(0);
  }
  flush(fadeToRaw = false) {
    if (!this.aec) return;
    if (fadeToRaw) this.fadeOutAt = this.inputCount - ECHO_FADE;
    if (this.used) this.block(); // The unused suffix was zeroed after the previous block.
    while (this.dtln ? this.emitted < this.inputCount : this.processed < this.inputCount + this.delaySamples) this.block();
    if (this.targets.length) throw new Error('AEC did not flush its input tail.');
    this.aec.free(); this.aec = null;
    if (this.dtln) {
      if (this.dtln.clearBuffers) this.dtln.clearBuffers();
      else this.dtln.reset();
    }
    this.gate.resetTransition();
    this.used = 0; this.inputCount = 0; this.processed = 0; this.fadeOutAt = Infinity;
    this.emitted = 0; this.aecReady = 0; this.dtlnRunning = false; this.dtlnOrigin = 0; this.dtlnProduced = 0; this.dtlnReady = 0; this.dtlnNeedUntil = 0;
  }
  hasReady(): boolean {
    return this.frames.length > 0 && this.frames[0].written === this.frames[0].raw.length && this.frames[0].appended === this.frames[0].raw.length;
  }
  takeReady(): EchoOutput[] {
    const result: EchoOutput[] = [];
    while (this.frames.length && this.frames[0].written === this.frames[0].raw.length && this.frames[0].appended === this.frames[0].raw.length) {
      const frame = this.frames.shift()!; this.byId.delete(frame.id);
      result.push({ id: frame.id, pcm: frame.pcm, missingSamples: frame.missingSamples, dtlnSamples: frame.dtlnSamples, dtlnActiveSamples: frame.dtlnActiveSamples });
    }
    return result;
  }
  buffered() { return { frames: this.frames.length, targets: this.targets.length, partialSamples: this.used, referenceFrames: this.referenceFrames.length }; }
  close() { this.flush(); return this.takeReady(); }
}
