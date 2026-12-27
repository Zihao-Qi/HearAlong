// Worker-local UTC step only; no OS clock change and no alternate production DSP/scheduler.
import { parentPort } from 'node:worker_threads';
if (!parentPort) throw new Error('Fixture needs a worker.');
const port = parentPort, on = port.on.bind(port), wall = Date.now.bind(Date);
let stepped = false;
Date.now = () => wall() - (stepped ? 1000 : 0);
// The step comes with the first microphone frame, before the worker first checks its deadline, however long it took to start.
port.on = ((event, listener) => on(event, event === 'message' ? (message: { kind: string }) => {
  if (message.kind === 'microphone' && !stepped) { stepped = true; port.postMessage({ kind: 'echo-observed', event: 'utc-step' }); }
  listener(message);
} : listener)) as typeof port.on;
await import('./echo-observed-worker.ts');
