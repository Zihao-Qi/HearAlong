/** Also for what is not an Error (an abort reason is a plain string), so that reporting a failure cannot fail itself. */
export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Waits for all of them, also after one has failed (Promise.all would not), then throws the first failure. For closing: nothing may still run. */
export async function settleAll(work: Iterable<unknown>): Promise<void> {
  const failed = (await Promise.allSettled(work)).find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}
