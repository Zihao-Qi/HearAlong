// Causal far-end activity gate and raised-cosine crossfade between AEC3 and DTLN-aec.
// Driven strictly by past 10 ms frames of the call reference (never looks ahead).

export const GATE_SAMPLE_RATE = 16_000;
export const GATE_FRAME_MS = 10;
export const GATE_FADE_MS = 20;
export const GATE_HANGOVER_MS = 300;
export const GATE_THRESHOLD_DB = -30;
export const GATE_NOISE_FLOOR_RMS = 1e-3; // -60 dBFS absolute minimum threshold (rejects steady -66 dBFS hiss)
export const GATE_NOISE_MARGIN_DB = 10;
export const GATE_NOISE_CAP_DB = -20; // cap tracked noise floor at speechLevel - 20 dB
export const GATE_SPEECH_ATTACK_MS = 50;
export const GATE_SPEECH_RELEASE_MS = 1000; // ~8.7 dB/s release (recovers -3 dBFS chime -> -45 dBFS speech in ~1.4 s)
export const GATE_NOISE_WINDOW_MS = 6000; // 6 s minimum-statistics window
export const GATE_NOISE_DOWN_MS = 50;
export const GATE_NOISE_RISE_DB_PER_SEC = 8;

export type FarEndGateOptions = {
  sampleRate?: number;
  frameMs?: number;
  hangoverMs?: number;
  thresholdDb?: number;
  noiseFloorRms?: number;
  noiseMarginDb?: number;
  noiseCapDb?: number;
  speechAttackMs?: number;
  speechReleaseMs?: number;
  noiseWindowMs?: number;
  noiseDownMs?: number;
  noiseRiseDbPerSec?: number;
  fadeMs?: number;
};

export class FarEndGate {
  readonly hangFrames: number;
  readonly thresholdFactor: number;
  readonly noiseFloorRms: number;
  readonly noiseMarginFactor: number;
  readonly noiseCapFactor: number;
  readonly fadeSamples: number;
  private readonly fadeStep: number;
  private readonly speechAttackAlpha: number;
  private readonly speechReleaseDecay: number;
  private readonly minWindowFrames: number;
  private readonly noiseDownAlpha: number;
  private readonly noiseUpFactor: number;
  private readonly minNoiseState: number;

  private speechLevel = 0;
  private noiseLevel: number;
  private readonly windowRms: Float32Array;
  private windowPos = 0;
  private windowCount = 0;
  private hangRemaining = 0;
  private gain = 0; // 0 = AEC3, 1 = DTLN-aec

  constructor(options: FarEndGateOptions = {}) {
    const sampleRate = options.sampleRate ?? GATE_SAMPLE_RATE;
    const frameMs = options.frameMs ?? GATE_FRAME_MS;
    const hangoverMs = options.hangoverMs ?? GATE_HANGOVER_MS;
    const thresholdDb = options.thresholdDb ?? GATE_THRESHOLD_DB;
    const noiseMarginDb = options.noiseMarginDb ?? GATE_NOISE_MARGIN_DB;
    const noiseCapDb = options.noiseCapDb ?? GATE_NOISE_CAP_DB;
    const speechAttackMs = options.speechAttackMs ?? GATE_SPEECH_ATTACK_MS;
    const speechReleaseMs = options.speechReleaseMs ?? GATE_SPEECH_RELEASE_MS;
    const noiseWindowMs = options.noiseWindowMs ?? GATE_NOISE_WINDOW_MS;
    const noiseDownMs = options.noiseDownMs ?? GATE_NOISE_DOWN_MS;
    const noiseRiseDbPerSec = options.noiseRiseDbPerSec ?? GATE_NOISE_RISE_DB_PER_SEC;
    const fadeMs = options.fadeMs ?? GATE_FADE_MS;
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new Error(`Invalid gate sampleRate: ${sampleRate}`);
    if (!Number.isFinite(frameMs) || frameMs <= 0) throw new Error(`Invalid gate frameMs: ${frameMs}`);
    if (!Number.isFinite(hangoverMs) || hangoverMs < 0) throw new Error(`Invalid gate hangoverMs: ${hangoverMs}`);
    if (!Number.isFinite(fadeMs) || fadeMs < 0) throw new Error(`Invalid gate fadeMs: ${fadeMs}`);
    if (!Number.isFinite(noiseCapDb) || noiseCapDb > 0) throw new Error(`Invalid gate noiseCapDb: ${noiseCapDb}`);
    if (!Number.isFinite(speechAttackMs) || speechAttackMs <= 0) throw new Error(`Invalid gate speechAttackMs: ${speechAttackMs}`);
    if (!Number.isFinite(speechReleaseMs) || speechReleaseMs <= 0) throw new Error(`Invalid gate speechReleaseMs: ${speechReleaseMs}`);
    if (!Number.isFinite(noiseWindowMs) || noiseWindowMs <= 0) throw new Error(`Invalid gate noiseWindowMs: ${noiseWindowMs}`);
    if (!Number.isFinite(noiseDownMs) || noiseDownMs <= 0) throw new Error(`Invalid gate noiseDownMs: ${noiseDownMs}`);
    if (!Number.isFinite(noiseRiseDbPerSec) || noiseRiseDbPerSec < 0) throw new Error(`Invalid gate noiseRiseDbPerSec: ${noiseRiseDbPerSec}`);

    this.hangFrames = Math.round(hangoverMs / frameMs);
    this.thresholdFactor = 10 ** (thresholdDb / 20);
    this.noiseFloorRms = options.noiseFloorRms ?? GATE_NOISE_FLOOR_RMS;
    this.noiseMarginFactor = 10 ** (noiseMarginDb / 20);
    this.noiseCapFactor = 10 ** (noiseCapDb / 20);
    this.fadeSamples = Math.max(1, Math.round(sampleRate * fadeMs / 1000));
    this.fadeStep = 1 / this.fadeSamples;

    this.speechAttackAlpha = 1 - Math.exp(-frameMs / speechAttackMs);
    this.speechReleaseDecay = Math.exp(-frameMs / speechReleaseMs);
    this.minWindowFrames = Math.max(1, Math.round(noiseWindowMs / frameMs));
    this.noiseDownAlpha = 1 - Math.exp(-frameMs / noiseDownMs);
    this.noiseUpFactor = 10 ** ((noiseRiseDbPerSec * (frameMs / 1000)) / 20);
    this.minNoiseState = this.noiseFloorRms / this.noiseMarginFactor;

    this.noiseLevel = this.minNoiseState;
    this.windowRms = new Float32Array(this.minWindowFrames);
  }

