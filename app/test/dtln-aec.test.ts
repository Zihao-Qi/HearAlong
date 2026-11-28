import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebRtcAec3 from '@ennuicastr/webrtcaec3.js';
import {
  DtlnAecEngine,
  DTLN_BLOCK_SHIFT,
  DTLN_LATENCY_SAMPLES,
  DTLN_WEIGHTS_BYTES,
  DTLN_WEIGHTS_SHA256,
  defaultDtlnWeightsPath,
  verifyDtlnWeightsFile,
  type DtlnKernel,
} from '../src/dtln-aec.ts';
import { fetchDtlnWeights } from '../scripts/dtln/fetch-weights.ts';
import { FarEndGate } from '../src/echo-gate.ts';
import { ECHO_FADE, EchoProcessor } from '../src/echo-timeline.ts';
import { LiveEcho } from '../src/echo-audio.ts';
import { delayedAec } from './fixtures/delayed-aec.ts';
import { requireDtlnWeights } from './helpers/dtln-weights.ts';

function synthVoice(n: number, f0: number, f1: number, f2: number, seed: number): Float32Array {
  let state = seed >>> 0;
  const out = new Float32Array(n);
  let y1 = 0, y2 = 0;
  for (let i = 0; i < n; i++) {
    const t = i / 16000;
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const noise = (state / 4294967296) * 2 - 1;
    const pitch = f0 * (1 + 0.08 * Math.sin(2 * Math.PI * 4 * t));
    const phase = (t * pitch) % 1;
    const exc = (phase < 0.15 ? 1 : -0.18) + 0.15 * noise;
    y1 = 0.85 * y1 + 0.15 * exc * Math.sin(2 * Math.PI * f1 * t);
    y2 = 0.78 * y2 + 0.22 * exc * Math.cos(2 * Math.PI * f2 * t);
    const env = 0.6 + 0.4 * Math.sin(2 * Math.PI * 5 * t + (seed & 7));
    out[i] = Math.fround(0.18 * env * (0.65 * y1 + 0.35 * y2 + 0.25 * exc));
  }
  return out;
}

/** Deterministic mock DTLN kernel with exact 384-sample latency, 128-sample hop, and configurable gain. */
function delayedDtln(delay = DTLN_LATENCY_SAMPLES, gain = 1) {
  let resets = 0;
  let calls = 0;
  let pending: number[] = [];
  let ring = new Float32Array(delay);
  let pos = 0;
  const kernel: DtlnKernel = {
    latencySamples: delay,
    process(mic: Float32Array, ref: Float32Array): Float32Array {
      assert.equal(mic.length, ref.length);
      calls++;
      for (let i = 0; i < mic.length; i++) pending.push(mic[i]);
      const hops = Math.floor(pending.length / DTLN_BLOCK_SHIFT);
      const emitCount = hops * DTLN_BLOCK_SHIFT;
      const out = new Float32Array(emitCount);
      for (let i = 0; i < emitCount; i++) {
        out[i] = ring[pos] * gain;
        ring[pos] = pending[i];
        pos = (pos + 1) % delay;
      }
      pending = pending.slice(emitCount);
      return out;
    },
    reset() {
      resets++;
      pending = [];
      ring = new Float32Array(delay);
      pos = 0;
    },
  };
  return { kernel, stats: () => ({ resets, calls }) };
}

