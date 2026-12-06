// Streaming DTLN-aec 512 inference in TypeScript + inline WebAssembly SIMD128 matvec kernel.
// Zero runtime dependencies; runs inside the owned echo worker thread.
import { createHash } from 'node:crypto';
import { lstat, readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const DTLN_BLOCK_LEN = 512;
export const DTLN_BLOCK_SHIFT = 128;
export const DTLN_LATENCY_SAMPLES = DTLN_BLOCK_LEN - DTLN_BLOCK_SHIFT; // 384 samples (24.0 ms at 16 kHz)
export const DTLN_SAMPLE_RATE = 16_000;
export const DTLN_WEIGHTS_FILENAME = 'dtln_aec_512_fp16.bin';
export const DTLN_WEIGHTS_BYTES = 20_768_980;
export const DTLN_WEIGHTS_SHA256 = '5cacba821f291f2996d86aabe361130027dfa74eef91ae7e475aa3f166b6158b';
export const DTLN_WEIGHTS_URL =
  `https://github.com/Zihao-Qi/HearAlong/releases/download/dtln-aec-weights-v1/${DTLN_WEIGHTS_FILENAME}`;

const FFT_BINS = DTLN_BLOCK_LEN / 2 + 1; // 257
const UNITS = 512;

export type DtlnKernel = {
  readonly latencySamples: number;
  process(mic: Float32Array, ref: Float32Array): Float32Array;
  reset(): void;
  /** Clear streaming/STFT overlap-add buffers without wiping learned LSTM echo-path state. */
  clearBuffers?(): void;
};

export function defaultDtlnWeightsPath(): string {
  return fileURLToPath(new URL(`../vendor/dtln-aec/${DTLN_WEIGHTS_FILENAME}`, import.meta.url));
}

export type VerifyDtlnWeightsOptions = {
  /** Reject symbolic links via lstat() (used by packaging to prevent shipping dangling symlinks). */
  rejectSymlink?: boolean;
};

export async function verifyDtlnWeightsFile(
  weightsPath = defaultDtlnWeightsPath(),
  expectedBytes = DTLN_WEIGHTS_BYTES,
  expectedSha256 = DTLN_WEIGHTS_SHA256,
  options: VerifyDtlnWeightsOptions = {},
): Promise<{ path: string; bytes: number; sha256: string }> {
  let info;
  try {
    info = options.rejectSymlink ? await lstat(weightsPath) : await stat(weightsPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `Missing DTLN weights file at ${weightsPath}. Run "npm run fetch:dtln" in app/ to download it.`,
        { cause: error },
      );
    }
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw new Error(`DTLN weights path must be a regular file, not a symlink: ${weightsPath}.`);
  }
  if (!info.isFile()) {
    throw new Error(`DTLN weights path is not a regular file: ${weightsPath}.`);
  }
  if (info.size !== expectedBytes) {
    throw new Error(
      `DTLN weights size mismatch at ${weightsPath}: got ${info.size} bytes, expected ${expectedBytes} bytes. Run "npm run fetch:dtln" in app/ to re-download it.`,
    );
  }
  const actual = createHash('sha256').update(await readFile(weightsPath)).digest('hex');
  if (actual !== expectedSha256) {
    throw new Error(
      `DTLN weights SHA-256 mismatch at ${weightsPath}: got ${actual}, expected ${expectedSha256}. Run "npm run fetch:dtln" in app/ to re-download it.`,
    );
  }
  return { path: weightsPath, bytes: info.size, sha256: actual };
}

type TensorMeta = {
  name: string;
  shape: number[];
  dtype: 'f32' | 'f16';
  offset: number;
  bytes: number;
};

type BundleHeader = {
  version: number;
  mode: string;
  tensors: TensorMeta[];
};

const REQUIRED_SHAPES: Record<string, readonly number[]> = {
  s1_ln_in_gamma: [FFT_BINS],
  s1_ln_in_beta: [FFT_BINS],
  s1_ln_lpb_gamma: [FFT_BINS],
  s1_ln_lpb_beta: [FFT_BINS],
  s1_lstm1_b: [UNITS * 4],
  s1_lstm2_b: [UNITS * 4],
  s1_dense_b: [FFT_BINS],
  s1_lstm1_wx: [UNITS * 4, FFT_BINS * 2],
  s1_lstm1_wh: [UNITS * 4, UNITS],
  s1_lstm2_wx: [UNITS * 4, UNITS],
  s1_lstm2_wh: [UNITS * 4, UNITS],
  s1_dense_w: [FFT_BINS, UNITS],
  s2_ln_est_gamma: [UNITS],
  s2_ln_est_beta: [UNITS],
  s2_ln_lpb_gamma: [UNITS],
  s2_ln_lpb_beta: [UNITS],
  s2_lstm1_b: [UNITS * 4],
  s2_lstm2_b: [UNITS * 4],
  s2_dense_b: [UNITS],
  s2_enc_w: [UNITS, DTLN_BLOCK_LEN],
  s2_lstm1_wx: [UNITS * 4, UNITS * 2],
  s2_lstm1_wh: [UNITS * 4, UNITS],
  s2_lstm2_wx: [UNITS * 4, UNITS],
  s2_lstm2_wh: [UNITS * 4, UNITS],
  s2_dense_w: [UNITS, UNITS],
  s2_dec_w: [DTLN_BLOCK_LEN, UNITS],
};

