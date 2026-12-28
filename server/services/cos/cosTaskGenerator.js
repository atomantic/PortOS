
/**
 * CoS Task Generator Module (Evaluation Housekeeping & Slot Admission)
 *
 * Owns:
 *  - `evaluateTasks` — the explicit evaluation pass (boot, `POST /api/cos/evaluate`,
 *    orphan recovery): batch housekeeping, then delegation to `dequeueNextTask`
 *    (cosDequeue.js), the single spawn engine.
 *  - The shared admission passes that engine runs (`admitAutoApprovedSystemTasks`,
 *    `admitPendingUserTasks`, `selectDryRunAutoApproved`), autonomy budget
 *    (`resolveAutonomyBudget`), per-project capacity (`countRunningAgentsByProject`,
 *    `isWithinProjectLimit`), and cooldown-expiry unblocking (`unblockExpiredCooldowns`).
 *
 * Scheduled/on-demand improvement-task preparation and queueing live in
 * `cosImprovementTasks.js`.
 *
 * Imports only sibling services statically; cosDequeue.js (which imports this
 * module) is loaded lazily by `evaluateTasks`.
 */

import { MAX_TOTAL_SPAWNS } from '../../lib/cos/cosTaskMetadata.js';
import { currentTaskTypeName } from '../../lib/scheduledTaskTypes.js';
import { isScheduledClaimTask, scheduledClaimCpuHoldReason } from '../../lib/cos/scheduledClaimCpuAdmission.js';
import { isScheduledClaimBatchTask } from '../../lib/cos/scheduledClaimBatches.js';
import { hasStepProvenance, } from '../../lib/scheduledStepOrigin.js';
import { isAutoApprovableInvestigation } from '../../lib/investigationTasks.js';
import { loadState, saveState, withStateLock, isDaemonRunning } from './cosState.js';
import { getDomainMode } from '../../lib/domainAutonomy.js';
import { remainingActionBudget } from '../../lib/domainBudgets.js';
import { getDomainBudgetStatus } from '../domainUsage.js';
import { nativeClaimOccupancy, pendingCosActionReservations } from './cosAdmissionReservations.js';
import { isNativeClaimCoordinator, loadNativeClaimLane, nativeClaimLaneHoldReason, nativeClaimClassificationHoldReason } from './cosNativeClaimAdmission.js';
import { emitLog } from './cosEvents.js';
import { updateTask, getAllTasks, reconcileLegacyForgeMaintenanceTasks } from './cosTaskStore.js';
import { recordDecision, DECISION_TYPES } from '../decisionLog.js';
import { isAppOnCooldown, } from '../appActivity.js';
import { isUserTaskRunnableUnattended } from './cosDequeueAdmission.js';
import { getSkipReason } from './cosTaskClaim.js';
import { ensureInstanceId } from '../instanceIdentity.js';
import { MAX_SPAWNS_BLOCKED_CATEGORY, TASK_BLOCKED_WAIT_CATEGORY, TIMED_COOLDOWN_BLOCKED_CATEGORIES } from '../../lib/taskBlockCategories.js';

import { isTruthyMeta, } from '../../lib/metadataFlags.js';
/**
 * Persist a `blocked` status on a task that has hit the max-total-spawns
 * ceiling. Unconditional: the caller has already established `exceedsMaxSpawns`.
 * The name carries the side effect — dry-run planning must only ever call the
 * pure `exceedsMaxSpawns` predicate.
 */
async function blockMaxSpawnsExceeded(task, taskType) {
  const totalSpawns = Number(task.metadata?.totalSpawnCount) || 0;
  emitLog('info', `🚫 Blocking task ${task.id} — exceeded max spawns (${totalSpawns}/${MAX_TOTAL_SPAWNS})`, { taskId: task.id });
  await updateTask(task.id, {
    status: 'blocked',
    metadata: { ...task.metadata, blockedReason: `Max total spawns exceeded (${totalSpawns}/${MAX_TOTAL_SPAWNS})`, blockedCategory: MAX_SPAWNS_BLOCKED_CATEGORY, blockedAt: new Date().toISOString() }
  }, taskType).catch(err => {
    emitLog('warn', `Failed to block task ${task.id}: ${err.message}`, { taskId: task.id });
  });
}

