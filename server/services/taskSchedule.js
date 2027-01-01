/**
 * Task Schedule Service (v2 - Unified)
 *
 * Manages configurable intervals for improvement tasks across all apps (including PortOS).
 * All task types live in a single `tasks` object — no more selfImprovement/appImprovement split.
 *
 * Cadence model (two variants + one orthogonal flag):
 * - type 'on-demand': never auto-queued; only a manual trigger runs it.
 * - type 'cron': clock-scheduled from `cronExpression` (5-field), without replaying missed slots.
 *   A slot that a `runAfter` dependency blocks is held (`cos/cosHeldScheduleSlots.js`), not missed.
 *   A provisional scheduled claim holds its clock slot until preflight settles.
 *   It consumes the slot before saving a swarm task; an interruption between
 *   the two stores misses that occurrence rather than replaying a claim.
 * - `perpetual: true` (independent of type): drain actionable work back-to-back
 *   (re-queue on completion) until a programmatic work-detector reports nothing
 *   actionable, then PARK on a recheck cadence. An on-demand+perpetual task
 *   rechecks on `recheckCron` / `recheckIntervalMs` (default daily); a
 *   cron+perpetual task's cron slot INITIATES the drain and the same expression
 *   gates the next attempt once it parks. With `autoStart: false`, on-demand
 *   drains start only on explicit dispatch and never wake on a recheck timer.
 *   Omitted autoStart preserves legacy automatic on-demand drains.
 * - `quietStartMinutes` (on-demand with `autoStart: false`): "When agents are done".
 *   `cos/cosQuietStart.js` starts one run once nothing worked for that long.
 *   See server/services/perpetualWork.js for the detector registry and the
 *   perpetual gate in cosTaskGenerator.prepareManagedAppImprovementTask.
 */

import { ownRecord, POLLUTING_KEYS } from '../lib/objects.js';
import { auditDomainFor } from '../lib/auditDomains.js';
import { findRunAfterLoop } from '../lib/scheduleRunOrder.js';
import { settleStartChoice } from '../lib/cos/quietStart.js';
import { usesParallelClaimBatches } from '../lib/cos/scheduledClaimBatches.js';
import { taskExecutionKey } from '../lib/scheduledTaskTypes.js';
import { scheduleExecutionFieldsSchema } from '../lib/scheduleExecutionFieldsValidation.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../lib/errorHandler.js';
import { TASK_READINESS_REASON } from '../lib/taskReadinessReasons.js';
import { cosEvents, emitLog } from './cos/cosEvents.js';
import { getActiveApps } from './apps.js';
import { loadState, isImprovementEnabled } from './cos/cosState.js';
import { stampPromptWrite } from './taskPromptDefaults.js';
import { INTERVAL_TYPES, ON_DEMAND_ORIGINS, isUserOriginRequest } from './taskScheduleConstants.js';
import {
  TASK_INPUT_PATHS,
  getTaskTypeDescription,
  getTaskTypeInvocation,
  enforceBranchReconcileBatch,
  enforceManagedAgentOptions
} from './taskScheduleRegistry.js';
import { dropHeldSlots, ensureExecutionRecord, loadSchedule, resolveExecutionRecord, updateSchedule } from './taskScheduleStore.js';

// Declared in the store so apps.js resets a cooldown without importing this
// module, which imports apps.js (#17499).
import { recordUserAction } from './userActions.js';
import { isManualOnDemandRequest, normalizeStepProvenance } from '../lib/scheduledStepOrigin.js';
import { enabledAppIdsByTaskType, evaluateOnDemandEligibility } from '../lib/onDemandEligibility.js';
import { clearFailureLedgerFields, publishTaskTypeFailureUnpark } from './taskScheduleBackoff.js';
import { boundParkedUntil, computePerpetualRecheckAt, intervalForApp, parkedUntilMs } from './taskSchedulePerpetual.js';
import { createFeatureGate, getAvailableOnDemandRequests, inputsUnchangedForTask, shouldRunTask } from './taskScheduleEvaluator.js';

