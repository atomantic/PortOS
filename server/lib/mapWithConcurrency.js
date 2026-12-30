/**
 * Generic bounded-concurrency async mapper that preserves input order while capping in-flight work.
 */

/**
 * Map items with a bounded number of in-flight async operations while
 * preserving input order in the returned array.
 */
export async function mapWithConcurrency(items, concurrency, fn) {
  if (!Array.isArray(items)) {
    throw new TypeError('mapWithConcurrency: items must be an array');
  }
  if (typeof fn !== 'function') {
    throw new TypeError('mapWithConcurrency: fn must be a function');
  }

  const requestedConcurrency = Number(concurrency);
  const normalizedConcurrency = Number.isFinite(requestedConcurrency)
    ? Math.max(1, Math.floor(requestedConcurrency))
    : 1;
  const workerCount = Math.min(items.length, normalizedConcurrency);
  const results = new Array(items.length);
  let cursor = 0;
  let failed = false;
  let firstError;

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!failed && cursor < items.length) {
      const i = cursor++;
      try {
        results[i] = await fn(items[i], i);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  }));

  if (failed) throw firstError;
  return results;
}
