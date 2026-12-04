/**
 * The actions an actionable insight offers — approve a task, unblock a task, queue branch-reconcile for one app — with their in-flight state.
 *
 * Shared by the Tasks tab banner and the dashboard's Decisions panel so both surfaces approve, unblock and reconcile through one path and report the same toasts.
 */
import { useState } from 'react';
import toast from '../ui/Toast';
import { approveCosTask, triggerCosOnDemandTask, updateCosTask } from '../../services/apiAgents.js';

export default function useInsightActions({ onTaskUnblocked, onRefresh } = {}) {
  // Per-task for the same reason as reconcileState below: a second approval
  // must not re-enable the first one's button, or clear its pending state when
  // it settles first.
  const [approving, setApproving] = useState({});
  const isApproving = (taskId) => Boolean(approving[taskId]);
  // Per-app, not one id: several apps can be queued from the same card, and a
  // single in-flight id would clear the first app's finish over a second app's
  // still-pending request and re-enable its button mid-flight.
  const [reconcileState, setReconcileState] = useState({});

  // The insight only clears once branch-reconcile has actually RUN, so the card
  // outlives the request — the button has to say it already went out, or the
  // operator queues the same app again on every glance.
  const reconcileButton = (app) => (
    reconcileState[app.appId] === 'queuing' ? { label: 'Queuing…', disabled: true }
      : reconcileState[app.appId] === 'queued' ? { label: 'Queued', disabled: true }
        : { label: 'Run Now', disabled: false }
  );

  const approveTask = async (task) => {
    setApproving(prev => ({ ...prev, [task.id]: true }));
    const result = await approveCosTask(task.id, { silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });
    setApproving(prev => ({ ...prev, [task.id]: undefined }));
    if (!result) return;
    toast.success('Task approved');
    onRefresh?.();
  };

  const runReconcile = async (app) => {
    setReconcileState(prev => ({ ...prev, [app.appId]: 'queuing' }));
    const result = await triggerCosOnDemandTask('branch-reconcile', app.appId, { silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });
    if (!result?.success) {
      // Back to Run Now — a rejected request left nothing queued to wait on.
      setReconcileState(prev => ({ ...prev, [app.appId]: undefined }));
      return;
    }
    setReconcileState(prev => ({ ...prev, [app.appId]: 'queued' }));
    toast.success(`Queued branch-reconcile for ${app.appName}`);
  };

  const unblockTask = async (taskId, taskType) => {
    const result = await updateCosTask(taskId, { status: 'pending', type: taskType }, { silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });
    if (!result) return;
    toast.success('Task unblocked and moved to pending');
    // Update the parent-owned queue and insight snapshot before starting the
    // slower full refresh. That keeps the insight and the task list honest
    // while the refresh is in flight; the parent also guards the refresh from
    // writing an older pre-unblock snapshot over this state.
    onTaskUnblocked?.(taskId);
    onRefresh?.();
  };

  return { isApproving, reconcileButton, approveTask, runReconcile, unblockTask };
}