export { PROMPT_VERSIONS, REFERENCE_WATCH_AUDITED_VERSION } from './taskPromptDefaults.js';
export { INTERVAL_TYPES, ON_DEMAND_ORIGINS } from './taskScheduleConstants.js';
export { DEFAULT_TASK_INTERVALS, INSTALL_WIDE_TASK_TYPES, SELF_IMPROVEMENT_TASK_TYPES, getTaskTypeInvocation, requiresManagedAppTarget, requiresInstallWideTarget, isProgrammaticScheduledTaskType, stripManagedAgentOptionsFromOverride } from './taskScheduleRegistry.js';
export { loadSchedule } from './taskScheduleStore.js';
export { clearTaskTypeFailurePark, recordTaskTypeFailure, recordTaskTypeSuccess } from './taskScheduleBackoff.js';

export {
  computePerpetualRecheckAt,
  boundParkedUntil,
  parkPerpetual,
  getPerpetualParkInfo,
  recordPerpetualStall,
  isPerpetualParkActive,
  getPerpetualDrainState,
  recordPerpetualDispatch,
  resetPerpetualForManualRun,
  applyOnDemandRunResets
} from './taskSchedulePerpetual.js';
export {
  createFeatureGate,
  shouldRunTask,
  shouldStartWhenAgentsDone,
  shouldContinuePerpetualDrain,
  getDueTasks,
  getNextTaskType
} from './taskScheduleEvaluator.js';
export { getScheduleStatus, getTaskPromptDetail, getUpcomingTasks, loadActiveTypeCheck, viewedScheduleStatus } from './taskScheduleStatus.js';

// Settings whose edit is not an "I've addressed the cause" signal, so saving
// one leaves a failure-parked task parked (see the unpark block below).
const PRESENTATION_ONLY_SETTINGS = new Set(['labels', 'suggestedAfter']);
// Settings that decide when a task runs. Changing one drops a held clock slot.
const TIMING_SETTINGS = ['enabled', 'type', 'cronExpression', 'perpetual', 'weekdaysOnly', 'runAfter'];
// Unattended origins that pick their own app, unlike a refill, which continues a run.
const OWN_TARGET_ORIGINS = new Set([ON_DEMAND_ORIGINS.SCHEDULED_STEP, ON_DEMAND_ORIGINS.GITHUB_NOTIFICATION, ON_DEMAND_ORIGINS.AGENTS_DONE]);

export async function getTaskInterval(taskType) {
  taskType = auditDomainFor(taskType);
  const schedule = await loadSchedule();
  return ownRecord(schedule.tasks, taskType) || {
    type: INTERVAL_TYPES.ON_DEMAND,
    perpetual: false,
    enabled: false,
    providerId: null,
    model: null,
    description: getTaskTypeDescription(taskType),
  };
}

