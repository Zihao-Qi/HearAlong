// Stands in for native/voices.swift: a sample's loudness says whose voice it is (0.1 first person, 0.2 second, …), numbered in order of appearance.
import { appendFileSync, readFileSync } from 'node:fs';
const [, , log, failFile] = process.argv;
if (log) appendFileSync(log, 'start\n');
const STEP = 1280 * 2, CHUNK = 128, numbers = new Map();
let bytes = Buffer.alloc(0);
const out = steps => {
  const p = Buffer.alloc(steps * 8);
  for (let i = 0; i < steps; i++) {
    const at = i * STEP + STEP / 2 < bytes.length ? i * STEP + STEP / 2 : i * STEP, level = Math.round(bytes.readInt16LE(at) / 3276.8);
    if (level <= 0) continue;
    if (!numbers.has(level)) numbers.set(level, numbers.size);
    p[i * 8 + numbers.get(level)] = 250;
  }
  bytes = bytes.subarray(Math.min(bytes.length, steps * STEP));
  process.stdout.write(JSON.stringify({ steps, p: p.toString('base64') }) + '\n');
};
function listen() {
process.stdin.on('data', part => { bytes = Buffer.concat([bytes, part]); while (bytes.length >= CHUNK * STEP) out(CHUNK); });
process.stdin.on('end', () => { if (bytes.length >= 2) out(Math.ceil(bytes.length / STEP)); });
}
let mode = '';
try { if (failFile) mode = readFileSync(failFile, 'utf8'); } catch { /* no such file */ }
if (mode === 'fail') { console.error('No model here.'); process.exit(1); }
if (mode === 'hang') setInterval(() => {}, 1000);
else listen();
