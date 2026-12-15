// A bounded consistency guard, not an entailment model. A matched quote is still
// required by each caller. Null means no supported mismatch was found, not proof
// that the item is true, translates the quote, or talks about the same subject.
import { hasHan, markCounts, tokens } from './transcript-words.ts';

/** Comparison-only exceptions, on raw text before punctuation/script boundaries
 * disappear. Memory/owner/elision counters deliberately retain their own policy.
 * English no/not idioms are NOT erased: "no issues" must not support "issues". */
function comparisonText(text: string): string {
  return text.normalize('NFKC').toLowerCase()
    .replace(/(?<![并並])非常|特[别別]|[识識][别別]|[区區][别別]|分[别別]|[别別]人|未[来來]|不[错錯](?![过過])/gu, ' ')
    // 不过 is safe as a standalone conjunction, not as the prefix of 不过滤/不过拟合.
    .replace(/(?<!\p{Script=Han})不[过過](?=[\s,，。！？；：.!?;:])/gu, ' ')
    .replace(/不同(?!意|步)|[类類][别別]|[别別]的|差不多|不[断斷](?!言|[电電开開])|[无無][线線](?!索)|不得不/gu, ' ')
    .replace(/能不能|有[没沒]有|是不是|要不要|[会會]不[会會]|可不可以|主要是|重要的是|若干(?![预預])/gu, ' ')
    .replace(/(?:这个|這個|该|該)假[设設]/gu, ' ')
    // A present inventory is not an "only if"; a following 才/就 keeps the condition.
    .replace(/(?:现在|現在)只有(?=\s*\d+\s*[个個])(?![^。？！；.!?;]*[才就])/gu, ' ')
    .replace(/(?:不[仅僅]|不但|不光)(?=[^。？！；.!?;]*?(?:还|還|也|而且))/gu, ' ')
    // Mask 非 here; the negative conditional polarity of 除非/unless is checked separately.
    .replace(/除非/gu, ' unless ')
    .replace(/\b(?:assuming|in\s+case|as\s+long\s+as|only\s+(?:after|when)|subject\s+to|otherwise|once)\b/giu, ' if ')
    .replace(/\b(?:nothing|nobody|neither|unchanged|unfinished)\b/giu, ' not ');
}
function comparisonMarks(text: string) {
  const plain = comparisonText(text);
  return { ...markCounts(plain), unless: tokens(plain).filter(t => t === 'unless').length };
}

const SMALL = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
/** Bounded English integer grammar, including "a hundred" and "fifteen hundred".
 * Do not treat a fragment of an unsupported number ("one million") as a quoted 1. */
function quotedIntegers(parts: string[]): Set<string> {
  type Count = { value: number; end: number };
  const under100 = (at: number): Count | null => {
    const small = SMALL.indexOf(parts[at]);
    if (small >= 0) return { value: small, end: at + 1 };
    const tens = TENS.indexOf(parts[at]);
    if (tens < 0) return null;
    const unitAt = parts[at + 1] === '-' ? at + 2 : at + 1, unit = SMALL.indexOf(parts[unitAt]);
    return unit > 0 && unit < 10 ? { value: (tens + 2) * 10 + unit, end: unitAt + 1 } : { value: (tens + 2) * 10, end: at + 1 };
  };
  const group = (at: number): Count | null => {
    const head = parts[at] === 'a' && parts[at + 1] === 'hundred' ? { value: 1, end: at + 1 } : under100(at);
    if (!head || head.value < 1 || head.value > 19 || parts[head.end] !== 'hundred') return head;
    const end = head.end + 1, rest = under100(parts[end] === 'and' ? end + 1 : end);
    return { value: head.value * 100 + (rest?.value ?? 0), end: rest?.end ?? end };
  };
  const result = new Set<string>();
  for (let i = 0; i < parts.length; i++) {
    const start = i;
    let count = group(i);
    if (!count) continue;
    if (parts[count.end] === 'thousand' && count.value > 0) {
      const end = count.end + 1, rest = group(parts[end] === 'and' ? end + 1 : end);
      count = { value: count.value * 1000 + (rest?.value ?? 0), end: rest?.end ?? end };
    }
    if (/^(?:hundred|thousand|million|billion)$/.test(parts[count.end] ?? '')) {
      i = count.end;
      while (i + 1 < parts.length && (SMALL.includes(parts[i + 1]) || TENS.includes(parts[i + 1])
        || /^(?:hundred|thousand|million|billion|and|-)$/.test(parts[i + 1]))) i++;
      continue;
    }
    const sign = ['-', 'minus', 'negative'].includes(parts[start - 1]) && count.value ? '-' : '';
    result.add(sign + String(count.value));
    i = count.end - 1;
  }
  return result;
}

const MONTHS = 'january february march april may june july august september october november december'.split(' ');
/** Digit literals with unary signs/comparisons. Never convert digit strings via
 * Number: large integers must remain distinct. Units, versions, scientific
 * notation and arbitrary spelled-out quantities are not interpreted. */
