/** Release a completed agent’s retry hold after reconciling surviving work and delivery ownership. */

import { isLegacyDeepAudit } from '../../lib/auditWorkflow.js';
import { emitLog } from '../cos/cosEvents.js';
import { updateTask, getTaskById, getAllTasks } from '../cos/cosTaskStore.js';
import { getAgentRecord, updateAgent, recordRepoStateVerification } from '../cos/cosAgentLifecycle.js';
import { isTruthyMeta } from './agentState.js';
import { isRetryHoldOwner, clearedRetryHoldMetadata } from '../../lib/taskRetryHold.js';
import { DELIVERY_RECOVERY_BLOCKED_CATEGORIES } from '../../lib/taskBlockCategories.js';
import { resolveTaskTargetBranch } from '../../lib/taskTargetBranch.js';
import { parsePullRequestUrl } from '../../lib/gitForge.js';
import { leavesPrForHuman } from '../../lib/prDisposition.js';
import { recordTaskResumePointer, resolveTaskResumePatch, runtimeResumePatch } from './agentResumePointers.js';

async function loadAgentMetadata(agentId, agentMetadata, { tolerateFailure = true } = {}) {
  if (agentMetadata !== undefined) return agentMetadata;
  const record = tolerateFailure
    ? await getAgentRecord(agentId).catch(() => null)
    : await getAgentRecord(agentId);
  return record?.metadata;
}

async function releaseBlockedDeliveryHold({ agentId, task, persisted, agentMetadata, recoveryOwner }) {
  if (persisted.metadata.deliveryDecisionAgentId !== agentId) return {};
  const metadata = await loadAgentMetadata(agentId, agentMetadata, { tolerateFailure: false });
  const isRuntimeVerification = persisted.metadata.blockedCategory === 'runtime-verification';
  const patch = isRuntimeVerification
    ? await runtimeResumePatch({ task: persisted, agentId, agentMetadata: metadata })
    : await resolveTaskResumePatch({ task, agentId, agentMetadata: metadata });
  const result = await updateTask(task.id, {
    metadata: { ...patch, ...(isRuntimeVerification ? { runtimeVerificationReadyAgentId: agentId } : {}) },
  }, task.taskType || persisted.taskType || 'user', {
    expectedStatus: 'blocked',
    expectedMetadata: {
      blockedCategory: persisted.metadata.blockedCategory,
      blockedAt: persisted.metadata.blockedAt,
      deliveryDecisionAgentId: agentId,
    },
    ...(recoveryOwner ? { recoveryOwner, expectedTask: { description: task.description, priority: task.priority, metadata: task.metadata } } : {}),
  });
  return result?.error || result?.statusChanged ? {} : patch;
}

async function releaseLegacyDeepAuditHold({ agentId, task, persisted, agentMetadata }) {
  if (persisted.status !== 'in_progress' || !isRetryHoldOwner(persisted.metadata, agentId)) return {};
  const metadata = await loadAgentMetadata(agentId, agentMetadata);
  const patch = await resolveTaskResumePatch({ task, agentId, agentMetadata: metadata });
  const result = await updateTask(task.id, { status: 'blocked', metadata: {
    ...patch, ...clearedRetryHoldMetadata(), blockedCategory: 'deep-audit-partial',
    blockedReason: 'Deep audit checkpoint; resume explicitly', blockedAt: new Date().toISOString(),
  } }, task.taskType || persisted.taskType || 'user', {
    expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: agentId },
  });
  return result?.error || result?.statusChanged ? {} : patch;
}

