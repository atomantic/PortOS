/** Schedule eligibility, dependency gates and due-task selection. */

import { TASK_READINESS_REASON } from '../lib/taskReadinessReasons.js';
import { safeDate } from '../lib/fileUtils.js';
import {
  getAppById,
  isTaskTypeEnabledForApp,
  getAppTaskTypeInterval,
  getAppTaskTypeIntervalMs
} from './apps.js';
import { getLocalParts } from '../lib/timezone.js';
import { cronWeekdayHours } from '../lib/cronFields.js';
import { getUserTimezone } from './userTimezone.js';
import { parseCronToNextRun, parseCronToPrevRun } from './eventScheduler.js';
import { INTERVAL_TYPES, isCronExpression, resolveAppOverrideCadence } from './taskScheduleConstants.js';
import { quietStartMinutes } from '../lib/cos/quietStart.js';
import { INSTALL_WIDE_TASK_TYPES, TASK_INPUT_PATHS, requiresInstallWideTarget } from './taskScheduleRegistry.js';
import { loadSchedule, resolveExecutionRecord } from './taskScheduleStore.js';
import { inputsUnchangedSince } from './taskInputGate.js';
import { isInstanceFeatureEnabled } from './instanceFeatures.js';
import { computeFailureBackoffMs } from './taskScheduleBackoff.js';
import { parkedUntilMs } from './taskSchedulePerpetual.js';

export const createFeatureGate = () => {
  const enabledByFeature = new Map();
  return async (interval) => {
    const featureId = interval?.feature;
    if (!featureId) return true;
    if (!enabledByFeature.has(featureId)) {
      enabledByFeature.set(featureId, isInstanceFeatureEnabled(featureId));
    }
    return enabledByFeature.get(featureId);
  };
};

// True when the task declares input paths and none changed since its last clean run.
export async function inputsUnchangedForTask(taskType, appId, schedule) {
  const inputPaths = TASK_INPUT_PATHS[taskType];
  const lastCleanHead = inputPaths && appId ? resolveExecutionRecord(schedule, taskType, appId)?.lastCleanHead : null;
  if (!lastCleanHead) return false;
  const app = await getAppById(appId).catch(() => null);
  return inputsUnchangedSince({ repoPath: app?.repoPath, lastCleanHead, inputPaths });
}

const isWeekend = (instant, timezone) => {
  const { dayOfWeek } = getLocalParts(new Date(instant), timezone);
  return dayOfWeek === 0 || dayOfWeek === 6;
};

// Whether the instant falls in a weekday and hour the expression fires in. The
// date fields are wildcarded first: a date restriction would otherwise make
// `cronWeekdayHours` report every weekday. Our cron walker ANDs day-of-month with
// weekday (not Vixie cron's OR), so a weekday the field bars never fires.
const isCoveredHour = (cronExpr, instant, timezone) => {
  if (!isCronExpression(cronExpr)) return false;
  const [minute, hour, , , weekday] = cronExpr.trim().split(/\s+/);
  const covered = cronWeekdayHours([minute, hour, '*', '*', weekday].join(' '));
  const local = getLocalParts(new Date(instant), timezone);
  return Boolean(covered?.days.includes(local.dayOfWeek) && covered.hours.includes(local.hour));
};

/**
 * The cadence a task runs on for one app, or globally without an app. The app's
 * own override outranks the task's global cadence. `resolveAppOverrideCadence`
 * owns the decode (a raw cron expression, a retired named cadence written by an
 * older install, or the numeric `intervalMs` handler-backed tasks use for
 * sub-daily slots), so every surface that has to PREDICT an app's cadence
 * resolves it exactly the way this dispatch gate does.
 */
async function resolveEffectiveCadence(taskType, appId, interval) {
  if (!appId) return resolveAppOverrideCadence(null, interval);
  const [appInterval, intervalMs] = await Promise.all([
    getAppTaskTypeInterval(appId, taskType), getAppTaskTypeIntervalMs(appId, taskType)
  ]);
  return resolveAppOverrideCadence({ interval: appInterval, intervalMs }, interval);
}

// When the failure backoff (#2616) of a record lifts, or 0 if it never failed.
// An unreadable date is no cooldown, as `parkedUntilMs` reads an unreadable park.
const failureCooldownEndsAt = (record) => {
  const failedAt = record?.lastFailureAt ? new Date(record.lastFailureAt).getTime() : Number.NaN;
  return Number.isFinite(failedAt) ? failedAt + computeFailureBackoffMs(record.consecutiveFailures) : 0;
};