export async function updateTaskInterval(taskType, settings, { existingOnly = false } = {}) {
  taskType = auditDomainFor(taskType);
  if (POLLUTING_KEYS.has(taskType) || Object.hasOwn(Object.prototype, taskType)) {
    throw new ServerError('Task type not found', { status: 404, code: 'NOT_FOUND' });
  }
  const executionFields = scheduleExecutionFieldsSchema.safeParse(settings);
  if (!executionFields.success) {
    throw new ServerError('Invalid schedule execution fields', { status: 400, code: 'VALIDATION_ERROR' });
  }
  settings = { ...settings, ...executionFields.data };
  const { task, unparkedScopes } = await updateSchedule(async (schedule) => {
    if (!ownRecord(schedule.tasks, taskType)) {
      if (existingOnly) throw new ServerError('Task type not found', { status: 404, code: 'NOT_FOUND' });
      schedule.tasks[taskType] = { type: INTERVAL_TYPES.ON_DEMAND, perpetual: false, enabled: false, providerId: null, model: null };
    }

    // The description is display-only schedule metadata. Keep it separate from
    // the prompt so custom card copy never becomes agent instructions.
    if ('description' in settings) {
      settings.description = typeof settings.description === 'string'
        ? settings.description.trim().slice(0, 240) || null
        : null;
    }
    if ('prompt' in settings) {
      Object.assign(settings, stampPromptWrite(settings.prompt, taskType));
    }

    // Tasks that wait on each other never run (#25291).
    const loop = findRunAfterLoop(schedule.tasks, taskType, settings.runAfter);
    if (loop) {
      throw new ServerError(`Run-after dependencies would form a loop: ${loop.join(' waits for ')}`, { status: 400, code: 'VALIDATION_ERROR' });
    }

    const previous = schedule.tasks[taskType];
    schedule.tasks[taskType] = settleStartChoice({ ...previous, ...settings }, settings);
    if (TIMING_SETTINGS.some(key => !isDeepStrictEqual(previous[key] ?? null, schedule.tasks[taskType][key] ?? null))) {
      dropHeldSlots(schedule, taskType);
    }

    // Re-assert agent-managed taskMetadata fields after the merge so a PUT that
    // tries to flip them (UI bypass, hand-edited TASKS.md, direct API call)
    // gets the locked value back in its response.
    enforceManagedAgentOptions(taskType, schedule.tasks[taskType]);
    enforceBranchReconcileBatch(taskType, schedule.tasks[taskType]);

    // Config change unparks a failure-parked type (#2616): editing a type's
    // settings is an explicit "I've addressed the cause" signal, so clear the
    // consecutive-failure ledger + auto-park (global + every per-app record) so
    // the type gets a fresh start on its next tick. Track the scopes that were
    // actually parked so their stale notifications can be pruned after the save.
    const topExec = schedule.executions[`task:${taskType}`];
    const unparkedScopes = [];
    // Page-organizing edits do not signal that a failed task is repaired:
    // labels group the cards and `suggestedAfter` orders them, neither touching
    // what the task does when it runs.
    const presentationOnly = Object.keys(settings).every(key => PRESENTATION_ONLY_SETTINGS.has(key));
    if (topExec && !presentationOnly) {
      if (topExec.failureParkedAt) unparkedScopes.push(null);
      clearFailureLedgerFields(topExec);
      for (const [id, rec] of Object.entries(topExec.perApp || {})) {
        if (rec.failureParkedAt) unparkedScopes.push(id);
        clearFailureLedgerFields(rec);
      }
    }

    // When the recheck cadence of a perpetual task changes, re-derive the
    // `parkedUntil` of any CURRENTLY-parked execution records (global + per-app)
    // from the new cadence — otherwise an already-parked task keeps waiting out
    // its old timestamp and the cadence control appears to do nothing until then.
    // Only recompute existing parks (never create one), and compute from now so a
    // shortened cadence takes effect on the next slot. An app stating its own
    // cadence is restamped on that one, so a global edit cannot move it.
    // A park whose timestamp has
    // ALREADY elapsed is left alone (#3590): an elapsed park is not cleared when it
    // expires — shouldRunTask reports `perpetual-recheck` and the dispatch gate
    // clears it — so it is a record that is DUE RIGHT NOW. Restamping it from a
    // lengthened cadence would silently push already-due work back into the future.
    const merged = schedule.tasks[taskType];
    if (merged.perpetual && ('recheckCron' in settings || 'recheckIntervalMs' in settings || 'cronExpression' in settings)) {
      const exec = schedule.executions[`task:${taskType}`];
      if (exec) {
        const nowMs = Date.now();
        const records = [[null, exec], ...Object.entries(exec.perApp || {})];
        for (const [appId, rec] of records) {
          if (parkedUntilMs(rec) > nowMs) {
            const interval = await intervalForApp(merged, taskType, appId);
            rec.parkedUntil = boundParkedUntil(await computePerpetualRecheckAt(interval), rec.parkNotLaterThan);
          }
        }
      }
    }

    return {
      result: { task: schedule.tasks[taskType], unparkedScopes },
      changed: true
    };
  });

  for (const scope of unparkedScopes) {
    await publishTaskTypeFailureUnpark(taskType, scope);
  }

  emitLog('info', `Updated task interval for ${taskType}`, { taskType, settings }, '📅 TaskSchedule');
  cosEvents.emit('schedule:changed', { taskType, settings });

  return task;
}

/**
 * Record a task execution
 */
export async function recordExecution(taskType, appId = null) {
  return updateSchedule(async (schedule) => {
    const key = taskExecutionKey(taskType);

    if (!schedule.executions[key]) {
      schedule.executions[key] = {
        lastRun: null,
        count: 0,
        perApp: {}
      };
    }

    schedule.executions[key].lastRun = new Date().toISOString();
    schedule.executions[key].count = (schedule.executions[key].count || 0) + 1;

    if (appId) {
      if (!schedule.executions[key].perApp[appId]) {
        schedule.executions[key].perApp[appId] = {
          lastRun: null,
          count: 0
        };
      }
      schedule.executions[key].perApp[appId].lastRun = new Date().toISOString();
      schedule.executions[key].perApp[appId].count++;
    }
    delete ensureExecutionRecord(schedule, taskType, appId).heldSlotAt;

    return { result: schedule.executions[key], changed: true };
  });
}