// --- IEEE-754 float16 -> float32 lookup table (256 KiB, built once) ---
let f16Lut: Float32Array | null = null;
function getF16Lut(): Float32Array {
  if (f16Lut) return f16Lut;
  const lut = new Float32Array(65_536);
  for (let h = 0; h < 65_536; h++) {
    const s = h >>> 15 ? -1 : 1;
    const e = (h >>> 10) & 0x1f;
    const m = h & 0x3ff;
    if (e === 0) lut[h] = m === 0 ? (s < 0 ? -0 : 0) : s * 2 ** -14 * (m / 1024);
    else if (e === 31) lut[h] = m === 0 ? s * Infinity : NaN;
    else lut[h] = s * 2 ** (e - 15) * (1 + m / 1024);
  }
  f16Lut = lut;
  return lut;
}

// --- Radix-2 FFT (N = 512) matching np.fft.rfft / np.fft.irfft ---
class Radix2Fft512 {
  private readonly bitRev = new Uint16Array(DTLN_BLOCK_LEN);
  private readonly cos = new Float64Array(DTLN_BLOCK_LEN / 2);
  private readonly sin = new Float64Array(DTLN_BLOCK_LEN / 2);
  private readonly re = new Float64Array(DTLN_BLOCK_LEN);
  private readonly im = new Float64Array(DTLN_BLOCK_LEN);

  constructor() {
    const bits = 9; // log2(512)
    for (let i = 0; i < DTLN_BLOCK_LEN; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>>= 1;
      }
      this.bitRev[i] = r;
    }
    for (let k = 0; k < DTLN_BLOCK_LEN / 2; k++) {
      const angle = (-2 * Math.PI * k) / DTLN_BLOCK_LEN;
      this.cos[k] = Math.cos(angle);
      this.sin[k] = Math.sin(angle);
    }
  }

  private transform(inverse: boolean): void {
    const re = this.re;
    const im = this.im;
    const cos = this.cos;
    const sin = this.sin;
    const sign = inverse ? -1 : 1;
    for (let size = 2; size <= DTLN_BLOCK_LEN; size <<= 1) {
      const half = size >>> 1;
      const step = DTLN_BLOCK_LEN / size;
      for (let i = 0; i < DTLN_BLOCK_LEN; i += size) {
        for (let j = 0, tw = 0; j < half; j++, tw += step) {
          const wr = cos[tw];
          const wi = sign * sin[tw];
          const u = i + j;
          const v = u + half;
          const vr = re[v];
          const vi = im[v];
          const tr = wr * vr - wi * vi;
          const ti = wr * vi + wi * vr;
          re[v] = re[u] - tr;
          im[v] = im[u] - ti;
          re[u] += tr;
          im[u] += ti;
        }
      }
    }
  }

  rfft(input: Float32Array, outRe: Float32Array, outIm: Float32Array, outMag: Float32Array): void {
    const rev = this.bitRev;
    const re = this.re;
    const im = this.im;
    for (let i = 0; i < DTLN_BLOCK_LEN; i++) {
      re[rev[i]] = input[i];
      im[rev[i]] = 0;
    }
    this.transform(false);
    for (let k = 0; k < FFT_BINS; k++) {
      const r = Math.fround(re[k]);
      const m = Math.fround(im[k]);
      outRe[k] = r;
      outIm[k] = m;
      outMag[k] = Math.fround(Math.hypot(r, m));
    }
  }

  rfftMag(input: Float32Array, outMag: Float32Array): void {
    const rev = this.bitRev;
    const re = this.re;
    const im = this.im;
    for (let i = 0; i < DTLN_BLOCK_LEN; i++) {
      re[rev[i]] = input[i];
      im[rev[i]] = 0;
    }
    this.transform(false);
    for (let k = 0; k < FFT_BINS; k++) {
      const r = re[k];
      const m = im[k];
      outMag[k] = Math.fround(Math.sqrt(r * r + m * m));
    }
  }

  irfftMasked(inRe: Float32Array, inIm: Float32Array, mask: Float32Array, out: Float32Array): void {
    const rev = this.bitRev;
    const re = this.re;
    const im = this.im;
    re[rev[0]] = inRe[0] * mask[0];
    im[rev[0]] = 0;
    re[rev[DTLN_BLOCK_LEN / 2]] = inRe[DTLN_BLOCK_LEN / 2] * mask[DTLN_BLOCK_LEN / 2];
    im[rev[DTLN_BLOCK_LEN / 2]] = 0;
    for (let k = 1; k < DTLN_BLOCK_LEN / 2; k++) {
      const mk = mask[k];
      const r = inRe[k] * mk;
      const m = inIm[k] * mk;
      re[rev[k]] = r;
      im[rev[k]] = m;
      re[rev[DTLN_BLOCK_LEN - k]] = r;
      im[rev[DTLN_BLOCK_LEN - k]] = -m;
    }
    this.transform(true);
    const invN = 1 / DTLN_BLOCK_LEN;
    for (let i = 0; i < DTLN_BLOCK_LEN; i++) {
      out[i] = Math.fround(re[i] * invN);
    }
  }
}

