// The Film shots whose stills are queued or rendering (#24606). The list is read once from the
// media queue by the work's `filmShot` tag (so a reload shows them again) and on reconnect; a
// queue response adds jobs and the image terminal events drop them. No timer. A job counts as
// rendering only for the version it was requested on or a version made from it (#24684): that is
// where the server files the take, so a spinner elsewhere would never resolve into one.

import { useCallback, useMemo } from 'react';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { useSocketResource } from '../../hooks/useSocketResource';
import { listFilmStills } from '../../services/apiWritersRoom';

const NO_EVENTS = [];
const NO_JOBS = [];

/** The id and every version it was made from, newest first. */
export function draftLineage(drafts, draftId) {
  const lineage = [];
  for (let id = draftId; id && !lineage.includes(id); id = drafts.find((item) => item.id === id)?.createdFromVersionId) lineage.push(id);
  return lineage;
}

export default function useFilmStillJobs(workId, drafts = NO_JOBS, activeDraftId = null) {
  const { data, updateData } = useSocketResource(
    ({ signal }) => listFilmStills(workId, { signal, silent: true }),
    { events: NO_EVENTS, resourceKey: workId },
  );
  const jobs = data?.jobs || NO_JOBS;
  const settle = useCallback((payload) => {
    const jobId = payload?.generationId;
    updateData((previous) => (previous?.jobs?.some((job) => job.jobId === jobId)
      ? { ...previous, jobs: previous.jobs.filter((job) => job.jobId !== jobId) }
      : previous));
  }, [updateData]);
  useSocketEvent('image-gen:completed', settle);
  useSocketEvent('image-gen:failed', settle);
  useSocketEvent('image-gen:canceled', settle);
  const add = useCallback((queued) => {
    updateData((previous) => {
      const known = new Set((previous?.jobs || []).map((job) => job.jobId));
      return { jobs: [...(previous?.jobs || []), ...queued.filter((job) => !known.has(job.jobId))] };
    });
  }, [updateData]);
  const lineage = useMemo(() => draftLineage(drafts, activeDraftId), [drafts, activeDraftId]);
  const rendering = useMemo(
    () => new Set(jobs.filter((job) => lineage.includes(job.draftId)).map((job) => job.shotId)),
    [jobs, lineage],
  );
  /** How many in-flight stills would stay in Media History if `draftId` became the active version. */
  const strandedBy = useCallback((draftId) => {
    const target = draftLineage(drafts, draftId);
    return jobs.filter((job) => !target.includes(job.draftId)).length;
  }, [jobs, drafts]);
  return { rendering, add, strandedBy };
}
