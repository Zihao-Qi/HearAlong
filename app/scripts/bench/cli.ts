// Flag parsing for the benchmark runners. Planning only: nothing is downloaded or transcribed here.
import { isMeetingId, isMic, MICS, SC_MEETINGS, type MeetingId, type Mic } from './ami.ts';
import type { CallCondition } from './call-mix.ts';

export type WerArgs = { sessions: MeetingId[]; mics: Mic[]; label: string | null; allowDirty: boolean };
export type LiveArgs = { session: MeetingId; mic: Mic; from: string; fromSec: number; minutes: number; label: string | null; allowDirty: boolean };

const WER_USAGE = 'Usage: npm run bench:wer -- [--sessions ES2004a,ES2004b] [--mic Mix-Headset|Array1-01] [--run-label text] [--allow-dirty]';
const LIVE_USAGE = 'Usage: npm run bench:live -- --session ES2004a [--mic Mix-Headset|Array1-01] [--from M:SS] [--minutes N] [--run-label text] [--allow-dirty]';

function take(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}.`);
  return value;
}

/** `--from M:SS` on the AMI clock. Minutes may exceed 59 (`90:00`). */
export function clockToSeconds(value: string): number {
  if (!/^\d+:[0-5]\d$/.test(value)) throw new Error('--from must be M:SS.');
  const [minutes, seconds] = value.split(':').map(Number);
  const total = minutes * 60 + seconds;
  if (!Number.isSafeInteger(total)) throw new Error('--from is too large.');
  return total;
}

/** Omitted sessions mean the whole SC set. Omitted mics mean both conditions. Repeated flags accumulate. */
export function parseWerArgs(argv: string[]): WerArgs {
  let allowDirty = false;
  const sessions: MeetingId[] = [];
  const mics: Mic[] = [];
  let label: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--allow-dirty') allowDirty = true;
    else if (arg === '--sessions') {
      for (const piece of take(argv, ++i, arg).split(',')) {
        const id = piece.trim();
        if (!id) continue;
        if (!isMeetingId(id)) throw new Error(`Unknown session ${id}.`);
        if (!sessions.includes(id)) sessions.push(id);
      }
    } else if (arg === '--mic') {
      const mic = take(argv, ++i, arg);
      if (!isMic(mic)) throw new Error('--mic must be Mix-Headset or Array1-01.');
      if (!mics.includes(mic)) mics.push(mic);
    } else if (arg === '--run-label') {
      label = take(argv, ++i, arg);
    } else throw new Error(`Unknown argument: ${arg}\n${WER_USAGE}`);
  }
  return { sessions: sessions.length ? sessions : [...SC_MEETINGS], mics: mics.length ? mics : [...MICS], label, allowDirty };
}

/** One meeting and one microphone. `--minutes` defaults to 10. `--from` defaults to `0:00`. `--mic` defaults to Mix-Headset. */
export function parseLiveArgs(argv: string[]): LiveArgs {
  let allowDirty = false;
  let session: MeetingId | undefined;
  let mic: Mic = 'Mix-Headset';
  let from = '0:00';
  let minutes = 10;
  let label: string | null = null;
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unknown argument: ${arg}\n${LIVE_USAGE}`);
    if (seen.has(arg)) throw new Error(`Repeated option: ${arg}`);
    seen.add(arg);
    if (arg === '--allow-dirty') allowDirty = true;
    else if (arg === '--session') {
      const id = take(argv, ++i, arg);
      if (!isMeetingId(id)) throw new Error(`Unknown session ${id}.`);
      session = id;
    } else if (arg === '--mic') {
      const value = take(argv, ++i, arg);
      if (!isMic(value)) throw new Error('--mic must be Mix-Headset or Array1-01.');
      mic = value;
    } else if (arg === '--from') from = take(argv, ++i, arg);
    else if (arg === '--minutes') {
      const value = take(argv, ++i, arg);
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) || !Number.isFinite(Number(value)) || Number(value) <= 0) throw new Error('--minutes must be a positive number.');
      minutes = Number(value);
    } else if (arg === '--run-label') label = take(argv, ++i, arg);
    else throw new Error(`Unknown argument: ${arg}\n${LIVE_USAGE}`);
  }
  if (!session) throw new Error(LIVE_USAGE);
  return { session, mic, from, fromSec: clockToSeconds(from), minutes, label, allowDirty };
}

export type CallArgs = { pairs: number[]; blocks: number; smoke: boolean; condition: CallCondition | 'both' | 'all'; label: string | null; allowDirty: boolean };
const CALL_USAGE = 'Usage: npm run bench:call -- [--pairs 1,2,3,4,5] [--condition echo|aec3|control|raw|both|all] [--smoke] [--run-label text] [--allow-dirty]';

/** Expand a `--condition` flag into the concrete call conditions to run. */
export function callConditions(condition: CallArgs['condition']): CallCondition[] {
  if (condition === 'both') return ['echo', 'control'];
  if (condition === 'all') return ['echo', 'aec3', 'control', 'raw'];
  return [condition];
}

/** Rotate `conditions` by `step` so each condition gets a turn running first across pairs. */
export function rotateConditions(conditions: readonly CallCondition[], step: number): CallCondition[] {
  if (conditions.length <= 1) return [...conditions];
  const shift = ((step % conditions.length) + conditions.length) % conditions.length;
  return [...conditions.slice(shift), ...conditions.slice(0, shift)];
}

/**
 * Pairs are 1-based indices into PAIRS (default all five). Each pair plays 6 blocks of 20 s (two of each talk state).
 * `--condition both` (the default) runs `echo` and `control`; `all` runs `echo`, `aec3`, `control`, and `raw`.
 * `--smoke` is the short development run: one pair (the first given, default pair 1) and one block of each talk state.
 */
export function parseCallArgs(argv: string[], pairCount: number): CallArgs {
  let pairs: number[] | null = null, smoke = false, allowDirty = false, label: string | null = null;
  let condition: CallArgs['condition'] = 'both';
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unknown argument: ${arg}\n${CALL_USAGE}`);
    if (seen.has(arg)) throw new Error(`Repeated option: ${arg}`);
    seen.add(arg);
    if (arg === '--allow-dirty') allowDirty = true;
    else if (arg === '--smoke') smoke = true;
    else if (arg === '--run-label') label = take(argv, ++i, arg);
    else if (arg === '--condition') {
      const value = take(argv, ++i, arg);
      if (value !== 'echo' && value !== 'aec3' && value !== 'control' && value !== 'raw' && value !== 'both' && value !== 'all') throw new Error('--condition must be echo, aec3, control, raw, both or all.');
      condition = value;
    } else if (arg === '--pairs') {
      const list = take(argv, ++i, arg).split(',').map(item => item.trim());
      if (!list.every(item => /^\d+$/.test(item) && Number(item) >= 1 && Number(item) <= pairCount)) throw new Error(`--pairs takes numbers from 1 to ${pairCount}.`);
      pairs = [...new Set(list.map(Number))];
    } else throw new Error(`Unknown argument: ${arg}\n${CALL_USAGE}`);
  }
  const chosen = pairs ?? Array.from({ length: pairCount }, (_, i) => i + 1);
  return { pairs: smoke ? chosen.slice(0, 1) : chosen, blocks: smoke ? 3 : 6, smoke, condition, label, allowDirty };
}
