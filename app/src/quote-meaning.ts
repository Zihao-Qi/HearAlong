// A bounded consistency guard, not an entailment model. A matched quote is still
// required by each caller. Null means no supported mismatch was found, not proof
// that the item is true, translates the quote, or talks about the same subject.
import { markCounts, tokens } from './transcript-words.ts';

/** Only the comparison uses these idioms. Never weaken memory/owner/elision guards.
 * Match raw text before punctuation is removed: 测试区。别… must not become 区别.
 * Do not consume a preceding 不/没 or the 非 in 并非常规. */
function comparisonText(text: string): string {
  return text.normalize('NFKC').toLowerCase()
    .replace(/(?<![并並])非常|特[别別]|[识識][别別]|[区區][别別]|分[别別]|[别別]人|未[来來]|不[错錯](?![过過])|不[过過](?![关關])|(?:没|沒)有?(?:问题|問題)/gu, ' ')
    .replace(/(?:不[仅僅]|不但|不光)(?=[^。？！；.!?;]*?(?:还|還|也|而且))/gu, ' ')
    .replace(/\bnot\s+only\b(?=[^.!?;]*\bbut\b)|\bnot\s+a\s+problem\b|\bno\s+(?:problems?|issues?|worries)\b|\bnothing\s+(?:to\s+worry\s+about|wrong|prevents|stops)\b/giu, ' ')
    // These paraphrases already occur in ordinary notes but are not in memory's historical token lists.
    .replace(/\b(?:assuming|in\s+case)\b/giu, ' if ')
    .replace(/\b(?:nothing|nobody|neither|unchanged|unfinished)\b/giu, ' not ');
}

const SMALL = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
/** Bounded English integer grammar, 0–999,999. Do not treat a fragment of a
 * larger unsupported number ("one million") as a quoted 1. */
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
    const head = under100(at);
    if (!head || head.value < 1 || head.value > 9 || parts[head.end] !== 'hundred') return head;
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

/** Digit literals with their unary sign. Formatting (1,000 / 1000, 7.50 / 7.5,
 * +5 / 5, Unicode minus) is immaterial. Do not convert via Number: large integers
 * must remain distinct. Units and arbitrary spelled-out quantities are not interpreted. */
function numberLiterals(text: string, quoted = false): Set<string> {
  // Between digits, an en/em dash denotes a range; Unicode minus remains a sign.
  const parts = tokens(text.replace(/(?<=\d)[–—](?=\d)/gu, ' to ')), numbers = new Set<string>();
  for (const [i, token] of parts.entries()) {
    // Numeric prefixes of units (40ms / 40MB) are still quantities, not indivisible words.
    const literal = /^(\d+(?:,\d+)*(?:\.\d+)?)(?:\p{L}+)?$/u.exec(token)?.[1];
    if (!literal) continue;
    const ungrouped = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/u.test(literal) ? literal.replace(/,/g, '') : literal;
    const [whole, fraction] = ungrouped.split('.');
    const decimals = fraction?.replace(/0+$/, '');
    const value = whole.replace(/^0+(?=\d)/, '') + (decimals ? `.${decimals}` : '');
    const sign = ['-', 'minus', '负', '負'].includes(parts[i - 1]) && value !== '0' ? '-' : parts[i - 1] === '±' ? '±' : '';
    numbers.add(sign + value);
  }
  // A quoted spoken count may support a digit, without making an item's pronoun "one" an obligation.
  if (quoted) for (const number of quotedIntegers(parts)) numbers.add(number);
  return numbers;
}

/** All quotes support one item together. Preserve negation in either direction,
 * conditions from the quotes, and every signed digit literal the item introduces.
 * Deliberately no word-overlap or language-equality requirement: translations and
 * faithful paraphrases may share no words. Return a user-visible review reason. */
export function contradicts(itemText: string, quotes: readonly string[]): string | null {
  if (!quotes.length || !quotes.some(q => q.trim())) return null; // provenance validators own missing evidence
  const item = markCounts(comparisonText(itemText));
  // Process separately: a phrase ending one quote cannot form an idiom with another.
  const sources = quotes.map(quote => markCounts(comparisonText(quote)));
  const negative = sources.some(source => source.negations > 0);
  const reason = (detail: string) => `item contradicts its quote(s): ${detail}`;
  if ((item.negations > 0) !== negative) return reason('negation differs');
  if (sources.some(source => source.conditions > 0) && !item.conditions) return reason('condition omitted');
  const quotedNumbers = new Set(quotes.flatMap(quote => [...numberLiterals(quote, true)]));
  for (const number of numberLiterals(itemText)) if (!quotedNumbers.has(number)) return reason(`number ${number} is not quoted`);
  return null;
}