// --- Inline WebAssembly SIMD128 binary builder for matvec_f32 (~300 bytes) ---
function uleb(v: number): number[] {
  const out: number[] = [];
  let n = v >>> 0;
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n !== 0) b |= 0x80;
    out.push(b);
  } while (n !== 0);
  return out;
}

function sleb(v: number): number[] {
  const out: number[] = [];
  let n = v | 0;
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    const done = (n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0);
    out.push(done ? b : b | 0x80);
    if (done) break;
  }
  return out;
}

function section(id: number, body: number[]): number[] {
  return [id, ...uleb(body.length), ...body];
}

function strBytes(s: string): number[] {
  const arr = [...Buffer.from(s, 'utf8')];
  return [...uleb(arr.length), ...arr];
}

function simd(op: number, ...rest: number[]): number[] {
  return [0xfd, ...uleb(op), ...rest];
}

const OP = {
  loop: 0x03, if_: 0x04, else_: 0x05, end: 0x0b, br_if: 0x0d,
  local_get: 0x20, local_set: 0x21, local_tee: 0x22,
  f32_load: 0x2a, f32_store: 0x38,
  i32_const: 0x41, i32_lt_u: 0x49,
  i32_add: 0x6a, i32_mul: 0x6c,
  f32_add: 0x92,
  void_: 0x40, i32: 0x7f, f32: 0x7d, v128: 0x7b,
};

const SIMD = {
  v128_load: 0x00,
  v128_const: 0x0c,
  f32x4_extract_lane: 0x1f,
  f32x4_add: 0xe4,
  f32x4_mul: 0xe6,
};

const ZERO_V128 = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

/**
 * Build a minimal WebAssembly SIMD128 module exporting:
 *   matvec_f32(wPtr, xPtr, yPtr, strideRows, strideCols, addFlag)
 * Computes 4 rows at a time (sharing `x` loads across 4 rows).
 * Requires `strideRows` to be a positive multiple of 4 and `strideCols` a positive multiple of 8 (zero-padded in memory).
 */