/**
 * Claim a clock-due programmatic run before work starts. Recheck the schedule
 * inside the write queue so simultaneous scheduler ticks share one dispatch.
 */
export async function claimProgrammaticCron(taskType, now, { hasActiveTask } = {}) {
  return updateSchedule(async (schedule) => {
    const readiness = await shouldRunTask(taskType, null, { schedule, now, hasActiveTask });
    if (readiness.reason !== TASK_READINESS_REASON.CRON_DUE) return { result: null, changed: false };
    const record = ensureExecutionRecord(schedule, taskType, null);
    record.lastRun = new Date(now).toISOString();
    record.count = (record.count || 0) + 1;
    delete record.heldSlotAt;
    return { result: schedule.tasks[taskType], changed: true };
  });
}

// CoS has one scheduler per install. Protect the asynchronous preflight from
// overlapping ticks in this process; the durable held clock slot survives an
// interrupted process, and a restarted scheduler may replace its old receipt.
const activeIssueBatchClaims = new Map();

/** Reserve a clock slot before probing GitHub, even if there is no eligible
 * work. Provisional claims keep the due slot durable until the caller settles
 * it; ordinary callers can still request the existing immediate accounting. */
export async function claimIssueBatchCron(appId, now, { hasActiveTask, provisional = false } = {}) {
  const taskType = 'claim-issue';
  let reserved = null;
  try {
    return await updateSchedule(async schedule => {
      if (activeIssueBatchClaims.has(appId) || !usesParallelClaimBatches(taskType, schedule.tasks[taskType])) {
        return { result: false, changed: false };
      }
      const readiness = await shouldRunTask(taskType, appId, { schedule, now, hasActiveTask });
      if (readiness.reason !== TASK_READINESS_REASON.CRON_DUE) return { result: false, changed: false };
      if (provisional) {
        const record = ensureExecutionRecord(schedule, taskType, appId);
        const slotAt = readiness.heldSlotAt ?? readiness.nextRunAt;
        if (!Number.isFinite(Date.parse(slotAt))) return { result: false, changed: false };
        reserved = {
          id: randomUUID(), appId, slotAt, claimedAt: new Date(now).toISOString(),
          lastRun: record.lastRun ?? null, count: record.count || 0, lastSkipAt: record.lastSkipAt ?? null,
        };
        // Do not advance either execution counter yet. The held slot is the
        // existing durable retry mechanism; even a process exit before
        // settlement leaves this exact occurrence recoverable until superseded
        // by the next clock slot. A stale receipt is not a persistent lock.
        record.heldSlotAt = slotAt;
        record.claimBatchReservation = reserved.id;
        activeIssueBatchClaims.set(appId, reserved.id);
        return { result: reserved, changed: true };
      }
      for (const scope of [null, appId]) {
        const record = ensureExecutionRecord(schedule, taskType, scope);
        record.lastRun = new Date(now).toISOString();
        record.count = (record.count || 0) + 1;
        delete record.heldSlotAt;
        delete record.claimBatchReservation;
      }
      return { result: true, changed: true };
    });
  } catch (error) {
    if (reserved && activeIssueBatchClaims.get(appId) === reserved.id) activeIssueBatchClaims.delete(appId);
    throw error;
  }
}

/** A late CPU hold leaves the reserved occurrence clock-due, without charging
 * it. All other preflight outcomes consume it as before. Never rewind a
 * newer scheduler/manual owner or another app's global execution counters. */
