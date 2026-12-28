/** Retire eligible task holders and dispatch a manually requested CoS task. */

import { isScheduledClaimTask } from '../../lib/cos/scheduledClaimCpuAdmission.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { runningAgentsByTaskId, spawningAgentForTask, spawnClaimAgeMs } from '../../lib/cos/cosSpawnWindow.js';
import { hasActiveTaskOwner } from '../agent/agentState.js';
import { loadState, isDaemonRunning } from './cosState.js';
import { cosEvents } from './cosEvents.js';
import { getTaskById, updateTask } from './cosTaskStore.js';
import { isLeaseLive } from './cosTaskClaim.js';
import { MAX_TOTAL_SPAWNS } from '../../lib/cos/cosTaskMetadata.js';
import { TASK_BLOCKED_WAIT_CATEGORY } from '../../lib/taskBlockCategories.js';
import { resolveAgentProviderAndModel } from '../agent/agentProviderResolution.js';
import { reviveTaskCooldown } from './cosTaskGenerator.js';
import { localEndpointCapacityError } from './cosLocalEndpointSlots.js';
import { requireCosOrphanRecoveryHandlers } from '../bootHookRegistry.js';
import { isRunnerHolding } from './cosDequeue.js';

/** A stopped task is spawnable only through an explicit budget reset, which has its own ownership fence. */
const isStoppedForReset = (task, resetSpawnBudget) => resetSpawnBudget && ['in_progress', 'blocked'].includes(task.status);

/**
 * The task as its stale holder's retirement left it, ready for an explicit spawn.
 *
 * The reaper hands a dead run's task to `handleOrphanedTask`, which decides
 * the AUTOMATIC retry: requeue, an `orphan-cooldown` block, a `max-retries`
 * block, or `completed` when the dead run had already committed. "Run now" is
 * the user asking for this retry, so it lifts the timed backoff that exists to
 * pace automatic ones. The other outcomes are verdicts, and it reports them.
 *
 * @returns {Promise<{ task: object } | { error: string, code: string }>}
 */
async function taskAfterHolderRetired(taskId, holder, resetSpawnBudget) {
  const task = await getTaskById(taskId);
  if (!task) return { error: 'Task not found', code: 'NOT_FOUND' };
  if (task.status === 'pending' || isStoppedForReset(task, resetSpawnBudget)) return { task };
  const { blockedCategory, blockedReason, lastOrphanedAgentId } = task.metadata || {};
  if (task.status !== 'blocked' || blockedCategory !== 'orphan-cooldown' || lastOrphanedAgentId !== holder.id) {
    return { error: `Agent ${holder.id} is no longer running and its task is now ${task.status}${blockedReason ? ` (${blockedReason})` : ''}`, code: 'TASK_NOT_PENDING' };
  }
  const taskType = task.taskType || 'user';
  // Same field set the cooldown sweeper clears (unblockExpiredCooldowns), and
  // only that: the store merges metadata, so an edit that landed since the read
  // above (a re-pinned provider, new context) survives and is what gets
  // spawned. The fence names the block being lifted, so one that changed hands
  // in that time is left alone. The dequeue is suppressed because this call
  // dispatches the task itself.
  const revived = await updateTask(taskId, {
    status: 'pending',
    metadata: { blockedReason: undefined, blockedCategory: undefined, blockedAt: undefined, cooldownUntil: undefined },
  }, taskType, {
    expectedStatus: 'blocked',
    expectedMetadata: { blockedCategory: 'orphan-cooldown', lastOrphanedAgentId: holder.id },
    suppressDequeue: true,
  });
  if (revived?.error) return { error: revived.error, code: 'TASK_CHANGED' };
  if (!revived || revived.statusChanged) return { error: 'Task changed while its dead agent was being retired', code: 'TASK_CHANGED' };
  return { task: { ...revived, taskType } };
}

/**
 * Force-spawn a pending task by ID, bypassing cooldowns and evaluation intervals.
 */