/**
 * Pure predicate — true when a task has hit the max-total-spawns ceiling.
 * Never blocks or persists; the execute passes pair it with
 * `blockMaxSpawnsExceeded`, and the dry-run pass uses it alone.
 */
export function exceedsMaxSpawns(task) {
  return (Number(task.metadata?.totalSpawnCount) || 0) >= MAX_TOTAL_SPAWNS;
}

/**
 * A task that must BYPASS the per-app review cooldown at spawn time.
 * These tasks have their own throttle:
 *   - **Pipeline continuations** (`metadata.pipeline.currentStage > 0`) — a
 *     multi-stage pipeline's own stage gating sequences the work.
 *   - **Perpetual drains** (`metadata.perpetual`) — the work-detector park is the
 *     throttle (see `queueEligibleImprovementTasks` / agentCompletion.js). Without
 *     this, a perpetual task the refill just *queued* (after correctly bypassing
 *     the queue-path cooldown) would still be skipped here at the spawn gate,
 *     because the on-demand "Run" path stamped `lastReviewedAt` and these gates
 *     read it — so a manually-triggered perpetual drain stalls one item in.
 *   - **Overlapping scheduled issue batches** — cron slots, live claim
 *     ownership and available agent slots throttle these overlapping swarms.
 *     A review cooldown would hold new swarm runs instead of dispatching.
 *   - **Scheduled steps** (`hasStepProvenance`) — the maintenance run that asked
 *     paces them by completion. The app cooldown is re-stamped by EVERY completed
 *     task on that app, so a run on a busy app would never reach its next step.
 *     Read through `hasStepProvenance` rather than a raw key, so a task written by
 *     any release, in either the flat or the block shape, is exempt.
 *
 * `metadata.perpetual` is a bare boolean set upstream, but rows stored before #16407 and peers on older versions
 * hold it as the STRING `"true"`. So accept BOTH — a `=== true` check alone would
 * silently miss those tasks.
 *
 * Shared by the spawn engine (`dequeueNextTask` in cosDequeue.js) and its
 * dry-run planner so the cooldown-exempt set can't drift.
 */
export function isCooldownExemptTask(task) {
  const meta = task?.metadata;
  if (!meta) return false;
  return meta.pipeline?.currentStage > 0
    || isTruthyMeta(meta.perpetual)
    || hasStepProvenance(meta)
    || isScheduledClaimBatchTask(task);
}



/**
 * The ordered per-task admission gates for auto-approved system tasks — the ONE
 * place their order lives. `selectDryRunAutoApproved` walks it for the plan
 * (never calling `onReject`); `admitAutoApprovedSystemTasks` walks it for the
 * real pass and runs the first rejecting gate's `onReject` effect. Adding or
 * reordering a gate here changes both passes at once, so the dry-run plan cannot
 * drift from what execute does.
 *
 * `rejects(task, hooks)` is pure (it may await a read-only probe); every side
 * effect (logging, persisting a block, deferral records) belongs to `onReject`.
 * `hooks` carries the per-task predicates: `notRunnableHere` (pinned to
 * another instance #4520, or a peer's live lease #1650 — returns a truthy
 * reason), `extraSkip` (disabled analysis type), `cooldownExempt`, `isOnCooldown`.
 */
const AUTO_APPROVED_GATES = Object.freeze([
  {
    name: 'not-runnable-here',
    rejects: (task, hooks) => hooks.notRunnableHere(task),
    onReject: async (task, { detail }) => {
      emitLog('debug', `Skipping system task ${task.id} — ${detail}`, { taskId: task.id });
    },
  },
  {
    name: 'max-spawns',
    rejects: (task) => exceedsMaxSpawns(task),
    onReject: (task) => blockMaxSpawnsExceeded(task, 'internal'),
  },
  {
    name: 'disabled-analysis-type',
    rejects: (task, hooks) => hooks.extraSkip(task),
    onReject: async (task, { detail }) => {
      emitLog('info', typeof detail === 'string' ? `System task deferred — ${detail}`
        : `System task skipped — task type '${analysisTypeForTask(task)}' is disabled`, { taskId: task.id });
    },
  },
  {
    name: 'cooldown',
    rejects: async (task, hooks) => {
      const appId = task.metadata?.app;
      return Boolean(appId) && !hooks.cooldownExempt(task) && (await hooks.isOnCooldown(appId));
    },
    onReject: (task, { onDefer }) => onDefer({ type: 'cooldown', task, appId: task.metadata?.app }),
  },
]);