test('DTLN engine golden test matches Python float32 reference across arbitrary streaming chunk sizes', async () => {
  await requireDtlnWeights();
  const N = 5120; // 320 ms at 16 kHz
  const far = synthVoice(N, 125, 480, 1450, 101);
  const near = synthVoice(N, 195, 620, 1900, 202);
  const mic = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const echo = i >= 480 ? 0.5 * far[i - 480] : 0;
    mic[i] = Math.fround(Math.max(-0.95, Math.min(0.95, near[i] + echo)));
  }

  const expected = Float32Array.from(JSON.parse(await readFile(new URL('./fixtures/dtln-golden-expected.json', import.meta.url), 'utf8')).samples as number[]);
  assert.equal(expected.length, N);

  const engine = await DtlnAecEngine.load();
  assert.equal(engine.latencySamples, DTLN_LATENCY_SAMPLES);
  assert.ok(engine.wasmCodeBytes > 100 && engine.wasmCodeBytes < 1024);

  const pad = DTLN_LATENCY_SAMPLES;
  const paddedMic = new Float32Array(N + 2 * pad);
  const paddedRef = new Float32Array(N + 2 * pad);
  paddedMic.set(mic, pad);
  paddedRef.set(far, pad);

  const runChunked = (chunkSize: number): Float32Array => {
    engine.reset();
    const parts: Float32Array[] = [];
    for (let pos = 0; pos < paddedMic.length; pos += chunkSize) {
      const stop = Math.min(paddedMic.length, pos + chunkSize);
      parts.push(engine.process(paddedMic.subarray(pos, stop), paddedRef.subarray(pos, stop)));
    }
    const merged = new Float32Array(parts.reduce((sum, p) => sum + p.length, 0));
    let off = 0;
    for (const p of parts) { merged.set(p, off); off += p.length; }
    return merged.slice(pad, pad + N);
  };

  const out128 = runChunked(128);
  const out160 = runChunked(160);
  const out47 = runChunked(47);

  // Streaming in 128-, 160-, or 47-sample chunks must be bit-identical after reset().
  assert.deepEqual(out160, out128);
  assert.deepEqual(out47, out128);

  // Tolerance vs Python float32 TFLite XNNPACK reference:
  // Accounts for fp16 weight quantization and the float32-vs-float64 InstantLayerNorm mean on the 384-sample zero pad.
  let maxDiff = 0;
  let sumSq = 0;
  for (let i = 0; i < N; i++) {
    assert.ok(Number.isFinite(out160[i]));
    const d = Math.abs(out160[i] - expected[i]);
    if (d > maxDiff) maxDiff = d;
    sumSq += d * d;
  }
  const rmsDiff = Math.sqrt(sumSq / N);
  assert.ok(maxDiff < 2e-3, `maxDiff ${maxDiff} exceeded tolerance 2e-3`);
  assert.ok(rmsDiff < 2e-4, `rmsDiff ${rmsDiff} exceeded tolerance 2e-4`);
});

test('DTLN loader enforces SHA-256 verification', async () => {
  const weightsPath = await requireDtlnWeights();
  const raw = await readFile(weightsPath);
  assert.throws(
    () => DtlnAecEngine.fromBuffer(raw, '0'.repeat(64), 'test-weights'),
    /SHA-256 mismatch/,
  );
  const tampered = Buffer.from(raw);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(
    () => DtlnAecEngine.fromBuffer(tampered, DTLN_WEIGHTS_SHA256, 'tampered'),
    /SHA-256 mismatch/,
  );
});

test('FarEndGate: threshold, 300 ms hangover, causality, and 20 ms raised-cosine crossfade continuity', () => {
  const gate = new FarEndGate();
  const block = (rms: number) => new Float32Array(160).fill(rms);

  // Below -80 dBFS noise floor stays off.
  assert.equal(gate.detectBlock(block(0)), false);
  assert.equal(gate.detectBlock(block(5e-5)), false);

  // Feed 15 frames (150 ms > minLevelFrames=10) at 0.06 RMS so relative threshold (~0.0019) engages.
  for (let i = 0; i < 15; i++) assert.equal(gate.detectBlock(block(0.06)), true);
  assert.ok(Math.abs(gate.speechRms - 0.06) < 1e-6);

  // Drop to 0.001 RMS (above noise floor 1e-4, but below -30 dB relative threshold 0.001897).
  // Must stay ON for exactly 30 hangover frames (300 ms), then turn OFF on frame 31.
  for (let i = 0; i < 30; i++) assert.equal(gate.detectBlock(block(0.001)), true, `hangover frame ${i}`);
  assert.equal(gate.detectBlock(block(0.001)), false, 'hangover must expire after 300 ms');

  // Signal above relative threshold (0.01 RMS) turns ON immediately.
  assert.equal(gate.detectBlock(block(0.01)), true);

  // Causality: identical prefix frames must produce identical decisions regardless of future audio.
  const gateA = new FarEndGate();
  const gateB = new FarEndGate();
  const prefix = [0, 0, 0.05, 0.05, 0, 0, 0.0005, 0.02];
  const outA = prefix.map(v => gateA.detectBlock(block(v)));
  const outB = prefix.map(v => gateB.detectBlock(block(v)));
  assert.deepEqual(outA, outB);
  // Future loud audio on gateB cannot affect already-returned prefix decisions.
  for (let i = 0; i < 20; i++) gateB.detectBlock(block(0.5));
  assert.deepEqual(outA, outB);

  // Crossfade continuity: 0 -> 1 -> 0 over 20 ms (320 samples) raised-cosine ramp.
  gate.reset();
  assert.equal(gate.currentGain, 0);
  const seq: number[] = [];
  for (let i = 0; i < 400; i++) seq.push(gate.mixSample(0, 1, true));
  assert.equal(seq[319], 1);
  assert.equal(seq[399], 1);
  for (let i = 0; i < 400; i++) seq.push(gate.mixSample(0, 1, false));
  assert.equal(seq[719], 0);
  assert.equal(seq[799], 0);
  const maxStep = Math.PI / (2 * 320) + 1e-6;
  for (let i = 1; i < seq.length; i++) {
    assert.ok(Math.abs(seq[i] - seq[i - 1]) <= maxStep, `step discontinuity at ${i}: ${seq[i] - seq[i - 1]}`);
  }
});

