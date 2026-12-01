/** Settle failed improvement runs when their issue closes or their coordinator is due again. */

import { hasClaimFlowContract } from '../../lib/claimFlowTaskTypes.js';
import { RELEASE_REMEDIATION_REQUIRED } from '../../lib/agent/agentOutcome.js';
import { NON_AUTO_RETRY_BLOCK_CATEGORIES } from '../../lib/taskBlockCategories.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { RECURRING_IMPROVEMENT_COORDINATOR_TYPES } from '../taskTypeHooks.js';
import { isBlockedClaimIssueClosed } from '../blockedClaimIssue.js';
import { isRecoveryTask } from '../recoveryTasks.js';
import { isFailureBlockedImprovement, improvementTaskType } from './cosImprovementQueuePolicy.js';
import { updateTask } from './cosTaskStore.js';

const BLOCKED_CLAIM_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const MAX_CONCURRENT_CLAIM_CHECKS = 4;
const nextIssueCheck = new Map();

function canSettleFailedImprovement(task) {
  if (!isFailureBlockedImprovement(task) || isRecoveryTask(task)) return false;
  const metadata = task.metadata || {};
  const category = metadata.blockedCategory;
  return !metadata.blocker && !metadata.releaseSynchronization && category !== RELEASE_REMEDIATION_REQUIRED
    && (category === 'task-recovery-exhausted' || !NON_AUTO_RETRY_BLOCK_CATEGORIES.has(category));
}

async function settleBlockedImprovement(task, taskOutcome, taskOutcomeNote, now) {
  const updated = await updateTask(task.id, { status: 'completed', metadata: { taskOutcome, taskOutcomeNote } }, 'internal', {
    now,
    expectedStatus: 'blocked',
    expectedTask: { metadata: task.metadata },
    recoveryOwner: { requireInactive: true },
    suppressCompletionWake: true,
  });
  return updated?.status === 'completed' && !updated.statusChanged && !updated.error;
}

export async function settleClosedBlockedClaims(tasks, appsById, now) {
  for (const [id, nextAt] of nextIssueCheck) {
    if (nextAt <= now) nextIssueCheck.delete(id);
  }
  const closed = await mapWithConcurrency(tasks, MAX_CONCURRENT_CLAIM_CHECKS, async task => {
    const app = appsById.get(task.metadata?.app);
    const issue = task.metadata?.blockedIssue;
    if (!app || !issue || !hasClaimFlowContract(task) || !canSettleFailedImprovement(task) || nextIssueCheck.has(task.id)) return null;
    nextIssueCheck.set(task.id, Date.now() + BLOCKED_CLAIM_CHECK_INTERVAL_MS);
    return await isBlockedClaimIssueClosed(app, issue).catch(() => false) ? task : null;
  });
  const settled = new Set();
  for (const task of closed.filter(Boolean)) {
    const { number } = task.metadata.blockedIssue;
    if (await settleBlockedImprovement(task, 'moot', `Issue #${number} is closed.`, now)) settled.add(task.id);
  }
  return settled;
}

export async function settleDueBlockedCoordinators(tasks, dueTypesByApp, now) {
  const settled = new Set();
  for (const task of tasks) {
    const type = improvementTaskType(task);
    const metadata = task.metadata || {};
    if (!RECURRING_IMPROVEMENT_COORDINATOR_TYPES.has(type) || !dueTypesByApp.get(metadata.app || null)?.has(type)
      || !canSettleFailedImprovement(task) || metadata.resumeWorktreePath || metadata.deliveryRecovery) continue;
    if (await settleBlockedImprovement(task, 'superseded', 'The next scheduled run is due.', now)) {
      settled.add(task.id);
    }
  }
  return settled;
}
