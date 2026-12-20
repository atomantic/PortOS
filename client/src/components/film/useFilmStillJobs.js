// The Film shots whose stills are queued, rendering or failed (#24606, #24683). The list is read once
// from the media queue by the work's `filmShot` tag (so a reload shows them again) and on reconnect;
// a queue response adds jobs and the image terminal events settle them: completed and canceled drop
// the spinner, failed keeps the shot in `failed` with its error. No timer.

import { useCallback, useMemo } from 'react';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { useSocketResource } from '../../hooks/useSocketResource';
import { listFilmStills } from '../../services/apiWritersRoom';

const NO_EVENTS = [];
const NO_JOBS = [];
const NO_FAILED = [];

/** Move a live job out of `jobs`; `failure` (when given) replaces its shot's failed entry. */
function settleJob(previous, jobId, failure) {
  const job = previous?.jobs?.find((item) => item.jobId === jobId);
  if (!job) return previous;
  const failed = (previous.failed || NO_FAILED).filter((item) => item.shotId !== job.shotId);
  return {
    jobs: previous.jobs.filter((item) => item.jobId !== jobId),
    failed: failure ? [...failed, { jobId, shotId: job.shotId, draftId: job.draftId, ...failure }] : failed,
  };
}

export default function useFilmStillJobs(workId) {
  const { data, error, updateData } = useSocketResource(
    ({ signal }) => listFilmStills(workId, { signal, silent: true }),
    { events: NO_EVENTS, resourceKey: workId },
  );
  const jobs = data?.jobs || NO_JOBS;
  const failedJobs = data?.failed || NO_FAILED;
  const onCompleted = useCallback((payload) => {
    updateData((previous) => {
      const job = previous?.jobs?.find((item) => item.jobId === payload?.generationId);
      return job ? settleJob(previous, job.jobId) : previous;
    });
  }, [updateData]);
  const onFailed = useCallback((payload) => {
    updateData((previous) => settleJob(previous, payload?.generationId, { status: 'failed', error: payload?.error || payload?.message || null }));
  }, [updateData]);
  const onCanceled = useCallback((payload) => {
    updateData((previous) => settleJob(previous, payload?.generationId, { status: 'canceled', error: null }));
  }, [updateData]);
  useSocketEvent('image-gen:completed', onCompleted);
  useSocketEvent('image-gen:failed', onFailed);
  useSocketEvent('image-gen:canceled', onCanceled);
  // A shot that is rendering again is no longer failed.
  const add = useCallback((queued) => {
    updateData((previous) => {
      const known = new Set((previous?.jobs || []).map((job) => job.jobId));
      const added = queued.filter((job) => !known.has(job.jobId)).map((job) => ({ status: 'queued', ...job }));
      const requeued = new Set(queued.map((job) => job.shotId));
      return {
        jobs: [...(previous?.jobs || []), ...added],
        failed: (previous?.failed || NO_FAILED).filter((item) => !requeued.has(item.shotId)),
      };
    });
  }, [updateData]);
  const rendering = useMemo(() => new Set(jobs.map((job) => job.shotId)), [jobs]);
  const failed = useMemo(() => new Map(failedJobs.map((job) => [job.shotId, job])), [failedJobs]);
  // The read failed and nothing was ever loaded: "nothing rendering" would be a guess.
  const loadError = error ? (error.message || 'Could not read the render queue') : null;
  return { rendering, failed, loadError, add };
}
