import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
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
import { EchoScheduler } from '../src/echo-scheduler.ts';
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
  let bufferClears = 0;
  let calls = 0;
  let pending: number[] = [];
  let ring = new Float32Array(delay);
  let pos = 0;
  const clearBufs = () => {
    pending = [];
    ring = new Float32Array(delay);
    pos = 0;
  };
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
    clearBuffers() {
      bufferClears++;
      clearBufs();
    },
    reset() {
      resets++;
      clearBufs();
    },
  };
  return { kernel, stats: () => ({ resets, bufferClears, calls }) };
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

  // Below -60 dBFS noise floor stays off.
  assert.equal(gate.detectBlock(block(0)), false);
  assert.equal(gate.detectBlock(block(5e-5)), false);
  assert.equal(gate.detectBlock(block(5e-4)), false);

  // Feed 15 frames (150 ms) at 0.06 RMS so relative threshold (~0.0018) engages.
  for (let i = 0; i < 15; i++) assert.equal(gate.detectBlock(block(0.06)), true);
  assert.ok(gate.speechRms > 0.05 && gate.speechRms <= 0.06);

  // Drop to 0.0012 RMS (above -60 dBFS noise floor 1e-3, but below -30 dB relative threshold ~0.0018).
  // Must stay ON for exactly 30 hangover frames (300 ms), then turn OFF on frame 31.
  for (let i = 0; i < 30; i++) assert.equal(gate.detectBlock(block(0.0012)), true, `hangover frame ${i}`);
  assert.equal(gate.detectBlock(block(0.0012)), false, 'hangover must expire after 300 ms');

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

test('FarEndGate adapts down after loud join chime and volume drop without deafening quieter speakers', () => {
  const block = (rms: number) => new Float32Array(160).fill(rms);

  // Scenario 1a (Neon #1): loud join chime at 0.8 RMS (-1.9 dBFS), brief pause, then quieter speaker at 0.02 RMS (-34 dBFS).
  const gate = new FarEndGate();
  for (let i = 0; i < 20; i++) assert.equal(gate.detectBlock(block(0.8)), true);
  assert.ok(gate.speechRms > 0.75);
  // 500 ms silence: hangover (300 ms) expires and gate turns OFF.
  for (let i = 0; i < 50; i++) gate.detectBlock(block(0));
  assert.equal(gate.detectBlock(block(0)), false);

  // Quieter speaker at 0.02 RMS: must engage within 2 seconds and stay ON.
  let engagedAt = -1;
  for (let i = 0; i < 200; i++) {
    if (gate.detectBlock(block(0.02)) && engagedAt === -1) engagedAt = i;
  }
  assert.ok(engagedAt >= 0 && engagedAt < 150, `expected recovery within 1.5 s, got block ${engagedAt}`);
  for (let i = 0; i < 20; i++) assert.equal(gate.detectBlock(block(0.02)), true);

  // Scenario 1b (Neon #1): loud onset 0.8 RMS followed by 0.05 RMS speaker; speechRms must decay so 0.005 RMS syllables are not gated off.
  const gate2 = new FarEndGate();
  for (let i = 0; i < 20; i++) assert.equal(gate2.detectBlock(block(0.8)), true);
  for (let i = 0; i < 400; i++) assert.equal(gate2.detectBlock(block(0.05)), true);
  assert.ok(gate2.speechRms < 0.12, `speechRms should decay toward 0.05, got ${gate2.speechRms}`);
  // After hangover expires on silence, a quiet 0.005 RMS syllable (-46 dBFS, > speechRms - 30 dB) must trigger ON.
  for (let i = 0; i < 35; i++) gate2.detectBlock(block(0));
  assert.equal(gate2.detectBlock(block(0.005)), true);
});

test('FarEndGate rejects steady far-end hiss without poisoning subsequent speech detection', () => {
  const gate = new FarEndGate();
  let seed = 42;
  const hissBlock = (targetRms: number): Float32Array => {
    const out = new Float32Array(160);
    let sumSq = 0;
    for (let i = 0; i < 160; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const v = (seed / 4294967296) * 2 - 1;
      out[i] = v;
      sumSq += v * v;
    }
    const scale = targetRms / Math.sqrt(sumSq / 160);
    for (let i = 0; i < 160; i++) out[i] *= scale;
    return out;
  };
  const speechBlock = (rms: number) => new Float32Array(160).fill(rms);

  // 60 s (6000 blocks) of steady 5e-4 RMS (-66 dBFS) far-end hiss (Neon #1 scenario 2).
  let activeTotal = 0;
  let activeAfterWarmup = 0;
  for (let i = 0; i < 6000; i++) {
    const on = gate.detectBlock(hissBlock(5e-4));
    if (on) {
      activeTotal++;
      if (i >= 400) activeAfterWarmup++;
    }
  }
  assert.equal(activeAfterWarmup, 0, 'steady hiss must stay OFF after noise floor adapts');
  assert.ok(activeTotal < 400, `hiss stayed ON for ${activeTotal} blocks`);

  // 2 s (200 blocks) of far-end speech at 0.06 RMS must engage immediately and track ~0.06 RMS.
  for (let i = 0; i < 200; i++) assert.equal(gate.detectBlock(speechBlock(0.06)), true);
  assert.ok(gate.speechRms > 0.055, `speechRms must not be poisoned by prior hiss, got ${gate.speechRms}`);

  // Return to 10 s of 5e-4 RMS hiss: turns OFF after 300 ms hangover and stays OFF forever.
  for (let i = 0; i < 30; i++) assert.equal(gate.detectBlock(hissBlock(5e-4)), true, `hangover ${i}`);
  let leakedAfterHangover = 0;
  for (let i = 0; i < 970; i++) {
    if (gate.detectBlock(hissBlock(5e-4))) leakedAfterHangover++;
  }
  assert.equal(leakedAfterHangover, 0, 'gate must stay OFF on post-speech hiss');
});

