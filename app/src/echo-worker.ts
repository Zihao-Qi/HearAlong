// AEC, DTLN-aec, latency buffering and reference waiting run only in this owned worker.
import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import WebRtcAec3 from '@ennuicastr/webrtcaec3.js';
import { DtlnAecEngine, DTLN_BLOCK_LEN, DTLN_WEIGHTS_SHA256, defaultDtlnWeightsPath } from './dtln-aec.ts';
import { EchoProcessor, type TimedAudio, type EchoOutput } from './echo-timeline.ts';
import { EchoScheduler } from './echo-scheduler.ts';

if (!parentPort) throw new Error('AEC requires a worker thread.');
const port = parentPort, module = await WebRtcAec3();
const dtlnRequested = workerData.dtln !== false;
const dtlnWeightsPath = typeof workerData.dtlnWeightsPath === 'string' ? workerData.dtlnWeightsPath : defaultDtlnWeightsPath();
let dtln: DtlnAecEngine | null = null;
let dtlnError: string | undefined;
if (dtlnRequested) {
  try {
    dtln = await DtlnAecEngine.load(dtlnWeightsPath);
  } catch (error) {
    dtlnError = error instanceof Error ? error.message : String(error);
  }
}
const processor = new EchoProcessor(module, workerData.leadMs ?? 0, { dtln });
if (workerData.selfTest) {
  const pcm = new Float32Array(160); pcm[159] = 0.5;
  processor.reference({ pcm: new Float32Array(1600), timing: { captureWallMs: 1000 } });
  processor.push('smoke', { pcm, timing: { captureWallMs: 1000 } }); processor.flush();
  const result = processor.takeReady()[0];
  processor.close();
  let dtlnSelfTest: Record<string, unknown>;
  if (dtln) {
    dtln.reset();
    const mic = new Float32Array(DTLN_BLOCK_LEN), ref = new Float32Array(DTLN_BLOCK_LEN);
    for (let i = 0; i < DTLN_BLOCK_LEN; i++) {
      ref[i] = 0.1 * Math.sin(i * 0.15);
      mic[i] = 0.05 * Math.sin(i * 0.07) + 0.5 * ref[i];
    }
    const start = performance.now();
    const out = dtln.process(mic, ref);
    const dtlnMs = performance.now() - start;
    dtln.reset();
    dtlnSelfTest = {
      enabled: true,
      weightsPath: dtlnWeightsPath,
      sha256: DTLN_WEIGHTS_SHA256,
      latencySamples: dtln.latencySamples,
      samples: out.length,
      finite: out.every(Number.isFinite),
      computeMs: dtlnMs,
    };
  } else {
    dtlnSelfTest = { enabled: false, weightsPath: dtlnWeightsPath, ...(dtlnError ? { error: dtlnError } : {}) };
  }
  port.postMessage({
    kind: 'self-test',
    wasmPath: createRequire(import.meta.url).resolve('@ennuicastr/webrtcaec3.js/dist/webrtcaec3-0.3.0.wasm'),
    samples: result.pcm.length,
    finite: result.pcm.every(Number.isFinite),
    delaySamples: processor.delaySamples,
    tail: result.pcm[159],
    dtln: dtlnSelfTest,
  });
  port.close();
} else {
  type Message = (TimedAudio & { kind: 'microphone'; id: string; receivedAt: number }) | (TimedAudio & { kind: 'reference' })
    | { kind: 'switch'; audio: TimedAudio[] } | { kind: 'reference-ended' } | { kind: 'flush' | 'finish'; request?: number; fadeToRaw?: boolean };
  const scheduler = new EchoScheduler(processor, workerData.waitMs, { yieldOnReady: true });
  let timer: NodeJS.Timeout | undefined, immediate: NodeJS.Immediate | undefined, computeMs = 0;
  const emit = (results: EchoOutput[]) => {
    if (!results.length) return;
    const samples = results.reduce((sum, result) => sum + result.pcm.length, 0);
    const dtlnCompute = processor.takeDtlnComputeMs();
    const dtlnTotal = results.reduce((sum, result) => sum + result.dtlnSamples, 0);
    for (const result of results) {
      port.postMessage({
        kind: 'audio',
        ...result,
        computeMs: samples ? computeMs * result.pcm.length / samples : 0,
        dtlnFrames: result.dtlnSamples > 0 ? 1 : 0,
        dtlnComputeMs: dtlnTotal ? dtlnCompute * result.dtlnSamples / dtlnTotal : (samples ? dtlnCompute * result.pcm.length / samples : 0),
      }, [result.pcm.buffer]);
    }
    computeMs = 0;
  };
  const drain = (force = false, fadeToRaw = false) => {
    clearTimeout(timer);
    if (immediate) { clearImmediate(immediate); immediate = undefined; }
    const start = performance.now(), results = scheduler.drain(performance.now(), force, fadeToRaw);
    computeMs += performance.now() - start; emit(results);
    const now = performance.now();
    if (!force && scheduler.hasRunnable(now)) immediate = setImmediate(() => drain());
    else if (Number.isFinite(scheduler.deadline)) timer = setTimeout(() => drain(), Math.max(1, scheduler.deadline - now));
  };
  port.on('message', (message: Message) => {
    if (message.kind === 'reference') {
      const start = performance.now();
      scheduler.reference(message);
      computeMs += performance.now() - start;
    } else if (message.kind === 'microphone') scheduler.admit(message.id, message, message.receivedAt);
    else if (message.kind === 'reference-ended') scheduler.referenceEnded();
    else if (message.kind === 'switch') {
      const start = performance.now(), results = scheduler.switchReference(message.audio, performance.now());
      computeMs += performance.now() - start; emit(results);
    } else {
      drain(true, message.fadeToRaw);
      if (message.request !== undefined) port.postMessage({ kind: 'flushed', request: message.request });
      if (message.kind === 'finish') { clearTimeout(timer); if (immediate) clearImmediate(immediate); processor.close(); port.close(); return; }
    }
    drain();
  });
  port.postMessage({ kind: 'ready', delaySamples: processor.delaySamples, dtlnEnabled: Boolean(dtln), ...(dtlnError ? { dtlnError } : {}) });
}
