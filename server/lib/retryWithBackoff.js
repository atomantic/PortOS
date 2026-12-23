/** Retry a fetch or other async operation with capped exponential backoff, predicate filtering, and AbortSignal support. */

function createAbortError(signal) {
  if (signal?.reason !== undefined) return signal.reason;
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  err.code = 'AbortError';
  return err;
}

function defaultSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(createAbortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run `fn(attempt)` up to `attempts` times with capped exponential backoff.
 *
 * @param {(attempt: number) => Promise<T>} fn
 * @param {{
 *   attempts?: number,
 *   baseMs?: number,
 *   maxMs?: number,
 *   retryIf?: (error: unknown, attempt: number) => boolean,
 *   signal?: AbortSignal,
 *   delayFn?: (attempt: number, error: unknown) => number,
 *   onRetry?: (error: unknown, info: { attempt: number, nextAttempt: number, attempts: number, delayMs: number }) => void,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 * }} [options]
 * @returns {Promise<T>}
 * @template T
 */
export async function retryWithBackoff(
  fn,
  {
    attempts = 3,
    baseMs = 200,
    maxMs = 30_000,
    retryIf = () => true,
    signal,
    delayFn,
    onRetry,
    sleep = defaultSleep,
  } = {},
) {
  const maxAttempts = Math.max(1, Number.isFinite(attempts) ? Math.floor(attempts) : 1);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (signal?.aborted) throw createAbortError(signal);
    try {
      return await fn(attempt);
    } catch (error) {
      if (signal?.aborted) throw createAbortError(signal);
      const hasMore = attempt + 1 < maxAttempts;
      if (!hasMore || !retryIf(error, attempt)) throw error;
      const delayMs = delayFn
        ? delayFn(attempt, error)
        : Math.min(maxMs, baseMs * 2 ** attempt);
      if (onRetry) {
        onRetry(error, { attempt, nextAttempt: attempt + 1, attempts: maxAttempts, delayMs });
      }
      await sleep(delayMs, signal);
    }
  }
  return undefined;
}