/**
 * Whether one scope of a dependency (an app's runs, or the install-wide run when
 * `appId` is null) still has a turn to take. `dependentAppId` picks the runs that
 * count as in flight, so another app's run never blocks an app's dependent.
 *
 * It does while a run of it is queued or in flight, whatever its cadence; while
 * its clock slot is due this minute and not yet spent (run, or nothing to run);
 * or while it holds that slot for its own dependencies. Otherwise its turn is
 * over: a missed slot is never replayed, so waiting for one would block the
 * dependent until the dependency's next slot, or for ever if it keeps being
 * refused.
 *
 * A scope disabled for the app never blocks. With nothing queued or running,
 * neither does one that will not be dispatched: on-demand, failure-parked, in
 * failure cooldown, a parked drain or unchanged inputs.
 */
async function isPendingInScope(schedule, dep, appId, { dependentAppId, hasActiveTask, timezone, now }) {
  const depConfig = schedule.tasks[dep];
  if (appId && !(await isTaskTypeEnabledForApp(appId, dep))) return false;
  if (hasActiveTask(dep, dependentAppId)) return true;

  // Same resolver the readiness check uses, so a dependency an app pins to
  // its own cadence is judged on THAT cadence — an app-level cron on a
  // globally on-demand dep has a slot to wait for.
  const { type, cronExpression } = await resolveEffectiveCadence(dep, appId, depConfig);
  if (type !== INTERVAL_TYPES.CRON || !isCronExpression(cronExpression)) return false;

  if (depConfig.weekdaysOnly && isWeekend(now, timezone)) return false;
  const record = resolveExecutionRecord(schedule, dep, appId);
  if (record?.failureParkedAt || now < failureCooldownEndsAt(record)) return false;
  const slot = parseCronToPrevRun(cronExpression, new Date(now), timezone)?.getTime();
  if (!slot) return false;
  const minuteStart = Math.floor(now / 60_000) * 60_000;
  const dueNow = slot >= minuteStart && Math.max(safeDate(record?.lastRun), safeDate(record?.lastSkipAt)) < slot;
  if (!dueNow && safeDate(record?.heldSlotAt) !== slot) return false;
  if (parkedUntilMs(record) > now) return false;
  return !(await inputsUnchangedForTask(dep, appId, schedule));
}

// The scopes of a dependency that a dependent in `appId` (null: install-wide)
// waits for. An install-wide run also works in the app's checkout.
const dependencyScopes = (dep, appId) => {
  if (!appId || requiresInstallWideTarget(dep)) return [null];
  return INSTALL_WIDE_TASK_TYPES.has(dep) ? [null, appId] : [appId];
};

/** List the runAfter dependencies that still have a turn to take in any scope. */
async function pendingRunAfterDeps(schedule, runAfter, appId, { featureEnabled, ...context }) {
  const pending = [];
  for (const dep of runAfter) {
    const depConfig = schedule.tasks[dep];
    if (!depConfig || !depConfig.enabled) continue;
    if (!(await featureEnabled(depConfig))) continue;
    for (const scope of dependencyScopes(dep, appId)) {
      if (await isPendingInScope(schedule, dep, scope, { ...context, dependentAppId: appId })) {
        pending.push(dep);
        break;
      }
    }
  }
  return pending;
}

