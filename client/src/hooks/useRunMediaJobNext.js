/**
 * "Run next" for a queued media job: moves it to the front of its lane and toasts the outcome.
 *
 * The queue's `media-jobs:changed` event carries the new order to every open page, so callers
 * update nothing themselves.
 */

import { useCallback, useState } from 'react';
import toast from '../components/ui/Toast';
import { runMediaJobNext } from '../services/apiMediaJobs.js';

/** `movingNext` is the set of job ids whose move is on its way; `runNext(jobId)` settles when it is done. */
export default function useRunMediaJobNext() {
  const [movingNext, setMovingNext] = useState(() => new Set());
  const runNext = useCallback((jobId) => {
    setMovingNext((ids) => new Set(ids).add(jobId));
    return runMediaJobNext(jobId, { silent: true })
      .then((result) => toast.success(result.moved ? 'Moved to the front of its lane' : 'Already next in its lane'))
      .catch((err) => toast.error(err?.message || 'Could not move this render to the front'))
      .finally(() => setMovingNext((ids) => { const next = new Set(ids); next.delete(jobId); return next; }));
  }, []);
  return { movingNext, runNext };
}
