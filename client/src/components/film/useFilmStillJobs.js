// The Film shots whose stills are queued or rendering (#24606). The list is read once from the
// media queue by the work's `filmShot` tag (so a reload shows them again) and on reconnect; a
// queue response adds jobs and the image terminal events drop them. No timer.

import { useCallback, useMemo } from 'react';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { useSocketResource } from '../../hooks/useSocketResource';
import { listFilmStills } from '../../services/apiWritersRoom';

const NO_EVENTS = [];
const NO_JOBS = [];

export default function useFilmStillJobs(workId) {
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
  const rendering = useMemo(() => new Set(jobs.map((job) => job.shotId)), [jobs]);
  return { rendering, add };
}