/**
 * First gate in `AUTO_APPROVED_GATES` that rejects `task`, as `{ gate, detail }`
 * (`detail` is the gate's truthy verdict, e.g. the not-runnable-here reason), or
 * null when the task clears them all. Pure — runs no `onReject` effect.
 */
async function firstRejectingGate(task, hooks) {
  for (const gate of AUTO_APPROVED_GATES) {
    const detail = await gate.rejects(task, hooks);
    if (detail) return { gate, detail };
  }
  return null;
}

/**
 * Dry-run eligibility pass over auto-approved system tasks. Walks the tasks in
 * file order applying the SAME gates execute mode uses — global slot cap, then
 * the shared `AUTO_APPROVED_GATES` table (one declarative list that
 * `admitAutoApprovedSystemTasks` also iterates), then per-project cap — while tracking virtual
 * capacity, and returns the ordered subset execute mode WOULD spawn. It never
 * blocks, persists, or emits anything, so a dry-run can log exactly the set
 * execute would spawn instead of over-reporting (logging tasks execute would
 * skip) or under-reporting (stopping early before applying the gates).
 *
 * The execute path's per-task predicates arrive as optional hooks so the
 * dry-run plan matches it: `extraSkip` adds the disabled-analysis-type gate;
 * `cooldownExempt` exempts a task from the cooldown gate (pipeline
 * continuations, perpetual drains and the other `isCooldownExemptTask` cases).
 *
 * @param {object[]} autoApproved - auto-approved system tasks, file order
 * @param {object} ctx
 * @param {number} ctx.availableSlots - global free slots at the start of this cycle
 * @param {number} ctx.alreadySpawned - slots already consumed by higher-priority picks (on-demand/user)
 * @param {number} ctx.perProjectLimit - per-project concurrent cap
 * @param {Record<string, number>} ctx.spawnProjectCounts - running+spawned counts per project (cloned, not mutated)
 * @param {(appId: string) => Promise<boolean>} ctx.isOnCooldown - async cooldown probe
 * @param {(task: object) => boolean} [ctx.cooldownExempt] - true ⇒ skip the cooldown gate for this task
 * @param {(task: object) => boolean} [ctx.extraSkip] - true ⇒ task ineligible (disabled analysis type)
 * @param {(task: object) => boolean} [ctx.notRunnableHere] - true ⇒ this instance would pass over the task anyway: it is pinned to another instance (#4520) or a federated peer holds a live lease on it (#1650). The execute path skips it before spawning, so the dry-run plan must too
 * @returns {Promise<object[]>} the tasks execute mode would spawn, in order
 */
export async function selectDryRunAutoApproved(autoApproved, ctx) {
  const {
    availableSlots,
    alreadySpawned = 0,
    perProjectLimit,
    spawnProjectCounts = {},
    isOnCooldown,
    cooldownExempt = () => false,
    extraSkip = () => false,
    notRunnableHere = () => false,
    onAdmit = () => {},
  } = ctx;
  const hooks = { isOnCooldown, cooldownExempt, extraSkip, notRunnableHere };

  const counts = { ...spawnProjectCounts };
  let spawned = alreadySpawned;
  const spawnable = [];

  for (const task of autoApproved) {
    if (spawned >= availableSlots) break;
    if (await firstRejectingGate(task, hooks)) continue;
    const project = task.metadata?.app || '_self';
    if ((counts[project] || 0) >= perProjectLimit) continue;
    counts[project] = (counts[project] || 0) + 1;
    spawned++;
    spawnable.push(task);
    onAdmit(task);
  }

  return spawnable;
}


/**
 * Count running agents grouped by project (app ID).
 * Agents without an app (self-improvement, PortOS tasks) are grouped under '_self'.
 */
export function countRunningAgentsByProject(agents) {
  const counts = {};
  for (const agent of Object.values(agents)) {
    if (agent.status !== 'running') continue;
    const project = agent.metadata?.taskApp || agent.metadata?.app || '_self';
    counts[project] = (counts[project] || 0) + 1;
  }
  return counts;
}

/**
 * Check if a task would exceed the per-project concurrency limit.
 * Returns true if the task can be spawned (within limit), false otherwise.
 */
