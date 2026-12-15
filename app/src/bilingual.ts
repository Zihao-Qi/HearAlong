import type { Word } from './recovery.ts';

export type SpeechToken = Word & { confidence?: number };
const han = /\p{Script=Han}/u;
const latin = /[a-z]/i;
const chineseMark = /^[，。！？；：、]+$/u;
const score = (word: SpeechToken) => word.confidence ?? 0;
const spelling = (word: Word) => word.text.toLowerCase().replace(/[^a-z0-9]/g, '');

// The Mandarin recognizer generally marks English in Latin script, even when it
// gets the spelling wrong. Use these spans, not confidence alone, for language
// boundaries: English recognition can turn Mandarin into fluent-looking names.
function englishSpan(original: SpeechToken[], candidates: SpeechToken[]): SpeechToken[] {
  const first = original[0], last = original.at(-1)!;
  const negation = (t: SpeechToken) => /\b(?:not|no|never)\b|n['’]t\b/i.test(t.text);
  // Small timing differences are normal. Only apply the stricter cutoff to an
  // article crossing the boundary, not a substantive word such as “interface”.
  const article = (t: SpeechToken) => /^(?:a|an|the)$/.test(spelling(t));
  const weakEdge = (t: SpeechToken, anchor: Word) => (score(t) < 0.45
    || (score(t) < 0.6 && article(t) && (t.t0Ms < first.t0Ms || t.t1Ms > last.t1Ms)))
    && !negation(t) && spelling(t) !== spelling(anchor);
  while (candidates.length && weakEdge(candidates[0], first)) candidates.shift();
  while (candidates.length && weakEdge(candidates.at(-1)!, last)) candidates.pop();
  if (!candidates.length || candidates.reduce((n, t) => n + score(t), 0) < candidates.length * 0.55) return original;
  // An adjacent Mandarin particle can sound like an article on either side of
  // an agreed loanword. Never collapse a longer phrase on a partial match.
  const head = candidates[0], tail = candidates.at(-1)!;
  if (original.length === 1) {
    const agrees = (t: SpeechToken) => spelling(t) === spelling(first) && negation(t) === negation(first);
    if (candidates.length === 1 && agrees(head)) return original;
    if (candidates.length === 2 && ((head.t0Ms < first.t0Ms && article(head) && agrees(tail))
      || (tail.t1Ms > last.t1Ms && article(tail) && agrees(head)))) return original;
  }
  // Do not replace a long phrase with a fragment, or silently alter numeric literals.
  const digits = (words: Word[]) => words.map(w => w.text).join('').replace(/\D/g, '');
  if ((original.some(negation) && !candidates.some(negation))
    || digits(original) !== digits(candidates) || candidates[0].t0Ms > first.t0Ms + 600
    || (tail.t1Ms < last.t1Ms - 600 && tail.t1Ms < last.t0Ms && spelling(tail) !== spelling(last))) return original;
  return candidates.map(t => ({ ...t, t0Ms: Math.max(first.t0Ms, t.t0Ms), t1Ms: Math.min(last.t1Ms, t.t1Ms) }));
}

/** A single ordered stream for both previews and publication. Never splice across a Han token. */
export function bilingualTokens(mandarin: SpeechToken[], english: SpeechToken[]): Word[] {
  const zh = mandarin.filter(t => t.text.trim());
  const en = english.filter(t => t.text.trim());
  const chinese = zh.filter(t => han.test(t.text));
  // Noisy English can produce a few low-confidence Han characters. Never let
  // a confident English guess displace a clear Mandarin reading.
  if (en.length && chinese.every(t => (t.confidence ?? 1) < 0.45)
    && (chinese.length <= 1 || en.every(t => score(t) >= 0.75))) return en;
  if (!chinese.length) return zh;
  const result: Word[] = [];
  // Some English words absorb a long preceding gap. Place them by the last
  // quarter-second rather than the middle of the silence. Each word votes once.
  const position = (t: SpeechToken) => Math.max((t.t0Ms + t.t1Ms) / 2, t.t1Ms - 240);
  let cursor = 0;
  // Sometimes the Mandarin pass stops before a whole English turn. Recover
  // only a coherent phrase fully outside its coverage, never an overlapping guess.
  function gap(from: number, to: number) {
    if (to - from < 600) return;
    const words = en.slice(cursor).filter(t => t.t0Ms >= from && t.t1Ms <= to);
    if (words.length < 2 || words.reduce((n, t) => n + score(t), 0) < words.length * 0.8) return;
    for (const word of words) result.push({ ...word, text: (result.length ? ' ' : '') + word.text.trim() });
  }
  for (let i = 0; i < zh.length;) {
    const current = zh[i];
    gap(zh[i - 1]?.t1Ms ?? 0, current.t0Ms);
    if (!latin.test(current.text) || han.test(current.text)) {
      const text = current.text.trim(), prev = result.at(-1)?.text ?? '';
      const space = !chineseMark.test(text) && (/[a-z.!?。！？]$/iu.test(prev) || (prev && /^\s/u.test(current.text)));
      result.push({ ...current, text: space ? ` ${text}` : text });
      i++;
      continue;
    }
    let end = i + 1;
    while (end < zh.length && !han.test(zh[end].text) && !chineseMark.test(zh[end].text.trim())) end++;
    const until = zh[end - 1].t1Ms;
    while (cursor < en.length && position(en[cursor]) < current.t0Ms) cursor++;
    const start = cursor;
    while (cursor < en.length && position(en[cursor]) < until) cursor++;
    const span = englishSpan(zh.slice(i, end), en.slice(start, cursor));
    for (const [j, token] of span.entries()) {
      let text = token.text.trim();
      if (j === span.length - 1 && end < zh.length) {
        // Avoid a second full stop before Chinese punctuation or a stray comma after a loanword.
        if (chineseMark.test(zh[end].text.trim())) text = text.replace(/[.,!?;:]+$/, '');
        else text = text.replace(span.length <= 2 ? /[.,]+$/ : /,+$/, '');
      }
      if (text) result.push({ ...token, text: result.length ? ` ${text}` : text });
    }
    i = end;
  }
  gap(zh.at(-1)!.t1Ms, Infinity);
  return result;
}
