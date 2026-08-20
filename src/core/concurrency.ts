/**
 * Bounded-concurrency map utility.
 * Runs `fn` on each item of `items` with at most `limit` executions in flight simultaneously.
 *
 * Error handling:
 * - failFast=true (default): first error rejects the whole batch
 * - failFast=false: collects all results/errors, returns results array
 *   (errors are re-thrown as AggregateError after all items finish)
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  failFast = true
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  const errors: { index: number; error: Error }[] = [];
  let cursor = 0;
  let aborted = false;

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      if (failFast && aborted) return;
      const idx = cursor++;
      if (idx >= items.length) return;
      try {
        results[idx] = await fn(items[idx], idx);
      } catch (err) {
        errors.push({ index: idx, error: err as Error });
        if (failFast) {
          aborted = true;
          return;
        }
        // Continue processing remaining items in collect-all mode
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );

  if (errors.length > 0) {
    if (failFast) {
      throw errors[0].error;
    }
    throw new AggregateError(
      errors.map((e) => e.error),
      `${errors.length}/${items.length} items failed in concurrent map`
    );
  }

  return results;
}