export function isWithinProjectLimit(task, agentsByProject, perProjectLimit) {
  const project = task.metadata?.app || '_self';
  const current = agentsByProject[project] || 0;
  return current < perProjectLimit;
}

/** Lift the same wait we read, preserving edits and the retained resume pointer. */
export function reviveTaskCooldown(task, taskType, { suppressDequeue = false } = {}) {
  const { blockedCategory, blockedAt, cooldownUntil } = task.metadata;
  return updateTask(task.id, { status: 'pending', metadata: { cooldownUntil: undefined } }, taskType, {
    expectedStatus: 'blocked',
    expectedMetadata: { blockedCategory, blockedAt, cooldownUntil },
    ...(task.metadata.githubCiWait && { expectedTask: { metadata: task.metadata } }),
    ...(blockedCategory === TASK_BLOCKED_WAIT_CATEGORY && { recoveryOwner: { requireInactive: true } }),
    suppressDequeue,
  });
}

/**
 * A task held for a lost host capability resumes only once the capability is
 * back. While it is still missing, push the recheck out instead of reviving a
 * run that would fail the same way (the hold spends no retry budget, so waiting
 * is free). Re-probes first so a recovered host is noticed on this tick.
 */
async function hostCapabilityReturned(task, taskType) {
  const { NATIVE_FILE_NOTIFICATIONS, HOST_WAIT_RECHECK_MS, getNativeWatchHealth, refreshNativeWatchHealth } = await import('../nativeWatchHealth.js');
  // An unknown capability has no probe; let it revive like any cooldown.
  if (task.metadata.hostCapabilityWait !== NATIVE_FILE_NOTIFICATIONS) return true;
  // One fresh probe serves every held task on this tick.
  const cached = getNativeWatchHealth();
  const health = cached.checkedAt && Date.now() - cached.checkedAt < 60_000
    ? cached : await refreshNativeWatchHealth().catch(() => null);
  if (health?.available !== false) return true;
  const { blockedCategory, blockedAt, cooldownUntil } = task.metadata;
  await updateTask(task.id, { metadata: { cooldownUntil: new Date(Date.now() + HOST_WAIT_RECHECK_MS).toISOString() } }, taskType, {
    expectedStatus: 'blocked',
    expectedMetadata: { blockedCategory, blockedAt, cooldownUntil },
  }).catch(() => null);
  return false;
}

/**
 * Unblock every expired timed-cooldown task in ONE queue's blocked group.
 * `defaultTaskType` names the store the array came from, so a task that carries
 * no explicit `taskType` is routed back to the queue it was read from — no
 * membership scan needed.
 *
 * Gated on the shared `TIMED_COOLDOWN_BLOCKED_CATEGORIES` vocabulary rather than
 * a literal `orphan-cooldown`: any block whose only precondition is "wait a
 * while" (the newer `worktree-busy` is the second) revives through this same
 * pass, and a category added to that set without a sweeper of its own would
 * otherwise sit blocked forever.
 */
async function unblockExpiredCooldownsInQueue(blocked, defaultTaskType) {
  let revived = 0;
  for (const task of blocked || []) {
    if (!TIMED_COOLDOWN_BLOCKED_CATEGORIES.has(task.metadata?.blockedCategory) || !task.metadata?.cooldownUntil) continue;
    // An unparseable `cooldownUntil` yields NaN, and NaN loses BOTH comparisons —
    // so the expiry test has to be written as "is expired", not as the negation of
    // "is still cooling". Guard it explicitly: a garbage timestamp leaves the task
    // blocked (the pre-#3500 behavior) rather than reviving it on the next tick.
    const cooldownUntil = new Date(task.metadata.cooldownUntil).getTime();
    if (!(cooldownUntil <= Date.now())) continue;
    const taskType = task.taskType || defaultTaskType;
    if (task.metadata.blockedCategory === TASK_BLOCKED_WAIT_CATEGORY && task.metadata.hostCapabilityWait
      && !await hostCapabilityReturned(task, taskType)) continue;
    if (task.metadata.blockedCategory === TASK_BLOCKED_WAIT_CATEGORY && task.metadata.githubCiWait
      && task.metadata.taskOutcome?.recovery?.mode === 'github-ci') {
      const { advanceGithubCiWait } = await import('../githubCiWait.js');
      const settled = await advanceGithubCiWait(task, taskType).catch(() => {
        emitLog('warn', `GitHub CI recheck deferred for task ${task.id}`, { taskId: task.id });
        return false;
      });
      if (!settled) continue;
    }
    const result = await reviveTaskCooldown(task, taskType);
    if (result?.status !== 'pending') continue;
    emitLog('info', `⏰ Cooldown expired for task ${task.id} (${task.metadata.blockedCategory}), unblocked`, { taskId: task.id });
    revived++;
  }
  return revived;
}

