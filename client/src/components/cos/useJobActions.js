/**
 * Toggle, trigger and delete for a list of scheduled jobs, with their toasts and the trigger's pending id.
 *
 * Use when: a surface lists JobCards (Jobs tab, an app's custom tasks).
 * `applyMutation` shows a saved row or removes a deleted one; `refresh` re-reads the list.
 */

import { useRef, useState } from 'react';
import toast from '../ui/Toast';
import { ownWrite } from '../../services/socketWriteOrigin.js';
import { toggleCosJob, triggerCosJob, deleteCosJob } from '../../services/apiAgents.js';

export function useJobActions({ applyMutation, refresh, noun = 'Job' }) {
  // Ids whose trigger is in flight, so each card can disable Run now. The ref drops a repeat before state catches up.
  const [triggering, setTriggering] = useState(() => new Set());
  const inFlight = useRef(new Set());

  const toggle = async (jobId) => {
    const result = await toggleCosJob(jobId, ownWrite()).catch(err => {
      toast.error(err.message);
      return null;
    });
    if (!result) return;
    toast.success(result.job.enabled ? `${noun} enabled` : `${noun} disabled`);
    applyMutation(result.job.id, result.job);
  };

  // `runOptions` carries the card's ad-hoc run configuration; the values apply to this run only.
  const trigger = async (jobId, runOptions) => {
    if (inFlight.current.has(jobId)) return;
    inFlight.current.add(jobId);
    const toastId = toast.loading('Triggering job...');
    setTriggering(new Set(inFlight.current));
    try {
      const result = await triggerCosJob(jobId, ownWrite(runOptions));
      const message = result.type === 'shell' || result.type === 'script'
        ? 'Job executed successfully'
        : result.started ? 'Job started — agent launching' : 'Job triggered — task queued';
      toast.success(result.duplicate ? result.reason || 'An equivalent task is already queued' : message, { id: toastId });
      refresh();
    } catch (err) {
      toast.dismiss(toastId);
      // Leave the ID unset so the shared toast layer can deduplicate socket errors.
      if (!err.toasted) toast.error(err.message);
      // Both changed what the page shows: a failed run is recorded, and a refused one stays queued.
      if (err.code === 'JOB_EXECUTION_FAILED' || err.code === 'JOB_SPAWN_REFUSED') refresh();
    } finally {
      // Clear only this job's entry; others may still be in flight.
      inFlight.current.delete(jobId);
      setTriggering(new Set(inFlight.current));
    }
  };

  const remove = async (jobId) => {
    const result = await deleteCosJob(jobId, ownWrite()).catch(err => {
      toast.error(err.message);
      refresh();
      return null;
    });
    if (!result) return;
    toast.success(`${noun} deleted`);
    applyMutation(jobId, null);
  };

  return { toggle, trigger, remove, triggering };
}

export default useJobActions;