// `now` pins the clock for one scheduler tick so every app is judged against the
// same instant, however long earlier apps took to prepare (#11755).
async function evaluateTaskReadiness(taskType, appId, { featureEnabled, continuingPerpetualDrain, agentsDone = false, hasActiveTask, schedule: injected = null, now = Date.now() }) {
  if (appId && requiresInstallWideTarget(taskType)) {
    return { shouldRun: false, reason: TASK_READINESS_REASON.REQUIRES_INSTALL_WIDE_TARGET };
  }
  // `loadSchedule` is an uncached disk read plus a merge over every shipped
  // task default, and a caller building ONE status payload asks this question
  // dozens of times against the snapshot it already holds. Reading it again per
  // question would be both slower and less coherent — a mid-loop write would
  // make the payload describe two different schedules.
  const schedule = injected || await loadSchedule();
  const interval = schedule.tasks[taskType];
  // No default: "nothing is running" would silently drop the user's ordering (#25497).
  if (interval?.runAfter?.length && !hasActiveTask) {
    throw new Error(`hasActiveTask is required to evaluate "${taskType}": it has a Run after setting`);
  }

  if (!interval || !interval.enabled) {
    return { shouldRun: false, reason: TASK_READINESS_REASON.DISABLED };
  }
  if (!(await featureEnabled(interval))) {
    return { shouldRun: false, reason: TASK_READINESS_REASON.FEATURE_DISABLED, feature: interval.feature };
  }

  // Fetch timezone once for reuse across weekday and cron checks
  const timezone = await getUserTimezone();

  if (appId) {
    const enabledForApp = await isTaskTypeEnabledForApp(appId, taskType);
    if (!enabledForApp) {
      return { shouldRun: false, reason: TASK_READINESS_REASON.DISABLED_FOR_APP };
    }
  }

  const { type: effectiveType, cronExpression: effectiveCron, inherited } = await resolveEffectiveCadence(taskType, appId, interval);
  // `perpetual` is a task-level global property — per-app rows override the
  // cadence only (see the issue's Out of Scope), so the global flag always wins.
  const isPerpetual = interval.perpetual === true;

  const key = `task:${taskType}`;
  const execution = schedule.executions[key] || { lastRun: null, count: 0, perApp: {} };

  // For per-app tracking, use app-specific execution data
  const appExecution = appId
    ? (execution.perApp[appId] || { lastRun: null, count: 0 })
    : execution;

  // Type-level failure auto-park (#2616): a type whose instances failed
  // FAILURE_PARK_THRESHOLD times in a row is parked for every cadence type
  // until a manual retry or config change clears the ledger. Checked before
  // the cadence switch so it short-circuits every type.
  if (appExecution.failureParkedAt) {
    return {
      shouldRun: false,
      reason: TASK_READINESS_REASON.FAILURE_PARKED,
      failureParkedAt: appExecution.failureParkedAt,
      failureParkReason: appExecution.failureParkReason || null,
      consecutiveFailures: Number(appExecution.consecutiveFailures) || 0
    };
  }

  // Weekday-only tasks skip weekends (timezone-aware), and so must every
  // predicted slot: the improvement timer wakes for `nextRunAt`.
  const isWeekday = interval.weekdaysOnly ? instant => !isWeekend(instant, timezone) : undefined;
  const nextSlotAfter = from => parseCronToNextRun(effectiveCron, from, timezone, null, isWeekday);
  const hasCron = effectiveType === INTERVAL_TYPES.CRON && isCronExpression(effectiveCron);
  // Missing autoStart preserves existing automatic drains across upgrades. An app
  // that states On Demand itself is manual whatever autoStart says.
  const startsItself = interval.autoStart !== false && inherited;
  const whenAgentsDone = inherited && quietStartMinutes(interval) !== null && !continuingPerpetualDrain;
  // The one prediction every waiting verdict shows: the first instant at or after
  // now, the park end and the failure cooldown that the cadence permits a run.
  // Null when nothing will start one (manual, or a cron on barred days only).
  const nextPermittedAt = () => {
    const parkUntil = isPerpetual && !whenAgentsDone ? parkedUntilMs(appExecution) : 0;
    const cooldownEndsAt = failureCooldownEndsAt(appExecution);
    const from = Math.max(now, parkUntil, cooldownEndsAt);
    const permittedDay = !isWeekday || isWeekday(from);
    const firstMatch = cron => parseCronToNextRun(cron, new Date(from - 1), timezone, null, isWeekday)?.getTime() ?? null;
    if (!hasCron) {
      const startsNow = (whenAgentsDone && agentsDone) || (isPerpetual && (startsItself || continuingPerpetualDrain));
      if (!startsNow) return null;
      return permittedDay ? from : firstMatch('* * * * *');
    }
    // A park is rechecked in any hour and weekday the expression covers,
    // whatever its minute and date fields say (`isCoveredHour`).
    if (parkUntil) {
      if (permittedDay && isCoveredHour(effectiveCron, from, timezone)) return from;
      const [, hour, , , weekday] = effectiveCron.trim().split(/\s+/);
      return firstMatch(`* ${hour} * * ${weekday}`);
    }
    // Without one, only a slot starts a run.
    const after = Math.max(cooldownEndsAt - 1, safeDate(appExecution.lastRun), Math.floor(now / 60_000) * 60_000 - 1);
    return nextSlotAfter(new Date(after))?.getTime() ?? null;
  };
  const nextPermittedIso = () => {
    const at = nextPermittedAt();
    return at === null ? null : new Date(at).toISOString();
  };
  if (isWeekday && !isWeekday(now)) {
    const nextRunAt = nextPermittedIso();
    return { shouldRun: false, reason: TASK_READINESS_REASON.WEEKDAY_ONLY, ...(nextRunAt && { nextRunAt }) };
  }

  const lastRun = appExecution.lastRun ? new Date(appExecution.lastRun).getTime() : 0;

  let result;
  // The clock slot this verdict would spend, so a dependency can hold it.
  let dueSlotAt = null;

  // A perpetual task's park record is the drain's brake: the work-detector at
  // DISPATCH time writes `parkedUntil` when nothing is actionable, and this only
  // READS it (so readiness checks never do network I/O). Shared by both cadence
  // variants — an automatic on-demand drain is due whenever it is not parked; a
  // cron+perpetual task additionally needs a cron slot to initiate a drain.
  const perpetualParkResult = () => {
    const parkUntil = parkedUntilMs(appExecution);
    if (parkUntil && now < parkUntil) {
      return {
        shouldRun: false,
        reason: TASK_READINESS_REASON.PERPETUAL_PARKED,
        nextRunAt: nextPermittedIso(),
        parkReason: appExecution.parkReason || null,
        parkActionableCount: appExecution.parkActionableCount ?? null
      };
    }
    return parkUntil ? { shouldRun: true, reason: TASK_READINESS_REASON.PERPETUAL_RECHECK } : null;
  };

  switch (effectiveType) {
    case INTERVAL_TYPES.ON_DEMAND: {
      // Drain-until-done when perpetual; otherwise a manual trigger is the only
      // way this ever runs.
      // Manual drains only refill after their own successful completion.
      // A "When agents are done" task starts from its quiet timer alone, and no
      // park holds that start: the run looks at the branches again.
      if (whenAgentsDone) {
        result = { shouldRun: agentsDone, reason: TASK_READINESS_REASON.WHEN_AGENTS_DONE };
        break;
      }
      result = isPerpetual && (startsItself || continuingPerpetualDrain)
        ? (perpetualParkResult() || { shouldRun: true, reason: TASK_READINESS_REASON.PERPETUAL_DRAIN })
        : { shouldRun: false, reason: TASK_READINESS_REASON.ON_DEMAND_ONLY };
      break;
    }

    case INTERVAL_TYPES.CRON: {
      // A parked perpetual drain is gated by its park, not by the cron slot. Once
      // the park elapses it is due in any weekday and hour the expression covers.
      // An overdue recheck (server off, CoS paused) waits for one: it falls
      // through to the cron evaluation and the park record stays.
      if (isPerpetual) {
        const parked = perpetualParkResult();
        const overdueOutsideHours = parked?.shouldRun && !continuingPerpetualDrain
          && !isCoveredHour(effectiveCron, now, timezone);
        if (parked && !overdueOutsideHours) { result = parked; break; }
        if (continuingPerpetualDrain) {
          result = { shouldRun: true, reason: TASK_READINESS_REASON.PERPETUAL_DRAIN };
          break;
        }
        // Unparked: the cron evaluation below decides whether to INITIATE a
        // drain. Once one is running, the completion-refill lane keeps it going
        // back-to-back regardless of subsequent ticks.
      }
      // Cron expression: per-app override (stored as the interval string) or global config
      const cronExpr = effectiveCron;
      if (!isCronExpression(cronExpr)) {
        result = { shouldRun: false, reason: TASK_READINESS_REASON.INVALID_CRON, cronExpression: cronExpr };
        break;
      }

      // Only the current scheduled minute is eligible. Replaying from lastRun
      // makes a schedule edit retroactively create missed work and lets hourly
      // improvement checks launch tasks before their next configured occurrence.
      // Keep lastRun as a lower bound to prevent a second run in the same minute.
      const minuteStart = Math.floor(now / 60_000) * 60_000;
      const fromDate = new Date(Math.max(lastRun || 0, minuteStart - 1));
      const nextRun = nextSlotAfter(fromDate);
      // A weekend-only expression on a weekday-only task is valid but never eligible.
      if (!nextRun && !(isWeekday && parseCronToNextRun(cronExpr, fromDate, timezone))) {
        result = { shouldRun: false, reason: TASK_READINESS_REASON.INVALID_CRON, cronExpression: cronExpr };
        break;
      }
      // A held slot (dependency or provisional claim preflight) stays due until
      // the next slot replaces it. Matching it to the current cadence also drops a slot that a schedule
      // or timezone edit moved.
      const heldSlotAt = safeDate(appExecution.heldSlotAt);
      if (now >= nextRun?.getTime()) {
        dueSlotAt = nextRun.toISOString();
        result = { shouldRun: true, reason: TASK_READINESS_REASON.CRON_DUE, cronExpression: cronExpr, nextRunAt: dueSlotAt };
      } else if (heldSlotAt && parseCronToPrevRun(cronExpr, new Date(now), timezone)?.getTime() === heldSlotAt) {
        dueSlotAt = appExecution.heldSlotAt;
        result = { shouldRun: true, reason: TASK_READINESS_REASON.CRON_DUE, cronExpression: cronExpr,
          nextRunAt: nextRun?.toISOString() ?? null, heldSlotAt: dueSlotAt };
      } else {
        result = { shouldRun: false, reason: TASK_READINESS_REASON.CRON_COOLDOWN, cronExpression: cronExpr,
          nextRunAt: nextPermittedIso() };
      }
      break;
    }

    default:
      // Unreachable once normalized — an unreadable cadence must never auto-run.
      result = { shouldRun: false, reason: TASK_READINESS_REASON.ON_DEMAND_ONLY };
  }

  // Escalating failure backoff (#2616): a type with recent consecutive failures
  // (still below the park threshold) slows down — 2^n × base, capped — instead
  // of re-queuing every tick. Applies to every cadence type. Gated on
  // `lastFailureAt` so a never-failed type is unaffected; a success resets the
  // ledger via recordTaskTypeSuccess so the backoff lifts immediately.
  const cooldownEndsAt = failureCooldownEndsAt(appExecution);
  if (result.shouldRun && now < cooldownEndsAt) {
    const consecutiveFailures = Number(appExecution.consecutiveFailures) || 0;
    result = {
      shouldRun: false,
      reason: TASK_READINESS_REASON.FAILURE_COOLDOWN,
      consecutiveFailures,
      failureBackoffMs: computeFailureBackoffMs(consecutiveFailures),
      nextRunIn: cooldownEndsAt - now,
      nextRunAt: nextPermittedIso(),
      lastErrorCategory: appExecution.lastErrorCategory || null
    };
  }

  if (result.shouldRun && interval.runAfter?.length > 0) {
    const pendingDeps = await pendingRunAfterDeps(schedule, interval.runAfter, appId, { featureEnabled, hasActiveTask, timezone, now });
    if (pendingDeps.length > 0) {
      // A refused hop of a clock drain holds the slot that started it; without
      // that, the rest of the drain would wait for the next slot.
      if (!dueSlotAt && continuingPerpetualDrain && isPerpetual && hasCron) {
        dueSlotAt = parseCronToPrevRun(effectiveCron, new Date(now), timezone)?.toISOString() ?? null;
      }
      return {
        shouldRun: false, reason: TASK_READINESS_REASON.WAITING_ON_DEPENDENCIES, pendingDeps,
        // Report the next slot too, so the improvement check still wakes for it.
        ...(dueSlotAt && {
          blockedSlotAt: dueSlotAt, heldSlotAt: result.heldSlotAt ?? null,
          nextRunAt: nextSlotAfter(new Date(now))?.toISOString() ?? null
        })
      };
    }
  }

  if (result.shouldRun && await inputsUnchangedForTask(taskType, appId, schedule)) {
    return { shouldRun: false, reason: TASK_READINESS_REASON.INPUTS_UNCHANGED };
  }

  return result;
}