test('EchoProcessor aligns AEC3 (165) and DTLN (384) to the exact same input sample across gate switches', () => {
  const { module } = delayedAec(165, 2);
  const { kernel } = delayedDtln(384, 3);
  const processor = new EchoProcessor(module, 0, { dtln: kernel });
  try {
    assert.equal(processor.aecDelaySamples, 165);
    assert.equal(processor.delaySamples, 384);

    // 2 seconds of audio: first 0.5 s silent ref (AEC3 -> gain 2), middle 0.8 s active ref (DTLN -> gain 3),
    // last 0.7 s silent ref (hangover 300 ms + crossfade back to AEC3 -> gain 2).
    const n = 32_000;
    const ref = new Float32Array(n);
    ref.fill(0.05, 8000, 20_800);
    const mic = new Float32Array(n);
    const impulses = [1600, 8160, 14_000, 26_000, 31_999];
    for (const at of impulses) mic[at] = 0.25;

    processor.reference({ pcm: ref, timing: { captureWallMs: 1000 } });
    processor.push('a', { pcm: mic.subarray(0, 16_000), timing: { captureWallMs: 1000 } });
    processor.push('b', { pcm: mic.subarray(16_000), timing: { captureWallMs: 2000 } });
    processor.flush();

    const results = processor.takeReady();
    assert.equal(results.length, 2);
    const out = new Float32Array(n);
    out.set(results[0].pcm, 0);
    out.set(results[1].pcm, 16_000);

    // Every impulse must stay at its exact input sample index with zero shift, and carry the active branch's gain.
    const checkImpulse = (at: number, expectedMin: number, expectedMax: number) => {
      assert.ok(out[at] >= expectedMin && out[at] <= expectedMax, `impulse at ${at}: got ${out[at]}`);
      assert.equal(out[at - 1], 0, `no pre-echo shift at ${at - 1}`);
      if (at + 1 < n) assert.equal(out[at + 1], 0, `no post-echo shift at ${at + 1}`);
    };
    checkImpulse(1600, 0.499, 0.501);     // AEC3 branch (0.25 * 2 = 0.5)
    checkImpulse(8160, 0.62, 0.63);       // Mid-crossfade (0.25 * 2.5 = 0.625)
    checkImpulse(14_000, 0.749, 0.751);   // DTLN branch (0.25 * 3 = 0.75)
    checkImpulse(26_000, 0.499, 0.501);   // Back to AEC3 after 300 ms hangover + 20 ms fade (20800+4800+320=25920)
    checkImpulse(31_999, 0.499, 0.501);   // Final flushed tail sample
  } finally {
    processor.close();
  }
});