// Cleanup may already have handed this exact deliverable to a durable
// review/merge coordinator. Releasing a second implementation retry races
// that coordinator for the same branch and spends another task budget.
async function handoffExistingDeliveryFollowUp({ agentId, task, persisted, metadata }) {
  const queues = await getAllTasks();
  const followUps = (queues.cos?.tasks || []).filter(candidate => candidate.id !== persisted.id
    && isTruthyMeta(candidate.metadata?.reviewLoopFollowUp)
    && candidate.metadata.sourceTaskId === persisted.id && candidate.metadata.sourceAgentId === agentId
    && typeof metadata?.worktreeBranch === 'string' && !!parsePullRequestUrl(candidate.metadata.reviewLoopPRUrl)
    && candidate.metadata.reviewLoopPRBranch === metadata.worktreeBranch
    && candidate.metadata.app === persisted.metadata?.app && !leavesPrForHuman(candidate)
    && ['pending', 'approved', 'in_progress', 'blocked', 'completed'].includes(candidate.status));
  if (followUps.length > 1) throw new Error('Multiple delivery follow-up owners require reconciliation');
  if (followUps.length !== 1) return false;
  const current = await getAgentRecord(agentId);
  if (current?.status !== 'completed' || current.taskId !== persisted.id
    || current.result?.executionSuccess !== true || current.result?.validationPassed === false) return true;
  const recorded = await recordRepoStateVerification(agentId, { status: 'pending', reason: 'existing-delivery-follow-up',
    followUpTaskId: followUps[0].id, checkedAt: new Date().toISOString() });
  if (recorded !== true) throw new Error('Delivery follow-up receipt could not be recorded');
  await updateAgent(agentId, { result: { ...current.result, cleanupPending: true } });
  const result = await updateTask(persisted.id, { status: 'in_progress', metadata: {
    ...clearedRetryHoldMetadata(), deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: agentId,
    deliveryFollowUpTaskId: followUps[0].id,
  } }, task.taskType || persisted.taskType || 'user', { expectedStatus: 'in_progress',
    expectedTask: { description: persisted.description, priority: persisted.priority, metadata: persisted.metadata } });
  if (result?.error) throw new Error(result.error);
  return true;
}

/**
 * The post-cleanup write that RELEASES a failed task's retry hold, shared by every
 * spawn mode (#3368, #3373).
 *
 * A failed agent whose branch — or whole worktree — survived cleanup leaves real
 * work behind (cleanup requires merge evidence; a dirty tree aborts removal
 * outright). Recording where it lives on the TASK is what makes its retry RESUME
 * rather than restart from scratch — the behavior the agent-d2ae0352 incident
 * exposed, where a run reaped 30s after its PR merged was re-dispatched to a fresh
 * agent that began the shipped work over.
 *
 * Call this AFTER `cleanupAgentWorktree` so it reflects what actually survived, and
 * from all three completion paths — the two in-process spawners (`spawnDirectly` in
 * agentCliSpawning.js and the TUI `finish()` in agentTuiSpawning.js, both through
 * `runSpawnerCompletionCleanup`) and `handleAgentCompletion`
 * (agentCompletionCleanup.js, runner mode). Only the runner path used to do it, so a
 * failed direct-CLI/TUI run left a branch full of commits nothing would ever point a
 * retry at.
 *
 * Only for a task that is actually going to RETRY. The failure verdict has already
 * been persisted by `finalizeAgent` at this point, and a retryable failure leaves
 * the task HELD — `in_progress` plus the retry-hold marker (#3373,
 * lib/taskRetryHold.js) — precisely so nothing can dequeue it during the cleanup
 * this call follows. Releasing the hold and writing the pointer is therefore ONE
 * `updateTask`: the task becomes spawnable and pointed in the same write, never
 * spawnable-then-pointed. A `blocked` task that exhausted its budget carries no
 * hold and gets no pointer — dead metadata `updateTask` would strip again on the
 * next terminal write, and that a later `reviveBlockedTask` would resurrect as a
 * live pointer to a branch nobody vetted.
 *
 * The no-hold fallback (a task we read as plain `pending`) still writes the pointer
 * alone: that is the pre-#3373 shape, and it is also what a task the orphan sweep
 * already recovered mid-cleanup looks like. Anything else we read — `blocked`,
 * `in_progress` under someone else's hold or none at all (the retry already
 * spawned), a failed read, a task deleted mid-run — is not evidence of a retry we
 * own, so we write nothing.
 *
 * `agentMetadata` is optional: pass it when the caller already holds the agent
 * record (the runner path does), omit it and this reads the record itself —
 * `getAgentRecord`, not `getAgent`, so it doesn't read and line-split the run's
 * whole output.txt for three metadata fields. `undefined` means "not supplied" —
 * a caller that genuinely has no metadata still gets the no-op it deserves, since
 * `resolveTaskResumePatch` bails on a non-worktree run.
 *
 * @param {{agentId: string, task: object, success: boolean, agentMetadata?: object}} params
 * @returns {Promise<object>} the metadata patch that was written (empty when nothing was)
 */