export async function settleIssueBatchCron(receipt, { deferred = false, alreadyStored = false } = {}) {
  const taskType = 'claim-issue';
  if (!receipt || activeIssueBatchClaims.get(receipt.appId) !== receipt.id) return false;
  try {
    return await updateSchedule(async schedule => {
      const record = resolveExecutionRecord(schedule, taskType, receipt.appId);
      if (record?.claimBatchReservation !== receipt.id) return { result: false, changed: false };
      delete record.claimBatchReservation;
      const ownsSlot = record.heldSlotAt === receipt.slotAt
        && (record.lastRun ?? null) === receipt.lastRun && (record.count || 0) === receipt.count
        && (record.lastSkipAt ?? null) === receipt.lastSkipAt;
      if (!ownsSlot) return { result: false, changed: true };
      if (deferred) return { result: true, changed: true };
      // Recovery can encounter a row that was saved by an older/interrupted
      // planner. A clock run already covered by this scope's execution ledger
      // needs only its stale hold cleared, not a second execution charge.
      if (alreadyStored && Date.parse(record.lastRun) >= Date.parse(receipt.slotAt)) {
        delete record.heldSlotAt;
        return { result: true, changed: true };
      }
      record.lastRun = receipt.claimedAt;
      record.count = receipt.count + 1;
      delete record.heldSlotAt;
      const aggregate = ensureExecutionRecord(schedule, taskType, null);
      // Two app preflights can settle out of order. Count each once and keep
      // the most recent actual clock claim, not the last reply to finish.
      if (!Number.isFinite(Date.parse(aggregate.lastRun)) || Date.parse(aggregate.lastRun) < Date.parse(receipt.claimedAt)) {
        aggregate.lastRun = receipt.claimedAt;
      }
      aggregate.count = (aggregate.count || 0) + 1;
      delete aggregate.heldSlotAt;
      return { result: true, changed: true };
    });
  } finally {
    if (activeIssueBatchClaims.get(receipt.appId) === receipt.id) activeIssueBatchClaims.delete(receipt.appId);
  }
}

/**
 * Keep the latest triage output of an audit beside its execution record so the
 * Schedule card can show it (#12085). Machine-local: the execution store never
 * federates. An empty list clears nothing — a run that produced no
 * recommendation leaves the previous one visible rather than erasing it.
 */
export async function recordRecommendedAudits(taskType, appId, items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return updateSchedule(async (schedule) => {
    const key = taskExecutionKey(taskType);
    schedule.executions[key] ||= { lastRun: null, count: 0, perApp: {} };
    schedule.executions[key].recommendedAudits = {
      at: new Date().toISOString(),
      appId: appId || null,
      items: items.slice(0, 3).map(item => String(item).slice(0, 300)),
    };
    return { result: schedule.executions[key].recommendedAudits, changed: true };
  });
}

/**
 * Baseline for the `inputs-unchanged` gate: the repo HEAD of the last clean run
 * of an input-gated task. A failed or finding-producing run passes `null`, which
 * drops the baseline so the next automatic launch runs.
 */
export async function recordCleanInputBaseline(taskType, appId, head) {
  if (!TASK_INPUT_PATHS[taskType] || !appId) return false;
  return updateSchedule(async (schedule) => {
    const record = ensureExecutionRecord(schedule, taskType, appId);
    if ((record.lastCleanHead ?? null) === (head ?? null)) return { result: false, changed: false };
    if (head) record.lastCleanHead = head;
    else delete record.lastCleanHead;
    return { result: true, changed: true };
  });
}

// ============================================================
// On-Demand Requests
// ============================================================

/**
 * Who asked for an on-demand run. `'user'` (the default, and what any request
 * already on disk from before this field existed reads as) means a human pressed
 * Run: the drain engines reset the park, the convergence signature, and the
 * dispatch counter so the check runs against live state. `'refill'` means the
 * perpetual drain re-issued ITSELF through the same lane after a completed run —
 * automated, and therefore NOT allowed to clear its own brakes.
 */