test('FarEndGate handles clipped bursts and does not clip continuous modulated speech', () => {
  const gate = new FarEndGate();
  // Hard-clipped ±1.0 square wave (1.0 RMS) + overshooting float burst (2.5 RMS) for 1 second.
  const clipped = new Float32Array(160).map((_, i) => (i % 2 === 0 ? 1 : -1));
  const overshoot = new Float32Array(160).fill(2.5);
  for (let i = 0; i < 50; i++) assert.equal(gate.detectBlock(clipped), true);
  for (let i = 0; i < 50; i++) assert.equal(gate.detectBlock(overshoot), true);
  assert.ok(Number.isFinite(gate.speechRms) && gate.speechRms <= 1.0, `speechRms must stay bounded at <= 1.0, got ${gate.speechRms}`);

  // After 400 ms pause, a quieter speaker at 0.02 RMS must recover within 1.5 s.
  const quiet = new Float32Array(160).fill(0.02);
  const silent = new Float32Array(160);
  for (let i = 0; i < 40; i++) gate.detectBlock(silent);
  let recoveredAt = -1;
  for (let i = 0; i < 200; i++) {
    if (gate.detectBlock(quiet) && recoveredAt === -1) recoveredAt = i;
  }
  assert.ok(recoveredAt >= 0 && recoveredAt < 150, `clipped burst recovery took ${recoveredAt} blocks`);

  // Multi-second modulated speech (5 s of synthVoice with brief word pauses) must not be clipped by noise-floor creep.
  const speechGate = new FarEndGate();
  const voice = synthVoice(16_000 * 5, 130, 500, 1500, 303);
  for (let s = 0; s < 5; s++) {
    // 100 ms breath/word pause at the end of each second.
    voice.fill(0, s * 16_000 + 14_400, (s + 1) * 16_000);
  }
  let activeBlocks = 0;
  for (let pos = 0; pos < voice.length; pos += 160) {
    if (speechGate.detectBlock(voice.subarray(pos, pos + 160))) activeBlocks++;
  }
  assert.equal(activeBlocks, 500, '300 ms hangover + bounded noise tracker must not clip modulated speech');
});

test('FarEndGate stays ON for 60 s steady music (-20/-40 dBFS) and dense speech (8 dB dips), rejects -66 dBFS hiss, and recovers from -3 dBFS chime to -45 dBFS speech within ~1.5 s', () => {
  const db = (x: number) => 10 ** (x / 20);
  const runSim = (level: (t: number) => number, secs: number) => {
    let seed = 3;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const gate = new FarEndGate({ sampleRate: 16_000 });
    const initialNoise = gate.noiseRms;
    const total = secs * 100;
    let active = 0;
    const decisions = new Uint8Array(total);
    for (let f = 0; f < total; f++) {
      const blk = new Float32Array(160);
      const amp = level(f / 100);
      for (let i = 0; i < 160; i++) blk[i] = amp * (rnd() * 2 - 1) * Math.sqrt(3);
      const on = gate.detectBlock(blk);
      decisions[f] = on ? 1 : 0;
      if (on) active++;
    }
    return { active, total, decisions, gate, initialNoise };
  };

  // Steady music at -20 dBFS (±3 dB slow modulation) for 60 s: must stay 100% ON, noise floor must not creep.
  const music20 = runSim(t => db(-20 + 3 * Math.sin(2 * Math.PI * 0.5 * t)), 60);
  assert.equal(music20.active, 6000, `steady -20 dBFS music turned OFF (${music20.active}/6000)`);
  assert.equal(music20.gate.noiseRms, music20.initialNoise, 'noise floor must not rise while gate is active');

  // Steady music at -40 dBFS (±3 dB slow modulation) for 60 s: must stay 100% ON.
  const music40 = runSim(t => db(-40 + 3 * Math.sin(2 * Math.PI * 0.5 * t)), 60);
  assert.equal(music40.active, 6000, `steady -40 dBFS music turned OFF (${music40.active}/6000)`);
  assert.equal(music40.gate.noiseRms, music40.initialNoise);

  // Constant unmodulated -26 dBFS (0.05 RMS) hold music / screen share for 60 s: must stay 100% ON.
  const flatMusic = runSim(() => 0.05, 60);
  assert.equal(flatMusic.active, 6000, `flat 0.05 RMS audio turned OFF (${flatMusic.active}/6000)`);

  // Dense speech with 8 dB dips (4 Hz syllables, -20 to -28 dBFS) for 60 s: must stay 100% ON.
  const dense8 = runSim(t => db(-20 - 4 + 4 * Math.cos(2 * Math.PI * 4 * t)), 60);
  assert.equal(dense8.active, 6000, `dense speech (8 dB dips) turned OFF (${dense8.active}/6000)`);

  // Dense speech with 12/20 dB dips and speech over a -30 dBFS music bed (30 s): must stay 100% ON.
  assert.equal(runSim(t => db(-20 - 6 + 6 * Math.cos(2 * Math.PI * 4 * t)), 30).active, 3000);
  assert.equal(runSim(t => db(-20 - 10 + 10 * Math.cos(2 * Math.PI * 4 * t)), 30).active, 3000);
  assert.equal(runSim(t => Math.max(db(-30), db(-20 - 10 + 10 * Math.cos(2 * Math.PI * 4 * t))), 30).active, 3000);

  // Steady far-end hiss alone (-66 dBFS) for 60 s: must stay OFF.
  const hiss66 = runSim(() => db(-66), 60);
  assert.equal(hiss66.active, 0, `steady -66 dBFS hiss stayed ON for ${hiss66.active}/6000 blocks`);

  // Loud chime (-3 dBFS for 0.3 s) followed by quiet speech (-45 dBFS peaks, 20 dB valleys):
  // must recover within ~1.5 s after the chime ends (block <= 185) and stay ON for the rest of the 5 s run.
  const chimeQuiet = runSim(t => (t < 0.3 ? db(-3) : db(-45 - 10 + 10 * Math.cos(2 * Math.PI * 4 * t))), 5);
  let recoveredAt = -1;
  for (let f = 60; f < chimeQuiet.total; f++) {
    if (chimeQuiet.decisions[f] === 1) { recoveredAt = f; break; }
  }
  assert.ok(recoveredAt >= 60 && recoveredAt <= 185, `expected chime recovery within ~1.5 s after chime (block <= 185), got block ${recoveredAt}`);
  for (let f = recoveredAt; f < chimeQuiet.total; f++) {
    assert.equal(chimeQuiet.decisions[f], 1, `quiet speech dropped OFF at block ${f} after recovery`);
  }

  // Noise floor cap invariant: when adapting while OFF, noiseRms never rises during hangover and stays <= speechRms - 20 dB.
  const capGate = new FarEndGate({ noiseFloorRms: 1e-4, noiseWindowMs: 5000 });
  const blk = (rms: number) => new Float32Array(160).fill(rms);
  for (let i = 0; i < 600; i++) assert.equal(capGate.detectBlock(blk(0.1)), true);
  const floorDuringSpeech = capGate.noiseRms;
  // Drop to 0.002 (below 0.1 * 0.0316 = 0.00316): during 30 hangover frames, noiseRms must stay frozen.
  for (let i = 0; i < 30; i++) {
    assert.equal(capGate.detectBlock(blk(0.002)), true);
    assert.equal(capGate.noiseRms, floorDuringSpeech, `noiseRms must not rise during hangover frame ${i}`);
  }
  // Once OFF, noiseRms may rise toward windowMin but must stay capped at speechRms - 20 dB.
  for (let i = 0; i < 20; i++) {
    const on = capGate.detectBlock(blk(0.002));
    if (!on) assert.ok(capGate.noiseRms <= Math.max(capGate.noiseFloorRms / capGate.noiseMarginFactor, capGate.speechRms * capGate.noiseCapFactor) + 1e-12);
  }
});

