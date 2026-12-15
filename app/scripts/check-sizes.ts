// Standalone checks may select one existing size without changing the default CI matrix.
export function checkSizes<T>(sizes: readonly T[], name: (size: T) => string, requested = process.env.MEETING_CHECK_SIZE): readonly T[] {
  if (requested === undefined) return sizes;
  const selected = sizes.filter(size => name(size) === requested);
  if (!selected.length) throw new Error(`MEETING_CHECK_SIZE: unknown size ${JSON.stringify(requested)} (known: ${sizes.map(name).join(', ')}).`);
  return selected;
}