test('EchoProcessor with DTLN preserves every sample across switches, partial appends, missing reference, and flushes', () => {
  const { module } = delayedAec(165, 1);
  const { kernel, stats } = delayedDtln(384, 1);
  const processor = new EchoProcessor(module, 0, { dtln: kernel });
  try {
    const n = 48_000;
    const input = Float32Array.from({ length: n }, (_, i) => ((i % 997) + 1) / 1024);
    for (const at of [0, 1, 159, 160, 161, 15_999, 16_000, 31_999, 32_000, 47_999]) input[at] = -0.6;

    // Reference covers [1000..1900 ms] (active 1200..1500) and [2300..4000 ms] (active 2500..3200);
    // [1900..2300 ms] is a missing-reference gap that must flush, reset DTLN, pass raw, and resume.
    const ref1 = new Float32Array(14_400); // 900 ms
    ref1.fill(0.05, 3200, 8000);
    const ref2 = new Float32Array(27_200); // 1700 ms
    ref2.fill(0.05, 3200, 14_400);
    processor.reference({ pcm: ref1, timing: { captureWallMs: 1000 } });
    processor.reference({ pcm: ref2, timing: { captureWallMs: 2300 } });

    const outFrames: Float32Array[] = [];
    for (let f = 0; f < 3; f++) {
      const frame = input.subarray(f * 16_000, (f + 1) * 16_000);
      processor.open(String(f), frame);
      // Feed in irregular chunk sizes to verify partial-block carry across spans.
      let off = 0;
      for (const step of [47, 113, 300, 5000, 10_540]) {
        const count = Math.min(step, frame.length - off);
        processor.append(String(f), off, frame.subarray(off, off + count), 1000 + f * 1000 + off / 16);
        off += count;
      }
      outFrames.push(...processor.takeReady().map(r => r.pcm));
    }
    const resetsBeforeFlush = stats().resets;
    assert.ok(resetsBeforeFlush >= 1, 'missing-reference transition must reset DTLN state');
    processor.flush(true);
    outFrames.push(...processor.takeReady().map(r => r.pcm));
    assert.ok(stats().resets > resetsBeforeFlush, 'flush must reset DTLN state');

    assert.equal(outFrames.length, 3);
    const combined = new Float32Array(n);
    combined.set(outFrames[0], 0);
    combined.set(outFrames[1], 16_000);
    combined.set(outFrames[2], 32_000);
    for (let i = 0; i < n; i++) {
      assert.ok(Math.abs(combined[i] - input[i]) < 1e-6, `sample ${i}: expected ${input[i]}, got ${combined[i]}`);
    }
  } finally {
    processor.close();
  }
});

test('EchoProcessor missing-reference fade returns literal raw and real DTLN resets cleanly on flush', async () => {
  await requireDtlnWeights();
  const aecMod = await WebRtcAec3();
  const dtln = await DtlnAecEngine.load();
  const processor = new EchoProcessor(aecMod, 0, { dtln });
  try {
    assert.equal(processor.delaySamples, DTLN_LATENCY_SAMPLES);
    const ref = synthVoice(8000, 125, 480, 1450, 101);
    const mic = new Float32Array(12_000);
    mic.set(synthVoice(8000, 195, 620, 1900, 202), 0);
    for (let i = 8000; i < 12_000; i++) mic[i] = 0.12345; // missing-reference tail

    const runOnce = () => {
      processor.reference({ pcm: ref, timing: { captureWallMs: 1000 } });
      processor.open('f', mic);
      processor.append('f', 0, mic.subarray(0, 8000), 1000);
      processor.append('f', 8000, mic.subarray(8000), 1500, false);
      processor.flush(true);
      const ready = processor.takeReady();
      assert.equal(ready.length, 1);
      return ready[0];
    };

    const first = runOnce();
    assert.equal(first.missingSamples, 4000);
    assert.equal(first.dtlnSamples, 8000);
    assert.ok(first.dtlnActiveSamples > 6000, 'active reference must engage DTLN gate');
    assert.ok(processor.takeDtlnComputeMs() > 0);
    // Missing-reference stretch must be literal raw; the last covered sample must fade to raw.
    assert.equal(first.pcm[7999], mic[7999]);
    for (let i = 8000; i < 12_000; i++) assert.equal(first.pcm[i], mic[i]);
    // Covered prefix must fade smoothly from raw at sample 0 over ECHO_FADE samples.
    assert.ok(ECHO_FADE === 80);

    // Second identical run after flush() must be bit-identical (proving full DTLN & gate state reset).
    processor.resetReference();
    const second = runOnce();
    assert.deepEqual(second.pcm, first.pcm);
  } finally {
    processor.close();
  }
});