export function buildMatvecF32WasmBytes(): Uint8Array<ArrayBuffer> {
  // Type 0: (i32, i32, i32, i32, i32, i32) -> ()
  const t0 = [0x60, 6, OP.i32, OP.i32, OP.i32, OP.i32, OP.i32, OP.i32, 0];

  // Params: 0:wPtr, 1:xPtr, 2:yPtr, 3:strideRows, 4:strideCols, 5:addFlag
  // Locals: 6:r(i32), 7:rowBytes(i32), 8:w0(i32), 9:w1(i32), 10:w2(i32), 11:w3(i32),
  //         12:xp(i32), 13:endXp(i32), 14:yp(i32), 15:rowStep(i32),
  //         16:sum(f32),
  //         17:a0(v128), 18:a1(v128), 19:a2(v128), 20:a3(v128), 21:xv0(v128), 22:xv1(v128)
  const storeRow = (accLocal: number, byteOff: number): number[] => [
    OP.local_get, accLocal, ...simd(SIMD.f32x4_extract_lane, 0),
    OP.local_get, accLocal, ...simd(SIMD.f32x4_extract_lane, 1), OP.f32_add,
    OP.local_get, accLocal, ...simd(SIMD.f32x4_extract_lane, 2),
    OP.local_get, accLocal, ...simd(SIMD.f32x4_extract_lane, 3), OP.f32_add,
    OP.f32_add, OP.local_set, 16,
    OP.local_get, 5,
    OP.if_, OP.void_,
      OP.local_get, 14,
      OP.local_get, 14, OP.f32_load, 2, ...uleb(byteOff),
      OP.local_get, 16, OP.f32_add,
      OP.f32_store, 2, ...uleb(byteOff),
    OP.else_,
      OP.local_get, 14, OP.local_get, 16, OP.f32_store, 2, ...uleb(byteOff),
    OP.end,
  ];

  const code: number[] = [
    3,
    10, OP.i32,
    1, OP.f32,
    6, OP.v128,
    // rowBytes = strideCols * 4; rowStep = rowBytes * 3
    OP.local_get, 4, OP.i32_const, 4, OP.i32_mul, OP.local_tee, 7,
    OP.i32_const, 3, OP.i32_mul, OP.local_set, 15,
    // endXp = xPtr + rowBytes
    OP.local_get, 1, OP.local_get, 7, OP.i32_add, OP.local_set, 13,
    // w0 = wPtr; yp = yPtr; r = 0
    OP.local_get, 0, OP.local_set, 8,
    OP.local_get, 2, OP.local_set, 14,
    OP.i32_const, 0, OP.local_set, 6,
    OP.loop, OP.void_,
      // w1 = w0 + rowBytes; w2 = w1 + rowBytes; w3 = w2 + rowBytes
      OP.local_get, 8, OP.local_get, 7, OP.i32_add, OP.local_tee, 9,
      OP.local_get, 7, OP.i32_add, OP.local_tee, 10,
      OP.local_get, 7, OP.i32_add, OP.local_set, 11,
      ...simd(SIMD.v128_const, ...ZERO_V128), OP.local_set, 17,
      ...simd(SIMD.v128_const, ...ZERO_V128), OP.local_set, 18,
      ...simd(SIMD.v128_const, ...ZERO_V128), OP.local_set, 19,
      ...simd(SIMD.v128_const, ...ZERO_V128), OP.local_set, 20,
      OP.local_get, 1, OP.local_set, 12,
      OP.loop, OP.void_,
        OP.local_get, 12, ...simd(SIMD.v128_load, 2, 0), OP.local_set, 21,
        OP.local_get, 12, ...simd(SIMD.v128_load, 2, 16), OP.local_set, 22,
        // Row 0
        OP.local_get, 17,
        OP.local_get, 8, ...simd(SIMD.v128_load, 2, 0), OP.local_get, 21, ...simd(SIMD.f32x4_mul), ...simd(SIMD.f32x4_add),
        OP.local_get, 8, ...simd(SIMD.v128_load, 2, 16), OP.local_get, 22, ...simd(SIMD.f32x4_mul), ...simd(SIMD.f32x4_add),
        OP.local_set, 17,
        // Row 1
        OP.local_get, 18,
        OP.local_get, 9, ...simd(SIMD.v128_load, 2, 0), OP.local_get, 21, ...simd(SIMD.f32x4_mul), ...simd(SIMD.f32x4_add),
        OP.local_get, 9, ...simd(SIMD.v128_load, 2, 16), OP.local_get, 22, ...simd(SIMD.f32x4_mul), ...simd(SIMD.f32x4_add),
        OP.local_set, 18,
        // Row 2
        OP.local_get, 19,
        OP.local_get, 10, ...simd(SIMD.v128_load, 2, 0), OP.local_get, 21, ...simd(SIMD.f32x4_mul), ...simd(SIMD.f32x4_add),
        OP.local_get, 10, ...simd(SIMD.v128_load, 2, 16), OP.local_get, 22, ...simd(SIMD.f32x4_mul), ...simd(SIMD.f32x4_add),
        OP.local_set, 19,
        // Row 3
        OP.local_get, 20,
        OP.local_get, 11, ...simd(SIMD.v128_load, 2, 0), OP.local_get, 21, ...simd(SIMD.f32x4_mul), ...simd(SIMD.f32x4_add),
        OP.local_get, 11, ...simd(SIMD.v128_load, 2, 16), OP.local_get, 22, ...simd(SIMD.f32x4_mul), ...simd(SIMD.f32x4_add),
        OP.local_set, 20,
        // Advance pointers by 32 bytes (8 f32)
        OP.local_get, 8, OP.i32_const, ...sleb(32), OP.i32_add, OP.local_set, 8,
        OP.local_get, 9, OP.i32_const, ...sleb(32), OP.i32_add, OP.local_set, 9,
        OP.local_get, 10, OP.i32_const, ...sleb(32), OP.i32_add, OP.local_set, 10,
        OP.local_get, 11, OP.i32_const, ...sleb(32), OP.i32_add, OP.local_set, 11,
        OP.local_get, 12, OP.i32_const, ...sleb(32), OP.i32_add, OP.local_tee, 12,
        OP.local_get, 13, OP.i32_lt_u, OP.br_if, 0,
      OP.end,
      ...storeRow(17, 0),
      ...storeRow(18, 4),
      ...storeRow(19, 8),
      ...storeRow(20, 12),
      OP.local_get, 8, OP.local_get, 15, OP.i32_add, OP.local_set, 8,
      OP.local_get, 14, OP.i32_const, 16, OP.i32_add, OP.local_set, 14,
      OP.local_get, 6, OP.i32_const, 4, OP.i32_add, OP.local_tee, 6,
      OP.local_get, 3, OP.i32_lt_u, OP.br_if, 0,
    OP.end,
    OP.end,
  ];

  const typeSec = section(1, [1, ...t0]);
  const importSec = section(2, [1, ...strBytes('env'), ...strBytes('memory'), 0x02, 0x00, ...uleb(1)]);
  const funcSec = section(3, [1, 0]);
  const exportSec = section(7, [1, ...strBytes('matvec_f32'), 0x00, 0]);
  const codeSec = section(10, [1, ...uleb(code.length), ...code]);

  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, // \0asm
    0x01, 0x00, 0x00, 0x00, // version 1
    ...typeSec,
    ...importSec,
    ...funcSec,
    ...exportSec,
    ...codeSec,
  ]);
}

