/** Shared scheduling and Tasks tab policy for failure-blocked improvement slots. */

import { currentTaskTypeName } from '../../lib/scheduledTaskTypes.js';
import { TASK_BLOCKED_WAIT_CATEGORY } from '../../lib/taskBlockCategories.js';
import { RECURRING_IMPROVEMENT_COORDINATOR_TYPES } from '../taskTypeHooks.js';
import { isRecoveryTask } from '../recoveryTasks.js';

const IMPROVEMENT_APP_HOLD_MS = 2 * 60 * 60 * 1000;

export function improvementTaskType(task) {
  return currentTaskTypeName(task.metadata?.analysisType || task.metadata?.selfImprovementType
    || task.description?.match(/\[(?:self-improvement|improvement)\]\s*(\w[\w-]*)/i)?.[1]);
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
