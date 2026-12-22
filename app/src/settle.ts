/** Waits for all of them, also after one has failed (Promise.all would not), then throws the first failure. For closing: nothing may still run. */
export async function settleAll(work: Iterable<unknown>): Promise<void> {
  const failed = (await Promise.allSettled(work)).find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}
