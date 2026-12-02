/** Settle failed improvement runs when their issue closes or their coordinator is due again. */

import { hasClaimFlowContract } from '../../lib/claimFlowTaskTypes.js';
import { RELEASE_REMEDIATION_REQUIRED } from '../../lib/agent/agentOutcome.js';
import { NON_AUTO_RETRY_BLOCK_CATEGORIES } from '../../lib/taskBlockCategories.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { RECURRING_IMPROVEMENT_COORDINATOR_TYPES } from '../taskTypeHooks.js';
import { isBlockedClaimIssueClosed, resolveBlockedClaimIssues } from '../blockedClaimIssue.js';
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

async function updateInactiveBlockedTask(task, updates, now) {
  const updated = await updateTask(task.id, updates, 'internal', {
    now,
    expectedStatus: 'blocked',
    expectedTask: { metadata: task.metadata },
    recoveryOwner: { requireInactive: true },
    suppressCompletionWake: true,
  });
  return updated?.status === (updates.status ?? 'blocked') && !updated.statusChanged && !updated.error ? updated : null;
}

async function settleBlockedImprovement(task, taskOutcome, taskOutcomeNote, now) {
  return updateInactiveBlockedTask(task, { status: 'completed', metadata: { taskOutcome, taskOutcomeNote } }, now);
}

export async function settleClosedBlockedClaims(tasks, appsById, now) {
  for (const [id, nextAt] of nextIssueCheck) {
    if (nextAt <= now) nextIssueCheck.delete(id);
  }
  const closed = await mapWithConcurrency(tasks, MAX_CONCURRENT_CLAIM_CHECKS, async task => {
    const app = appsById.get(task.metadata?.app);
    if (!app || !hasClaimFlowContract(task) || !canSettleFailedImprovement(task) || nextIssueCheck.has(task.id)) return null;
    nextIssueCheck.set(task.id, Date.now() + BLOCKED_CLAIM_CHECK_INTERVAL_MS);
    const { blockedIssues, blockedIssue } = task.metadata;
    // An existing stamp already binds its issue set and repository. Only unstamped tasks use history.
    let issues = blockedIssues ?? (blockedIssue ? [blockedIssue] : null);
    if (!issues) {
      issues = await resolveBlockedClaimIssues(task, app).catch(() => []);
      if (!issues.length) return null;
      // Guard the backfill against a newer block or an owner that resumed while history was read.
      task = await updateInactiveBlockedTask(task, { metadata: { blockedIssues: issues } }, now);
      if (!task) return null;
    }
    if (!Array.isArray(issues) || !issues.length) return null;
    for (const issue of issues) {
      if (!await isBlockedClaimIssueClosed(app, issue).catch(() => false)) return null;
    }
    const numbers = issues.map(({ number }) => `#${number}`).join(', ');
    const note = issues.length === 1 ? `Issue ${numbers} is closed.` : `Issues ${numbers} are closed.`;
    return { task, note };
  });
  const settled = new Set();
  for (const { task, note } of closed.filter(Boolean)) {
    if (await settleBlockedImprovement(task, 'moot', note, now)) settled.add(task.id);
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