export async function releaseRetryHold({ agentId, task, success, agentMetadata, recoveryOwner }) {
  if (!agentId || !task?.id) return {};
  if (success && !isLegacyDeepAudit(task.metadata)) return {};

  const persisted = await getTaskById(task.id).catch(err => {
    emitLog('warn', `Skipping resume pointer for task ${task.id} — status unreadable: ${err.message}`, { taskId: task.id, agentId });
    return null;
  });
  if (!persisted) return {};

  if (persisted.status === 'blocked' && DELIVERY_RECOVERY_BLOCKED_CATEGORIES.has(persisted.metadata?.blockedCategory)) {
    return releaseBlockedDeliveryHold({ agentId, task, persisted, agentMetadata, recoveryOwner });
  }

  if (isLegacyDeepAudit(task.metadata)) {
    return releaseLegacyDeepAuditHold({ agentId, task, persisted, agentMetadata });
  }

  // Release only OUR hold, and only while the task is still held `in_progress`.
  // Both halves matter: a slow cleanup from a previous attempt must not clear the
  // hold the CURRENT attempt just armed (it would make the task spawnable while
  // that attempt's cleanup is still running — the very race this exists to close),
  // and a task that reached `blocked`/`completed` carrying a stale marker must
  // never be flipped back to `pending` by a late cleanup.
  const held = isRetryHoldOwner(persisted.metadata, agentId) && persisted.status === 'in_progress';
  // A record with no `status` at all is a legacy shape that predates the field;
  // those are pending.
  if (!held && (persisted.status ?? 'pending') !== 'pending') return {};

  const metadata = await loadAgentMetadata(agentId, agentMetadata);
  if (!held) return await recordTaskResumePointer({ task, agentId, agentMetadata: metadata });

  if (await handoffExistingDeliveryFollowUp({ agentId, task, persisted, metadata })) return {};

  // Fails open to "start clean" for the same reason `handleOrphanedTask` does:
  // requeueing the task matters far more than resuming it, and a throw here would
  // leave it held until the orphan sweep.
  const patch = await resolveTaskResumePatch({ task, agentId, agentMetadata: metadata }).catch(err => {
    emitLog('warn', `Resume pointer for task ${task.id} could not be resolved: ${err.message}`, { taskId: task.id, agentId });
    return {};
  });
  const taskType = task.taskType || persisted.taskType || 'user';
  const result = await updateTask(task.id, {
    status: 'pending',
    metadata: { ...patch, ...clearedRetryHoldMetadata() }
  }, taskType, {
    expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: persisted.metadata.retryPendingCleanup },
  }).catch(err => {
    emitLog('warn', `Failed to release retry hold on task ${task.id}: ${err.message}`, { taskId: task.id, agentId });
    return { error: err.message };
  });
  if (result?.statusChanged) return {};
  if (result?.error) {
    // The hold is still on disk, so the orphan sweep finishes the transition —
    // the task is delayed, never stranded.
    emitLog('warn', `⏳ Task ${task.id} still held after a failed release — the orphan sweep will requeue it`, { taskId: task.id, agentId });
    return {};
  }
  const targetBranch = resolveTaskTargetBranch(patch);
  emitLog('info', targetBranch
    ? `🔁 Task ${task.id} requeued pointing at ${targetBranch}`
    : `🔓 Task ${task.id} requeued for retry`, { taskId: task.id, agentId, branchName: targetBranch });
  return patch;
}
