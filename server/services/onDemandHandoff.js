/** Durable handoff for asynchronous quota, maintenance and explicit Stitch requests. A nonce fences
 * settlement, while only a proven missing owner PID permits crash reconciliation.
 * Live or ambiguous owners never expire. All transitions share the schedule queue.
 *
 * Storage: `file-primary` (`onDemandHandoffs` in `data/cos/task-schedule.json`) — machine-local, never
 * federated. Accepted-task/refusal receipts are durable control state, not preflight telemetry; an absent
 * map means no handoffs, so no migration is needed. */
import { isPidConfirmedDead } from '../lib/processLiveness.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { loadSchedule, updateSchedule } from './taskScheduleStore.js';
import { stepProvenance } from '../lib/scheduledStepOrigin.js';
import { isRefillRequest, isUserOriginRequest } from './taskScheduleConstants.js';
import { STITCH_EVALUATION_TASK_TYPE, stitchOnDemandTaskId } from '../lib/stitchEvaluationTypes.js';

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
    const claim = { request, owner, ownerPid, token: randomUUID(), status: 'preparing', claimedAt: new Date().toISOString(),
      ...(isDurableStitchRequest(request) ? { intendedTaskId: stitchOnDemandTaskId(request.id) } : {}) };

    schedule.onDemandHandoffs[requestId] = claim;
    return { result: claim, changed: true };
  });
}

/** Before reviving a distinct blocked twin, bind that exact immutable row as
 * the intended task. Recovery can then look it up even after history ages out. */
export async function bindStitchOnDemandTask(claim, taskId) {
  return updateSchedule(async schedule => {
    const current = schedule.onDemandHandoffs?.[claim.request.id];
    if (current?.token !== claim.token || current.owner !== owner || current.ownerPid !== ownerPid
      || current.status !== 'preparing' || !isDurableStitchRequest(current.request)
      || !current.intendedTaskId || typeof taskId !== 'string' || !taskId) return { result: false, changed: false };
    current.intendedTaskId = taskId;
    return { result: true, changed: true };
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

const exactTerminalCard = (entry, request) => entry?.id === `preflight-${request.id}`
  && entry.status === 'completed' && entry.metadata?.preflight?.requestId === request.id
  && entry.metadata.preflight.appId === request.appId && entry.metadata.preflight.taskType === request.taskType
  && ['done', 'failed'].includes(entry.metadata.preflight.phase);

/** Exact full-history evidence for the snapshot's immutable model/card IDs.
 * A conflicting existing row, or a legacy claim without a durable intended
 * ID, is ambiguous and cannot prove that replay is safe. */
async function stitchRecoveryEvidence(claim, tasks, getStoredTask) {
  const request = claim.request;
  const ids = [...new Set([stitchOnDemandTaskId(request.id), claim.intendedTaskId].filter(Boolean))];
  const modelRows = await Promise.all(ids.map(id => getStoredTask(id, 'internal')));
  const cardRow = await getStoredTask(`preflight-${request.id}`, 'internal');
  const task = [...modelRows.map(row => row?.task), ...tasks].find(entry => matchesOnDemandHandoffTask(entry, request));
  const terminalCard = exactTerminalCard(cardRow?.task, request) ? cardRow.task : null;
  const safeReplay = Boolean(claim.intendedTaskId) && !modelRows.some(Boolean) && !terminalCard
    && (!cardRow || (cardRow.task?.metadata?.preflight?.requestId === request.id
      && cardRow.task.metadata.preflight.appId === request.appId
      && cardRow.task.metadata.preflight.taskType === request.taskType
      && cardRow.task.status === 'in_progress'));
  return { task, terminalCard, safeReplay };
}

/** Reconcile only proven dead owners whose exact claim was observed BEFORE
 * reading task evidence. A different token or a claim created after the read
 * cannot inherit a prior snapshot's absence proof. */
export async function reconcileOnDemandHandoffs() {
  const snapshot = await loadSchedule();
  const candidates = Object.entries(snapshot.onDemandHandoffs || {})
    .filter(([, claim]) => claim.status === 'preparing' && ownerIsGone(claim))
    .map(([id, claim]) => [id, structuredClone(claim)]);
  if (!candidates.length) return;
  const { getAllTasks } = await import('./cos/cosTaskStore.js');
  const { getStoredTask } = await import('./cos/cosTaskRepository.js');
  const { user, cos } = await getAllTasks();
  const tasks = [...(user?.tasks || []), ...(cos?.tasks || [])];
  const evidence = await Promise.all(candidates.map(async ([id, claim]) => {
    const result = isDurableStitchRequest(claim.request)
      ? await stitchRecoveryEvidence(claim, tasks, getStoredTask)
      : { task: tasks.find(entry => matchesOnDemandHandoffTask(entry, claim.request)) };
    return { id, claim, ...result };
  }));
  await updateSchedule(async (schedule) => {
    let changed = false;
    for (const { id, claim: observed, task, terminalCard, safeReplay } of evidence) {
      const claim = schedule.onDemandHandoffs?.[id];
      if (!isDeepStrictEqual(claim, observed) || claim.status !== 'preparing' || !ownerIsGone(claim)) continue;
      // Only an older version claimed drain refills. Queue one again: admission
      // drops it as a duplicate when its task was already stored.
      if (isRefillRequest(claim.request)) {
        delete schedule.onDemandHandoffs[claim.request.id];
        (schedule.onDemandRequests ??= []).push(claim.request);
        changed = true;
        continue;
      }
      if (terminalCard && !task) {
        const resultTaskId = terminalCard.metadata.preflight.resultTaskId ?? null;
        Object.assign(claim, { status: resultTaskId ? 'accepted' : 'refused', taskId: resultTaskId,
          reason: resultTaskId ? null : 'Request already finished before the server restarted.', settledAt: new Date().toISOString() });
        changed = true;
        continue;
      }
      if (isDurableStitchRequest(claim.request) && !task && safeReplay) {
        // No model/task or terminal progress receipt at either exact durable
        // identity. Rank/classifier work is read-only; gather it afresh.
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