/**
 * Unblock tasks whose timed cooldown has expired. Walks the blocked groups of
 * both task stores and flips any task in `TIMED_COOLDOWN_BLOCKED_CATEGORIES`
 * back to pending once its `cooldownUntil` has passed. Extracted from
 * `evaluateTasks` so the cooldown-unblock pass is independently testable.
 *
 * Each store is walked separately rather than concatenated: the old single-pass
 * version re-derived the queue of origin with `userBlocked.includes(task)` per
 * task, an O(N) scan inside an O(N) loop (#3500). Passing the origin down makes
 * classification O(1) and the whole pass linear.
 *
 * @returns {Promise<number>} how many tasks were revived
 */
export async function unblockExpiredCooldowns(userTaskData, cosTaskData) {
  const user = await unblockExpiredCooldownsInQueue(userTaskData.grouped?.blocked, 'user');
  const internal = await unblockExpiredCooldownsInQueue(cosTaskData.grouped?.blocked, 'internal');
  return user + internal;
}

/**
 * Resolve the per-domain CoS auto-run mode and the remaining autonomous-action
 * budget for this cycle (#711). The mode starts from `getDomainMode` and is
 * forced to `off` when the daily minutes cap is hit; the action budget caps how
 * many autonomous admissions the autonomous tiers may add this cycle.
 *
 * Off/dry-run withhold all AUTOMATIC internal spawns (auto-approved system
 * tasks, feature-agent, idle-review). User and on-demand tasks bypass this mode
 * gate; on-demand tasks also bypass the global pause. All non-user runs,
 * including on-demand work, count toward the daily actions/minutes ledger in
 * completeAgent and the in-flight action allowance here. A pure dry-run never
 * accrues usage.
 *
 * @returns {Promise<{ cosAutonomyMode: string, autonomousActionsRemaining: number }>}
 */
export async function resolveAutonomyBudget(state, runningAgentEntries) {
  let cosAutonomyMode = getDomainMode(state.config, 'cos');

  // Daily CoS budget (#711). Two dimensions, handled differently so a single
  // evaluation can't overshoot a small cap by spawning a whole concurrent batch:
  //  - minutes: binary — a run's wall-clock isn't known at spawn time, so once
  //    today's autonomous minutes reach the cap we withhold all automatic spawns
  //    (treat as `off`); a single in-flight run's overshoot is unavoidable.
  //  - actions: precise — cap THIS cycle's autonomous admissions to the remaining
  //    daily allowance, counting both completed (ledger) and in-flight autonomous
  //    runs. `autonomousActionsRemaining` flows into `autonomousSlotCeiling`.
  const cosBudget = await getDomainBudgetStatus('cos');
  let autonomousActionsRemaining = Infinity;
  if (cosAutonomyMode !== 'off') {
    if (cosBudget.exceeded === 'minutes') {
      emitLog('info', `CoS auto-run paused — daily minutes budget reached`, { domainBudget: 'cos', exceeded: 'minutes' });
      cosAutonomyMode = 'off';
    } else if (cosBudget.budget?.maxActionsPerDay != null) {
      const runningAutonomous = runningAgentEntries.filter(
        (a) => a.metadata?.taskType && a.metadata.taskType !== 'user'
      ).length;
      autonomousActionsRemaining = remainingActionBudget(
        cosBudget.budget,
        cosBudget.usage,
        runningAutonomous + pendingCosActionReservations()
      );
      if (autonomousActionsRemaining === 0) {
        emitLog('info', `CoS auto-run paused — daily actions budget reached`, { domainBudget: 'cos', exceeded: 'actions' });
        cosAutonomyMode = 'off';
      }
    }
  }

  return { cosAutonomyMode, autonomousActionsRemaining };
}