export async function forceSpawnTask(taskId, { resetSpawnBudget = false } = {}) {
  maintenance.assertOpen();
  // Before the budget-reset write and the `task:ready` emit: an owner registered
  // after the shutdown marker snapshot is charged as an orphan next boot (#14170).
  if (isHostShuttingDown()) return { error: 'PortOS is shutting down — run the task again after it restarts', code: 'HOST_SHUTTING_DOWN' };
  let task = await getTaskById(taskId);
  if (!task) return { error: 'Task not found', code: 'NOT_FOUND' };
  if (task.metadata?.preflight?.requestId) return { error: 'Preflight progress cards cannot be spawned', code: 'PREFLIGHT_NOT_SPAWNABLE' };
  let resetStopped = isStoppedForReset(task, resetSpawnBudget);
  const retryWaiting = !resetSpawnBudget && task.status === 'blocked' && task.metadata?.blockedCategory === TASK_BLOCKED_WAIT_CATEGORY;
  if (task.status !== 'pending' && !resetStopped && !retryWaiting) return { error: `Task is ${task.status}, not pending`, code: 'TASK_NOT_PENDING' };
  if (task.approvalRequired) return { error: 'Task requires approval before it can be spawned', code: 'APPROVAL_REQUIRED' };

  if (!isDaemonRunning()) return { error: 'Chief of Staff is stopped — start it before force-spawning tasks', code: 'COS_NOT_RUNNING' };

  const state = await loadState();
  if (state.paused) return { error: 'Chief of Staff is paused — resume it before force-spawning tasks', code: 'COS_PAUSED' };
  // Dispatch HOLDS a task while the runner is down rather than failing it —
  // right for the autonomous queue, wrong for an explicit "Run now", which would
  // get `{ success: true }` and a "Spawning" toast for a task that quietly stays
  // pending. Say what is actually wrong instead.
  if (await isRunnerHolding()) {
    return { error: 'Chief of Staff Runner is not reachable — start the portos-cos app before force-spawning tasks', code: 'RUNNER_UNREACHABLE' };
  }
  let running = Object.values(state.agents).filter(a => a.status === 'running');
  // An agent is registered as running BEFORE spawnAgentForTask flips its task off
  // `pending`, so the status check above still passes for the seconds between
  // those two writes — an explicit "Run now" landing there would get a bogus
  // `{ success: true }` and a "Spawning" toast for a second dispatch that
  // withSpawnDedupGuard then silently drops. Refuse it here instead, where every
  // caller (UI, voice, API) sees the same honest answer.
  const runningAgents = runningAgentsByTaskId(running);
  const holder = runningAgents.get(taskId);
  if (resetStopped && holder) return { error: `Agent ${holder.id} still owns this task`, code: 'TASK_OWNER_HELD' };
  if (spawningAgentForTask(taskId, runningAgents)) {
    return { error: `Agent ${holder.id} is already running this task`, code: 'TASK_OWNER_HELD' };
  }
  // Past the spawn window (lib/cos/cosSpawnWindow.js), a `pending` task under a
  // `running` agent is either a zombie record or a live run whose task write
  // lagged. Age is not evidence of death, and prepareAgentSpawn refuses every
  // active owner, so falling through would report a spawn that never happens
  // (#14039). Settle through the one reaper's liveness evidence (pid, runner
  // listing, in-process handles) — the same sweep GET /agents starts — then
  // admit only if the shared ownership gate now agrees. The sweep is
  // single-flight: this joins one already running rather than racing it.
  let ownerAgents = state.agents;
  if (holder) {
    await requireCosOrphanRecoveryHandlers().cleanupOrphanedAgents();
    ownerAgents = (await loadState()).agents;
    running = Object.values(ownerAgents).filter(a => a.status === 'running');
  }
  if (hasActiveTaskOwner(taskId, ownerAgents)) {
    const ownerNote = holder
      ? `Agent ${holder.id} still owns this task (running for ${Math.round(spawnClaimAgeMs(holder) / 1000)}s) and its process could not be confirmed dead`
      : 'A finishing agent still owns this task';
    return {
      error: `${ownerNote} — stop that agent or wait for it to finish before running the task again`,
      code: 'TASK_OWNER_HELD',
    };
  }
  if (holder) {
    const settled = await taskAfterHolderRetired(taskId, holder, resetSpawnBudget);
    if (settled.error) return { error: settled.error, code: settled.code };
    task = settled.task;
    resetStopped = isStoppedForReset(task, resetSpawnBudget);
  }
  if (running.length >= state.config.maxConcurrentAgents) {
    return { error: `No available agent slots (${running.length}/${state.config.maxConcurrentAgents})`, code: 'NO_CAPACITY' };
  }

  // Pre-validate provider/model resolution before emitting `task:ready`. The
  // actual spawn runs asynchronously in a `task:ready` listener, so a
  // resolution failure there (e.g. a task pinned to an `api`-type provider with
  // no file-writing harness) would bail silently and leave the task `pending`
  // — while this call had already returned `{ success: true }` and the UI
  // toasted "Spawning". Resolving here surfaces the real, actionable error
  // (which provider to use) synchronously instead of lying to the user.
  const resolution = await resolveAgentProviderAndModel(task);
  if (!resolution.ok) {
    return { error: resolution.error, code: 'PROVIDER_UNRESOLVED' };
  }

  // Same reason as the resolution pre-check above: the local-endpoint cap
  // (#4834) is enforced later, inside the `task:ready` listener, so without this
  // "Run now" would toast "Spawning" for a task the chokepoint immediately holds
  // as pending. Checked against the RESOLVED provider (post-fallback), so it
  // never refuses a run that would have swapped to a cloud provider anyway.
  const localCapacityError = await localEndpointCapacityError(resolution.provider, ownerAgents, taskId);
  if (localCapacityError) {
    return { error: localCapacityError, code: 'NO_CAPACITY' };
  }

  // Same reason once more: the spawn cap is enforced inside the `task:ready`
  // listener, which blocks the task after this call has already answered
  // "Spawning". Name the cap and the way past it instead.
  const totalSpawns = Number(task.metadata?.totalSpawnCount) || 0;
  if (!resetSpawnBudget && totalSpawns >= MAX_TOTAL_SPAWNS) {
    return {
      error: `Spawn budget exhausted (${totalSpawns}/${MAX_TOTAL_SPAWNS}) — reset the spawn budget to run this task again`,
      code: 'SPAWN_BUDGET_EXHAUSTED',
    };
  }
  if (resetSpawnBudget) {
    // The store refuses a reset under a live claim lease; say so instead of the
    // generic "changed" refusal, and when the lease frees up.
    if (isLeaseLive(task.metadata)) return { error: `A claim lease on this task is live until ${task.metadata.leaseExpiresAt}; reset after it expires`, code: 'TASK_LEASE_LIVE' };
    const orphan = resetStopped ? await import('../explicitSpawnBudgetReset.js')
      .then(({ prepareExplicitOrphanBudgetReset }) => prepareExplicitOrphanBudgetReset(task)) : null;
    if (orphan?.error) return { error: orphan.error, code: 'ORPHAN_RESET_REFUSED' };
    const saved = await updateTask(task.id, { ...(resetStopped ? { status: 'pending' } : {}),
      metadata: { ...orphan?.pointer, totalSpawnCount: undefined } }, task.taskType || 'user', {
      expectedStatus: task.status, expectedTask: { description: task.description, priority: task.priority, metadata: task.metadata },
      recoveryOwner: { id: orphan?.owner?.id || 'explicit-spawn-budget-reset', startedAt: orphan?.owner?.startedAt || null, requireInactive: true,
        ...(orphan?.owner ? { requireRegistered: true, expectedOwnerMetadata: structuredClone(orphan.owner.metadata) } : {}) },
      spawnBudgetOperation: { kind: 'reset', requireInactive: true }, suppressDequeue: true, preserveRetryBudget: true,
    });
    if (saved?.error) return { error: saved.error, code: 'TASK_CHANGED' };
    if (!saved || saved.statusChanged) return { error: 'Task or ownership changed before spawn budget reset', code: 'TASK_CHANGED' };
    task = { ...saved, taskType: task.taskType || 'user' };
  }
  if (retryWaiting && task.status === 'blocked') {
    const taskType = task.taskType || 'user';
    const revived = await reviveTaskCooldown(task, taskType, { suppressDequeue: true });
    if (revived?.error) return { error: revived.error, code: 'TASK_CHANGED' };
    if (revived?.status !== 'pending') return { error: 'Task or ownership changed before retry', code: 'TASK_CHANGED' };
    task = { ...revived, taskType };
  }

  // Explicit Run of an already-queued clocked claim is still a manual Run.
  // The transient event context is not user data or a persisted bypass flag.
  const readyTask = { ...task, taskType: task.taskType || 'internal' };
  if (isScheduledClaimTask(readyTask)) cosEvents.emit('task:ready', readyTask, { manualRun: true });
  else cosEvents.emit('task:ready', readyTask);
  return { success: true, taskId };
}