/**
 * Check whether a task should initiate a scheduled run for an app or globally.
 *
 * `hasActiveTask(taskType, appId)` tells whether a run of that type is pending
 * or in progress, so a dependent waits for its dependency to finish. It is
 * required for a task with "Run after": evaluating one without it throws.
 */
export async function shouldRunTask(taskType, appId = null, { featureEnabled = createFeatureGate(), hasActiveTask, schedule = null, now = Date.now() } = {}) {
  return evaluateTaskReadiness(taskType, appId, { featureEnabled, continuingPerpetualDrain: false, hasActiveTask, schedule, now });
}

/** Check whether a "When agents are done" task may start in one of its `quietStartScopes`, now that its quiet time has passed. */
export async function shouldStartWhenAgentsDone(taskType, appId, { hasActiveTask, schedule }) {
  return evaluateTaskReadiness(taskType, appId, { featureEnabled: createFeatureGate(), continuingPerpetualDrain: false, agentsDone: true, hasActiveTask, schedule });
}

/**
 * Check whether an already-started perpetual drain should take another hop.
 * If asked to continue a non-perpetual type, its normal cadence remains in force.
 */
export async function shouldContinuePerpetualDrain(taskType, appId = null, { featureEnabled = createFeatureGate(), hasActiveTask, schedule = null, now = Date.now() } = {}) {
  return evaluateTaskReadiness(taskType, appId, { featureEnabled, continuingPerpetualDrain: true, hasActiveTask, schedule, now });
}

