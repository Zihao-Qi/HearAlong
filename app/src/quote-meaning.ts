// A bounded lexical guard, not entailment. Callers still validate provenance.
// Null does not prove the item is true, a translation, or about the same subject.
import { hasHan, markCounts, tokens } from './transcript-words.ts';

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
// One comparison-only lexicon. Missing positive words are conservative; never
// delete them or glue their neighbors. Memory's character policy stays unchanged.
const POSITIVE = new Set('不同 不断 不斷 不少 不过 不過 不得不 不仅 不僅 不但 不光 不管 不错 不錯 差不多 非常 未来 未來 无论 無論 无线 無線 别人 別人 别的 別的 类别 類別 区别 區別 特别 特別 级别 級別 差别 差別 分别 分別 识别 識別 不久 不论 不論 不妨 无缝 無縫 无损 無損 无监督 無監督 无人机 無人機 无障碍 無障礙 非洲'.split(' '));
const POSITIVE_LENGTH = Math.max(...[...POSITIVE].map(word => word.length));
const QUESTIONS = new Set('能不能 会不会 會不會 是不是 要不要 有没有 有沒有 可不可以 行不行 好不好 对不对 對不對'.split(' '));
const CONDITIONS = new Set('如果 除非 假如 若 要是 只要 万一 萬一 否则 否則 不然 要不然 的话 的話 一旦 假设 假設 前提是'.split(' '));
const SUBJECT = /^(?:[我你您他她它咱][们們]?|大家|那|这|這|也|还|還|都|到底|究竟|现在|現在|今天|明天|昨天|后天|後天|今晚|明早|下午|上午|晚上|早上|(?:周|週|星期|礼拜|禮拜)[一二三四五六日天末])$/u;
const numeral = /^[\d零一二三四五六七八九十百千万萬亿億两兩]+$/u;
function comparisonMarks(text: string, quote = false) {
  let plain = text.normalize('NFKC').toLowerCase().replace(/[‘’ʼ`]/gu, "'");
  // Where a phrase has two readings that differ in meaning, the check does not guess: the item goes to review.
  // “No. 2” (an ordinal, or “No.” then “2 people objected”) is such a phrase.
  let unclear = /\bno\.\s*\d/u.test(plain);
  plain = plain.replace(/\bno\.\s*(?=\d)/gu, ' ');
  // Only a quote's leading discourse marker, not every no/not in an idiom.
  if (quote) plain = plain.replace(/^\s*(?:no|不|没有|沒有|不是)\s*,\s*/iu, '');
  const words = [...segmenter.segment(plain)].filter(s => s.isWordLike);
  const adjacent = (i: number) => i > 0 && i < words.length && !plain.slice(words[i - 1].index + words[i - 1].segment.length, words[i].index).trim();
  const nextIs = (i: number, next: string) => words[i + 1]?.segment === next && adjacent(i + 1);
  // A direct question: a question mark ends the clause (a decimal point or file name does not end it).
  const question = (i: number) => /^(?:[^。!?！？;；.]|\.(?=\S))*[?？]/u.test(plain.slice(words[i].index + words[i].segment.length));
  // A noun may end in the A-not-A's first character (董事会|不会 read as 董事|会不会, 产能, 命令行, 配对). That can
  // only happen for 会/能/行/对, and not after a pronoun, adverb or time word (你会不会, 周五能不能).
  const glued = (i: number) => adjacent(i) && /^[会會能行对對]/u.test(words[i].segment) && !SUBJECT.test(words[i - 1].segment);
  let negations = 0, conditions = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i].segment;
    if (!hasHan(word)) continue;
    if (CONDITIONS.has(word) || word === '前提' && nextIs(i, '是')) conditions++;
    // Only a sentence boundary ends 只有…才, not its normal intervening comma.
    if (word === '只有' && words.slice(i + 1).some(next => /^才/u.test(next.segment)
      && !/[。!?;！？；]|\.(?:\s|$)/u.test(plain.slice(words[i].index, next.index)))) conditions++;
    if (word === '除非') { negations++; continue; } // unless = if…not
    if (word === '不然' || word === '要不然') continue; // otherwise, not a negative
    // A-not-A asks only in a direct question with no glued noun before it. Inside a statement (确认能不能…) or
    // after a possible noun split (董事|会不会), it is either a question or a real negative: unclear.
    {
      const previous = words[i - 1]?.segment;
      const repeated = adjacent(i) && !numeral.test(previous) && /^[不没沒]/u.test(word) && (
        word.length > 1 && word.slice(1).startsWith(previous) ||
        word.length === 1 && adjacent(i + 1) && words[i + 1].segment.startsWith(previous));
      if (QUESTIONS.has(word) || repeated) {
        if (!question(i) || QUESTIONS.has(word) && glued(i)) unclear = true;
        continue;
      }
      // 通过了没有？ / 做完没？ ask; they do not deny.
      if (/^(?:了)?[没沒]有?$/u.test(word) && /^\s*[?？]/u.test(plain.slice(words[i].index + word.length))) continue;
    }
    // Retain the existing narrow ICU 不过|关 boundary repair.
    if (word === '不过' && nextIs(i, '关')) { negations++; continue; }
    // ICU may split a positive lexeme (无|监督, 无人|机). Match only whole,
    // adjacent word segments from the ONE lexicon, never a substring of a word.
    let positiveEnd = -1, lexeme = '';
    for (let j = i; j < words.length && (j === i || adjacent(j)); j++) {
      lexeme += words[j].segment;
      if (lexeme.length > POSITIVE_LENGTH) break;
      if (POSITIVE.has(lexeme)) positiveEnd = j;
    }
    if (positiveEnd >= i) { i = positiveEnd; continue; }
    if (/[不没沒无無未别別非]/u.test(word) || word === '莫' || word === '勿') negations++;
  }
  // Reuse memory's English counters without feeding them Han characters.
  const english = plain.replace(/\p{Script=Han}+/gu, ' ');
  const base = markCounts(english.replace(/\bprovided\b/giu, 'supplied')
    .replace(/\b(?:nothing|nobody|neither|unchanged|unfinished)\b/giu, 'not'));
  negations += base.negations + (english.match(/\bunless\b/giu)?.length ?? 0);
  conditions += base.conditions + (english.match(/\b(?:assuming|in\s+case|as\s+long\s+as|only\s+(?:after|when)|subject\s+to|otherwise|(?:provided|providing)\s+that)\b/giu)?.length ?? 0);
  conditions += english.match(/(?:^|[.!?,])\s*once\s+(?!(?:a|an|every|per|more|again)\b|in\s+a\s+while\b)/giu)?.length ?? 0;
  // Numbers whose reading is open: 方案1：20 (a label or the time 1:20) and a range with a Han unit that does not
  // repeat (5度-10, 30秒-2分钟: a range or a negative bound).
  // A Han word ending in a verb (为, 是, 设为, 到) introduces a value: 通道1为-6dB is negative. Each range is judged
  // on its own, after full-width digits and dashes are folded.
  const folded = text.replace(/[０-９]/gu, d => String.fromCharCode(d.charCodeAt(0) - 0xfee0)).replace(/[－−]/gu, '-');
  if (/\d：\d/u.test(folded)) unclear = true;
  for (const m of folded.matchAll(/\d(\p{Script=Han}{1,2})-(?=\d)/gu)) {
    const rest = folded.slice(m.index + m[0].length);
    if (!/[为為是到至得了在约約]$/u.test(m[1]) && !rest.match(/^[\d,.]+(\p{Script=Han}{1,2})/u)?.[1].startsWith(m[1])) unclear = true;
  }
  return { negations, conditions, unclear };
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
  const plain = text.replace(/[。，、；？！]/gu, ' ; ').normalize('NFKC')
    .replace(/\b[TDQ]-\d+\b/gu, ' ')
    // An item's ordinal label creates no quantity obligation. A quoted ordinal
    // can still support its plain spelling ("option No. 2" → "option 2").
    .replace(/\bno\.\s*(\d+)\b/giu, '$1') // option No. 2 / NO.2 is the number 2 on both sides
    .toLowerCase().replace(/−/gu, '-') // Only a minus, not prose en/em dashes.
    // A range after % or a Latin unit written against the number (5%-10%, 5s-10s, $10k-$20k). A Han clause before a
    // minus (通道1为-6dB) keeps the sign.
    .replace(/(\d+(?:\.\d+)?(?:%|[a-z]{1,3}))-(?=[$£€¥]?\d)/gu, '$1 ')
    // A Han unit is a range only when it repeats after the upper bound (3点-4点, 3分钟-5分钟).
    .replace(/(\d+(\p{Script=Han}{1,2}))-(?=[\d,]+(?:\.\d+)?\2)/gu, '$1 ')
    .replace(/(\p{Script=Latin}{2,})-(?=\d)/gu, '$1 ');
  const numbers = new Set<string>();
  for (const m of plain.matchAll(/(?<![\p{Script=Latin}\p{N}.])(?:\d+:\d{1,2}(?!\d|\.\d)|\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)/gu)) {
    const [whole, fraction] = m[0].replace(/,/gu, '').split('.');
    const decimals = fraction?.replace(/0+$/u, '');
    let value = (whole || '0').replace(/^0+(?=\d)/u, '') + (decimals ? `.${decimals}` : '');
    if (value.includes(':')) {
      const [hour, minute] = value.split(':');
      value = hour + (/^0+$/u.test(minute) ? '' : ':' + minute.padStart(2, '0'));
    }
    const before = plain.slice(0, m.index);
    // A range/date's adjacent digit owns its separator. "1 -5" is not "1-5".
    const attached = /([+\-±])[$£€¥]?$/u.exec(before);
    let sign = attached && !/\d$/u.test(before.slice(0, attached.index)) ? attached[1] : '';
    if (!sign && /(?:\b(?:negative|minus)\b\s*|零下\s*|(?<!正)[负負]\s*)[$£€¥]?\s*$/u.test(before)
      && !/\bplus\s+or\s+minus\s*[$£€¥]?\s*$/u.test(before)) sign = '-';
    numbers.add((value === '0' || sign === '+' ? '' : sign) + value);
  }
  if (quoted) for (const part of plain.split(/[.,;:!?…]/u)) for (const number of quotedNumbers(tokens(part))) numbers.add(number);
  return numbers;
}

/** Quotes support an item together. A single same-script quote must retain the
 * negative count (after leading discourse No/不); translations and multiple
 * quotes compare presence, without pretending to align their clauses. */
export function contradicts(itemText: string, quotes: readonly string[]): string | null {
  if (!quotes.length || !quotes.some(q => q.trim())) return null;
  const item = comparisonMarks(itemText), sources = quotes.map(quote => comparisonMarks(quote, true));
  const negative = sources.some(source => source.negations > 0);
  const reason = (detail: string) => `item contradicts its quote(s): ${detail}`;
  if (item.unclear || sources.some(source => source.unclear)) return 'item may contradict its quote(s): a phrase there reads two ways';
  if (Boolean(item.negations) !== negative || quotes.length === 1 && hasHan(itemText) === hasHan(quotes[0]) && item.negations !== sources[0].negations) return reason('negation differs');
  if (sources.some(source => source.conditions > 0) && !item.conditions) return reason('condition omitted');
  const quotedNumbers = new Set(quotes.flatMap(quote => [...numberLiterals(quote, true)]));
  for (const number of numberLiterals(itemText)) if (!quotedNumbers.has(number)) return reason(`number ${number} is not quoted`);
  return null;
}
