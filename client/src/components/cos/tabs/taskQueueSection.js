/**
 * The one place a CoS task is assigned to a Tasks-tab queue section, so the tab, its empty
 * state and the header's pending count cannot disagree about where a task lives.
 *
 * `taskQueueSection(task, ctx)` returns exactly one section for every status in
 * `TASK_STATUS_VALUES`; `createTaskQueueContext` builds the live-agent settlement it reads.
 * Use when: sorting CoS tasks into queue sections or counting what is pending.
 */

import { runningAgentsByTaskId, isSpawningTask } from '../../../lib/cosSpawnWindow';
import { retryHoldOwnerId } from '../../../../../server/lib/taskRetryHold.js';
import { isTruthyMeta } from '../../../../../server/lib/metadataFlags.js';

// Render order of the sections.
export const TASK_QUEUE_SECTIONS = Object.freeze(['pending', 'active', 'unconfirmed', 'challenged', 'blocked', 'completed']);

/**
 * Settle tasks against the live agent list.
 *
 * `identity` carries `{ selfInstanceId, assignableInstances, instancesError }` for the
 * different-instance check; pass null where the instance list is not loaded (the header),
 * which skips only that check.
 */
export function createTaskQueueContext({ agents = [], agentsLoaded = true, agentsError = null, identity = null } = {}) {
  const runningAgentByTaskId = runningAgentsByTaskId(agents);
  const agentById = new Map(agents.map(agent => [agent.id, agent]));
  const isSpawning = (task) => isSpawningTask(task, runningAgentByTaskId);
  const taskAgent = (task) => {
    const running = runningAgentByTaskId.get(task.id);
    if (running) return running;
    const owners = [task.metadata?.deliveryRecoveryAgentId, retryHoldOwnerId(task.metadata)]
      .map(ownerId => agentById.get(ownerId)).filter(owner => owner?.taskId === task.id);
    return owners.find(owner => owner.deliveryActivity) || owners[0] || null;
  };
  const isWorking = (task) => {
    if (agentsLoaded && !agentsError && isSpawning(task)) return true;
    if (task.status !== 'in_progress') return false;
    if (task.preflightActive === true) return true;
    if (!agentsLoaded || agentsError) return false;
    const agent = taskAgent(task);
    return agent?.status === 'running' || Boolean(agent?.taskId === task.id && agent?.deliveryActivity);
  };
  const unconfirmedReason = (task) => {
    if (task.status !== 'in_progress' || isWorking(task)) return null;
    if (task.metadata?.preflight?.requestId) {
      if (isTruthyMeta(task.metadata.machineLocal) &&task.preflightActive === false) return null;
      return 'This shared pre-agent card may be running on another instance; current activity is unconfirmed.';
    }
    if (agentsError) return 'Agent status could not be loaded; current activity is unconfirmed.';
    if (!agentsLoaded) return 'Agent status is loading; current activity is unconfirmed.';
    if (identity && task.metadata?.claimedBy && task.metadata.claimedBy !== identity.selfInstanceId) {
      return identity.selfInstanceId ? 'A different instance claimed this task; its current activity is unconfirmed here.'
        : identity.assignableInstances === null && !identity.instancesError ? 'This instance’s identity is loading; current activity is unconfirmed.'
          : 'The owner instance could not be identified; current activity is unconfirmed.';
    }
    return null;
  };
  return { runningAgentByTaskId, agentById, isSpawning, taskAgent, isWorking, unconfirmedReason };
}

/** The single section for `task`; `ctx` is a `createTaskQueueContext` result. */
export function taskQueueSection(task, ctx) {
  if (ctx.isWorking(task)) return 'active';
  if (ctx.unconfirmedReason(task)) return 'unconfirmed';
  switch (task.status) {
    case 'completed': return 'completed';
    case 'blocked': return 'blocked';
    case 'challenged': return 'challenged';
    // `pending`, `in_progress` with no running agent, and any status the server has not yet
    // repaired (`toRepresentableTask`) wait in the queue: never invisible.
    default: return 'pending';
  }
}

/** `tasks` split into `{ [section]: task[] }`, every section present. */
export function groupBySection(tasks, ctx) {
  const groups = Object.fromEntries(TASK_QUEUE_SECTIONS.map(section => [section, []]));
  for (const task of tasks) groups[taskQueueSection(task, ctx)].push(task);
  return groups;
}

/** The tasks of one queue source that sit in the Pending section, in queue order. */
export function pendingSectionTasks(tasks, ctx) {
  return (tasks || []).filter(task => taskQueueSection(task, ctx) === 'pending');
}
