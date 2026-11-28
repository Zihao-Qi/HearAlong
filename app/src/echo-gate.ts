// Causal far-end activity gate and raised-cosine crossfade between AEC3 and DTLN-aec.
// Driven strictly by past 10 ms frames of the call reference (never looks ahead).

export const GATE_SAMPLE_RATE = 16_000;
export const GATE_FRAME_MS = 10;
export const GATE_FADE_MS = 20;
export const GATE_HANGOVER_MS = 300;
export const GATE_THRESHOLD_DB = -30;
export const GATE_NOISE_FLOOR_RMS = 1e-4; // -80 dBFS
export const GATE_MIN_LEVEL_FRAMES = 10; // 100 ms of speech before relative threshold engages

export type FarEndGateOptions = {
  sampleRate?: number;
  frameMs?: number;
  hangoverMs?: number;
  thresholdDb?: number;
  noiseFloorRms?: number;
  minLevelFrames?: number;
  fadeMs?: number;
};

export class FarEndGate {
  readonly hangFrames: number;
  readonly thresholdFactor: number;
  readonly noiseFloorRms: number;
  readonly minLevelFrames: number;
  readonly fadeSamples: number;
  private readonly fadeStep: number;

  private activeSumSq = 0;
  private activeCount = 0;
  private hangRemaining = 0;
  private gain = 0; // 0 = AEC3, 1 = DTLN-aec

  constructor(options: FarEndGateOptions = {}) {
    const sampleRate = options.sampleRate ?? GATE_SAMPLE_RATE;
    const frameMs = options.frameMs ?? GATE_FRAME_MS;
    const hangoverMs = options.hangoverMs ?? GATE_HANGOVER_MS;
    const thresholdDb = options.thresholdDb ?? GATE_THRESHOLD_DB;
    const fadeMs = options.fadeMs ?? GATE_FADE_MS;
    if (!Number.isFinite(hangoverMs) || hangoverMs < 0) throw new Error(`Invalid gate hangoverMs: ${hangoverMs}`);
    if (!Number.isFinite(fadeMs) || fadeMs < 0) throw new Error(`Invalid gate fadeMs: ${fadeMs}`);
    this.hangFrames = Math.round(hangoverMs / frameMs);
    this.thresholdFactor = 10 ** (thresholdDb / 20);
    this.noiseFloorRms = options.noiseFloorRms ?? GATE_NOISE_FLOOR_RMS;
    this.minLevelFrames = options.minLevelFrames ?? GATE_MIN_LEVEL_FRAMES;
    this.fadeSamples = Math.max(1, Math.round(sampleRate * fadeMs / 1000));
    this.fadeStep = 1 / this.fadeSamples;
  }

  /**
   * Evaluate one 10 ms block of the call reference strictly causally.
   * The threshold uses only frames observed before this block.
   */
  detectBlock(reference: Float32Array): boolean {
    let sumSq = 0;
    for (let i = 0; i < reference.length; i++) sumSq += reference[i] * reference[i];
    const power = sumSq / Math.max(1, reference.length);
    const rms = Math.sqrt(power);

    const speechRms = this.activeCount >= this.minLevelFrames ? Math.sqrt(this.activeSumSq / this.activeCount) : 0;
    const threshold = Math.max(this.noiseFloorRms, speechRms * this.thresholdFactor);

    if (rms > threshold) {
      this.hangRemaining = this.hangFrames;
      // Exclude quiet tail frames once established so pauses do not dilute active-speech RMS.
      if (this.activeCount < this.minLevelFrames || rms > speechRms * 0.1) {
        this.activeSumSq += power;
        this.activeCount++;
      }
      return true;
    }
    if (this.hangRemaining > 0) {
      this.hangRemaining--;
      return true;
    }
    return false;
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
  get speechRms(): number { return this.activeCount > 0 ? Math.sqrt(this.activeSumSq / this.activeCount) : 0; }

  reset(): void {
    this.activeSumSq = 0;
    this.activeCount = 0;
    this.hangRemaining = 0;
    this.gain = 0;
  }
}