function numberLiterals(text: string, quoted = false): Set<string> {
  const plain = text.replace(/(?<=\d)：(?=\d)/gu, ':').replace(/[。，、；：？！]/gu, ' ; ').normalize('NFKC')
    .replace(/(?<=\d)\s*[-‐‑‒–—/]\s*(?=\d)/gu, ' ')
    // Multi-letter labels (Phase-2) are not unary negatives; preserve variable math (c-3).
    .replace(/(\p{Script=Latin}{2,})[-‐‑‒–—](?=\d)/gu, '$1 ')
    .replace(/(?<![\p{L}\p{N}.])\.(?=\d)/gu, '0.')
    .replace(/\b(\d{1,2}):00\b/gu, '$1')
    .replace(/\b(?:more than|greater than|above)(?=\s*[+\-−\d.])/giu, '>')
    .replace(/\b(?:less than|below)(?=\s*[+\-−\d.])/giu, '<')
    .replace(/\bat least(?=\s*[+\-−\d.])/giu, '>=')
    .replace(/\bat most(?=\s*[+\-−\d.])/giu, '<=');
  const parts = tokens(plain), numbers = new Set<string>();
  for (const [i, token] of parts.entries()) {
    if (/^q[1-4]$/u.test(token)) { numbers.add(token); continue; }
    const match = /^(\d+(?:,\d+)*(?:\.\d+)?)(\p{L}+)?$/u.exec(token);
    if (!match) continue;
    const literal = match[1];
    const ungrouped = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/u.test(literal) ? literal.replace(/,/g, '') : literal;
    const [whole, fraction] = ungrouped.split('.');
    const decimals = fraction?.replace(/0+$/, '');
    const value = whole.replace(/^0+(?=\d)/, '') + (decimals ? `.${decimals}` : '');
    let at = i - 1, sign = '';
    if (/^[$£€¥]$/u.test(parts[at] ?? '')) at--;
    if (['-', 'minus', 'negative', '负', '負', '+', 'plus', '±'].includes(parts[at])) {
      sign = parts[at] === '±' ? '±' : ['+', 'plus'].includes(parts[at]) || value === '0' ? '' : '-';
      at--;
    } else if (parts[at] === '下' && parts[at - 1] === '零') { sign = value === '0' ? '' : '-'; at -= 2; }
    const joined = parts.slice(Math.max(0, at - 1), at + 1).join('');
    const comparison = /(?:<=|>=|[<>≤≥])$/u.exec(joined)?.[0]?.replace('≤', '<=').replace('≥', '>=') ?? '';
    // Keep unsupported scales distinct instead of authorizing 1 from "1 million".
    const scale = match[2] === 'k' ? 'k' : /^(?:million|billion|thousand|万|萬|千|亿|億)$/u.test(parts[i + 1] ?? '') ? parts[i + 1] : '';
    numbers.add(comparison + sign + value + scale);
  }
  if (quoted) {
    // Never compose word counts across sentence/list punctuation ("twenty, five").
    for (const clause of plain.split(/[.,;:!?…]/u)) for (const number of quotedIntegers(tokens(clause))) numbers.add(number);
    // A month is a quantity only in a date, not a modal "may" or verb "march".
    for (const date of plain.toLowerCase().matchAll(/\b([a-z]+)\s+\d{1,2}(?:st|nd|rd|th)?\b/gu)) {
      const month = MONTHS.indexOf(date[1]);
      if (month >= 0) numbers.add(String(month + 1));
    }
  }
  return numbers;
}

/** Quotes support an item together. Same-script negation counts must match;
 * translations compare presence, since equivalent clauses can use different
 * counts. Negative conditions (unless/除非) retain their own polarity, not 非's
 * incidental character count. Source conditions must remain; item quantities
 * must be supported. Quote quantities may be omitted from a summary. */
export function contradicts(itemText: string, quotes: readonly string[]): string | null {
  if (!quotes.length || !quotes.some(q => q.trim())) return null; // provenance validators own missing evidence
  const item = comparisonMarks(itemText), sources = quotes.map(comparisonMarks);
  const sameScript = hasHan(itemText) === quotes.some(hasHan);
  const differs = (a: number, b: number) => sameScript ? a !== b : Boolean(a) !== Boolean(b);
  const reason = (detail: string) => `item contradicts its quote(s): ${detail}`;
  if (differs(item.negations, sources.reduce((n, source) => n + source.negations, 0))) return reason('negation differs');
  if (differs(item.unless, sources.reduce((n, source) => n + source.unless, 0))) return reason('conditional negation differs');
  if (sources.some(source => source.conditions > 0) && !item.conditions) return reason('condition omitted');
  const quotedNumbers = new Set(quotes.flatMap(quote => [...numberLiterals(quote, true)]));
  for (const number of numberLiterals(itemText)) if (!quotedNumbers.has(number)) return reason(`number ${number} is not quoted`);
  return null;
}
