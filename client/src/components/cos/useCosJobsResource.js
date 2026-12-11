import { useSocketResource } from '../../hooks/useSocketResource';
import { getCosJobs } from '../../services/apiAgents.js';
import socket from '../../services/socket.js';

const JOB_EVENTS = ['cos:jobs:changed', 'cos:jobs:incidents-changed'];
const matchesEvent = (change) => !change?.origin || change.origin !== socket.id;

export function useCosJobsResource(appId = null) {
  const { data, loading, error, refetch, updateData } = useSocketResource(async ({ signal }) => {
    const snapshot = await getCosJobs({ silent: true, signal });
    const jobs = snapshot.jobs || [];
    return { ...snapshot, jobs: appId === null ? jobs : jobs.filter(job => job.appId === appId) };
  }, {
    namespace: 'cos',
    resourceKey: appId,
    events: JOB_EVENTS,
    matchesEvent,
    coalesceMs: 100,
  });

  const applyMutation = (id, savedJob) => updateData(snapshot => {
    const previous = snapshot?.jobs.find(job => job.id === id);
    if (!previous || (savedJob && Date.parse(previous.updatedAt) > Date.parse(savedJob.updatedAt))) return snapshot;

    // The list may already reflect this write or a newer one. Adjust the
    // counts from the same snapshot that supplies the row being replaced.
    const jobs = savedJob
      ? snapshot.jobs.map(job => job.id === id ? { ...job, ...savedJob } : job)
      : snapshot.jobs.filter(job => job.id !== id);
    const stats = snapshot.stats && {
      ...snapshot.stats,
      total: Math.max(0, (snapshot.stats.total || 0) - Number(!savedJob)),
      enabled: Math.max(0, (snapshot.stats.enabled || 0) + Number(Boolean(savedJob?.enabled)) - Number(Boolean(previous.enabled))),
    };
    return { ...snapshot, jobs, stats };
  }, { reconcilePending: true });

  return {
    jobs: data?.jobs || [], stats: data?.stats, dataInputCatalog: data?.dataInputCatalog || [],
    loading, error, refetch, applyMutation,
  };
}