export async function triggerOnDemandTask(taskType, appId = null, {
  emit = true, origin = ON_DEMAND_ORIGINS.USER, manualReconcile = false, targetPullRequest = null, burn = null,
  provider = null, model = null, effort = null, executionOptions, targetModels = null, expectedHeadSha = null, expectedReviewTarget = null,
} = {}) {
  taskType = auditDomainFor(taskType);
  // A targeted run names ONE open PR/MR instead of letting the task pick from
  // the app's whole open set (the PR/MR row's "Review this PR" button). Coerced
  // and validated here so a bad value can't reach the generator's forge filter.
  const requested = Number(targetPullRequest);
  const scopedPullRequest = Number.isInteger(requested) && requested > 0 ? requested : null;
  if (expectedHeadSha != null && (taskType !== 'pr-reviewer' || !scopedPullRequest || !/^[a-f0-9]{40}$/.test(expectedHeadSha))) {
    return { error: 'A pinned review head requires a valid scoped PR review' };
  }
  if (expectedReviewTarget != null && (taskType !== 'pr-reviewer' || !scopedPullRequest
    || typeof expectedReviewTarget.url !== 'string' || !expectedReviewTarget.url.startsWith('https://')
    || !/^[a-f0-9]{40}$/.test(expectedReviewTarget.headSha))) {
    return { error: 'A pinned review target requires a valid scoped PR review' };
  }
  // Step provenance rides ON the request because acceptance is asynchronous —
  // an on-demand engine generates the task minutes later and stamps these keys
  // onto it (lib/scheduledStepOrigin.js). Refused BEFORE the schedule write rather
  // than dropped: an unattributable step would leave a task that reads as
  // cooldown-exempt and belongs to no run.
  const burnProvenance = origin === ON_DEMAND_ORIGINS.SCHEDULED_STEP ? normalizeStepProvenance(burn) : null;
  if (origin === ON_DEMAND_ORIGINS.SCHEDULED_STEP && !burnProvenance) {
    return { error: 'A scheduled-step request must name its step and its maintenance run or provider family' };
  }
  // Optional per-request provider/model/effort pin (the PR/MR row's "Run with"
  // picker) — layered onto the task's metadata by
  // prepareManagedAppImprovementTask as the MOST specific pin, above
  // the schedule interval and the app's own per-app override.
  const providerOverride = (provider || model || effort || executionOptions) ? { provider, model, effort, ...(executionOptions !== undefined ? { executionOptions } : {}) } : null;
  // The generic trigger also serves automation. Only an explicit app-scoped
  // operator run and its own continuations carry the external checkout handoff.
  const handoff = manualReconcile === true && taskType === 'branch-reconcile' && appId
    && (origin === ON_DEMAND_ORIGINS.USER || origin === ON_DEMAND_ORIGINS.REFILL);
  const manual = isManualOnDemandRequest({ origin, burn: burnProvenance, taskType, manualReconcile: handoff });
  // Unattended launches (a step outside a manual run, refill) of an input-gated audit are declined while
  // nothing it reads changed since its last clean run; a human Run always goes.
  if (!manual && await inputsUnchangedForTask(taskType, appId, await loadSchedule())) {
    return { error: `Task type '${taskType}' inputs are unchanged since its last clean run`, reason: TASK_READINESS_REASON.INPUTS_UNCHANGED };
  }
  const request = await updateSchedule(async (schedule) => {
    const tasks = schedule.tasks || {};
    const config = Object.hasOwn(tasks, taskType) ? tasks[taskType] : null;
    const entry = config ? {
      enabled: manual || config.enabled === true,
      featureEnabled: await createFeatureGate()(config),
      feature: config.feature || null,
      // A scheduled step faces this gate alongside a human Run: a type owned by
      // another automation is not something a step may commandeer either. Only the
      // drain's own REFILL is exempt — it is that automation re-issuing itself.
      eligible: origin === ON_DEMAND_ORIGINS.REFILL || getTaskTypeInvocation(taskType).userInvokable !== false,
      // Per-app enablement is a rung for an UNATTENDED origin only. A human
      // pressing Run is deliberately overriding the app's cadence switch — the
      // drain's applyOnDemandRunResets exists for exactly that — while a step,
      // a notification hand-off or a quiet start picks its own target and must
      // respect the switch the user set. Omitted, the ladder skips the rung.
      appIds: OWN_TARGET_ORIGINS.has(origin) && !manual
        ? enabledAppIdsByTaskType(await getActiveApps().catch(() => [])).get(taskType) || []
        : undefined,
    } : null;

    // The ladder itself lives in lib/onDemandEligibility.js so a scheduled step
    // reports exactly the verdict this dispatch would produce (#6405).
    const gate = evaluateOnDemandEligibility({ taskType, appId, entry });
    if (gate) return { result: { error: gate.reason }, changed: false };

    // The master Improve switch is the one ladder input that pays a state.json
    // read, so it is resolved only once the cheap rungs pass and then fed back
    // through the SAME ladder — the rung is never restated here. Rejecting on it
    // matters: the request would be silently dropped downstream.
    const improvement = evaluateOnDemandEligibility({
      taskType, appId, entry, improvementEnabled: isImprovementEnabled(await loadState()),
    });
    if (improvement) return { result: { error: improvement.reason }, changed: false };

    if (!schedule.onDemandRequests) {
      schedule.onDemandRequests = [];
    }

    const request = {
      id: `demand-${randomUUID()}`,
      taskType,
      appId,
      origin,
      ...(handoff && { manualReconcile: true }),
      requestedAt: new Date().toISOString(),
      ...(scopedPullRequest ? { targetPullRequest: scopedPullRequest } : {}),
      ...(expectedHeadSha ? { expectedHeadSha } : {}),
      ...(expectedReviewTarget ? { expectedReviewTarget } : {}),
      ...(burnProvenance ? { burn: burnProvenance } : {}),
      ...(providerOverride ? { providerOverride } : {}),
      ...(Array.isArray(targetModels) && targetModels.length > 0 ? { targetModels } : {})
    };

    // Accepting a user retry and clearing its exact parked scope share the
    // schedule write. Automated requests still inherit the failure brake.
    const execution = isUserOriginRequest(request) ? resolveExecutionRecord(schedule, taskType, appId) : null;
    const clearedFailureParkAt = execution?.failureParkedAt;
    if (clearedFailureParkAt && appId && !(await getActiveApps()).some(app => app.id === appId)) {
      return { result: { error: 'The parked app is no longer active' }, changed: false };
    }
    if (clearedFailureParkAt) clearFailureLedgerFields(execution);

    schedule.onDemandRequests.push(request);
    return { result: clearedFailureParkAt ? { ...request, clearedFailureParkAt } : request, changed: true };
  });

  if (request.error) return request;
  if (request.clearedFailureParkAt) await publishTaskTypeFailureUnpark(taskType, appId);

  // Operator-action ledger (#5594): ONLY a human pressing Run Now. The perpetual
  // drain re-issues itself through this same lane with `origin: REFILL` — logging
  // that would fill the ledger with events the user never performed and make
  // "what did I trigger?" unanswerable.
  if (isUserOriginRequest(request)) {
    await recordUserAction({
      type: 'cos.schedule.trigger',
      target: taskType,
      targetName: appId,
      summary: `Ran scheduled task '${taskType}' on demand${appId ? ` for ${appId}` : ''}${scopedPullRequest ? ` (#${scopedPullRequest})` : ''}`,
      payload: { taskType, appId: appId ?? null, requestId: request.id, ...(scopedPullRequest ? { targetPullRequest: scopedPullRequest } : {}) },
      source: { service: 'taskSchedule', fn: 'triggerOnDemandTask' },
      happenedAt: request.requestedAt,
      dedupeKey: `cos.schedule.trigger:${request.id}`,
    });
  }

  emitLog('info', `On-demand task requested: ${taskType}`, { appId }, '📅 TaskSchedule');
  // The event's only consumer is a `dequeueNextTask()` trigger (cos.js). Callers
  // that already own their own dequeue (the perpetual drain-on-completion refill,
  // which enqueues a re-issue and then drains it via its OWN
  // dequeueNextTask({ ignoreTaskId })) pass `emit: false` to avoid a redundant
  // SECOND dequeue of the same request — which would re-run recordExecution + the
  // work-detector probe. The manual "Run Now" route keeps the default so its
  // request is picked up promptly.
  if (emit) cosEvents.emit('task:on-demand-requested', request);

  return request;
}

/**
 * Queue the next item in a perpetual drain without treating it as a human
 * pressing Run. The two options are an inseparable policy pair: the refill's
 * completion handler owns dequeue, and the automated origin must preserve the
 * drain's park, convergence signature, and dispatch counter.
 */
export async function queuePerpetualRefill(taskType, appId, manualReconcile = false) {
  return triggerOnDemandTask(taskType, appId, {
    emit: false,
    origin: ON_DEMAND_ORIGINS.REFILL, manualReconcile,
  });
}

export async function getOnDemandRequests() {
  const schedule = await loadSchedule();
  const featureEnabled = createFeatureGate();
  return getAvailableOnDemandRequests(schedule, featureEnabled);
}

export async function clearOnDemandRequest(requestId) {
  return updateSchedule(async (schedule) => {
    if (!schedule.onDemandRequests) return { result: null, changed: false };

    const index = schedule.onDemandRequests.findIndex(r => r.id === requestId);
    if (index === -1) return { result: null, changed: false };

    const cleared = schedule.onDemandRequests.splice(index, 1)[0];
    return { result: cleared, changed: true };
  });
}

