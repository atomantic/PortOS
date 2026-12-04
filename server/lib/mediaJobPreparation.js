/**
 * `createMediaJobPreparation()` tracks per-job cancellation before cloud providers install a render
 * handle.
 *
 * `run`, `cancel`, `take`, and `ids` cover preparation, handoff, and bulk cancellation.
 * `createCancelRegistry()` builds the adapter's `cancel`/`cancelAll` over those preparations and its
 * active-handle map.
 */

import { randomUUID } from 'node:crypto';

/** Track per-job cancellation until a provider installs its render handle. */
export function createMediaJobPreparation() {
  const preparing = new Map();
  return {
    async run(params, generate) {
      const jobId = params.jobId || randomUUID();
      const entry = { aborted: false };
      preparing.set(jobId, entry);
      try {
        return await generate({ ...params, jobId });
      } finally {
        if (preparing.get(jobId) === entry) preparing.delete(jobId);
      }
    },
    cancel(jobId) {
      const entry = preparing.get(jobId);
      if (!entry) return false;
      entry.aborted = true;
      return 'pending';
    },
    // Called synchronously at the spawn/submit handoff; no await may separate
    // this gate from installing the provider's active handle.
    take(jobId) {
      const entry = preparing.get(jobId);
      preparing.delete(jobId);
      return entry?.aborted === true;
    },
    ids: () => [...preparing.keys()],
  };
}

/**
 * The `cancel(jobId)` / `cancelAll()` pair every cloud video adapter exports. A job still preparing is
 * canceled by flag (`'pending'`); a job with an installed handle is passed to `stop(entry, jobId)`, which
 * returns false when that handle cannot be stopped (for example, it is already finalizing).
 */
export function createCancelRegistry({ name, preparations, activeRequests, stop }) {
  const cancel = (jobId) => {
    if (!jobId) {
      throw new Error(`${name}.cancel requires a jobId — use cancelAll() to terminate every in-flight render`);
    }
    const pending = preparations.cancel(jobId);
    if (pending) return pending;
    const entry = activeRequests.get(jobId);
    if (!entry) return false;
    return stop(entry, jobId) !== false;
  };
  const cancelAll = () => {
    const ids = [...preparations.ids(), ...activeRequests.keys()];
    if (ids.length === 0) return false;
    for (const id of ids) cancel(id);
    return true;
  };
  return { cancel, cancelAll };
}