type MatrixRef = {
  rows: number;
  strideRows: number;
  cols: number;
  strideCols: number;
  wPtr: number;
};

type WasmExports = {
  matvec_f32: (wPtr: number, xPtr: number, yPtr: number, rows: number, strideCols: number, addFlag: number) => void;
};

function alignUp(n: number, a: number): number {
  return (n + a - 1) & ~(a - 1);
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

function instantLayerNorm(
  x: Float32Array,
  n: number,
  gamma: Float32Array,
  beta: Float32Array,
  out: Float32Array,
  outOffset = 0,
): void {
  let sum = 0;
  for (let i = 0; i < n; i++) sum += x[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = x[i] - mean;
    sq += d * d;
  }
  const invStd = 1 / Math.sqrt(sq / n + 1e-7);
  for (let i = 0; i < n; i++) {
    out[outOffset + i] = Math.fround((x[i] - mean) * invStd * gamma[i] + beta[i]);
  }
}

let cachedWasmModule: WebAssembly.Module | null = null;
let cachedWasmBytesLen = 0;

function getWasmModule(): { mod: WebAssembly.Module; codeBytes: number } {
  if (!cachedWasmModule) {
    const bytes = buildMatvecF32WasmBytes();
    cachedWasmBytesLen = bytes.byteLength;
    cachedWasmModule = new WebAssembly.Module(bytes);
  }
  return { mod: cachedWasmModule, codeBytes: cachedWasmBytesLen };
}

export class DtlnAecEngine implements DtlnKernel {
  readonly latencySamples = DTLN_LATENCY_SAMPLES;
  readonly wasmCodeBytes: number;
  private readonly fft = new Radix2Fft512();
  private readonly vecs: Record<string, Float32Array> = {};
  private readonly mats: Record<string, MatrixRef> = {};

  private readonly wasm: WasmExports;
  private readonly memF32: Float32Array;
  private readonly xBufPtr: number;
  private readonly yBufPtr: number;

  // Streaming staging buffer for arbitrary block lengths
  private readonly pendingIn = new Float32Array(DTLN_BLOCK_SHIFT);
  private readonly pendingRef = new Float32Array(DTLN_BLOCK_SHIFT);
  private pendingLen = 0;

  // STFT and layer scratch buffers
  private readonly inBuf = new Float32Array(DTLN_BLOCK_LEN);
  private readonly lpbBuf = new Float32Array(DTLN_BLOCK_LEN);
  private readonly outBuf = new Float32Array(DTLN_BLOCK_LEN);
  private readonly fftRe = new Float32Array(FFT_BINS);
  private readonly fftIm = new Float32Array(FFT_BINS);
  private readonly inMag = new Float32Array(FFT_BINS);
  private readonly lpbMag = new Float32Array(FFT_BINS);
  private readonly logBuf = new Float32Array(FFT_BINS);
  private readonly s1Feat = new Float32Array(FFT_BINS * 2); // 514
  private readonly s1Mask = new Float32Array(FFT_BINS);
  private readonly estBlock = new Float32Array(DTLN_BLOCK_LEN);
  private readonly encEst = new Float32Array(UNITS);
  private readonly encLpb = new Float32Array(UNITS);
  private readonly s2Feat = new Float32Array(UNITS * 2); // 1024
  private readonly s2Mask = new Float32Array(UNITS);
  private readonly s2Masked = new Float32Array(UNITS);
  private readonly outBlock = new Float32Array(DTLN_BLOCK_LEN);
  private readonly gates = new Float32Array(UNITS * 4);

  // LSTM states (2 layers per stage)
  private readonly s1h1 = new Float32Array(UNITS);
  private readonly s1c1 = new Float32Array(UNITS);
  private readonly s1h2 = new Float32Array(UNITS);
  private readonly s1c2 = new Float32Array(UNITS);
  private readonly s2h1 = new Float32Array(UNITS);
  private readonly s2c1 = new Float32Array(UNITS);
  private readonly s2h2 = new Float32Array(UNITS);
  private readonly s2c2 = new Float32Array(UNITS);

  private constructor(header: BundleHeader, payload: Uint8Array) {
    if (header.version !== 1 || header.mode !== 'fp16') {
      throw new Error(`Unsupported DTLN weight bundle (version=${header.version}, mode=${header.mode}).`);
    }

    const matSpecs: Array<{ t: TensorMeta; rows: number; strideRows: number; cols: number; strideCols: number; wPtr: number }> = [];
    let totalBytes = 64;
    this.xBufPtr = alignUp(totalBytes, 16);
    totalBytes = this.xBufPtr + 1040 * 4;
    this.yBufPtr = alignUp(totalBytes, 16);
    totalBytes = this.yBufPtr + 2052 * 4;

    const seen = new Set<string>();
    for (const t of header.tensors) {
      const expected = REQUIRED_SHAPES[t.name];
      if (!expected) continue;
      if (t.shape.length !== expected.length || t.shape.some((d, i) => d !== expected[i])) {
        throw new Error(`DTLN tensor ${t.name} shape mismatch: got [${t.shape.join(',')}], expected [${expected.join(',')}].`);
      }
      if (t.offset < 0 || t.bytes < 0 || t.offset + t.bytes > payload.byteLength) {
        throw new Error(`DTLN tensor ${t.name} out of payload bounds.`);
      }
      seen.add(t.name);
      if (t.shape.length === 1) {
        if (t.dtype !== 'f32' || t.bytes !== t.shape[0] * 4) {
          throw new Error(`DTLN vector ${t.name} must be f32 (${t.shape[0] * 4} bytes).`);
        }
        const slice = payload.subarray(t.offset, t.offset + t.bytes);
        const arr = new Float32Array(t.shape[0]);
        arr.set(new Float32Array(slice.buffer, slice.byteOffset, t.shape[0]));
        this.vecs[t.name] = arr;
      } else {
        const [rows, cols] = t.shape;
        if (t.dtype !== 'f16' || t.bytes !== rows * cols * 2) {
          throw new Error(`DTLN matrix ${t.name} must be f16 (${rows * cols * 2} bytes).`);
        }
        const strideRows = alignUp(rows, 4);
        const strideCols = alignUp(cols, 16);
        const wPtr = alignUp(totalBytes, 16);
        totalBytes = wPtr + strideRows * strideCols * 4;
        matSpecs.push({ t, rows, strideRows, cols, strideCols, wPtr });
      }
    }

    for (const name of Object.keys(REQUIRED_SHAPES)) {
      if (!seen.has(name)) throw new Error(`DTLN weight bundle missing tensor ${name}.`);
    }

    const pages = Math.ceil(totalBytes / 65_536);
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
    const { mod, codeBytes } = getWasmModule();
    this.wasmCodeBytes = codeBytes;
    const inst = new WebAssembly.Instance(mod, { env: { memory } });
    this.wasm = inst.exports as unknown as WasmExports;
    this.memF32 = new Float32Array(memory.buffer);

    const lut = getF16Lut();
    for (const { t, rows, strideRows, cols, strideCols, wPtr } of matSpecs) {
      const slice = payload.subarray(t.offset, t.offset + t.bytes);
      const u16 = new Uint16Array(slice.buffer, slice.byteOffset, rows * cols);
      const baseDst = wPtr >>> 2;
      for (let r = 0; r < rows; r++) {
        const dstOff = baseDst + r * strideCols;
        const srcOff = r * cols;
        for (let c = 0; c < cols; c++) {
          this.memF32[dstOff + c] = lut[u16[srcOff + c]];
        }
      }
      this.mats[t.name] = { rows, strideRows, cols, strideCols, wPtr };
    }
  }

  static fromBuffer(raw: Buffer, expectedSha256: string | null = DTLN_WEIGHTS_SHA256, label = 'DTLN weights'): DtlnAecEngine {
    if (expectedSha256 !== null) {
      const actual = createHash('sha256').update(raw).digest('hex');
      if (actual !== expectedSha256) {
        throw new Error(`${label}: SHA-256 mismatch (got ${actual}, expected ${expectedSha256}).`);
      }
    }
    if (raw.byteLength < 8 || raw.subarray(0, 4).toString('ascii') !== 'DTLN') {
      throw new Error(`${label}: invalid magic (expected DTLN).`);
    }
    const headerLen = raw.readUInt32LE(4);
    if (headerLen === 0 || 8 + headerLen > raw.byteLength) {
      throw new Error(`${label}: invalid header length.`);
    }
    const header = JSON.parse(raw.subarray(8, 8 + headerLen).toString('utf8')) as BundleHeader;
    const payload = raw.subarray(8 + headerLen);
    return new DtlnAecEngine(header, payload);
  }

  static async load(weightsPath = defaultDtlnWeightsPath(), expectedSha256: string | null = DTLN_WEIGHTS_SHA256): Promise<DtlnAecEngine> {
    let raw: Buffer;
    try {
      raw = await readFile(weightsPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(
          `Missing DTLN weights file at ${weightsPath}. Run "npm run fetch:dtln" in app/ to download it.`,
          { cause: error },
        );
      }
      throw error;
    }
    return DtlnAecEngine.fromBuffer(raw, expectedSha256, weightsPath);
  }

  clearBuffers(): void {
    this.pendingIn.fill(0);
    this.pendingRef.fill(0);
    this.pendingLen = 0;
    this.inBuf.fill(0);
    this.lpbBuf.fill(0);
    this.outBuf.fill(0);
  }

  reset(): void {
    this.clearBuffers();
    this.s1h1.fill(0);
    this.s1c1.fill(0);
    this.s1h2.fill(0);
    this.s1c2.fill(0);
    this.s2h1.fill(0);
    this.s2c1.fill(0);
    this.s2h2.fill(0);
    this.s2c2.fill(0);
  }

  private matvec(mat: MatrixRef, x: Float32Array, y: Float32Array, add: boolean): void {
    const { rows, strideRows, cols, strideCols } = mat;
    const memF32 = this.memF32;
    const yOff = this.yBufPtr >>> 2;
    if (add) {
      for (let r = 0; r < rows; r++) memF32[yOff + r] = y[r];
      for (let r = rows; r < strideRows; r++) memF32[yOff + r] = 0;
    }
    const xOff = this.xBufPtr >>> 2;
    for (let c = 0; c < cols; c++) memF32[xOff + c] = x[c];
    for (let c = cols; c < strideCols; c++) memF32[xOff + c] = 0;
    this.wasm.matvec_f32(mat.wPtr, this.xBufPtr, this.yBufPtr, strideRows, strideCols, add ? 1 : 0);
    for (let r = 0; r < rows; r++) y[r] = memF32[yOff + r];
  }

  private lstmStep(
    wx: MatrixRef,
    wh: MatrixRef,
    bias: Float32Array,
    x: Float32Array,
    h: Float32Array,
    c: Float32Array,
  ): void {
    const g = this.gates;
    this.matvec(wx, x, g, false);
    this.matvec(wh, h, g, true);
    for (let k = 0; k < UNITS; k++) {
      const iGate = sigmoid(g[k] + bias[k]);
      const fGate = sigmoid(g[k + UNITS] + bias[k + UNITS]);
      const cand = Math.tanh(g[k + 2 * UNITS] + bias[k + 2 * UNITS]);
      const oGate = sigmoid(g[k + 3 * UNITS] + bias[k + 3 * UNITS]);
      const cNew = fGate * c[k] + iGate * cand;
      c[k] = cNew;
      h[k] = oGate * Math.tanh(cNew);
    }
  }

  /** Process one 128-sample hop (8 ms at 16 kHz) and write 128 output samples at `out[outOffset..]`. */
  processFrame(micFrame: Float32Array, refFrame: Float32Array, out: Float32Array, outOffset: number): void {
    this.inBuf.copyWithin(0, DTLN_BLOCK_SHIFT);
    this.inBuf.set(micFrame, DTLN_BLOCK_LEN - DTLN_BLOCK_SHIFT);
    this.lpbBuf.copyWithin(0, DTLN_BLOCK_SHIFT);
    this.lpbBuf.set(refFrame, DTLN_BLOCK_LEN - DTLN_BLOCK_SHIFT);

    // Stage 1: FFT -> log(|X|^2 + 1e-7) -> InstantLayerNorm -> 2x LSTM(512) -> Dense(257) + sigmoid
    this.fft.rfft(this.inBuf, this.fftRe, this.fftIm, this.inMag);
    this.fft.rfftMag(this.lpbBuf, this.lpbMag);

    for (let k = 0; k < FFT_BINS; k++) {
      const v = this.inMag[k];
      this.logBuf[k] = Math.log(v * v + 1e-7);
    }
    instantLayerNorm(this.logBuf, FFT_BINS, this.vecs.s1_ln_in_gamma, this.vecs.s1_ln_in_beta, this.s1Feat, 0);

    for (let k = 0; k < FFT_BINS; k++) {
      const v = this.lpbMag[k];
      this.logBuf[k] = Math.log(v * v + 1e-7);
    }
    instantLayerNorm(this.logBuf, FFT_BINS, this.vecs.s1_ln_lpb_gamma, this.vecs.s1_ln_lpb_beta, this.s1Feat, FFT_BINS);

    this.lstmStep(this.mats.s1_lstm1_wx, this.mats.s1_lstm1_wh, this.vecs.s1_lstm1_b, this.s1Feat, this.s1h1, this.s1c1);
    this.lstmStep(this.mats.s1_lstm2_wx, this.mats.s1_lstm2_wh, this.vecs.s1_lstm2_b, this.s1h1, this.s1h2, this.s1c2);

    this.matvec(this.mats.s1_dense_w, this.s1h2, this.s1Mask, false);
    const s1b = this.vecs.s1_dense_b;
    for (let k = 0; k < FFT_BINS; k++) this.s1Mask[k] = sigmoid(this.s1Mask[k] + s1b[k]);

    this.fft.irfftMasked(this.fftRe, this.fftIm, this.s1Mask, this.estBlock);

    // Stage 2: shared 1x1 conv encoder -> InstantLayerNorm -> 2x LSTM(512) -> Dense(512)+sigmoid -> mask*enc -> decoder
    this.matvec(this.mats.s2_enc_w, this.estBlock, this.encEst, false);
    this.matvec(this.mats.s2_enc_w, this.lpbBuf, this.encLpb, false);
    instantLayerNorm(this.encEst, UNITS, this.vecs.s2_ln_est_gamma, this.vecs.s2_ln_est_beta, this.s2Feat, 0);
    instantLayerNorm(this.encLpb, UNITS, this.vecs.s2_ln_lpb_gamma, this.vecs.s2_ln_lpb_beta, this.s2Feat, UNITS);

    this.lstmStep(this.mats.s2_lstm1_wx, this.mats.s2_lstm1_wh, this.vecs.s2_lstm1_b, this.s2Feat, this.s2h1, this.s2c1);
    this.lstmStep(this.mats.s2_lstm2_wx, this.mats.s2_lstm2_wh, this.vecs.s2_lstm2_b, this.s2h1, this.s2h2, this.s2c2);

    this.matvec(this.mats.s2_dense_w, this.s2h2, this.s2Mask, false);
    const s2b = this.vecs.s2_dense_b;
    for (let k = 0; k < UNITS; k++) {
      this.s2Masked[k] = this.encEst[k] * sigmoid(this.s2Mask[k] + s2b[k]);
    }

    this.matvec(this.mats.s2_dec_w, this.s2Masked, this.outBlock, false);

    // Overlap-add
    this.outBuf.copyWithin(0, DTLN_BLOCK_SHIFT);
    this.outBuf.fill(0, DTLN_BLOCK_LEN - DTLN_BLOCK_SHIFT);
    for (let i = 0; i < DTLN_BLOCK_LEN; i++) this.outBuf[i] += this.outBlock[i];
    for (let i = 0; i < DTLN_BLOCK_SHIFT; i++) out[outOffset + i] = this.outBuf[i];
  }

  /**
   * Stream 16 kHz mono blocks of any length. Returns all completed 128-sample hops;
   * output sample `k` (counting from reset) corresponds to input sample `k - latencySamples` (k - 384).
   */
  process(mic: Float32Array, ref: Float32Array): Float32Array {
    if (mic.length !== ref.length) {
      throw new Error(`DTLN mic (${mic.length}) and reference (${ref.length}) lengths must match.`);
    }
    const total = this.pendingLen + mic.length;
    const hops = Math.floor(total / DTLN_BLOCK_SHIFT);
    const out = new Float32Array(hops * DTLN_BLOCK_SHIFT);
    let pos = 0;
    let outOffset = 0;

    if (this.pendingLen > 0 && total >= DTLN_BLOCK_SHIFT) {
      const need = DTLN_BLOCK_SHIFT - this.pendingLen;
      this.pendingIn.set(mic.subarray(0, need), this.pendingLen);
      this.pendingRef.set(ref.subarray(0, need), this.pendingLen);
      this.processFrame(this.pendingIn, this.pendingRef, out, outOffset);
      this.pendingLen = 0;
      pos = need;
      outOffset += DTLN_BLOCK_SHIFT;
    }

    while (pos + DTLN_BLOCK_SHIFT <= mic.length) {
      this.processFrame(
        mic.subarray(pos, pos + DTLN_BLOCK_SHIFT),
        ref.subarray(pos, pos + DTLN_BLOCK_SHIFT),
        out,
        outOffset,
      );
      pos += DTLN_BLOCK_SHIFT;
      outOffset += DTLN_BLOCK_SHIFT;
    }

    const rem = mic.length - pos;
    if (rem > 0) {
      this.pendingIn.set(mic.subarray(pos), this.pendingLen);
      this.pendingRef.set(ref.subarray(pos), this.pendingLen);
      this.pendingLen += rem;
    }

    return out;
  }
}
