/**
 * Per-KEY serialized async work queue (sibling to `fileWriteQueue.js`'s single tail).
 *
 * `createKeyCachedQueue()` returns `queue(key, work)` that chains each `work` thunk onto the prior
 * in-flight promise for that `key` — same-key work runs one-after-another (later sees earlier's
 * committed result), different keys run concurrently. Self-pruning tail Map; `work` runs on both
 * fulfil and reject so one failure can't stall the chain; carries `.clear()` for test reset. Used by
 * the media-job completion hooks (writers-room / catalog / music-video scene-image attach) to
 * serialize per-record.
 */

export function createKeyCachedQueue() {
  const tails = new Map();

  function queue(key, work) {
    const prev = tails.get(key) || Promise.resolve();
    // Run `work` on both fulfil AND reject so a prior failure doesn't stall the chain.
    const next = prev.then(work, work);
    tails.set(key, next);
    // Evict once settled unless something newer chained on; swallowed so eviction can't be an unhandled rejection.
    const evict = () => { if (tails.get(key) === next) tails.delete(key); };
    next.then(evict, evict);
    return next;
  }

  // Reserve an admission scope and FIFO position in the caller's turn.
  // Admission may await I/O before invoking work; do not let a later caller
  // overtake it or run the work inside the preceding caller's scope.
  queue.admitted = (key, admit, work) => {
    const turn = Promise.withResolvers();
    const publication = (async () => admit(async () => {
      await turn.promise;
      return work();
    }))().then(value => ({ value }), error => ({ error, failed: true }));
    return queue(key, async () => {
      turn.resolve();
      const result = await publication;
      if (result.failed) throw result.error;
      return result.value;
    });
  };

  queue.clear = () => tails.clear();
  return queue;
}