/**
 * Get all enabled task types that are due to run (optionally for a specific app).
 * `onBlockedSlot` receives each clock slot that a dependency refused.
 */
export async function getDueTasks(appId = null, { continuingTaskType = null, hasActiveTask, onBlockedSlot = null, schedule: injected = null, now = Date.now() } = {}) {
  const schedule = injected || await loadSchedule();
  const due = [];
  const featureEnabled = createFeatureGate();

  for (const [taskType, interval] of Object.entries(schedule.tasks)) {
    if (!interval.enabled) continue;

    const checkTask = taskType === continuingTaskType
      ? shouldContinuePerpetualDrain
      : shouldRunTask;
    const check = await checkTask(taskType, appId, { featureEnabled, hasActiveTask, schedule, now });
    if (check.shouldRun) {
      due.push({ taskType, reason: check.reason, interval, ...(check.heldSlotAt && { heldSlotAt: check.heldSlotAt }) });
    } else if (check.blockedSlotAt) {
      onBlockedSlot?.({ taskType, appId, heldSlotAt: check.heldSlotAt, ...(taskType === continuingTaskType && { continuing: true }) });
    }
  }

  return due;
}

/**
 * Get the next task type to run (optionally for a specific app).
 * When `perpetualOnly` is true, return a due perpetual drain or null; never a
 * cron type that would mask it. `skipActive` leaves out a type whose own task
 * is still open, also when it is only held for checkout cleanup.
 */
