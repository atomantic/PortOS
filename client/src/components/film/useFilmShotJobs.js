// The Film shots whose stills or clips are queued, rendering or failed (#24606, #24683, #24730). The list
// is read from the media queue by the work's `filmShot` tag (so a reload shows them again), again whenever
// the queue changes (a job started, went back to waiting or moved, #25069) and on reconnect. In between, a
// queue response adds jobs and the generation's terminal events settle them: completed and canceled drop
// the spinner, failed keeps the shot in `failed` with its error. No timer.
// A job counts only for the version it was requested on or a version made from it (#24684): that is
// where the server files the take, so a spinner elsewhere would never resolve into one.

import { useCallback, useMemo, useState } from 'react';
import { createOrphanTerminalBuffer } from '../../lib/orphanTerminalBuffer';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { useSocketResource } from '../../hooks/useSocketResource';
import { listFilmClips, listFilmStills } from '../../services/apiFilm';

const QUEUE_EVENTS = ['media-jobs:changed'];
// A local update supersedes a read in flight, so the read runs again.
const RECONCILE = { reconcilePending: true };
const NO_JOBS = [];
const NO_FAILED = [];

// A still is an Image Gen render, a clip a Video Gen one; each reads its own list and its own terminal events.
const KINDS = Object.freeze({
  still: { list: listFilmStills, event: 'image-gen' },
  clip: { list: listFilmClips, event: 'video-gen' },
});

/** The fields a queued job keeps once it fails; `addsTake` offers the retry on a shot that has a picture, `extension` never offers one. */
const failedEntry = ({ jobId, shotId, addsTake, extension }, draftId) => ({
  jobId, shotId, draftId, ...(addsTake ? { addsTake } : {}), ...(extension ? { extension } : {}),
});

/** Move a live job out of `jobs`; `failure` (when given) replaces its shot's failed entry. */
function settleJob(previous, jobId, failure) {
  const job = previous?.jobs?.find((item) => item.jobId === jobId);
  if (!job) return previous;
  const failed = (previous.failed || NO_FAILED).filter((item) => item.shotId !== job.shotId);
  return {
    jobs: previous.jobs.filter((item) => item.jobId !== jobId),
    failed: failure ? [...failed, { ...failedEntry(job, job.draftId), ...failure }] : failed,
  };
}

/** The id and every version it was made from, newest first. */
export function draftLineage(drafts, draftId) {
  const lineage = [];
  for (let id = draftId; id && !lineage.includes(id); id = drafts.find((item) => item.id === id)?.createdFromVersionId) lineage.push(id);
  return lineage;
}

/** `kind` is `'still'` or `'clip'`. */
export default function useFilmShotJobs(workId, kind, drafts = NO_JOBS, activeDraftId = null) {
  const { list, event } = KINDS[kind];
  const { data, error, updateData } = useSocketResource(
    ({ signal }) => list(workId, { signal, silent: true }),
    { events: QUEUE_EVENTS, resourceKey: workId },
  );
  const jobs = data?.jobs || NO_JOBS;
  const failedJobs = data?.failed || NO_FAILED;
  // A terminal event can beat the queue response that `add` receives (a still that fails at once), so each one is kept briefly for `add` to apply.
  const [ended] = useState(createOrphanTerminalBuffer);
  const [lastCompleted, setLastCompleted] = useState(null);
  const onCompleted = useCallback((payload) => {
    ended.note(payload?.generationId, null);
    const completed = jobs.find(item => item.jobId === payload?.generationId);
    if (kind === 'clip' && completed && payload?.filename) {
      setLastCompleted({ workId, ...completed, filename: payload.filename });
    }
    updateData((previous) => {
      const job = previous?.jobs?.find((item) => item.jobId === payload?.generationId);
      return job ? settleJob(previous, job.jobId) : previous;
    }, RECONCILE);
  }, [updateData, ended, jobs, kind, workId]);
  const onFailed = useCallback((payload) => {
    const failure = { status: 'failed', error: payload?.error || payload?.message || null };
    ended.note(payload?.generationId, failure);
    updateData((previous) => settleJob(previous, payload?.generationId, failure), RECONCILE);
  }, [updateData, ended]);
  const onCanceled = useCallback((payload) => {
    const failure = { status: 'canceled', error: null };
    ended.note(payload?.generationId, failure);
    updateData((previous) => settleJob(previous, payload?.generationId, failure), RECONCILE);
  }, [updateData, ended]);
  useSocketEvent(`${event}:completed`, onCompleted);
  useSocketEvent(`${event}:failed`, onFailed);
  useSocketEvent(`${event}:canceled`, onCanceled);
  // A shot that is rendering again is no longer failed.
  const add = useCallback((queued) => {
    // Jobs that already ended never show as rendering; a failed or canceled one lands in `failed`.
    const earlyEnds = new Map(queued.filter((job) => ended.peek(job.jobId) !== undefined).map((job) => [job.jobId, ended.take(job.jobId)]));
    updateData((previous) => {
      const known = new Set((previous?.jobs || []).map((job) => job.jobId));
      const added = queued
        .filter((job) => !known.has(job.jobId) && !earlyEnds.has(job.jobId))
        .map((job) => ({ status: 'queued', draftId: activeDraftId, ...job }));
      const requeued = new Set(queued.map((job) => job.shotId));
      const endedFailures = queued
        .filter((job) => earlyEnds.get(job.jobId))
        .map((job) => ({ ...failedEntry(job, activeDraftId), ...earlyEnds.get(job.jobId) }));
      return {
        jobs: [...(previous?.jobs || []), ...added],
        failed: [...(previous?.failed || NO_FAILED).filter((item) => !requeued.has(item.shotId)), ...endedFailures],
      };
    }, RECONCILE);
  }, [updateData, activeDraftId, ended]);
  const lineage = useMemo(() => draftLineage(drafts, activeDraftId), [drafts, activeDraftId]);
  const inFlight = useMemo(() => jobs.filter((job) => lineage.includes(job.draftId)), [jobs, lineage]);
  const rendering = useMemo(() => new Set(inFlight.map((job) => job.shotId)), [inFlight]);
  /** The jobs still waiting, front of the queue first. */
  const waiting = useMemo(() => inFlight.filter((job) => job.status === 'queued'), [inFlight]);
  const failed = useMemo(
    () => new Map(failedJobs.filter((job) => lineage.includes(job.draftId)).map((job) => [job.shotId, job])),
    [failedJobs, lineage],
  );
  // The read failed and nothing was ever loaded: "nothing rendering" would be a guess.
  const loadError = error ? (error.message || 'Could not read the render queue') : null;
  /** How many in-flight jobs would stay in Media History if `draftId` became the active version. */
  const strandedBy = useCallback((draftId) => {
    const target = draftLineage(drafts, draftId);
    return jobs.filter((job) => !target.includes(job.draftId)).length;
  }, [jobs, drafts]);
  const recentCompleted = lastCompleted && lastCompleted.workId === workId && lineage.includes(lastCompleted.draftId) ? lastCompleted : null;
  return { rendering, inFlight, waiting, failed, loadError, add, strandedBy, recentCompleted };
}
