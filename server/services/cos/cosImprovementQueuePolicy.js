/** Shared scheduling and Tasks tab policy for failure-blocked improvement slots. */

import { currentTaskTypeName } from '../../lib/scheduledTaskTypes.js';
import { INSTALL_WIDE_TASK_TYPES } from '../../lib/taskTargetScope.js';
import { TASK_BLOCKED_WAIT_CATEGORY } from '../../lib/taskBlockCategories.js';
import { RECURRING_IMPROVEMENT_COORDINATOR_TYPES } from '../taskTypeHooks.js';
import { isRefillRequest } from '../taskScheduleConstants.js';
import { isRecoveryTask } from '../recoveryTasks.js';

const IMPROVEMENT_APP_HOLD_MS = 2 * 60 * 60 * 1000;

export function improvementTaskType(task) {
  return currentTaskTypeName(task.metadata?.analysisType || task.metadata?.selfImprovementType
    || task.description?.match(/\[(?:self-improvement|improvement)\]\s*(\w[\w-]*)/i)?.[1]);
}

export const isActiveTaskStatus = status => status === 'pending' || status === 'in_progress';

/**
 * Build the `hasActiveTask(taskType, appId)` check that `runAfter` gates use.
 * Without an app it covers every scope, because an install-wide task waits for
 * all of its dependency's runs. With an app it covers that app's runs, plus the
 * install-wide run of a type that has one. `continuation` names a drain that is about to
 * take its next hop, so its dependents keep waiting between two hops.
 */
export function createActiveTypeCheck(tasks, { ignoreTaskId = null, continuation = null } = {}) {
  const appsByType = new Map();
  const add = (taskType, appId) => {
    if (!appsByType.has(taskType)) appsByType.set(taskType, new Set());
    appsByType.get(taskType).add(appId ?? null);
  };
  for (const task of tasks) {
    if (task.id === ignoreTaskId || !isActiveTaskStatus(task.status)) continue;
    add(improvementTaskType(task), task.metadata?.app);
  }
  if (continuation) add(continuation.taskType, continuation.appId);
  return (taskType, appId) => {
    const apps = appsByType.get(taskType);
    if (!apps) return false;
    return !appId || apps.has(appId) || (apps.has(null) && INSTALL_WIDE_TASK_TYPES.has(taskType));
  };
}

/**
 * True for a drain's refill request while a batch of that drain is held for
 * checkout cleanup. Admission would drop it as a duplicate of the held task and
 * end the drain, so it waits in the queue. An older version could queue one.
 */
export function refillWaitsForCleanup(request, tasks, { ignoreTaskId = null } = {}) {
  return isRefillRequest(request) && tasks.some(({ id, status, metadata }) => id !== ignoreTaskId && status === 'in_progress'
    && metadata?.deliveryRecovery === 'cleanup' && !metadata.claimTarget
    && metadata.app === request.appId && metadata.analysisType === request.taskType);
}

export function isFailureBlockedImprovement(task) {
  return task.status === 'blocked' && !['user-terminated', TASK_BLOCKED_WAIT_CATEGORY].includes(task.metadata?.blockedCategory)
    && !!improvementTaskType(task);
}

export function improvementQueuePauseUntil(task, now) {
  if (!isFailureBlockedImprovement(task) || !task.metadata?.app || isRecoveryTask(task)
    || RECURRING_IMPROVEMENT_COORDINATOR_TYPES.has(improvementTaskType(task))) return null;
  // Older task rows can lack blockedAt. Use the stored failure/update time
  // where available. With no valid timestamp the task only holds its type.
  const blockedAt = [task.metadata.blockedAt, task.metadata.lastFailureAt, task.metadata.updatedAt]
    .map(value => Date.parse(value)).find(Number.isFinite);
  const until = blockedAt + IMPROVEMENT_APP_HOLD_MS;
  return until > now ? new Date(until).toISOString() : null;
}

export function projectImprovementQueuePauses(source, now = Date.now()) {
  if (!source?.tasks) return source;
  return { ...source, tasks: source.tasks.map(task => {
    const until = improvementQueuePauseUntil(task, now);
    return until ? { ...task, improvementQueuePauseUntil: until } : task;
  }) };
}