// Tasks queued before a task-type rename (TASK_TYPE_RENAMES) resolve to the
// current schedule key, or they would read as disabled and never drain.
const analysisTypeForTask = (task) => currentTaskTypeName(task.metadata?.analysisType || task.metadata?.selfImprovementType);

function isDisabledAnalysisType(task, taskSchedule) {
  const analysisType = analysisTypeForTask(task);
  // The shared drain contract always supplies a schedule. If that contract is
  // ever violated, fail closed for scheduled analysis work without aborting the
  // rest of the evaluation cycle.
  return Boolean(analysisType) && taskSchedule?.tasks?.[analysisType]?.enabled !== true;
}

/**
 * Run the Priority-2 admission pass for `dequeueNextTask`. The pass owns
 * candidate expansion and every dry-run/execute gate; the adapter only decides
 * how an admitted task is emitted, how per-cycle capacity bookkeeping is
 * updated, and (optionally) what a deferral records.
 */
export async function admitAutoApprovedSystemTasks(ctx, adapter) {
  const {
    state,
    cosTaskData,
    taskSchedule,
    cosAutonomyMode,
    autonomousSlotCeiling,
    alreadySpawned,
    perProjectLimit,
    spawnProjectCounts,
    instanceId,
  } = ctx;
  const { canSpawn, trackSpawn, emitSpawn, isOwned = () => false, onDefer = async () => {} } = adapter;

  // A task already spawning or admitted this cycle is not a candidate: letting
  // it reach the gates would record a capacity/cooldown deferral for work that
  // is already running.
  const autoApproved = [
    ...(cosTaskData.autoApproved || []),
    ...(state.config.autoApproveInvestigations
      ? (cosTaskData.grouped?.pending || []).filter((task) => isAutoApprovableInvestigation(task, state.config))
      : [])
  ].filter((task) => !isOwned(task));
  // Native claim orchestration is a host-wide lane, not a project slot.
  // Track virtual picks in both walks; the dispatch chokepoint holds a real
  // global reservation across the asynchronous spawn window.
  const nativeLane = autoApproved.some(isScheduledClaimTask)
    ? await loadNativeClaimLane(state.config) : { limit: Infinity, nativeAppIds: new Set() };
  const initialNative = nativeClaimOccupancy(state.agents, nativeLane.nativeAppIds);
  let nativePicks = 0;
  const onNativeAdmit = task => {
    if (isNativeClaimCoordinator(task, nativeLane.nativeAppIds)) nativePicks++;
  };
  const nativeHold = task => nativeClaimClassificationHoldReason(task, nativeLane)
    || (isNativeClaimCoordinator(task, nativeLane.nativeAppIds)
      && nativeClaimLaneHoldReason(initialNative + nativePicks, nativeLane.limit));

  // One hook set feeds both walks, so the dry-run plan and the execute pass
  // cannot disagree about what each gate means.
  const gateHooks = {
    isOnCooldown: (appId) => isAppOnCooldown(appId, state.config.appReviewCooldownMs),
    cooldownExempt: isCooldownExemptTask,
    extraSkip: (task) => isDisabledAnalysisType(task, taskSchedule)
      || (isScheduledClaimTask(task) && (scheduledClaimCpuHoldReason(state.config) || nativeHold(task))),
    notRunnableHere: (task) => getSkipReason(task.metadata, instanceId)
  };

  if (cosAutonomyMode !== 'execute') {
    if (cosAutonomyMode !== 'dry-run') return [];
    const wouldSpawn = await selectDryRunAutoApproved(autoApproved, {
      availableSlots: autonomousSlotCeiling,
      alreadySpawned,
      perProjectLimit,
      spawnProjectCounts,
      onAdmit: onNativeAdmit,
      ...gateHooks
    });
    for (const task of wouldSpawn) {
      emitLog('info', `[dry-run] CoS auto-run would spawn system task: ${task.id}`, { taskId: task.id, domainAutonomy: 'cos' });
    }
    return wouldSpawn;
  }

  const admitted = [];
  let spawned = alreadySpawned;
  for (const task of autoApproved) {
    if (spawned >= autonomousSlotCeiling) break;
    const rejection = await firstRejectingGate(task, gateHooks);
    if (rejection) {
      await rejection.gate.onReject(task, { detail: rejection.detail, onDefer });
      continue;
    }
    const appId = task.metadata?.app;
    // The setting that admits a held investigation is its approval: the `task:ready`
    // listener refuses every task that still asks for one.
    const sysTask = { ...task, taskType: 'internal', approvalRequired: false };
    if (!canSpawn(sysTask, autonomousSlotCeiling)) {
      await onDefer({ type: 'capacity', task, project: appId || '_self' });
      continue;
    }
    emitSpawn(sysTask);
    trackSpawn(sysTask);
    onNativeAdmit(sysTask);
    admitted.push(sysTask);
    spawned++;
  }
  return admitted;
}

