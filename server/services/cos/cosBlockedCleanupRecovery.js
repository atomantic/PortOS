/**
 * Settle blocked repository-cleanup recoveries whose target is already gone.
 *
 * A cleanup recovery exists to remove one inventoried checkout and its branch.
 * Once both are absent (a person retired it, branch-reconcile removed it, or a
 * later run cleaned up), the blocked task has nothing left to do, yet it sat in
 * the blocked list indefinitely: `task-recovery-exhausted` is a user-decision
 * category, so the failure reaper never expires it. This pass reads the same
 * local evidence cleanup completion uses and completes the task as moot. An
 * unreadable checkout or ref is never treated as absent.
 */

import { USER_DECISION_BLOCKED_CATEGORIES } from '../../lib/taskBlockCategories.js';
import { expandHome } from '../../lib/paths.js';
import { observeCleanupTarget } from '../cleanupOnlyCompletion.js';
import { updateTask } from './cosTaskStore.js';

const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const nextCheck = new Map();

// A user stop or pause stays the user's; recovery exhaustion only waits on cleanup.
const isSettleableBlock = category => !category || category === 'task-recovery-exhausted'
  || !USER_DECISION_BLOCKED_CATEGORIES.has(category);

function cleanupTarget(task) {
  const metadata = task?.metadata;
  if (task?.status !== 'blocked' || metadata?.recoveryOrigin?.subsystem !== 'repository-cleanup'
    || metadata.blocker || !isSettleableBlock(metadata.blockedCategory)) return null;
  const target = metadata.retirementReview;
  return typeof target?.appId === 'string' && target.release ? target : null;
}

/**
 * @param {object[]} blocked - the internal queue's blocked tasks
 * @param {(id: string) => Promise<object|null>} getApp
 * @returns {Promise<Set<string>>} ids of the tasks completed
 */
export async function settleGoneCleanupRecoveries(blocked, getApp, now = Date.now()) {
  for (const [id, at] of nextCheck) if (at <= now) nextCheck.delete(id);
  const settled = new Set();
  for (const task of blocked || []) {
    const target = cleanupTarget(task);
    if (!target || nextCheck.has(task.id)) continue;
    nextCheck.set(task.id, now + CHECK_INTERVAL_MS);
    const app = await getApp(target.appId).catch(() => null);
    if (!app?.repoPath) continue;
    const observed = await observeCleanupTarget(expandHome(app.repoPath), target.release).catch(() => null);
    if (observed?.status !== 'verified') continue;
    const updated = await updateTask(task.id, { status: 'completed', metadata: {
      taskOutcome: 'moot',
      taskOutcomeNote: `Checkout and branch ${target.release.branch} are already gone.`,
    } }, 'internal', {
      now,
      expectedStatus: 'blocked',
      expectedTask: { metadata: task.metadata },
      recoveryOwner: { requireInactive: true },
      suppressCompletionWake: true,
    }).catch(() => null);
    if (updated?.status === 'completed' && !updated.statusChanged && !updated.error) settled.add(task.id);
  }
  return settled;
}