export async function getNextTaskType(appId = null, { perpetualOnly = false, continuingTaskType = null, hasActiveTask, skipActive = false, dueTasks = null, schedule = null } = {}) {
  dueTasks ??= await getDueTasks(appId, { continuingTaskType, hasActiveTask, schedule });
  if (skipActive) dueTasks = dueTasks.filter(({ taskType }) => !hasActiveTask(taskType, appId));

  const perpetualDue = dueTasks.filter(t => t.interval.perpetual === true);
  if (perpetualOnly) {
    return perpetualDue.length > 0
      ? { taskType: perpetualDue[0].taskType, reason: 'perpetual-drain' }
      : null;
  }

  // A user-pinned wall-clock schedule outranks a drain: a 9 AM cron must fire at
  // 9 AM even while a perpetual task is mid-backlog. A cron+perpetual task is
  // already gated by its own park, so it can sit in either bucket safely.
  // Read the readiness reason, not the global cadence: an app's own cron can
  // drive a globally on-demand task, and a draining cron task is not cron-due.
  const cronDue = dueTasks.filter(t => t.reason === TASK_READINESS_REASON.CRON_DUE);
  if (cronDue.length > 0) {
    return { taskType: cronDue[0].taskType, reason: 'cron-due' };
  }

  // Perpetual tasks actively draining a backlog keep the app's single
  // improvement slot until their work-detector idles and they park.
  if (perpetualDue.length > 0) {
    return { taskType: perpetualDue[0].taskType, reason: 'perpetual-drain' };
  }

  // Everything else is on-demand: it runs only from an explicit trigger.
  return null;
}

export async function getAvailableOnDemandRequests(schedule, featureEnabled) {
  const requests = schedule.onDemandRequests || [];
  const availability = await Promise.all(requests.map((request) => (
    featureEnabled(schedule.tasks?.[request.taskType])
  )));
  return requests.filter((_request, index) => availability[index]);
}