/**
 * Run the Priority-1 admission pass for `dequeueNextTask` (#7523). Owns the
 * ordered not-runnable-here, approval, and max-spawn gates for pending user
 * tasks; the adapter only decides how an admitted task is emitted, how
 * per-cycle capacity is tracked, and (optionally) what happens when capacity
 * denies a candidate.
 */
export async function admitPendingUserTasks({ pendingUserTasks, instanceId }, adapter) {
  const { capacityExhausted, canSpawn, emitSpawn, trackSpawn, isOwned = () => false, onDefer = async () => {} } = adapter;

  const admitted = [];
  for (const task of pendingUserTasks) {
    if (capacityExhausted()) break;
    // Already spawning or admitted this cycle — not deferred, just not a candidate.
    if (isOwned(task)) continue;
    // Not runnable here: the task is pinned to another instance (#4520), or a
    // federated peer holds a live lease on it (#1650) and is working it on the
    // other machine. Skip it during candidate selection so it doesn't consume
    // this cycle's spawn slot (the spawn guard would return null anyway) and
    // starve later runnable tasks.
    const skipReason = getSkipReason(task.metadata, instanceId);
    if (skipReason) {
      emitLog('debug', `Skipping user task ${task.id} — ${skipReason}`, { taskId: task.id });
      continue;
    }
    // A user row that says it is NOT auto-approved is withheld from the unattended
    // spawn (#7300) — see isUserTaskRunnableUnattended for why.
    if (!isUserTaskRunnableUnattended(task)) {
      emitLog('debug', `Skipping user task ${task.id} — recovered row is not auto-approved`, { taskId: task.id });
      continue;
    }
    if (exceedsMaxSpawns(task)) {
      await blockMaxSpawnsExceeded(task, 'user');
      continue;
    }
    const userTask = { ...task, taskType: 'user' };
    if (!canSpawn(userTask)) {
      await onDefer(userTask);
      continue;
    }
    emitSpawn(userTask);
    trackSpawn(userTask);
    admitted.push(userTask);
  }
  return admitted;
}

/**
 * Explicit evaluation pass: boot, `POST /api/cos/evaluate` and orphan recovery.
 *
 * Runs the batch-only housekeeping (evaluation stamp, pending-merge sweep,
 * legacy forge reconciliation, cooldown expiry, blocked settlements), then
 * hands every spawn decision to `dequeueNextTask` — the ONE spawn engine
 * (#23955). Delegating after the sweeps means admission reads the tasks the
 * sweeps just revived and the agent pool as it stands now, and every pre-spawn
 * gate (maintenance hold, host shutdown, runner outage, local-endpoint
 * capacity) applies here exactly as it does to event-driven cycles.
 *
 * The evaluation-only extras ride on `dequeueNextTask`'s options:
 * `recordDecisions` writes the capacity/cooldown/deferral records an explicit
 * evaluation owes the decision log, and `queueImprovements` regenerates due
 * improvement work between the auto-approved and feature-agent tiers — skipped
 * on the boot pass (`initialStartup`) so a fresh install does not spawn agents.
 */
