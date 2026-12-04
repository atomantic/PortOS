/**
 * Toggle, trigger and delete for a list of scheduled jobs, with their toasts and the trigger's pending id.
 *
 * Use when: a surface lists JobCards (Jobs tab, an app's custom tasks).
 * `onStats({ total, enabled })` receives the count deltas a surface keeps in a header; `refresh` re-reads the list.
 */

import { useState } from 'react';
import toast from '../ui/Toast';
import { toggleCosJob, triggerCosJob, deleteCosJob } from '../../services/apiAgents.js';

export function useJobActions({ jobs, setJobs, refresh, onStats, noun = 'Job' }) {
  // The job whose trigger is in flight, so its card can disable Run now.
  const [triggering, setTriggering] = useState(null);

  const toggle = async (jobId) => {
    const result = await toggleCosJob(jobId, { silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });
    if (!result) return;
    toast.success(result.job.enabled ? `${noun} enabled` : `${noun} disabled`);
    // Merge over the listed row so server-derived `hasGate`/`nextRunAt` survive.
    const delta = (result.job.enabled ? 1 : 0) - (jobs.find(job => job.id === result.job.id)?.enabled ? 1 : 0);
    setJobs(prev => prev.map(job => (job.id === result.job.id ? { ...job, ...result.job } : job)));
    onStats?.({ total: 0, enabled: delta });
  };

  // `runOptions` carries the card's ad-hoc run configuration; the values apply to this run only.
  const trigger = async (jobId, runOptions) => {
    const toastId = toast.loading('Triggering job...');
    setTriggering(jobId);
    try {
      const result = await triggerCosJob(jobId, { ...runOptions, silent: true });
      const message = result.type === 'shell' || result.type === 'script'
        ? 'Job executed successfully'
        : result.started ? 'Job started — agent launching' : 'Job triggered — task queued';
      toast.success(result.duplicate ? result.reason || 'An equivalent task is already queued' : message, { id: toastId });
      refresh();
    } catch (err) {
      toast.dismiss(toastId);
      // Leave the ID unset so the shared toast layer can deduplicate socket errors.
      if (!err.toasted) toast.error(err.message);
      if (err.code === 'JOB_EXECUTION_FAILED') refresh();
    } finally {
      // Another job may have been triggered while this one was in flight.
      setTriggering(prev => (prev === jobId ? null : prev));
    }
  };

  const remove = async (jobId) => {
    const result = await deleteCosJob(jobId, { silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });
    if (!result) return;
    toast.success(`${noun} deleted`);
    const removed = jobs.find(job => job.id === jobId);
    setJobs(prev => prev.filter(job => job.id !== jobId));
    onStats?.({ total: -1, enabled: removed?.enabled ? -1 : 0 });
  };

  return { toggle, trigger, remove, triggering };
}

export default useJobActions;
