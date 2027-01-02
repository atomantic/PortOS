/**
 * Promise-based async semaphore for capping concurrent operations.
 */

function abortError(signal) {
  return signal.reason ?? new DOMException('Operation aborted', 'AbortError');
}

function timeoutError(timeoutMs) {
  return new DOMException(`Semaphore acquisition timed out after ${timeoutMs} ms`, 'TimeoutError');
}

/**
 * Creates a counting async semaphore with `limit` concurrent permits.
 * Returns a `withPermit(fn, { signal, timeoutMs } = {})` helper that acquires
 * a permit before invoking `fn` and releases it in `finally` on both
 * fulfillment and rejection. Queued waiters expire or abort without consuming
 * permits or invoking `fn`.
 */
export function createSemaphore(limit) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('createSemaphore: limit must be a positive integer');
  }
  let active = 0;
  const waiters = [];

  function release() {
    while (waiters.length > 0) {
      const next = waiters.shift();
      if (next.grant()) return;
    }
    active -= 1;
  }

  return async function withPermit(fn, { signal, timeoutMs } = {}) {
    if (signal?.aborted) {
      throw abortError(signal);
    }
    if (timeoutMs !== undefined) {
      if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs)) {
        throw new RangeError('withPermit: timeoutMs must be a number');
      }
      if (timeoutMs <= 0) {
        throw timeoutError(timeoutMs);
      }
    }

    if (active < limit) {
      active += 1;
    } else {
      await new Promise((resolve, reject) => {
        let timer = null;
        const cleanup = () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (signal) signal.removeEventListener('abort', onAbort);
        };
        const cancel = (err) => {
          if (waiter.settled) return;
          waiter.settled = true;
          cleanup();
          const idx = waiters.indexOf(waiter);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(err);
        };
        const onAbort = () => cancel(abortError(signal));
        const waiter = {
          settled: false,
          grant() {
            if (waiter.settled) return false;
            if (signal?.aborted) {
              cancel(abortError(signal));
              return false;
            }
            waiter.settled = true;
            cleanup();
            resolve();
            return true;
          },
        };
        waiters.push(waiter);
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
        }
        if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
          timer = setTimeout(() => cancel(timeoutError(timeoutMs)), timeoutMs);
        }
      });
    }
    try {
      if (signal?.aborted) {
        throw abortError(signal);
      }
      return await fn();
    } finally {
      release();
    }
  };
}
