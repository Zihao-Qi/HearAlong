// Who said which words in a room: from the saved voice steps (native/voices.swift) to parts a reader sees under one name.
// Tried on four recorded meetings: a new part at every change of voice gave a wrong name to 23 % of the parts, this rule to 5 %.

export const VOICE_STEP_MS = 80;
export const VOICES = 8;
/** Steps of one stretch without a gap. `run`: the voices of one run keep their numbers; another run counts anew. */
export type VoiceSpan = { startMs: number; run: number; data: Uint8Array };
export type TimedWord = { text: string; startMs: number; endMs: number };

const PAUSE_MS = 700;
/** Inside a sentence, a voice takes over only with this many words in a row. */
const TAKEOVER_WORDS = 4;
/** A word at the very edge of what was heard (the last step can be cut short) counts by the step next to it. */
const EDGE_MS = VOICE_STEP_MS;
/** A shorter part has a name of its own only when its voice leads by this much; otherwise it stays with the part before. */
const SURE = 0.3;
/** Below this no voice was heard: noise, or a word the recognizer made of silence. */
const HEARD = 0.1;

type Weighted = { voice: Float64Array; run: number; ms: number };

export class VoiceTimeline {
  /** Where the known voices end; nothing before it is still to come. */
  readonly untilMs: number;
  private spans: VoiceSpan[];
  constructor(spans: VoiceSpan[], finished = false) {
    this.spans = [...spans].sort((a, b) => a.startMs - b.startMs);
    this.untilMs = finished ? Infinity : this.spans.reduce((end, s) => Math.max(end, spanEnd(s)), -Infinity);
  }
  /** How sure the model was of each voice while a word was said; null where it heard no part of it. */
  during(word: TimedWord): Weighted | null {
    const voice = new Float64Array(VOICES);
    let steps = 0, run = -1;
    let low = 0, high = this.spans.length;
    while (low < high) { const mid = (low + high) >>> 1; if (spanEnd(this.spans[mid]) <= word.startMs) low = mid + 1; else high = mid; }
    for (let i = low; i < this.spans.length && this.spans[i].startMs <= word.endMs; i++) {
      const span = this.spans[i];
      if (run >= 0 && span.run !== run) break;
      run = span.run;
      const count = span.data.length / VOICES;
      const first = Math.max(0, Math.floor((word.startMs - span.startMs) / VOICE_STEP_MS));
      const last = Math.min(count - 1, Math.floor((word.endMs - span.startMs) / VOICE_STEP_MS));
      for (let step = first; step <= last; step++, steps++) for (let k = 0; k < VOICES; k++) voice[k] += span.data[step * VOICES + k] / 255;
    }
    if (!steps) {
      const middle = (word.startMs + word.endMs) / 2, before = this.spans[low - 1], after = this.spans[low];
      const span = before && middle - spanEnd(before) <= EDGE_MS ? before : after && after.startMs - middle <= EDGE_MS ? after : null;
      if (!span?.data.length) return null;
      const row = span === before ? span.data.length - VOICES : 0;
      for (let k = 0; k < VOICES; k++) voice[k] = span.data[row + k] / 255;
      run = span.run; steps = 1;
    }
    for (let k = 0; k < VOICES; k++) voice[k] /= steps;
    return { voice, run, ms: Math.max(10, word.endMs - word.startMs) };
  }
}
export const spanEnd = (span: VoiceSpan) => span.startMs + span.data.length / VOICES * VOICE_STEP_MS;

/** The voice a stretch of words belongs to, and by how much it leads the next one. */
function best(words: (Weighted | null)[]): { voice: number | null; lead: number } {
  const heard = words.filter(w => w !== null), run = heard.at(0)?.run;
  if (run === undefined) return { voice: null, lead: 0 };
  const sum = new Float64Array(VOICES);
  let ms = 0;
  for (const w of heard) if (w.run === run) { ms += w.ms; for (let k = 0; k < VOICES; k++) sum[k] += w.voice[k] * w.ms; }
  let top = 0;
  for (let k = 1; k < VOICES; k++) if (sum[k] > sum[top]) top = k;
  let next = 0;
  for (let k = 0; k < VOICES; k++) if (k !== top) next = Math.max(next, sum[k]);
  return sum[top] / ms < HEARD ? { voice: null, lead: 0 } : { voice: run * VOICES + top, lead: (sum[top] - next) / ms };
}

type Turn = { voice: number | null; words: { at: number; weight: Weighted | null }[] };
const append = (turns: Turn[], turn: Turn) => {
  const last = turns.at(-1);
  if (last && last.voice === turn.voice) last.words.push(...turn.words); else turns.push({ voice: turn.voice, words: [...turn.words] });
};

/** One sentence: whole, or cut where 4 or more words in a row are another voice's. */
function sentenceTurns(words: Turn['words']): Turn[] {
  const runs: Turn[] = [];
  for (const word of words) append(runs, { voice: best([word.weight]).voice, words: [word] });
  const long = runs.filter(r => r.words.length >= TAKEOVER_WORDS && r.voice !== null);
  if (new Set(long.map(r => r.voice)).size < 2) return [{ voice: best(words.map(w => w.weight)).voice, words }];
  const out: Turn[] = [];
  let waiting: Turn['words'] = [];
  for (const run of runs) {
    if (!long.includes(run)) { waiting.push(...run.words); continue; }
    const last = out.at(-1);
    if (last && last.voice === run.voice) last.words.push(...waiting, ...run.words);
    else if (last) { last.words.push(...waiting); out.push({ voice: run.voice, words: [...run.words] }); }
    else out.push({ voice: run.voice, words: [...waiting, ...run.words] });
    waiting = [];
  }
  out.at(-1)!.words.push(...waiting);
  return out;
}

/**
 * The voice of every word, line by line in the order they were said. null: not known yet, or no voice was heard.
 * A sentence is decided once, when all of it is known, so what is on screen changes only at its end.
 */
export function voicesOf(lines: TimedWord[][], timeline: VoiceTimeline): (number | null)[][] {
  const flat = lines.flatMap((words, line) => words.map((word, i) => ({ word, line, i })));
  const result = lines.map(words => words.map((): number | null => null));
  const turns: Turn[] = [];
  let sentence: number[] = [];
  const flush = () => {
    if (!sentence.length) return;
    const words = sentence.map(at => ({ at, weight: timeline.during(flat[at].word) })).filter(w => w.weight);
    // Not all heard yet: nobody's so far. Words whose sound was never listened to stay nobody's, and are no reason to add them to the part before.
    if (words.length && sentence.every(at => flat[at].word.endMs <= timeline.untilMs)) for (const turn of sentenceTurns(words)) append(turns, turn);
    sentence = [];
  };
  flat.forEach(({ word, line }, at) => {
    const before = sentence.length ? flat[sentence.at(-1)!] : null;
    if (before && (before.line !== line || word.startMs - before.word.endMs >= PAUSE_MS || /[.?!。？！]["'”’)\]]*$/.test(before.word.text))) flush();
    sentence.push(at);
  });
  flush();
  const shown: Turn[] = [];
  for (const turn of turns) {
    const unsure = turn.voice === null || (turn.words.length < TAKEOVER_WORDS && best(turn.words.map(w => w.weight)).lead < SURE);
    append(shown, shown.length && unsure ? { voice: shown.at(-1)!.voice, words: turn.words } : turn);
  }
  for (const turn of shown) for (const { at } of turn.words) result[flat[at].line][flat[at].i] = turn.voice;
  return result;
}