  /**
   * Evaluate one 10 ms block of the call reference strictly causally.
   * The threshold uses only frames observed before this block.
   */
  detectBlock(reference: Float32Array): boolean {
    let sumSq = 0;
    for (let i = 0; i < reference.length; i++) {
      const sample = reference[i];
      sumSq += sample * sample;
    }
    const rawRms = Math.sqrt(sumSq / Math.max(1, reference.length));
    const rms = Number.isFinite(rawRms) ? rawRms : 0;

    const speechThreshold = this.speechLevel * this.thresholdFactor;
    const noiseThreshold = this.noiseLevel * this.noiseMarginFactor;
    const threshold = Math.max(this.noiseFloorRms, speechThreshold, noiseThreshold);
    const aboveThreshold = rms > threshold;

    let active: boolean;
    if (aboveThreshold) {
      this.hangRemaining = this.hangFrames;
      active = true;
    } else if (this.hangRemaining > 0) {
      this.hangRemaining--;
      active = true;
    } else {
      active = false;
    }

    // Cap tracker input at 0 dBFS (1.0 RMS) so clipped/overshooting bursts keep bounded recovery time.
    const trackedRms = Math.min(rms, 1);

    this.windowRms[this.windowPos] = trackedRms;
    this.windowPos = (this.windowPos + 1) % this.minWindowFrames;
    if (this.windowCount < this.minWindowFrames) this.windowCount++;

    if (aboveThreshold && trackedRms > this.speechLevel) {
      this.speechLevel += (trackedRms - this.speechLevel) * this.speechAttackAlpha;
    } else if (trackedRms < this.speechLevel) {
      this.speechLevel = this.speechLevel * this.speechReleaseDecay + trackedRms * (1 - this.speechReleaseDecay);
    }

    const noiseCap = this.speechLevel > 0
      ? Math.max(this.minNoiseState, this.speechLevel * this.noiseCapFactor)
      : Infinity;

    // Minimum-statistics noise floor tracker:
    // - Tracks down quickly when quieter audio arrives.
    // - Never rises while the gate is active or in hangover (prevents creep into steady music/dense speech).
    // - Enforces the speechLevel - 20 dB cap in both directions so noiseThreshold never overtakes or latches above speech.
    if (trackedRms < this.noiseLevel) {
      this.noiseLevel = Math.max(
        this.minNoiseState,
        this.noiseLevel + (trackedRms - this.noiseLevel) * this.noiseDownAlpha,
      );
    } else if (!active && this.windowCount === this.minWindowFrames) {
      let windowMin = this.windowRms[0];
      for (let i = 1; i < this.minWindowFrames; i++) {
        if (this.windowRms[i] < windowMin) windowMin = this.windowRms[i];
      }
      const targetNoise = Math.min(windowMin, noiseCap);
      if (targetNoise > this.noiseLevel) {
        this.noiseLevel = Math.min(targetNoise, this.noiseLevel * this.noiseUpFactor);
      }
    }
    if (this.noiseLevel > noiseCap) {
      this.noiseLevel = noiseCap;
    }

    return active;
  }

  /** Crossfade one aligned sample between AEC3 (`targetActive=false`) and DTLN-aec (`targetActive=true`). */
  mixSample(aecSample: number, dtlnSample: number, targetActive: boolean): number {
    const target = targetActive ? 1 : 0;
    if (this.gain < target) this.gain = Math.min(1, this.gain + this.fadeStep);
    else if (this.gain > target) this.gain = Math.max(0, this.gain - this.fadeStep);
    if (this.gain === 0) return aecSample;
    if (this.gain === 1) return dtlnSample;
    const weight = 0.5 - 0.5 * Math.cos(Math.PI * this.gain);
    return (1 - weight) * aecSample + weight * dtlnSample;
  }

  get currentGain(): number { return this.gain; }
  get speechRms(): number { return this.speechLevel; }
  get noiseRms(): number { return this.noiseLevel; }

  /** Reset hangover and crossfade gain across a mid-call flush without losing tracked levels. */
  resetTransition(): void {
    this.hangRemaining = 0;
    this.gain = 0;
  }

  reset(): void {
    this.speechLevel = 0;
    this.noiseLevel = this.minNoiseState;
    this.windowRms.fill(0);
    this.windowPos = 0;
    this.windowCount = 0;
    this.hangRemaining = 0;
    this.gain = 0;
  }
}
