/** Durable handoff for asynchronous quota, maintenance and explicit Stitch requests. A nonce fences
 * settlement, while only a proven missing owner PID permits crash reconciliation.
 * Live or ambiguous owners never expire. All transitions share the schedule queue.
 *
 * Storage: `file-primary` (`onDemandHandoffs` in `data/cos/task-schedule.json`) — machine-local, never
 * federated. Accepted-task/refusal receipts are durable control state, not preflight telemetry; an absent
 * map means no handoffs, so no migration is needed. */
import { isPidConfirmedDead } from '../lib/processLiveness.js';
import { randomUUID } from 'node:crypto';
import { loadSchedule, updateSchedule } from './taskScheduleStore.js';
import { stepProvenance } from '../lib/scheduledStepOrigin.js';
import { isRefillRequest, isUserOriginRequest } from './taskScheduleConstants.js';
import { STITCH_EVALUATION_TASK_TYPE } from '../lib/stitchEvaluationTypes.js';

const owner = randomUUID();
const ownerPid = process.pid;
const SETTLED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const isDurableStitchRequest = request => request?.taskType === STITCH_EVALUATION_TASK_TYPE && isUserOriginRequest(request);
export const matchesOnDemandHandoffTask = (task, request) => isDurableStitchRequest(request)
  ? task?.metadata?.stitchOnDemandRequestId === request.id && task.metadata?.app === request.appId
    && task.metadata?.analysisType === STITCH_EVALUATION_TASK_TYPE && Boolean(task.metadata?.stitchEvaluationId)
  : stepProvenance(task?.metadata).requestId === request.id;

// ESRCH is proof of absence, unlike a different nonce or elapsed time. A reused
// PID conservatively remains held; permission/probe errors are not proof of death.
function ownerIsGone(claim) {
  return claim.owner !== owner && isPidConfirmedDead(claim.ownerPid);
}

export async function claimOnDemandRequest(requestId) {
  return updateSchedule(async (schedule) => {
    const index = (schedule.onDemandRequests || []).findIndex(request => request.id === requestId);
    if (index < 0 || schedule.onDemandHandoffs?.[requestId]) return { result: null, changed: false };
    const [request] = schedule.onDemandRequests.splice(index, 1);
    schedule.onDemandHandoffs ??= {};
    const claim = { request, owner, ownerPid, token: randomUUID(), status: 'preparing', claimedAt: new Date().toISOString() };
    schedule.onDemandHandoffs[requestId] = claim;
    return { result: claim, changed: true };
  });
}

export async function settleOnDemandRequest(claim, { taskId = null, reason = null } = {}) {
  return updateSchedule(async (schedule) => {
    const current = schedule.onDemandHandoffs?.[claim.request.id];
    if (current?.token !== claim.token || current.owner !== owner || current.ownerPid !== ownerPid || current.status !== 'preparing') {
      return { result: false, changed: false };
    }
    const now = new Date();
    Object.assign(current, { status: taskId ? 'accepted' : 'refused', taskId, reason, settledAt: now.toISOString() });
    const cutoff = now.getTime() - SETTLED_RETENTION_MS;
    for (const [requestId, receipt] of Object.entries(schedule.onDemandHandoffs)) {
      if (receipt.status === 'preparing' || !(Date.parse(receipt.settledAt) < cutoff)) continue;
      delete schedule.onDemandHandoffs[requestId];
    }
    return { result: true, changed: true };
  });
}

/** Return a temporarily held explicit Stitch request to the original queue.
 * Never mint a new id, and never requeue an accepted or foreign claim. */
export async function requeueStitchOnDemandRequest(claim) {
  return updateSchedule(async schedule => {
    const current = schedule.onDemandHandoffs?.[claim.request.id];
    if (current?.token !== claim.token || current.owner !== owner || current.ownerPid !== ownerPid
      || current.status !== 'preparing' || !isDurableStitchRequest(current.request)) return { result: false, changed: false };
    delete schedule.onDemandHandoffs[claim.request.id];
    if (!(schedule.onDemandRequests ??= []).some(request => request.id === claim.request.id)) schedule.onDemandRequests.unshift(current.request);
    return { result: true, changed: true };
  });
}

/** Reconcile only proven dead owners. Reads of task storage must succeed, then
 * liveness is rechecked under the schedule queue before changing the claim. */
export async function reconcileOnDemandHandoffs() {
  const snapshot = await loadSchedule();
  if (!Object.values(snapshot.onDemandHandoffs || {}).some(claim => claim.status === 'preparing' && ownerIsGone(claim))) return;
  const { getAllTasks } = await import('./cos/cosTaskStore.js');
  const { user, cos } = await getAllTasks();
  const tasks = [...(user?.tasks || []), ...(cos?.tasks || [])];
  await updateSchedule(async (schedule) => {
    let changed = false;
    for (const claim of Object.values(schedule.onDemandHandoffs || {})) {
      if (claim.status !== 'preparing' || !ownerIsGone(claim)) continue;
      // Only an older version claimed drain refills. Queue one again: admission
      // drops it as a duplicate when its task was already stored.
      if (isRefillRequest(claim.request)) {
        delete schedule.onDemandHandoffs[claim.request.id];
        (schedule.onDemandRequests ??= []).push(claim.request);
        changed = true;
        continue;
      }
      const task = tasks.find(entry => matchesOnDemandHandoffTask(entry, claim.request));
      // A Stitch preflight reads and screens recommendations, but dispatches no
      // Starts. If it died before accepting a model task, replay the original
      // owner request using fresh evidence, never the process-local snapshot.
      const terminalCard = isDurableStitchRequest(claim.request) && tasks.find(entry => entry.id === `preflight-${claim.request.id}`
        && entry.status === 'completed' && entry.metadata?.preflight?.requestId === claim.request.id
        && entry.metadata.preflight.appId === claim.request.appId && entry.metadata.preflight.taskType === claim.request.taskType
        && ['done', 'failed'].includes(entry.metadata.preflight.phase));
      if (terminalCard && !task) {
        const resultTaskId = terminalCard.metadata.preflight.resultTaskId ?? null;
        Object.assign(claim, { status: resultTaskId ? 'accepted' : 'refused', taskId: resultTaskId,
          reason: resultTaskId ? null : 'Request already finished before the server restarted.', settledAt: new Date().toISOString() });
        changed = true;
        continue;
      }
      if (isDurableStitchRequest(claim.request) && !task) {
        delete schedule.onDemandHandoffs[claim.request.id];
        if (!(schedule.onDemandRequests ??= []).some(request => request.id === claim.request.id)) schedule.onDemandRequests.unshift(claim.request);
        changed = true;
        continue;
      }
      Object.assign(claim, { status: task ? 'accepted' : 'interrupted', taskId: task?.id ?? null,
        reason: task ? null : 'Server restarted during request preparation; start the check again.', settledAt: new Date().toISOString() });
      changed = true;
    }
    return { changed };
  });
}

export async function getOnDemandHandoffs() {
  await reconcileOnDemandHandoffs();
  return (await loadSchedule()).onDemandHandoffs || {};
}
