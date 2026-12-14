// One Han code point is one unit, including beside Latin words or digits. Splitting
// on script boundaries needs neither a dictionary nor spaces inserted by the ASR.
const units = /\p{Script=Han}|[^\s\p{Script=Han}]+/gu;
const word = /[\p{L}\p{N}]/u;
export const hasHan = (text: string) => /\p{Script=Han}/u.test(text);

/** Keep runs intact for lexical similarity (e.g. memory's minimum term length). */
export function lexicalTokens(text: string): string[] {
  const plain = text.normalize('NFKC').toLowerCase().replace(/[‘’ʼ`]/g, "'").replace(/[‐‑‒–—−]/g, '-');
  return plain.match(/[\p{L}\p{N}]+(?:['.,][\p{L}\p{N}]+)*|[^\s\p{L}\p{N}.,;:?"'…]/gu) ?? [];
}

/** Evidence ignores case and sentence punctuation, but keeps decimals, signs,
 * hyphens, comparisons, factorials and brackets as before. */
export function tokens(text: string): string[] {
  return lexicalTokens(hasHan(text) ? (text.match(units) ?? []).join(' ') : text);
}

export function words(parts: readonly string[]): number {
  return parts.filter(t => word.test(t)).length;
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
    if (++count > limit) return plain.slice(0, end);
    end = part.index + part[0].length;
  }
  return plain;
}