export async function evaluateTasks(options) {
  // Destructured from a plain options arg (not a destructuring param) so the
  // signature carries no leading brace.
  const { initialStartup = false } = options || {};
  if (!isDaemonRunning()) return;

  const paused = (await loadState()).paused || false;

  // Update evaluation timestamp with lock to prevent race conditions
  const state = await withStateLock(async () => {
    const s = await loadState();
    s.stats.lastEvaluation = new Date().toISOString();
    await saveState(s);
    return s;
  }, 'evaluateTasks');

  // Drain merge-only PRs here rather than on a scheduled task, which the user
  // can turn off and strand every green PortOS-opened PR. This is the
  // OPPORTUNISTIC drain:
  // the cadence-bearing one is the `cos-pending-merge-sweep` timer (#3630).
  // Runs BEFORE spawn admission because a deterministic merge claims no lane,
  // so a full agent roster must not also wedge the merge queue.
  //
  // Gated on `!paused` AND on CoS auto-run being in `execute`: merging writes
  // to a default branch, so it is the LAST thing that may run while the user
  // has auto-run set to `off` or `dry-run`. The daily minutes/actions budget is
  // not consulted — it meters agent RUNS, and a deterministic merge spawns
  // nothing — while the mode is the user's "may PortOS act on its own" switch.
  if (!paused && getDomainMode(state.config, 'cos') === 'execute') {
    const mergeQueue = await import('../mergeQueue.js');
    const sweep = await mergeQueue.sweepPendingMergePrs();
    if (sweep.merged || sweep.escalated || sweep.timedOut) {
      emitLog('info', `🤖 Pending merges: ${sweep.merged} merged, ${sweep.escalated} escalated, ${sweep.timedOut} timed out`);
    }
  }

  if (!paused && getDomainMode(state.config, 'cos') === 'execute') {
    await reconcileLegacyForgeMaintenanceTasks({ instanceId: await ensureInstanceId() });
  }

  const { user: userTaskData, cos: cosTaskData } = await getAllTasks();

  // Unblock tasks whose orphan-retry cooldown has expired
  await unblockExpiredCooldowns(userTaskData, cosTaskData);
  // A pinned user claim is moot once its issue closes, however it was shipped.
  const { settleClosedBlockedUserClaims } = await import('./cosBlockedImprovementTasks.js');
  await settleClosedBlockedUserClaims(userTaskData).catch(err =>
    emitLog('warn', `Blocked user claim settlement deferred: ${err.message}`));
  // A cleanup recovery whose checkout and branch are already gone has nothing left to do.
  const [{ settleGoneCleanupRecoveries }, { getAppById }] = await Promise.all([
    import('./cosBlockedCleanupRecovery.js'), import('../apps.js'),
  ]);
  await settleGoneCleanupRecoveries(cosTaskData.grouped?.blocked, getAppById).catch(err =>
    emitLog('warn', `Blocked cleanup recovery settlement deferred: ${err.message}`));

  // Deferred: cosDequeue.js imports this module's admission passes.
  const { dequeueNextTask } = await import('./cosDequeue.js');
  const cycle = await dequeueNextTask({ recordDecisions: true, queueImprovements: !initialStartup });
  // Null: a pre-spawn gate held the cycle, or the pool is full (dequeueNextTask
  // already recorded that decision).
  if (!cycle) return;

  const pendingUserCount = userTaskData.grouped?.pending?.length || 0;
  const inProgressCount = userTaskData.grouped?.in_progress?.length || 0;
  const pendingSystemCount = cosTaskData.grouped?.pending?.length || 0;
  emitLog(cycle.spawned > 0 ? 'info' : 'debug', `Evaluation: ${pendingUserCount} user pending, ${inProgressCount} in_progress, ${pendingSystemCount} system, spawning ${cycle.spawned}`, {
    pendingUser: pendingUserCount,
    inProgress: inProgressCount,
    pendingSystem: pendingSystemCount,
    toSpawn: cycle.spawned,
    availableSlots: cycle.availableSlots
  });

  const awaitingCount = cosTaskData.awaitingApproval?.length || 0;
  if (awaitingCount > 0) emitLog('info', `${awaitingCount} tasks awaiting approval`);

  if (cycle.spawned === 0) {
    const idleReason = awaitingCount > 0
      ? `${awaitingCount} task(s) awaiting approval, none auto-approved`
      : pendingUserCount > 0
        ? 'User tasks exist but all on cooldown or at capacity'
        : 'No user tasks, system tasks, or idle work available';
    emitLog('debug', `No tasks to process - idle: ${idleReason}`);
    const runningAgents = Object.values(state.agents).filter(a => a.status === 'running').length;
    await recordDecision(
      DECISION_TYPES.IDLE,
      idleReason,
      { pendingUser: pendingUserCount, pendingSystem: pendingSystemCount, awaitingApproval: awaitingCount, runningAgents }
    );
  }
}
