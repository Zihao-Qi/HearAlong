// One Han code point is one unit, including beside Latin words or digits. Splitting
// on script boundaries needs neither a dictionary nor spaces inserted by the ASR.
const units = /\p{Script=Han}|[^\s\p{Script=Han}。，、；：？！]+/gu;
const word = /[\p{L}\p{N}]/u;
const han = /^\p{Script=Han}$/u;
/** Lengths are in English words. One English word carries about as much as 1.5–2 Han characters, so a Han character
 * counts as half a word: a 3–25-word quote is 6–50 characters, as long a sentence as the English limits allow. */
export const HAN_PER_WORD = 2;
const weight = (part: string) => !word.test(part) ? 0 : han.test(part) ? 1 / HAN_PER_WORD : 1;
export const hasHan = (text: string) => /\p{Script=Han}/u.test(text);

/** Keep runs intact for lexical similarity (e.g. memory's minimum term length). */
/** A space where Latin letters or digits meet Han, so “not发” or “if通过” are separate words. Han names stay whole. */
export function scriptSpaced(text: string): string {
  return text.replace(/(?<=[\p{Script=Latin}\p{N}'])(?=\p{Script=Han})|(?<=\p{Script=Han})(?=[\p{Script=Latin}\p{N}])/gu, ' ');
}

export function lexicalTokens(text: string): string[] {
  // Separate before NFKC: a list like 3，4 is not a comma-formatted number like 3,400.
  const plain = text.replace(/[。，、；：？！]/gu, ' ').normalize('NFKC').toLowerCase().replace(/[‘’ʼ`]/g, "'").replace(/[‐‑‒–—−]/g, '-');
  return plain.match(/[\p{L}\p{N}]+(?:['.,][\p{L}\p{N}]+)*|[^\s\p{L}\p{N}.,;:?"'…]/gu) ?? [];
}

/** Evidence ignores case and sentence punctuation, but keeps decimals, signs,
 * hyphens, comparisons, factorials and brackets as before. */
export function tokens(text: string): string[] {
  return lexicalTokens(hasHan(text) ? (text.match(units) ?? []).join(' ') : text);
}

/** Conservative checks shared by owners, elided quotes and memory. Quote tokens may have spaces between Han characters.
 * There are no exceptions for positive words (非常, 特别, 未来…): punctuation is gone by now, so 测试区。别… reads as
 * 区别 and 尚未来得及 contains 未来. Counting them only rejects a quote or leaves an owner as proposed. 除非 counts
 * as both a condition and a negation, so 删除非公开数据 keeps its 非. */
export function mandarinMarks(text: string) {
  const compact = text.replace(/\s+/g, '');
  // Counts too: memory compares two wordings, and a kept 识别 must not stand in for a dropped 不.
  const negations = compact.match(/[不没沒无無未别別非]/gu)?.length ?? 0;
  const conditions = compact.match(/如果|除非|假如|若|要是|只要|[万萬]一|否[则則]|的[话話]|一旦|只有|假[设設]|前提/gu)?.length ?? 0;
  return { negation: negations > 0, condition: conditions > 0, negations, conditions };
}

export function words(parts: readonly string[]): number {
  return parts.reduce((n, t) => n + weight(t), 0);
}

/** Cadence and titles keep whitespace-delimited Latin words (including I/O or
 * one-way) as written. Slice the source, not the normalized comparison tokens. */
export function speechLength(text: string): number {
  return words(text.match(units) ?? []);
}

export function speechPrefix(text: string, limit: number): string {
  if (limit <= 0) return '';
  const plain = text.trim().replace(/\s+/g, ' ');
  let count = 0, end = 0;
  for (const part of plain.matchAll(units)) {
    if (!word.test(part[0])) continue;
    if ((count += weight(part[0])) > limit) return plain.slice(0, end);
    end = part.index + part[0].length;
  }
  return plain;
}
