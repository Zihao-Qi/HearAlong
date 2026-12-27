// Search across meetings, shared by the server (which meetings, and the first line of each) and the page (the marks, and every
// line in the meeting that is open), so both always mean the same lines.

const LETTER = /[\p{L}\p{N}]/u;
/** Written without spaces between words: a word may start anywhere. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
/** Words count together in one line, or in one speaker's lines each at most this far from the next: a line is often only half a sentence. */
const APART_MS = 5000;

/** Lower case with plain quotes. Every character keeps its place, so a position here is a position in the text. */
function plain(text) {
  let lower = text.toLowerCase();
  if (lower.length !== text.length) lower = Array.from(text, c => c.toLowerCase().length === c.length ? c.toLowerCase() : c).join('');
  return lower.replace(/[’‘]/g, "'").replace(/[“”]/g, '"');
}
/** The words of a query: "pricing, Dana’s" is pricing and dana's. Quotation marks around a word do not count. */
export function wordsOf(query) {
  return [...new Set(plain(query).split(/[^\p{L}\p{M}\p{N}']+/u).map(w => w.replace(/^'+|'+$/g, '')).filter(Boolean))];
}
/** Two letters or digits are the least that can be searched for. */
export const enough = words => words.join('').length >= 2;
/** Whether a word can start here. "ll" is not the start of a word in "I'll". */
const starts = (text, i) => i === 0 || UNSPACED.test(text[i])
  || !(LETTER.test(text[i - 1]) || (text[i - 1] === "'" && i > 1 && LETTER.test(text[i - 2])));
/** Where the words are in a text, as [from, to, word]. Each word must start a word there: "pric" finds "pricing" and "price". */
export function marksOf(text, words) {
  const low = plain(text), out = [];
  for (const word of words) {
    for (let i = low.indexOf(word); i >= 0; i = low.indexOf(word, i + 1)) if (starts(low, i)) out.push([i, i + word.length, word]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}
export const hasAll = (text, words) => new Set(marksOf(text, words).map(m => m[2])).size === words.length;

function places(lines, words) {
  const said = new Map(), out = []; // for each speaker, the last line with each word
  lines.forEach((line, at) => {
    const here = new Set(marksOf(line.text, words).map(m => m[2]));
    if (!here.size) return;
    const speaker = line.speaker ?? '';
    if (!said.has(speaker)) said.set(speaker, new Map());
    const last = said.get(speaker);
    for (const word of here) last.set(word, at);
    const place = [...new Set(last.values())].sort((a, b) => a - b);
    if (last.size < words.length || place.some((i, n) => n && lines[i].startMs - lines[place[n - 1]].endMs > APART_MS)) return;
    out.push(place);
    last.clear();
  });
  return out.sort((a, b) => a[0] - b[0]).map(place => place.map(i => lines[i]));
}
/**
 * The words a transcript's lines must have: all, but where they were never said together, words from the meeting's title may help:
 * "pricing dana" finds Dana in the Pricing review.
 */
export function neededWords(lines, words, title) {
  const inTitle = new Set(marksOf(title, words).map(m => m[2]));
  return !inTitle.size || inTitle.size === words.length || places(lines, words).length ? words : words.filter(w => !inTitle.has(w));
}
/**
 * The places in a transcript where all the words were said, first to last, each as its lines (mostly one).
 * Lines without any of the words may be left out: they change nothing.
 */
export const findPlaces = (lines, words, title = '') => places(lines, neededWords(lines, words, title));

/** A text as parts, the marked ones with `hit`. */
export function cut(text, marks) {
  const out = [];
  let at = 0;
  for (const [from, to] of marks) {
    if (to <= at) continue;
    if (from > at) out.push({ text: text.slice(at, from) });
    out.push({ text: text.slice(Math.max(from, at), to), hit: true });
    at = to;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}
/**
 * About `room` characters of a text around the words that are between `from` and `to`, as parts. Words far apart get a piece each.
 */
export function around(text, words, room, from = 0, to = text.length) {
  const marks = marksOf(text, words);
  const firsts = words.map(w => marks.find(m => m[2] === w && m[0] >= from && m[1] <= to)).filter(Boolean).sort((a, b) => a[0] - b[0]);
  if (text.length <= room || !firsts.length) return cut(text, marks);
  const end = Math.max(...firsts.map(m => m[1]));
  const spans = end - firsts[0][0] <= room * .8 ? [[firsts[0][0], end]] : firsts.map(m => [m[0], m[1]]);
  const size = Math.max(24, Math.round(room / spans.length)), pieces = [];
  for (const [first, last] of spans) {
    let a = Math.max(0, Math.min(first, Math.round(first - (size - (last - first)) * .35)));
    let b = Math.min(text.length, Math.max(last, a + size));
    a = Math.max(0, Math.min(a, b - size));
    if (a > 0) { const space = text.indexOf(' ', a - 1); if (space >= 0 && space < first) a = space + 1; }
    if (b < text.length) {
      const space = text.lastIndexOf(' ', b);
      if (space >= last) b = space;
      while (b > last && /[,.;:]/.test(text[b - 1])) b--;
    }
    const before = pieces.at(-1);
    if (before && a <= before[1]) before[1] = Math.max(b, before[1]); else pieces.push([a, b]);
  }
  return pieces.flatMap(([a, b], i) => [
    ...(i || a ? [{ text: i ? ' … ' : '…' }] : []),
    ...cut(text.slice(a, b), marks.filter(m => m[1] > a && m[0] < b).map(m => [Math.max(m[0], a) - a, Math.min(m[1], b) - a])),
    ...(i === pieces.length - 1 && b < text.length ? [{ text: '…' }] : []),
  ]);
}