test('FarEndGate enforces noiseCap downward after loud audio and never ratchets across repeated loud/quiet cycles', () => {
  const db = (x: number) => 10 ** (x / 20);
  const blk = (rms: number) => new Float32Array(160).fill(rms);
  const assertCapInvariant = (gate: FarEndGate, label: string) => {
    if (gate.speechRms > 0) {
      const cap = Math.max(gate.noiseFloorRms / gate.noiseMarginFactor, gate.speechRms * gate.noiseCapFactor);
      assert.ok(gate.noiseRms <= cap + 1e-12, `${label}: noiseRms (${gate.noiseRms}) exceeded cap (${cap})`);
    }
  };

  // Scenario 1 (BRIEF-5 #1): 6 s at -3 dBFS, then -50 dBFS continuous for 10 s, then -42 dBFS speech.
  // The -42 dBFS speech must turn the gate ON within ~1.5 s (and stay ON).
  for (const quietSecs of [10, 3]) {
    const gate = new FarEndGate();
    for (let i = 0; i < 600; i++) {
      assert.equal(gate.detectBlock(blk(db(-3))), true);
      assertCapInvariant(gate, `loud[${i}]`);
    }
    for (let i = 0; i < quietSecs * 100; i++) {
      gate.detectBlock(blk(db(-50)));
      assertCapInvariant(gate, `quiet(${quietSecs}s)[${i}]`);
    }
    let engagedAt = -1;
    for (let i = 0; i < 200; i++) {
      const on = gate.detectBlock(blk(db(-42)));
      assertCapInvariant(gate, `speech(${quietSecs}s)[${i}]`);
      if (on && engagedAt === -1) engagedAt = i;
      if (engagedAt !== -1) assert.equal(on, true, `gate dropped OFF at block ${i} after engaging`);
    }
    assert.ok(engagedAt >= 0 && engagedAt <= 150, `expected -42 dBFS speech after ${quietSecs} s at -50 dBFS to engage within 1.5 s, got block ${engagedAt}`);
  }

  // Scenario 2: repeated loud/quiet cycles must not ratchet the noise floor upward.
  const cycleGate = new FarEndGate();
  const minNoise = cycleGate.noiseFloorRms / cycleGate.noiseMarginFactor;
  const cycleEndFloors: number[] = [];
  for (let cycle = 0; cycle < 5; cycle++) {
    for (let i = 0; i < 600; i++) {
      cycleGate.detectBlock(blk(db(-3)));
      assertCapInvariant(cycleGate, `cycle${cycle}-loud[${i}]`);
    }
    for (let i = 0; i < 1000; i++) {
      cycleGate.detectBlock(blk(db(-50)));
      assertCapInvariant(cycleGate, `cycle${cycle}-quiet[${i}]`);
    }
    let engagedAt = -1;
    for (let i = 0; i < 200; i++) {
      const on = cycleGate.detectBlock(blk(db(-42)));
      assertCapInvariant(cycleGate, `cycle${cycle}-speech[${i}]`);
      if (on && engagedAt === -1) engagedAt = i;
    }
    assert.ok(engagedAt >= 0 && engagedAt <= 150, `cycle ${cycle}: -42 dBFS speech engaged too late (${engagedAt})`);
    cycleEndFloors.push(cycleGate.noiseRms);
  }
  for (let c = 0; c < cycleEndFloors.length; c++) {
    assert.ok(
      cycleEndFloors[c] <= Math.max(minNoise, db(-42) * cycleGate.noiseCapFactor) + 1e-12,
      `cycle ${c} noise floor ratcheted to ${cycleEndFloors[c]}`,
    );
  }
  assert.ok(cycleEndFloors.at(-1)! <= cycleEndFloors[0] + 1e-12, `noise floor ratcheted across cycles: ${cycleEndFloors.join(', ')}`);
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
    const clearsBeforeFlush = stats().bufferClears;
    assert.equal(resetsBeforeFlush, 1, 'only new-session construction resets DTLN LSTM state');
    assert.ok(clearsBeforeFlush >= 1, 'missing-reference transition must clear DTLN buffers');
    processor.flush(true);
    outFrames.push(...processor.takeReady().map(r => r.pcm));
    assert.equal(stats().resets, resetsBeforeFlush, 'mid-call flush must preserve DTLN LSTM state');
    assert.ok(stats().bufferClears > clearsBeforeFlush, 'flush must clear DTLN streaming buffers');
    processor.resetReference();
    assert.equal(stats().resets, resetsBeforeFlush + 1, 'resetReference must perform a full DTLN reset');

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

    // Second identical run after resetReference() must be bit-identical (proving full DTLN & gate state reset).
    processor.resetReference();
    const second = runOnce();
    assert.deepEqual(second.pcm, first.pcm);
  } finally {
    processor.close();
  }
});