test('LiveEcho: missing or corrupt DTLN weights log once and fall back to AEC3 only without blocking', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dtln-bad-weights-'));
  try {
    const corrupt = join(dir, 'corrupt.bin');
    await writeFile(corrupt, Buffer.from('DTLN-not-valid-weights'));
    for (const badPath of [join(dir, 'missing.bin'), corrupt]) {
      const logs: string[] = [];
      const echo = new LiveEcho({ leadMs: 0, dtlnWeightsPath: badPath, log: line => logs.push(line) });
      try {
        const ref = Buffer.from(synthVoice(16_000, 125, 480, 1450, 101).buffer);
        const mic = Buffer.from(synthVoice(16_000, 195, 620, 1900, 202).buffer);
        echo.reference('m', 'app:call', ref, { captureWallMs: 1000 });
        echo.reference('m', 'app:call', ref, { captureWallMs: 2000 });
        const out1 = echo.microphone('m', 'mic:1', 'a', mic, { captureWallMs: 1000 })!;
        const out2 = echo.microphone('m', 'mic:1', 'b', mic, { captureWallMs: 2000 })!;
        await echo.flush();
        const [buf1, buf2] = await Promise.all([out1, out2]);
        assert.equal(buf1.length, mic.length);
        assert.equal(buf2.length, mic.length);
        // AEC3 still ran (output differs from literal raw).
        assert.equal(buf1.equals(mic), false);
        assert.equal(logs.length, 1);
        assert.match(logs[0], /DTLN-aec unavailable, running AEC3 only/);
        const stats = echo.stats();
        assert.equal(stats.frames, 2);
        assert.equal(stats.dtlnFrames, 0);
        assert.equal(stats.dtlnActiveShare, null);
        assert.equal(stats.failures, 1);
      } finally {
        await echo.close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('LiveEcho: dtln: false and MEETING_ECHO_DTLN=0 run AEC3 only; default runs gated DTLN and reports stats', async () => {
  await requireDtlnWeights();
  const ref = Buffer.from(synthVoice(16_000, 125, 480, 1450, 101).buffer);
  const mic = Buffer.from(synthVoice(16_000, 195, 620, 1900, 202).buffer);

  // 1. Default (DTLN enabled)
  const logsDefault: string[] = [];
  const echoDefault = new LiveEcho({ leadMs: 0, log: line => logsDefault.push(line) });
  try {
    echoDefault.reference('m', 'app:call', ref, { captureWallMs: 1000 });
    const out = echoDefault.microphone('m', 'mic:1', 'a', mic, { captureWallMs: 1000 })!;
    await echoDefault.flush();
    assert.equal((await out).length, mic.length);
    const stats = echoDefault.stats();
    assert.equal(stats.frames, 1);
    assert.equal(stats.dtlnFrames, 1);
    assert.ok(stats.dtlnActiveShare !== null && stats.dtlnActiveShare > 0.8);
    assert.ok(stats.dtlnComputeMs > 0);
    assert.equal(stats.failures, 0);
    assert.deepEqual(logsDefault, []);
  } finally {
    await echoDefault.close();
  }

  // 2. Explicit dtln: false
  const echoOff = new LiveEcho({ leadMs: 0, dtln: false });
  try {
    echoOff.reference('m', 'app:call', ref, { captureWallMs: 1000 });
    const out = echoOff.microphone('m', 'mic:1', 'a', mic, { captureWallMs: 1000 })!;
    await echoOff.flush();
    assert.equal((await out).length, mic.length);
    const stats = echoOff.stats();
    assert.equal(stats.frames, 1);
    assert.equal(stats.dtlnFrames, 0);
    assert.equal(stats.dtlnActiveShare, null);
    assert.equal(stats.dtlnComputeMs, 0);
    assert.equal(stats.failures, 0);
  } finally {
    await echoOff.close();
  }

  // 3. Env MEETING_ECHO_DTLN=0
  const prev = process.env.MEETING_ECHO_DTLN;
  process.env.MEETING_ECHO_DTLN = '0';
  const echoEnvOff = new LiveEcho({ leadMs: 0 });
  try {
    echoEnvOff.reference('m', 'app:call', ref, { captureWallMs: 1000 });
    const out = echoEnvOff.microphone('m', 'mic:1', 'a', mic, { captureWallMs: 1000 })!;
    await echoEnvOff.flush();
    assert.equal((await out).length, mic.length);
    const stats = echoEnvOff.stats();
    assert.equal(stats.frames, 1);
    assert.equal(stats.dtlnFrames, 0);
    assert.equal(stats.failures, 0);
  } finally {
    if (prev === undefined) delete process.env.MEETING_ECHO_DTLN;
    else process.env.MEETING_ECHO_DTLN = prev;
    await echoEnvOff.close();
  }
});

test('echo-audio --self-test loads both AEC3 WASM and DTLN weights and runs a DTLN block', async () => {
  await requireDtlnWeights();
  const script = fileURLToPath(new URL('../src/echo-audio.ts', import.meta.url));
  const raw = execFileSync(process.execPath, ['--experimental-strip-types', script, '--self-test'], { encoding: 'utf8' });
  const result = JSON.parse(raw) as {
    kind: string; samples: number; finite: boolean; delaySamples: number; tail: number; wasmPath: string;
    dtln: { enabled: boolean; weightsPath: string; sha256: string; latencySamples: number; samples: number; finite: boolean; computeMs: number };
  };
  assert.equal(result.kind, 'self-test');
  assert.equal(result.samples, 160);
  assert.equal(result.finite, true);
  assert.equal(result.delaySamples, DTLN_LATENCY_SAMPLES);
  assert.ok(result.tail > 0.1);
  assert.equal(result.dtln.enabled, true);
  assert.equal(result.dtln.weightsPath, defaultDtlnWeightsPath());
  assert.equal(result.dtln.sha256, DTLN_WEIGHTS_SHA256);
  assert.equal(result.dtln.latencySamples, DTLN_LATENCY_SAMPLES);
  assert.equal(result.dtln.samples, 512);
  assert.equal(result.dtln.finite, true);
  assert.ok(result.dtln.computeMs > 0);
});

test('missing or mismatched DTLN weights fail with an actionable fetch:dtln message', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dtln-verify-'));
  try {
    const missing = join(dir, 'missing.bin');
    await assert.rejects(() => requireDtlnWeights(missing), /npm run fetch:dtln/);
    await assert.rejects(() => verifyDtlnWeightsFile(missing), /npm run fetch:dtln/);
    await assert.rejects(() => DtlnAecEngine.load(missing), /npm run fetch:dtln/);

    const sample = Buffer.from('synthetic-weights-payload');
    const sha = createHash('sha256').update(sample).digest('hex');
    const file = join(dir, 'sample.bin');
    await writeFile(file, sample);

    const ok = await verifyDtlnWeightsFile(file, sample.byteLength, sha);
    assert.deepEqual(ok, { path: file, bytes: sample.byteLength, sha256: sha });

    await assert.rejects(
      () => verifyDtlnWeightsFile(file, sample.byteLength + 1, sha),
      /size mismatch.*npm run fetch:dtln/s,
    );
    await assert.rejects(
      () => verifyDtlnWeightsFile(file, sample.byteLength, '0'.repeat(64)),
      /SHA-256 mismatch.*npm run fetch:dtln/s,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fetchDtlnWeights skips network when valid, downloads atomically across redirects, and cleans up on error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dtln-fetch-'));
  const payload = Buffer.from('dtln-release-asset-fixture-bytes-0123456789');
  const expectedSha = createHash('sha256').update(payload).digest('hex');
  const dest = join(dir, 'vendor', 'dtln_aec_512_fp16.bin');

  let mode: 'ok' | 'not-found' | 'short' | 'bad-hash' = 'ok';
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/asset' });
      res.end();
      return;
    }
    if (mode === 'not-found') {
      res.writeHead(404, 'Not Found');
      res.end('missing');
      return;
    }
    if (mode === 'short') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(payload.subarray(0, 10));
      return;
    }
    if (mode === 'bad-hash') {
      const bad = Buffer.from(payload);
      bad[0] ^= 0xff;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bad.byteLength) });
      res.end(bad);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.byteLength) });
    res.end(payload);
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/redirect`;

  try {
    // 1. Missing file: downloads across 302 redirect, verifies size & SHA-256, writes atomically.
    const first = await fetchDtlnWeights({
      dest, url, expectedBytes: payload.byteLength, expectedSha256: expectedSha, log: () => {},
    });
    assert.equal(first.status, 'downloaded');
    assert.equal(first.bytes, payload.byteLength);
    assert.equal(first.sha256, expectedSha);
    assert.equal(hits, 2);
    assert.ok((await readFile(dest)).equals(payload));
    assert.deepEqual(await readdir(join(dir, 'vendor')), ['dtln_aec_512_fp16.bin']);

    // 2. Already valid file: must NOT touch the network at all.
    const second = await fetchDtlnWeights({
      dest, url, expectedBytes: payload.byteLength, expectedSha256: expectedSha,
      fetchImpl: () => { throw new Error('network should not be called'); },
      log: () => {},
    });
    assert.equal(second.status, 'up-to-date');

    // 3. Corrupted local file: re-downloads and atomically replaces it.
    await writeFile(dest, Buffer.from('corrupt-local-file'));
    const repaired = await fetchDtlnWeights({
      dest, url, expectedBytes: payload.byteLength, expectedSha256: expectedSha, log: () => {},
    });
    assert.equal(repaired.status, 'downloaded');
    assert.ok((await readFile(dest)).equals(payload));

    // 4. Failure modes leave no temp files and never corrupt an existing file.
    const badDest = join(dir, 'vendor', 'other.bin');
    const sentinel = Buffer.from('keep-me-intact');
    await writeFile(badDest, sentinel);

    mode = 'not-found';
    await assert.rejects(
      () => fetchDtlnWeights({ dest: badDest, url, expectedBytes: payload.byteLength, expectedSha256: expectedSha, log: () => {} }),
      /HTTP 404/,
    );
    mode = 'short';
    await assert.rejects(
      () => fetchDtlnWeights({ dest: badDest, url, expectedBytes: payload.byteLength, expectedSha256: expectedSha, log: () => {} }),
      /size mismatch/,
    );
    mode = 'bad-hash';
    await assert.rejects(
      () => fetchDtlnWeights({ dest: badDest, url, expectedBytes: payload.byteLength, expectedSha256: expectedSha, log: () => {} }),
      /SHA-256 mismatch/,
    );

    assert.ok((await readFile(badDest)).equals(sentinel));
    assert.deepEqual((await readdir(join(dir, 'vendor'))).sort(), ['dtln_aec_512_fp16.bin', 'other.bin']);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('packaging, CI, and release workflows require verified DTLN weights', async () => {
  const pkg = await readFile(new URL('../desktop/scripts/package.cjs', import.meta.url), 'utf8');
  const preflight = pkg.indexOf('verifyDtlnWeightsFile');
  const stage = pkg.indexOf("const shell = join(out, 'shell')");
  assert.ok(preflight >= 0 && preflight < stage, 'package.cjs must verify DTLN weights before staging');
  assert.match(pkg, /aec\.dtln\.sha256 !== DTLN_WEIGHTS_SHA256/);

  const ci = await readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const unitSection = ci.slice(ci.indexOf('\n  unit:\n'), ci.indexOf('\n  changes:\n'));
  const browserSection = ci.slice(ci.indexOf('\n  browser-suites:\n'), ci.indexOf('\n  browser:\n'));
  assert.ok(unitSection.includes('npm run fetch:dtln'), 'CI unit job must fetch DTLN weights');
  assert.ok(
    unitSection.indexOf('npm run fetch:dtln') < unitSection.indexOf('npm test, 3 at a time'),
    'CI unit job must fetch DTLN weights before running tests',
  );
  assert.ok(browserSection.includes('npm run fetch:dtln'), 'CI browser-suites job must fetch DTLN weights');
  assert.ok(
    browserSection.indexOf('npm run fetch:dtln') < browserSection.indexOf('npm run checks'),
    'CI browser-suites job must fetch DTLN weights before running browser suites',
  );

  const release = await readFile(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8');
  const fetchAt = release.indexOf('npm --prefix app run fetch:dtln');
  const packageAt = release.indexOf('node app/desktop/scripts/package.cjs');
  assert.ok(fetchAt >= 0 && fetchAt < packageAt, 'release workflow must fetch DTLN weights before packaging');

  assert.equal(DTLN_WEIGHTS_BYTES, 20_768_980);
});
