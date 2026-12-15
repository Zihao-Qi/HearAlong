// A bounded lexical guard, not entailment. Callers still validate provenance.
// Null does not prove the item is true, a translation, or about the same subject.
import { hasHan, markCounts, tokens } from './transcript-words.ts';

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const NEGATIVE = new Set('不 没 沒 无 無 未 别 別 非 莫 勿 不能 不会 不會 不是 不要 不用 不必 不该 不該 不再 不可 不行 没有 沒有 没法 沒法 无法 無法 尚未 从未 從未 并非 並非 绝不 絕不 未能 还没 還沒 并不 並不 就不 从不 從不'.split(' '));
const POSITIVE = new Set('不同 不断 不斷 不少 不过 不過 不得不 不仅 不僅 不但 不光 不管 不错 不錯 差不多 非常 未来 未來 无论 無論 无线 無線 别人 別人'.split(' '));
const QUESTIONS = new Set('能不能 会不会 會不會 是不是 要不要 有没有 有沒有 可不可以'.split(' '));
const CONDITIONS = new Set('如果 除非 假如 若 要是 只要 万一 萬一 否则 否則 的话 的話 一旦 假设 假設 前提是'.split(' '));

// A deliberately bounded clause recognizer, not an English parser. It distinguishes
// "provided QA approves" / "Once the tests pass" from "provided dataset" / "once a week".
const clause = /^(?:that\s+)?(?!(?:in|by|on|with|for|to)\b)(?:[a-z][\w'-]*\s+){1,4}(?:is|are|was|were|will|would|can|could|should|must|may|might|has|have|had|do|does|did|pass(?:es)?|fail(?:s)?|approv(?:e|es)|finish(?:es)?|complete(?:s)?|rise(?:s)?|hold(?:s)?|work(?:s)?|return(?:s)?|agree(?:s)?|accept(?:s)?|allow(?:s)?|need(?:s)?|run(?:s)?|stop(?:s)?|meet(?:s)?)\b/iu;
function comparisonMarks(text: string, quote = false) {
  let plain = text.normalize('NFKC').toLowerCase().replace(/[‘’ʼ`]/gu, "'");
  // Only a quote's leading discourse marker, not every no/not in an idiom.
  if (quote) plain = plain.replace(/^\s*(?:no|不|没有|沒有|不是)\s*,\s*/iu, '');
  const words = [...segmenter.segment(plain)].filter(s => s.isWordLike);
  let negations = 0, conditions = 0;
  for (const [i, part] of words.entries()) {
    const word = part.segment;
    if (!hasHan(word)) continue;
    const previous = words[i - 1];
    const adjacent = previous && !plain.slice(previous.index + previous.segment.length, part.index).trim();
    if (CONDITIONS.has(word) || word === '前提' && adjacentNext(i, '是')) conditions++;
    // Inventory "只有5个" is not conditional, unlike the word pattern 只有…才/才能.
    if (word === '只有' && words.slice(i + 1).some(next => /^(?:才|才能)$/u.test(next.segment)
      && !/[。?!;！？；,]/u.test(plain.slice(part.index, next.index)))) conditions++;
    if (word === '除非') { negations++; continue; } // unless has the polarity of if…not
    if (QUESTIONS.has(word)) {
      // ICU sometimes splits 委员会|不会 as 委员|会不会. This single boundary repair
      // retains the actual negative instead of treating the committee's name as a question.
      if (word === '会不会' && adjacent && previous.segment.endsWith('委员')) negations++;
      continue;
    }
    // Productive A-not-A questions can be one or two ICU words: 有|没有,
    // 要|不要, 高|不高, 需|不需要. Match the previous WHOLE word, not a
    // suffix such as 功能's 能 or 所有's 有.
    if (adjacent && /^[不没沒]/u.test(word) && word.slice(1).startsWith(previous.segment)) continue;
    if (NEGATIVE.has(word) || word === '不过' && adjacentNext(i, '关')) { negations++; continue; }
    // ICU keeps positive words intact. Never remove words and glue their neighbors
    // (的|无线|话筒 must not become the phantom condition 的话).
    if (POSITIVE.has(word)) continue;
    if (/^[不没沒未无無非]/u.test(word)) negations++;
  }
  function adjacentNext(i: number, next: string) {
    return words[i + 1]?.segment === next && !plain.slice(words[i].index + words[i].segment.length, words[i + 1].index).trim();
  }
  // Reuse memory's English counters, but never pass Han through its deliberately
  // character-based policy. Comparison-only paraphrases do not affect memory.
  const english = plain.replace(/\p{Script=Han}+/gu, ' ');
  const base = markCounts(english.replace(/\bprovided\b/giu, 'supplied')
    .replace(/\b(?:nothing|nobody|neither|unchanged|unfinished)\b/giu, 'not'));
  negations += base.negations + (english.match(/\bunless\b/giu)?.length ?? 0);
  conditions += base.conditions + (english.match(/\b(?:assuming|in\s+case|as\s+long\s+as|only\s+(?:after|when)|subject\s+to|otherwise)\b/giu)?.length ?? 0);
  for (const marker of english.matchAll(/(?:^|[.!?;,])\s*once\s+|\bprovided\s+(?:\(that\)\s+)?/giu)) {
    if (clause.test(english.slice(marker.index + marker[0].length))) conditions++;
  }
  return { negations, conditions };
}

const SMALL = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
/** Spoken counts support digits in an item, never create an obligation for its
 * pronoun "one". Parse whole counts, not 5 from "three point five" or 500 from
 * "a thousand five hundred". Punctuation and quote boundaries are kept by callers. */
function quotedNumbers(parts: string[]): Set<string> {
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
    const head = parts[at] === 'a' && /^(?:hundred|thousand|million|billion)$/u.test(parts[at + 1] ?? '') ? { value: 1, end: at + 1 } : under100(at);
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
    if (/^(?:hundred|thousand|million|billion)$/u.test(parts[count.end] ?? '')) {
      i = count.end;
      while (i + 1 < parts.length && (SMALL.includes(parts[i + 1]) || TENS.includes(parts[i + 1])
        || /^(?:hundred|thousand|million|billion|and|-|point)$/u.test(parts[i + 1]))) i++;
      continue;
    }
    let value = String(count.value);
    if (parts[count.end] === 'point') {
      let end = count.end + 1, fraction = '';
      while (SMALL.indexOf(parts[end]) >= 0 && SMALL.indexOf(parts[end]) < 10) fraction += SMALL.indexOf(parts[end++]);
      if (fraction) { value += '.' + fraction.replace(/0+$/u, ''); count.end = end; value = value.replace(/\.$/u, ''); }
    }
    const sign = ['minus', 'negative'].includes(parts[start - 1]) && value !== '0' ? '-' : '';
    result.add(sign + value);
    i = count.end - 1;
  }
  return result;
}

/** Only digit membership and attached signs, not quantities, relations or units.
 * Never convert digit strings via Number: large integers must remain distinct. */
function numberLiterals(text: string, quoted = false): Set<string> {
  const plain = text.replace(/[。，、；？！]/gu, ' ; ').normalize('NFKC').toLowerCase()
    .replace(/−/gu, '-') // Only a minus, not prose en/em dashes.
    .replace(/(\p{Script=Latin}{2,})-(?=\d)/gu, '$1 ');
  const numbers = new Set<string>();
  for (const m of plain.matchAll(/(?<![\p{Script=Latin}\p{N}.])(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)/gu)) {
    if (/^0+$/u.test(m[0]) && /\d:$/u.test(plain.slice(0, m.index))) continue; // :00 adds no quantity
    const [whole, fraction] = m[0].replace(/,/gu, '').split('.');
    const decimals = fraction?.replace(/0+$/u, '');
    const value = (whole || '0').replace(/^0+(?=\d)/u, '') + (decimals ? `.${decimals}` : '');
    const before = plain.slice(0, m.index);
    // A range/date's adjacent digit owns its separator. "1 -5" is not "1-5".
    const attached = /([+\-±])[$£€¥]?$/u.exec(before);
    let sign = attached && !/\d$/u.test(before.slice(0, attached.index)) ? attached[1] : '';
    if (!sign && /(?:\b(?:negative|minus)\s+|零下|(?<!正)[负負])$/u.test(before) && !/\bplus\s+or\s+minus\s+$/u.test(before)) sign = '-';
    numbers.add((value === '0' || sign === '+' ? '' : sign) + value);
  }
  if (quoted) for (const part of plain.split(/[.,;:!?…]/u)) for (const number of quotedNumbers(tokens(part))) numbers.add(number);
  return numbers;
}

/** Quotes support an item together. A single same-script quote may not lose a
 * negative (after leading discourse No/不); translations and multiple quotes
 * compare presence, without pretending to align their clauses. */
export function contradicts(itemText: string, quotes: readonly string[]): string | null {
  if (!quotes.length || !quotes.some(q => q.trim())) return null;
  const item = comparisonMarks(itemText), sources = quotes.map(quote => comparisonMarks(quote, true));
  const negative = sources.some(source => source.negations > 0);
  const reason = (detail: string) => `item contradicts its quote(s): ${detail}`;
  if (Boolean(item.negations) !== negative || quotes.length === 1 && hasHan(itemText) === hasHan(quotes[0]) && item.negations < sources[0].negations) return reason('negation differs');
  if (sources.some(source => source.conditions > 0) && !item.conditions) return reason('condition omitted');
  const quotedNumbers = new Set(quotes.flatMap(quote => [...numberLiterals(quote, true)]));
  for (const number of numberLiterals(itemText)) if (!quotedNumbers.has(number)) return reason(`number ${number} is not quoted`);
  return null;
}