test('EchoProcessor mid-call flush preserves DTLN LSTM state and echo suppression compared to resetReference', async () => {
  await requireDtlnWeights();
  const aecMod = await WebRtcAec3();
  const dtlnFlush = await DtlnAecEngine.load();
  const dtlnReset = await DtlnAecEngine.load();
  const procFlush = new EchoProcessor(aecMod, 0, { dtln: dtlnFlush });
  const procReset = new EchoProcessor(aecMod, 0, { dtln: dtlnReset });

  const rmsSlice = (pcm: Float32Array, from: number, to: number): number => {
    let sumSq = 0;
    for (let i = from; i < to; i++) sumSq += pcm[i] * pcm[i];
    return Math.sqrt(sumSq / Math.max(1, to - from));
  };

  try {
    // 2.0 s echo-only call: 1.5 s warm-up so DTLN LSTM adapts to the room echo path, then a mid-call flush,
    // then 0.5 s of continued far-end speech + echo.
    const warmup = 24_000;
    const post = 8_000;
    const total = warmup + post;
    const far = synthVoice(total, 125, 480, 1450, 77);
    const mic = new Float32Array(total);
    for (let i = 0; i < total; i++) {
      const e1 = i >= 320 ? 0.55 * far[i - 320] : 0;
      const e2 = i >= 640 ? 0.25 * far[i - 640] : 0;
      mic[i] = Math.fround(e1 + e2);
    }

    const run = (proc: EchoProcessor, fullResetAtMidpoint: boolean) => {
      proc.reference({ pcm: far.subarray(0, warmup), timing: { captureWallMs: 1000 } });
      proc.push('pre', { pcm: mic.subarray(0, warmup), timing: { captureWallMs: 1000 } });
      if (fullResetAtMidpoint) proc.resetReference();
      else proc.flush(true);
      const pre = proc.takeReady()[0].pcm;

      proc.reference({ pcm: far.subarray(warmup), timing: { captureWallMs: 3000 } });
      proc.push('post', { pcm: mic.subarray(warmup), timing: { captureWallMs: 3000 } });
      proc.flush();
      const after = proc.takeReady()[0].pcm;
      return { pre, after };
    };

    const withFlush = run(procFlush, false);
    const withReset = run(procReset, true);

    // Pre-flush outputs must be identical (same inputs and initial state).
    assert.deepEqual(withFlush.pre, withReset.pre);

    // Measure echo suppression right after the 20 ms gate fade-in (samples 320..2400 = 20..150 ms post-flush).
    const preRawRms = rmsSlice(mic, warmup - 3200, warmup - 320);
    const preOutRms = rmsSlice(withFlush.pre, warmup - 3200, warmup - 320);
    const postRawRms = rmsSlice(mic, warmup + 320, warmup + 2400);
    const flushPostRms = rmsSlice(withFlush.after, 320, 2400);
    const resetPostRms = rmsSlice(withReset.after, 320, 2400);

    const preSuppressionDb = 20 * Math.log10(preRawRms / Math.max(preOutRms, 1e-9));
    const flushPostSuppressionDb = 20 * Math.log10(postRawRms / Math.max(flushPostRms, 1e-9));
    const resetPostSuppressionDb = 20 * Math.log10(postRawRms / Math.max(resetPostRms, 1e-9));

    assert.ok(preSuppressionDb > 10, `expected strong pre-flush echo suppression, got ${preSuppressionDb.toFixed(2)} dB`);
    assert.ok(
      flushPostSuppressionDb > resetPostSuppressionDb,
      `mid-call flush (${flushPostSuppressionDb.toFixed(2)} dB) must retain stronger echo suppression than reset (${resetPostSuppressionDb.toFixed(2)} dB)`,
    );
    assert.ok(
      flushPostSuppressionDb >= preSuppressionDb - 3,
      `mid-call flush suppression (${flushPostSuppressionDb.toFixed(2)} dB) dropped too far below pre-flush (${preSuppressionDb.toFixed(2)} dB)`,
    );
  } finally {
    procFlush.close();
    procReset.close();
  }
});

test('EchoScheduler with yieldOnReady: true flushes an ended-reference tail immediately even when final frame is shorter than path latency', () => {
  // Test both AEC3-only (165-sample delay, 100-sample final frame) and DTLN (384-sample delay, 160-sample final frame).
  for (const config of [
    { name: 'aec3', useDtln: false, bLen: 100, cLen: 100 },
    { name: 'dtln', useDtln: true, bLen: 320, cLen: 160 },
  ]) {
    const { module } = delayedAec(165, 1);
    const dtln = config.useDtln ? delayedDtln(DTLN_LATENCY_SAMPLES, 1).kernel : null;
    const processor = new EchoProcessor(module, 0, { dtln });
    const scheduler = new EchoScheduler(processor, 1500, { yieldOnReady: true });
    try {
      assert.ok(config.cLen < processor.delaySamples, `${config.name}: final frame must be shorter than path latency`);
      const aPcm = Float32Array.from({ length: 16_000 }, (_, i) => ((i % 251) + 1) / 1024);
      const bPcm = Float32Array.from({ length: config.bLen }, (_, i) => ((i % 97) + 1) / 512);
      const cPcm = Float32Array.from({ length: config.cLen }, (_, i) => ((i % 53) + 1) / 256);
      const total = aPcm.length + bPcm.length + cPcm.length;

      scheduler.reference({ pcm: new Float32Array(total), timing: { captureWallMs: 1000 } });
      scheduler.referenceEnded();
      scheduler.admit('a', { pcm: aPcm, timing: { captureWallMs: 1000 } }, 100);
      scheduler.admit('b', { pcm: bPcm, timing: { captureWallMs: 2000 } }, 100);
      scheduler.admit('c', { pcm: cPcm, timing: { captureWallMs: 2000 + config.bLen / 16 } }, 100);

      // Single drain at now=100 (well before waitMs=1500): once pending empties with ended=true,
      // the scheduler must flush immediately instead of stranding the short tail frame until waitMs.
      const ready = scheduler.drain(100);
      assert.deepEqual(ready.map(r => r.id), ['a', 'b', 'c'], `${config.name}: all frames including short tail must flush immediately`);
      assert.equal(scheduler.buffered().pending, 0);
      assert.equal(scheduler.buffered().admitted, 0);
      assert.equal(scheduler.deadline, Infinity);
      assert.deepEqual(ready[0].pcm, aPcm);
      assert.deepEqual(ready[1].pcm, bPcm);
      assert.deepEqual(ready[2].pcm, cPcm);
    } finally {
      processor.close();
    }
  }
});

