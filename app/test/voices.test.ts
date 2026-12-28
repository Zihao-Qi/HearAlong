import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VoiceTimeline, voicesOf, VOICES, type TimedWord } from '../src/voices.ts';

/** 0.4 s a word, spoken by the voice given for it; `|` ends a line, a number is a pause in ms. */
function said(script: [voice: number | null, text: string][], sure = 250) {
  const lines: TimedWord[][] = [[]], steps: number[][] = [];
  let at = 0;
  const pass = (ms: number, voice: number | null) => { for (; steps.length * 80 < at + ms;) { const s = new Array(VOICES).fill(0); if (voice !== null) s[voice] = sure; steps.push(s); } at += ms; };
  for (const [voice, text] of script) for (const word of text.split(' ')) {
    if (word === '|') { lines.push([]); continue; }
    if (/^\d+$/.test(word)) { pass(Number(word), null); continue; }
    lines.at(-1)!.push({ text: word, startMs: at, endMs: at + 400 }); pass(400, voice);
  }
  return { lines, span: { startMs: 0, run: 0, data: Uint8Array.from(steps.flat()) }, ms: at };
}
const shown = (lines: TimedWord[][], voices: (number | null)[][]) => {
  const out: string[] = [];
  let last: number | null | undefined;
  lines.forEach((words, i) => words.forEach((w, j) => { const v = voices[i][j]; if (v !== last) { out.push(`${v ?? '?'}:`); last = v; } out.push(w.text); }));
  return out.join(' ');
};
const read = (script: [number | null, string][], sure?: number) => { const s = said(script, sure); return shown(s.lines, voicesOf(s.lines, new VoiceTimeline([s.span], true))); };

test('a new part begins where another person takes over, also inside a line', () => {
  assert.equal(read([[0, 'Shall we start with the budget?'], [1, 'Yes, I have the new numbers.']]),
    '0: Shall we start with the budget? 1: Yes, I have the new numbers.');
});
test('inside a sentence a voice takes over only with four words in a row', () => {
  assert.equal(read([[0, 'we could move it'], [1, 'maybe'], [0, 'to the week after that.']]), '0: we could move it maybe to the week after that.');
  assert.equal(read([[0, 'we could move it to'], [1, 'no wait I think that breaks things.']]), '0: we could move it to 1: no wait I think that breaks things.');
});
test('a short answer has its own part only when its voice is clear', () => {
  assert.equal(read([[0, 'Does that work for everyone?'], [1, 'Yes.'], [0, 'Then we do that now.']]), '0: Does that work for everyone? 1: Yes. 0: Then we do that now.');
  assert.equal(read([[0, 'Does that work for everyone?'], [1, 'Yes.'], [0, 'Then we do that now.']], 60), '0: Does that work for everyone? Yes. Then we do that now.');
});
test('words without any voice stay with the part before; sound never listened to is nobody\'s', () => {
  assert.equal(read([[0, 'That was the last point.'], [null, 'Hmm okay.']]), '0: That was the last point. Hmm okay.');
  const s = said([[0, 'That was the last point.'], [1, '| 2000 Then something else came after it.']]);
  const heard = new VoiceTimeline([{ ...s.span, data: s.span.data.slice(0, 26 * VOICES) }], true);
  assert.equal(shown(s.lines, voicesOf(s.lines, heard)), '0: That was the last point. ?: Then something else came after it.');
});
test('where listening stopped in a sentence, the words after it are nobody\'s', () => {
  const s = said([[0, 'Shall we start with the budget and the new shop page today?']]);
  const heard = new VoiceTimeline([{ ...s.span, data: s.span.data.slice(0, 10 * VOICES) }], true); // 0.8 s: two words, and those right after go with them
  assert.equal(shown(s.lines, voicesOf(s.lines, heard)), '0: Shall we start with ?: the budget and the new shop page today?');
});
test('during the meeting a sentence waits until all of it was heard, and then stays as it is', () => {
  const s = said([[0, 'Shall we start with the budget?'], [1, 'Yes, I have the new numbers.'], [0, '| Good, then go ahead with them.']]);
  const until = (steps: number) => shown(s.lines, voicesOf(s.lines, new VoiceTimeline([{ ...s.span, data: s.span.data.slice(0, steps * VOICES) }])));
  assert.equal(until(40), '0: Shall we start with the budget? ?: Yes, I have the new numbers. Good, then go ahead with them.');
  assert.equal(until(61), '0: Shall we start with the budget? 1: Yes, I have the new numbers. ?: Good, then go ahead with them.');
});
test('voices of another run are other people', () => {
  const s = said([[0, 'One two three four five.'], [0, '| 1000 Six seven eight nine ten.']]);
  const split = 26, half = [{ ...s.span, data: s.span.data.slice(0, split * VOICES) }, { startMs: split * 80, run: 1, data: s.span.data.slice(split * VOICES) }];
  assert.deepEqual(voicesOf(s.lines, new VoiceTimeline(half, true)).map(l => l[0]), [0, VOICES]);
});
