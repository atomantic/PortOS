/**
 * Promise-based async semaphore for capping concurrent operations.
 */

/**
 * Creates a counting async semaphore with `limit` concurrent permits.
 * Returns a `withPermit(fn)` helper that acquires a permit before invoking
 * `fn` and releases it in `finally` on both fulfillment and rejection.
 */
export function createSemaphore(limit) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('createSemaphore: limit must be a positive integer');
  }
  let active = 0;
  const waiters = [];
  return async function withPermit(fn) {
    if (active < limit) {
      active += 1;
    } else {
      await new Promise((resolve) => {
        waiters.push(resolve);
      });
    }
    try {
      return await fn();
    } finally {
      const next = waiters.shift();
      if (next) {
        next();
      } else {
        active -= 1;
      }
    }
  };
}