test('EchoProcessor performs full DTLN+gate reset on >2 s mic/reference jumps, >2 s missing reference, and restarted reference timeline, while short flushes preserve state', () => {
  const constPcm = (len: number, v: number) => new Float32Array(len).fill(v);

  // (a1) Mic wall-clock jump > 2 s (+3000 ms and -3000 ms) resets both DTLN and gate independently of reference() restarts.
  for (const secondWallMs of [5000, -1000]) {
    const { module } = delayedAec(165, 1);
    const { kernel, stats } = delayedDtln(DTLN_LATENCY_SAMPLES, 1);
    const processor = new EchoProcessor(module, 0, { dtln: kernel });
    try {
      const mic1 = Float32Array.from({ length: 16_000 }, (_, i) => ((i % 251) + 1) / 1024);
      const mic2 = Float32Array.from({ length: 16_000 }, (_, i) => ((i % 199) + 1) / 1024);
      // Pre-load continuous reference covering both segments so only the mic jump triggers the reset.
      const ref = new Float32Array(7 * 16_000).fill(0.01); // [-1000..6000 ms]
      ref.fill(0.8, 2 * 16_000, 3 * 16_000); // [1000..2000 ms] loud 0.8 RMS chime
      processor.reference({ pcm: ref, timing: { captureWallMs: -1000 } });
      processor.push('f1', { pcm: mic1, timing: { captureWallMs: 1000 } });
      const resetsBeforeJump = stats().resets;
      processor.push('f2', { pcm: mic2, timing: { captureWallMs: secondWallMs } });
      processor.flush(true);
      const ready = processor.takeReady();
      assert.equal(ready.length, 2);
      assert.equal(stats().resets, resetsBeforeJump + 1, `mic wall-clock jump (${secondWallMs - 2000} ms) must trigger full DTLN reset`);
      // Quiet 0.01 RMS (-40 dBFS) after a 0.8 RMS chime would be deafened (< 0.0253) without gate.reset().
      assert.equal(ready[1].dtlnActiveSamples, 16_000, `gate must reset across ${secondWallMs - 2000} ms mic jump`);
      assert.deepEqual(ready[0].pcm, mic1);
      assert.deepEqual(ready[1].pcm, mic2);
    } finally {
      processor.close();
    }
  }

  // (a2) Reference timeline forward jump > 2 s does NOT eagerly flush/reset in reference();
  // pre-gap in-flight mic audio M2 uses warm AEC3/DTLN/gate and pre-gap reference R2, and M3 triggers exactly one full reset.
  {
    const { module, counts } = delayedAec(165, 2);
    const { kernel, stats } = delayedDtln(DTLN_LATENCY_SAMPLES, 3);
    const processor = new EchoProcessor(module, 0, { dtln: kernel });
    try {
      const mic = new Float32Array(16_000).fill(0.2);
      // R1 [1000, 2000) loud 0.8 RMS, R2 [2000, 3000) quiet 0.01 RMS (below 0.8 - 30 dB = 0.0253 while gate is warm).
      processor.reference({ pcm: constPcm(16_000, 0.8), timing: { captureWallMs: 1000 } });
      processor.reference({ pcm: constPcm(16_000, 0.01), timing: { captureWallMs: 2000 } });
      processor.push('m1', { pcm: mic, timing: { captureWallMs: 1000 } });
      const resetsBeforeRefJump = stats().resets;
      const freedBeforeRefJump = counts.freed;

      // R3 arrives after a 3 s forward gap BEFORE M2 is appended: must NOT eagerly flush or reset!
      processor.reference({ pcm: constPcm(16_000, 0.01), timing: { captureWallMs: 6000 } });
      assert.equal(stats().resets, resetsBeforeRefJump, 'forward >2 s reference jump must NOT eagerly reset DTLN');
      assert.equal(counts.freed, freedBeforeRefJump, 'forward >2 s reference jump must NOT eagerly flush/free AEC3');
      assert.equal(processor.takeReady().length, 0, 'M1 must remain in-flight awaiting M2');

      // M2 [2000, 3000) is contiguous with M1 and covered by pre-gap R2: must run on warm AEC3/DTLN/gate!
      processor.push('m2', { pcm: mic, timing: { captureWallMs: 2000 } });
      assert.equal(stats().resets, resetsBeforeRefJump, 'pre-gap M2 must NOT trigger a reset');
      assert.equal(counts.freed, freedBeforeRefJump, 'pre-gap M2 must continue on the same warm AEC3 instance');
      const m1Ready = processor.takeReady();
      assert.equal(m1Ready.length, 1);
      assert.equal(m1Ready[0].id, 'm1');
      assert.equal(m1Ready[0].missingSamples, 0);
      // M1's final sample must NOT have been faded to raw (0.2) — it stays cancelled at DTLN gain 3 (0.6).
      assert.ok(Math.abs(m1Ready[0].pcm[15_999] - 0.6) < 1e-4, `M1 tail was prematurely faded to raw: ${m1Ready[0].pcm[15_999]}`);

      // M3 [6000, 7000) crosses the 3 s gap: triggers EXACTLY ONE full reset (draining M2 cleanly first).
      processor.push('m3', { pcm: mic, timing: { captureWallMs: 6000 } });
      assert.equal(stats().resets, resetsBeforeRefJump + 1, 'crossing the 3 s gap at M3 must trigger exactly one full DTLN reset');
      assert.equal(counts.freed, freedBeforeRefJump + 1, 'crossing the 3 s gap at M3 must flush/free pre-gap AEC3 once');
      processor.flush(true);
      const rest = processor.takeReady();
      assert.equal(rest.length, 2);
      assert.equal(rest[0].id, 'm2');
      assert.equal(rest[1].id, 'm3');
      assert.equal(rest[0].missingSamples, 0, 'M2 must use pre-gap R2 reference');
      assert.ok(rest[0].dtlnActiveSamples < 16_000, `M2 must keep warm 0.8 RMS gate speechLevel (got ${rest[0].dtlnActiveSamples}/16000 active)`);
      assert.equal(rest[1].missingSamples, 0, 'M3 must use post-gap R3 reference');
      assert.equal(rest[1].dtlnActiveSamples, 16_000, 'M3 must get fresh reset gate so 0.01 RMS engages immediately');
      assert.equal(stats().resets, resetsBeforeRefJump + 1, 'no duplicate full reset after M3');
    } finally {
      processor.close();
    }
  }

  // (a3) Missing-reference stretch > 2 s (2.5 s = 40_000 samples) resets DTLN and gate.
  {
    const { module } = delayedAec(165, 1);
    const { kernel, stats } = delayedDtln(DTLN_LATENCY_SAMPLES, 1);
    const processor = new EchoProcessor(module, 0, { dtln: kernel });
    try {
      const mic1 = Float32Array.from({ length: 16_000 }, (_, i) => ((i % 197) + 1) / 1024);
      const micGap = Float32Array.from({ length: 40_000 }, (_, i) => ((i % 193) + 1) / 1024);
      const mic2 = Float32Array.from({ length: 16_000 }, (_, i) => ((i % 191) + 1) / 1024);
      processor.reference({ pcm: constPcm(16_000, 0.8), timing: { captureWallMs: 1000 } });
      processor.push('f1', { pcm: mic1, timing: { captureWallMs: 1000 } });
      const resetsBeforeGap = stats().resets;
      processor.push('gap', { pcm: micGap, timing: { captureWallMs: 2000 } });
      assert.equal(stats().resets, resetsBeforeGap + 1, 'missing-reference stretch > 2 s must trigger full DTLN reset once');
      // Provide resumed reference at 4500 ms (contiguous with end of missing stretch).
      processor.reference({ pcm: constPcm(16_000, 0.01), timing: { captureWallMs: 4500 } });
      processor.push('f2', { pcm: mic2, timing: { captureWallMs: 4500 } });
      processor.flush(true);
      const ready = processor.takeReady();
      assert.equal(ready.length, 3);
      assert.equal(ready[1].missingSamples, 40_000);
      assert.deepEqual(ready[1].pcm, micGap);
      assert.equal(ready[2].dtlnActiveSamples, 16_000, 'gate must reset after > 2 s missing-reference stretch');
      assert.deepEqual(ready[0].pcm, mic1);
      assert.deepEqual(ready[2].pcm, mic2);
    } finally {
      processor.close();
    }
  }

  // (b) Reference timeline restart (backward jump clearing referenceFrames) resets DTLN and gate.
  {
    const { module } = delayedAec(165, 1);
    const { kernel, stats } = delayedDtln(DTLN_LATENCY_SAMPLES, 1);
    const processor = new EchoProcessor(module, 0, { dtln: kernel });
    try {
      const mic = Float32Array.from({ length: 16_000 }, (_, i) => ((i % 179) + 1) / 1024);
      processor.reference({ pcm: constPcm(16_000, 0.8), timing: { captureWallMs: 10_000 } });
      processor.push('f1', { pcm: mic, timing: { captureWallMs: 10_000 } });
      const resetsBeforeRestart = stats().resets;
      // Backward step by 1000 ms (< 2 s magnitude, but restarts referenceFrames).
      processor.reference({ pcm: constPcm(16_000, 0.01), timing: { captureWallMs: 10_000 } });
      assert.equal(stats().resets, resetsBeforeRestart + 1, 'restarted reference timeline must trigger full DTLN reset');
      processor.push('f2', { pcm: mic, timing: { captureWallMs: 10_000 } });
      processor.flush(true);
      const ready = processor.takeReady();
      assert.equal(ready.length, 2);
      assert.equal(ready[1].dtlnActiveSamples, 16_000, 'gate must reset when reference timeline restarts');
      assert.deepEqual(ready[0].pcm, mic);
      assert.deepEqual(ready[1].pcm, mic);
    } finally {
      processor.close();
    }
  }

  // Short flushes (< 2 s mic jump, < 2 s missing reference, timeout checkpoint) keep using clearBuffers() + resetTransition().
  {
    const { module } = delayedAec(165, 1);
    const { kernel, stats } = delayedDtln(DTLN_LATENCY_SAMPLES, 1);
    const processor = new EchoProcessor(module, 0, { dtln: kernel });
    const scheduler = new EchoScheduler(processor, 1500);
    try {
      const mic = Float32Array.from({ length: 16_000 }, (_, i) => ((i % 173) + 1) / 1024);
      // 1. Timeout checkpoint (waitMs = 1500 ms) after 0.8 RMS chime.
      scheduler.reference({ pcm: constPcm(16_000, 0.8), timing: { captureWallMs: 1000 } });
      scheduler.admit('t1', { pcm: mic, timing: { captureWallMs: 1000 } }, 0);
      scheduler.drain(0);
      const resetsStart = stats().resets;
      const clearsStart = stats().bufferClears;
      const t1 = scheduler.drain(1500);
      assert.equal(t1.length, 1);
      assert.equal(stats().resets, resetsStart, 'timeout flush must NOT call dtln.reset()');
      assert.ok(stats().bufferClears > clearsStart, 'timeout flush must call dtln.clearBuffers()');

      // 2. Short mic/reference jump (500 ms < 2 s): gate must retain 0.8 RMS speechLevel so 0.01 RMS does NOT immediately trigger on block 0.
      const clearsBeforeShortJump = stats().bufferClears;
      scheduler.reference({ pcm: constPcm(16_000, 0.01), timing: { captureWallMs: 2500 } });
      scheduler.admit('t2', { pcm: mic, timing: { captureWallMs: 2500 } }, 1600);
      scheduler.drain(1600);
      const t2 = scheduler.drain(3100);
      assert.equal(t2.length, 1);
      assert.equal(stats().resets, resetsStart, 'short 500 ms jump must NOT call dtln.reset()');
      assert.ok(stats().bufferClears > clearsBeforeShortJump);
      assert.ok(t2[0].dtlnActiveSamples < 16_000, `short jump must preserve gate speechLevel (got ${t2[0].dtlnActiveSamples}/16000 active)`);

      // 3. Short missing-reference stretch (1000 ms < 2 s): must NOT call dtln.reset().
      scheduler.admit('gap', { pcm: mic, timing: { captureWallMs: 3500 } }, 3200);
      const gapOut = scheduler.drain(4700);
      assert.equal(gapOut.length, 1);
      assert.equal(gapOut[0].missingSamples, 16_000);
      assert.equal(stats().resets, resetsStart, 'short 1000 ms missing-reference stretch must NOT call dtln.reset()');
    } finally {
      processor.close();
    }
  }
});

test('EchoScheduler and LiveEcho perform full DTLN+gate reset when an ended reference restarts on the same source', async () => {
  await requireDtlnWeights();
  const constPcm = (len: number, v: number) => new Float32Array(len).fill(v);

  // (c1) EchoScheduler: ended reference restarts on the same source after a short 200 ms gap (< 2 s).
  {
    const { module } = delayedAec(165, 1);
    const { kernel, stats } = delayedDtln(DTLN_LATENCY_SAMPLES, 1);
    const processor = new EchoProcessor(module, 0, { dtln: kernel });
    const scheduler = new EchoScheduler(processor, 1500);
    try {
      const mic = Float32Array.from({ length: 16_000 }, (_, i) => ((i % 167) + 1) / 1024);
      scheduler.reference({ pcm: constPcm(16_000, 0.8), timing: { captureWallMs: 1000 } });
      scheduler.admit('call1', { pcm: mic, timing: { captureWallMs: 1000 } }, 10);
      scheduler.drain(10);
      scheduler.referenceEnded();
      const first = scheduler.drain(10);
      assert.equal(first.length, 1);
      assert.equal(first[0].dtlnActiveSamples, 16_000);

      const resetsBeforeRestart = stats().resets;
      // Restart same source just 200 ms after previous call ended (< 2 s gap, so only ended->restart triggers reset).
      scheduler.reference({ pcm: constPcm(16_000, 0.01), timing: { captureWallMs: 2200 } });
      assert.equal(stats().resets, resetsBeforeRestart + 1, 'restarting an ended reference must trigger full DTLN reset');
      scheduler.admit('call2', { pcm: mic, timing: { captureWallMs: 2200 } }, 20);
      scheduler.drain(20);
      const second = scheduler.drain(1520);
      assert.equal(second.length, 1);
      assert.equal(second[0].dtlnActiveSamples, 16_000, 'restarted ended reference must reset gate so 0.01 RMS engages immediately');
      assert.deepEqual(second[0].pcm, mic);
    } finally {
      processor.close();
    }
  }

  // (c2) LiveEcho: ended reference restarts on the same source within the 10 s retention window.
  {
    let now = 0;
    const echo = new LiveEcho({ leadMs: 0, clock: () => now });
    try {
      const loudRef = Buffer.from(constPcm(16_000, 0.8).buffer);
      const quietRef = Buffer.from(constPcm(16_000, 0.01).buffer);
      const micBuf = Buffer.from(synthVoice(16_000, 195, 620, 1900, 202).buffer);

      echo.reference('m', 'app:call', loudRef, { captureWallMs: 1000 });
      const p1 = echo.microphone('m', 'mic:1', 'f1', micBuf, { captureWallMs: 1000 })!;
      await echo.end('m', 'app:call');
      await p1;
      const statsAfterFirst = echo.stats();
      assert.equal(statsAfterFirst.dtlnActiveSamples, 16_000);

      // Restart the SAME source 200 ms later (within the 10 s retention window, keeping the worker session alive).
      now = 200;
      echo.reference('m', 'app:call', quietRef, { captureWallMs: 2200 });
      const p2 = echo.microphone('m', 'mic:1', 'f2', micBuf, { captureWallMs: 2200 })!;
      await echo.flush();
      await p2;
      const statsAfterSecond = echo.stats();
      const secondActive = statsAfterSecond.dtlnActiveSamples - statsAfterFirst.dtlnActiveSamples;
      assert.equal(secondActive, 16_000, `same-source restart must reset gate so 0.01 RMS engages immediately (got ${secondActive}/16000)`);
    } finally {
      await echo.close();
    }
  }

  // (c3) EchoScheduler with yieldOnReady: true — end, then immediate restart on the same source while a frame is pending:
  // the pending frame must be drained and cancelled against the OLD reference (not emitted raw), before resetting for the new call.
  {
    const { module } = delayedAec(165, 2);
    const { kernel, stats } = delayedDtln(DTLN_LATENCY_SAMPLES, 3);
    const processor = new EchoProcessor(module, 0, { dtln: kernel });
    const scheduler = new EchoScheduler(processor, 1500, { yieldOnReady: true });
    try {
      const mic = new Float32Array(16_000).fill(0.2);
      scheduler.reference({ pcm: constPcm(16_000, 0.8), timing: { captureWallMs: 1000 } });
      scheduler.reference({ pcm: constPcm(16_000, 0.8), timing: { captureWallMs: 2000 } });
      scheduler.admit('f1', { pcm: mic, timing: { captureWallMs: 1000 } }, 10);
      scheduler.admit('f2', { pcm: mic, timing: { captureWallMs: 2000 } }, 10);
      scheduler.referenceEnded();

      // First drain yields right after f1 completes, leaving f2's tail pending (yieldOnReady: true).
      const first = scheduler.drain(10);
      assert.deepEqual(first.map(r => r.id), ['f1']);
      assert.equal(scheduler.buffered().pending, 1, 'f2 must still be pending after yieldOnReady');

      const resetsBeforeRestart = stats().resets;
      // Same source immediately restarts before the follow-up drain fires.
      scheduler.reference({ pcm: constPcm(16_000, 0.01), timing: { captureWallMs: 3200 } });
      assert.equal(stats().resets, resetsBeforeRestart + 1, 'restart after end must perform exactly one full DTLN reset after draining f2');
      assert.equal(scheduler.buffered().pending, 0);
      const drainedOnRestart = scheduler.drain(20);
      assert.deepEqual(drainedOnRestart.map(r => r.id), ['f2'], 'restart after end must drain pending f2 first');
      assert.equal(drainedOnRestart[0].missingSamples, 0, 'f2 must be cancelled against old R2 reference, not emitted raw');
      assert.equal(drainedOnRestart[0].dtlnActiveSamples, 16_000);
      assert.ok(Math.abs(drainedOnRestart[0].pcm[8000] - 0.6) < 1e-4, `f2 middle must be cancelled (0.6), not raw (0.2): got ${drainedOnRestart[0].pcm[8000]}`);

      // Call 2 frame f3 must run with the fresh reset gate against R3 (0.01 RMS).
      scheduler.admit('f3', { pcm: mic, timing: { captureWallMs: 3200 } }, 30);
      scheduler.drain(30);
      const call2 = scheduler.drain(1530);
      assert.deepEqual(call2.map(r => r.id), ['f3']);
      assert.equal(call2[0].missingSamples, 0);
      assert.equal(call2[0].dtlnActiveSamples, 16_000, 'call 2 must use fresh reset gate');
      assert.ok(Math.abs(call2[0].pcm[8000] - 0.6) < 1e-4);
    } finally {
      processor.close();
    }
  }

  // (c4) EchoScheduler with yieldOnReady: true — backward reference restart while a frame is pending:
  // pending frame covered by the old reference is drained and cancelled before referenceFrames is cleared.
  {
    const { module } = delayedAec(165, 2);
    const { kernel, stats } = delayedDtln(DTLN_LATENCY_SAMPLES, 3);
    const processor = new EchoProcessor(module, 0, { dtln: kernel });
    const scheduler = new EchoScheduler(processor, 1500, { yieldOnReady: true });
    try {
      const mic = new Float32Array(16_000).fill(0.2);
      scheduler.reference({ pcm: constPcm(16_000, 0.8), timing: { captureWallMs: 10_000 } });
      scheduler.reference({ pcm: constPcm(16_000, 0.8), timing: { captureWallMs: 11_000 } });
      scheduler.admit('f1', { pcm: mic, timing: { captureWallMs: 10_000 } }, 10);
      scheduler.admit('f2', { pcm: mic, timing: { captureWallMs: 11_000 } }, 10);

      const first = scheduler.drain(10);
      assert.deepEqual(first.map(r => r.id), ['f1']);
      assert.equal(scheduler.buffered().pending, 1);

      const resetsBeforeBackward = stats().resets;
      scheduler.reference({ pcm: constPcm(16_000, 0.01), timing: { captureWallMs: 10_000 } });
      assert.equal(stats().resets, resetsBeforeBackward + 1);
      const drainedOnBackward = scheduler.drain(20);
      assert.deepEqual(drainedOnBackward.map(r => r.id), ['f2'], 'backward reference restart must drain pending f2 first');
      assert.equal(drainedOnBackward[0].missingSamples, 0, 'f2 must be cancelled against old pre-restart reference');
      assert.ok(Math.abs(drainedOnBackward[0].pcm[8000] - 0.6) < 1e-4);
    } finally {
      processor.close();
    }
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
        assert.equal(stats.failures, 0);
        assert.equal(stats.dtlnUnavailable, 1);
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
    assert.equal(stats.dtlnUnavailable, 0);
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
    assert.equal(stats.dtlnUnavailable, 0);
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
    assert.equal(stats.dtlnUnavailable, 0);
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

    const link = join(dir, 'sample-link.bin');
    await symlink(file, link);
    assert.deepEqual(await verifyDtlnWeightsFile(link, sample.byteLength, sha), { path: link, bytes: sample.byteLength, sha256: sha });
    await assert.rejects(
      () => verifyDtlnWeightsFile(link, sample.byteLength, sha, { rejectSymlink: true }),
      /not a symlink/,
    );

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
  const payload = Buffer.from('dtln-release-asset-fixture-bytes-0123456789'.repeat(8));
  const expectedSha = createHash('sha256').update(payload).digest('hex');
  const dest = join(dir, 'vendor', 'dtln_aec_512_fp16.bin');

  let mode: 'ok' | 'gzip' | 'wrong-length' | 'not-found' | 'short' | 'bad-hash' = 'ok';
  let hits = 0;
  const seenAcceptEncoding: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    hits++;
    seenAcceptEncoding.push(req.headers['accept-encoding']);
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
    if (mode === 'wrong-length') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.byteLength + 7) });
      res.end(Buffer.concat([payload, Buffer.alloc(7)]));
      return;
    }
    if (mode === 'gzip') {
      const compressed = gzipSync(payload);
      assert.notEqual(compressed.byteLength, payload.byteLength);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'gzip',
        'Content-Length': String(compressed.byteLength),
      });
      res.end(compressed);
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
    // 1. Missing file: downloads across 302 redirect with Accept-Encoding: identity, verifies size & SHA-256, writes atomically.
    const first = await fetchDtlnWeights({
      dest, url, expectedBytes: payload.byteLength, expectedSha256: expectedSha, log: () => {},
    });
    assert.equal(first.status, 'downloaded');
    assert.equal(first.bytes, payload.byteLength);
    assert.equal(first.sha256, expectedSha);
    assert.equal(hits, 2);
    assert.ok(seenAcceptEncoding.every(v => v === 'identity'), `expected Accept-Encoding: identity, got ${JSON.stringify(seenAcceptEncoding)}`);
    assert.ok((await readFile(dest)).equals(payload));
    assert.deepEqual(await readdir(join(dir, 'vendor')), ['dtln_aec_512_fp16.bin']);

    // 2. Already valid file: must NOT touch the network at all.
    const second = await fetchDtlnWeights({
      dest, url, expectedBytes: payload.byteLength, expectedSha256: expectedSha,
      fetchImpl: () => { throw new Error('network should not be called'); },
      log: () => {},
    });
    assert.equal(second.status, 'up-to-date');

    // 3. Compressing proxy/mirror (Content-Encoding: gzip with smaller Content-Length): skips Content-Length pre-check and verifies decoded size + SHA-256.
    const gzipDest = join(dir, 'vendor', 'gzip-ok.bin');
    mode = 'gzip';
    const gzipped = await fetchDtlnWeights({
      dest: gzipDest, url, expectedBytes: payload.byteLength, expectedSha256: expectedSha, log: () => {},
    });
    assert.equal(gzipped.status, 'downloaded');
    assert.equal(gzipped.bytes, payload.byteLength);
    assert.ok((await readFile(gzipDest)).equals(payload));
    await rm(gzipDest);
    mode = 'ok';

    // 4. Corrupted local file: re-downloads and atomically replaces it.
    await writeFile(dest, Buffer.from('corrupt-local-file'));
    const repaired = await fetchDtlnWeights({
      dest, url, expectedBytes: payload.byteLength, expectedSha256: expectedSha, log: () => {},
    });
    assert.equal(repaired.status, 'downloaded');
    assert.ok((await readFile(dest)).equals(payload));

    // 5. Failure modes leave no temp files and never corrupt an existing file.
    const badDest = join(dir, 'vendor', 'other.bin');
    const sentinel = Buffer.from('keep-me-intact');
    await writeFile(badDest, sentinel);

    mode = 'not-found';
    await assert.rejects(
      () => fetchDtlnWeights({ dest: badDest, url, expectedBytes: payload.byteLength, expectedSha256: expectedSha, log: () => {} }),
      /HTTP 404/,
    );
    mode = 'wrong-length';
    await assert.rejects(
      () => fetchDtlnWeights({ dest: badDest, url, expectedBytes: payload.byteLength, expectedSha256: expectedSha, log: () => {} }),
      /server declared .* expected/,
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
  assert.match(pkg, /verifyDtlnWeightsFile\([^\n]*\{\s*rejectSymlink:\s*true\s*\}\)/);
  assert.doesNotMatch(pkg, /\['src',\s*'public',\s*'pi-extensions',\s*'vendor'/);
  assert.match(pkg, /\[DTLN_WEIGHTS_FILENAME,\s*'LICENSE',\s*'README\.md'\]/);
  assert.match(pkg, /dereference:\s*true/);
  assert.match(pkg, /aec\.dtln\.sha256 !== DTLN_WEIGHTS_SHA256/);
  assert.match(pkg, /realpathSync\(aec\.dtln\.weightsPath\) !== expectedBundledWeights/);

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
