/** Schedule status and upcoming run previews for the UI and daemon. */

import { isDeepStrictEqual } from 'node:util';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { getActiveApps, getAppTaskTypeOverrides } from './apps.js';
import { loadState, isImprovementEnabled } from './cos/cosState.js';
import {
  isAuditTaskType,
  defaultFileIssuesFor,
  auditDoWorkRequiresWorktree,
  getAuditScheduleMetadata,
  AUDIT_RUN_GUIDANCE,
  AUDIT_SUGGESTED_AFTER
} from '../lib/auditCatalog.js';
import { TRACKER_FILING_TASK_TYPES } from '../lib/workTracker.js';
import { DEFAULT_TASK_PROMPTS } from './taskPromptDefaults.js';
import { INTERVAL_TYPES, isCronExpression, resolveAppOverrideCadence } from './taskScheduleConstants.js';
import {
  DEFAULT_TASK_INTERVALS,
  INSTALL_WIDE_TASK_TYPES,
  MANAGED_AGENT_OPTIONS,
  getTaskTypeDescription,
  getTaskTypeInvocation,
  getTaskTypePromptInfo,
  isProgrammaticScheduledTaskType
} from './taskScheduleRegistry.js';
import { loadSchedule } from './taskScheduleStore.js';
import { TASK_READINESS_REASON } from '../lib/taskReadinessReasons.js';
import { isQueuedWithoutApp, requiresInstallWideTarget } from '../lib/taskTargetScope.js';
import { getTaskDataInputCatalog } from '../lib/taskDataInputCatalog.js';
import { normalizeSuggestedAfter } from '../lib/scheduleRunOrder.js';
import { quietStartMinutes } from '../lib/cos/quietStart.js';
import { aggregatePerpetualParks, aggregatePerpetualStall } from './taskSchedulePerpetual.js';
import { createFeatureGate, shouldRunTask, getAvailableOnDemandRequests } from './taskScheduleEvaluator.js';

// This uses the shipped task's own defaults, including the metadata presets
// that differ across audits. The schedule UI only counts fields it can edit.
function globalOverrideFields(taskType, interval, suggestedAfter) {
  const defaults = DEFAULT_TASK_INTERVALS[taskType] || {};
  const metadata = interval.taskMetadata || {};
  const defaultMetadata = defaults.taskMetadata || {};
  const differs = (value, fallback) => (
    !isDeepStrictEqual(value ?? fallback, fallback)
    && !(Array.isArray(value) && value.length === 0 && fallback == null)
  );
  const fields = Object.keys(interval).filter((key) =>
    key !== 'suggestedAfter' && key !== 'taskMetadata' && differs(interval[key], defaults[key]));
  const metadataKeys = new Set([...Object.keys(metadata), ...Object.keys(defaultMetadata)]);
  for (const key of metadataKeys) {
    // An explicit null metadata object clears the task's shipped metadata.
    const changed = interval.taskMetadata === null
      ? defaultMetadata[key] != null
      : differs(metadata[key], defaultMetadata[key]);
    if (changed) fields.push(`taskMetadata.${key}`);
  }
  const defaultOrder = normalizeSuggestedAfter(AUDIT_SUGGESTED_AFTER[taskType], taskType);
  if (differs(suggestedAfter, defaultOrder)) fields.push('suggestedAfter');
  return fields;
}

const isEnabledForApp = (override) => override?.enabled === true;

// The queue lane runs a cron handler type only when its cron is due.
function queuesWithoutApp(taskType, interval) {
  return isQueuedWithoutApp(taskType)
    && (INSTALL_WIDE_TASK_TYPES.has(taskType) || interval.type === INTERVAL_TYPES.CRON);
}

function perpetualScopes(taskType, interval, enabledAppIds) {
  return { enabledAppIds, includeGlobal: queuesWithoutApp(taskType, interval) };
}

// The scheduler never starts such an app, so its park records promise no recheck.
function statesOnDemand(override, interval) {
  const cadence = resolveAppOverrideCadence(override, interval);
  return !cadence.inherited && cadence.type === INTERVAL_TYPES.ON_DEMAND;
}

/**
 * The enabled apps of a perpetual task the scheduler starts by itself.
 * `manualOnly`: apps are enabled and none starts itself. Only install-wide
 * types are queued without an app, so nothing else will run on its own.
 */
function perpetualAutomation(taskType, interval, enabledAppIds, overrideFor) {
  const automaticAppIds = new Set([...enabledAppIds].filter(appId => !statesOnDemand(overrideFor(appId), interval)));
  const manualOnly = !INSTALL_WIDE_TASK_TYPES.has(taskType) && enabledAppIds.size > 0 && automaticAppIds.size === 0;
  return { automaticAppIds, manualOnly };
}

/**
 * The scopes the queue path dispatches for a task, which are the only ones a
 * view may promise a run for: the global scope (`null`) for types queued without
 * an app, and each app that takes the type and can start it by itself.
 */
function dispatchScopes(taskType, interval, activeApps, overrideFor) {
  const appIds = requiresInstallWideTarget(taskType) ? [] : activeApps.map(app => app.id)
    .filter(id => isEnabledForApp(overrideFor(id)) && !statesOnDemand(overrideFor(id), interval));
  return queuesWithoutApp(taskType, interval) ? [null, ...appIds] : appIds;
}

// One readiness answer per scope, however many parts of a task's row ask for it.
function scopeChecker(taskType, options) {
  const checks = new Map();
  return (appId) => {
    if (!checks.has(appId)) checks.set(appId, shouldRunTask(taskType, appId, options));
    return checks.get(appId);
  };
}

// When the queue path can next run a task: now if any scope is due, otherwise
// the earliest later time of any scope. Upcoming Tasks and the schedule cards
// both read this. `waitsOutsidePark` is true when any of those later times is
// something other than a park recheck.
async function predictRun(scopes, checkScope, now) {
  const checks = await mapWithConcurrency(scopes, 8, checkScope);
  const later = checks
    .map(check => ({ at: Date.parse(check.nextRunAt), reason: check.reason }))
    .filter(candidate => candidate.at > now);
  return {
    ready: checks.some(check => check.shouldRun),
    nextAt: later.length ? Math.min(...later.map(candidate => candidate.at)) : null,
    waitsOutsidePark: later.some(candidate => candidate.reason !== TASK_READINESS_REASON.PERPETUAL_PARKED),
    pendingDeps: [...new Set(checks.flatMap(check => check.pendingDeps ?? []))],
    // A due scope's verdict when there is one, for a card whose global one is wrong.
    sample: checks.find(check => check.shouldRun) ?? checks[0]
  };
}

/**
 * The status a schedule card shows: the global verdict, timed by the scopes the
 * queue path dispatches. An enabled task with no such scope never starts by
 * itself, whatever the global readiness check says.
 *
 * A perpetual task that is due carries no time: its card says it is draining.
 * `idleUntil` marks one that is neither due nor running while some scope waits
 * for something other than a park recheck (a first cron slot, or a failure
 * cooldown).
 */
async function statusForScopes(taskType, interval, scopes, check, { checkScope, hasActiveTask, now }) {
  if (!interval.enabled) return check;
  if (scopes.length === 0) return { shouldRun: false, reason: TASK_READINESS_REASON.ON_DEMAND_ONLY };
  const { ready, nextAt, waitsOutsidePark, pendingDeps, sample } = await predictRun(scopes, checkScope, now);
  // The global check reads the dependencies' global cadence and any app's runs.
  // It can miss a hold on every dispatched scope, or report one that none has.
  const heldOnlyGlobally = check.reason === TASK_READINESS_REASON.WAITING_ON_DEPENDENCIES
    && (ready || !pendingDeps.length);
  const { nextRunAt: _globalNextRunAt, ...verdict } = heldOnlyGlobally ? sample : check;
  if (!ready && pendingDeps.length && check.reason !== TASK_READINESS_REASON.FAILURE_PARKED) {
    return {
      shouldRun: false, reason: TASK_READINESS_REASON.WAITING_ON_DEPENDENCIES, pendingDeps,
      ...(nextAt !== null && { nextRunAt: new Date(nextAt).toISOString() })
    };
  }
  if (ready) return interval.perpetual ? verdict : { ...verdict, nextRunAt: new Date(now).toISOString() };
  if (nextAt === null) return verdict;
  const nextRunAt = new Date(nextAt).toISOString();
  const idle = interval.perpetual && waitsOutsidePark && !hasActiveTask(taskType);
  return { ...verdict, nextRunAt, ...(idle && { idleUntil: nextRunAt }) };
}

/** The status the Schedule page shows for one task, given its global verdict. */
export async function viewedScheduleStatus(taskType, interval, check, { hasActiveTask }) {
  const [activeApps, schedule] = await Promise.all([getActiveApps(), loadSchedule()]);
  const overrides = await mapWithConcurrency(activeApps, 8, app => getAppTaskTypeOverrides(app.id));
  const overrideByApp = new Map(activeApps.map((app, i) => [app.id, overrides[i]?.[taskType]]));
  const scopes = dispatchScopes(taskType, interval, activeApps, id => overrideByApp.get(id));
  const now = Date.now();
  const checkScope = scopeChecker(taskType, { schedule, hasActiveTask, now });
  return statusForScopes(taskType, interval, scopes, check, { checkScope, hasActiveTask, now });
}

/**
 * The apps that run `taskType` on a cron of their OWN — enabled for the task,
 * and stating a cadence rather than inheriting the task's.
 *
 * `resolveHiddenAppSchedules` reads it for the schedules the UI cannot see on
 * the global row.
 *
 * `allOverrides[i]` is the override map for `activeApps[i]`, in the caller's
 * own order; entries come back as `{ app, cronExpression }` in that order.
 */
function appsWithOwnCron(taskType, interval, activeApps, allOverrides) {
  const matched = [];
  for (let i = 0; i < activeApps.length; i++) {
    const override = allOverrides[i]?.[taskType];
    if (!isEnabledForApp(override)) continue;
    const cadence = resolveAppOverrideCadence(override, interval);
    // An inheriting app rides the task's own cadence; only an app stating its
    // own cron adds a clock the global row does not already carry.
    if (cadence.inherited || cadence.type !== INTERVAL_TYPES.CRON) continue;
    if (!isCronExpression(cadence.cronExpression)) continue;
    matched.push({ app: activeApps[i], cronExpression: cadence.cronExpression.trim() });
  }
  return matched;
}

/**
 * The per-app cron cadences a task's GLOBAL row cannot express.
 *
 * Returns one entry per enabled app whose own override resolves to a valid cron
 * expression that differs from whatever the task runs on globally — the state
 * where a task left on-demand globally carries an app-level cron and therefore
 * read as "manual only" on every surface. Apps that inherit the global cadence, or that
 * restate the same expression, are omitted: they already sit on the global
 * track, and listing them would make "3 apps scheduled" mean two different
 * things depending on the task.
 *
 * `shouldRunTask` supplies each entry's next slot rather than a local cron
 * parse, so the time shown is the one dispatch would actually honor (per-app
 * last run, failure backoff, dependency gates and all).
 */
async function resolveHiddenAppSchedules(taskType, interval, activeApps, allOverrides, checkScope) {
  const globalCron = interval.type === INTERVAL_TYPES.CRON && isCronExpression(interval.cronExpression)
    ? interval.cronExpression.trim()
    : null;
  // An app restating the task's own expression sits on the global track
  // already; counting it would make "N apps scheduled" mean something
  // different per task.
  const candidates = appsWithOwnCron(taskType, interval, activeApps, allOverrides)
    .filter(candidate => candidate.cronExpression !== globalCron);
  if (candidates.length === 0) return [];

  const checks = await mapWithConcurrency(candidates, 8, ({ app }) => checkScope(app.id));
  return candidates.map(({ app, cronExpression }, i) => ({
    appId: app.id,
    appName: app.name || app.id,
    cronExpression,
    nextRunAt: checks[i]?.nextRunAt || null,
    shouldRun: checks[i]?.shouldRun === true,
    reason: checks[i]?.reason || null
  }));
}

function describeFailureParks(execution, appNames) {
  return [[null, execution], ...Object.entries(execution.perApp || {})]
    .filter(([, record]) => record?.failureParkedAt)
    .map(([appId, record]) => ({
      appId,
      appName: appId === null ? null : appNames.get(appId) || appId,
      parkedAt: record.failureParkedAt,
      reason: record.failureParkReason || null,
      consecutiveFailures: Number(record.consecutiveFailures) || 0,
      // An investigation's fix is merged; the park lifts once this install runs it.
      fixPending: Boolean(record.failureParkFixCommit),
    }));
}

// A failure-parked scope reports no time, so the status time is the unparked one.
function unparkedAppRunSummary(appOverrides, failureParks, status) {
  const parkedApps = new Set(failureParks.map(park => park.appId).filter(Boolean));
  if (!parkedApps.size) return null;
  const enabled = Object.keys(appOverrides).filter(id => appOverrides[id].enabled);
  return {
    parkedAppCount: enabled.filter(id => parkedApps.has(id)).length,
    enabledAppCount: enabled.length,
    nextRunAt: status.nextRunAt || null
  };
}

function scheduleTaskDisplayName(taskType, interval, auditMeta) {
  return interval.displayName || (auditMeta.displayName !== taskType ? auditMeta.displayName : (DEFAULT_TASK_INTERVALS[taskType]?.displayName || taskType));
}

/**
 * The queueing path's `hasActiveTask` answer, for status readiness checks. It
 * reads the task list once; one status build shares the result across checks.
 * Idle review passes `ignoreTaskId` for the run it is replacing.
 * Loaded on demand to keep the task store out of the scheduler's import closure.
 */
export async function loadActiveTypeCheck({ ignoreTaskId = null } = {}) {
  const [{ getCosTasks }, { createActiveTypeCheck }] = await Promise.all([
    import('./cos/cosTaskStore.js'), import('./cos/cosImprovementQueuePolicy.js')
  ]);
  const { tasks = [] } = await getCosTasks();
  return createActiveTypeCheck(tasks, { ignoreTaskId });
}

// Queue reads need the Schedule page's park rows and labels, without checking
// the readiness of every global and per-app task on every queue refresh.
async function getScheduleFailureParkStatus() {
  const schedule = await loadSchedule();
  const featureEnabled = createFeatureGate();
  const tasks = {};
  const parkedTasks = [];
  for (const [taskType, interval] of Object.entries(schedule.tasks)) {
    const execution = schedule.executions[`task:${taskType}`];
    if (!execution || ![execution, ...Object.values(execution.perApp || {})].some(record => record?.failureParkedAt)) continue;
    if (getTaskTypeInvocation(taskType).visibility === 'hidden' || !(await featureEnabled(interval))) continue;
    parkedTasks.push({ taskType, interval, execution });
  }
  if (!parkedTasks.length) return { tasks };

  const appNames = new Map((await getActiveApps()).map(app => [app.id, app.name]));
  for (const { taskType, interval, execution } of parkedTasks) {
    tasks[taskType] = {
      displayName: scheduleTaskDisplayName(taskType, interval, getAuditScheduleMetadata(taskType)),
      failureParks: describeFailureParks(execution, appNames),
    };
  }
  return { tasks };
}

const isCustomPrompt = (taskType, prompt) => typeof prompt === 'string' && prompt !== DEFAULT_TASK_PROMPTS[taskType];

/** One task's prompt bodies, kept out of the list payload. Null when the task type is unknown. */
export async function getTaskPromptDetail(taskType) {
  const interval = (await loadSchedule()).tasks[taskType];
  if (!interval) return null;
  const stages = interval.taskMetadata?.pipeline?.stages;
  return {
    taskType,
    prompt: interval.prompt ?? null,
    stagePrompts: stages?.length > 0 ? stages.map(stage => DEFAULT_TASK_PROMPTS[stage.promptKey] || null) : null,
    hasCustomPrompt: isCustomPrompt(taskType, interval.prompt),
  };
}

export async function getScheduleStatus({ failureParksOnly = false } = {}) {
  if (failureParksOnly) return getScheduleFailureParkStatus();

  // Surface the master Improve toggle so the UI can disable Run Now affordances
  const [schedule, state, hasActiveTask] = await Promise.all([loadSchedule(), loadState(), loadActiveTypeCheck()]);
  const featureEnabled = createFeatureGate();
  const now = Date.now();
  const readinessOptions = { featureEnabled, schedule, hasActiveTask, now };
  const onDemandRequests = (await getAvailableOnDemandRequests(schedule, featureEnabled))
    .filter(request => getTaskTypeInvocation(request.taskType).visibility !== 'hidden');

  const status = {
    lastUpdated: schedule.lastUpdated,
    improvementEnabled: isImprovementEnabled(state),
    tasks: {},
    templates: schedule.templates,
    onDemandRequests,
    dataInputCatalog: getTaskDataInputCatalog()
  };

  const activeApps = await getActiveApps();
  const totalAppCount = activeApps.length;
  const appNames = new Map(activeApps.map(app => [app.id, app.name]));
  const allOverrides = await mapWithConcurrency(activeApps, 8, (app) => getAppTaskTypeOverrides(app.id));

  for (const [taskType, interval] of Object.entries(schedule.tasks)) {
    if (!(await featureEnabled(interval))) continue;
    const invocation = getTaskTypeInvocation(taskType);
    if (invocation.visibility === 'hidden') continue;
    const execution = schedule.executions[`task:${taskType}`] || { lastRun: null, count: 0, perApp: {} };
    const promptInfo = getTaskTypePromptInfo(taskType);

    // Check global shouldRun status
    const checkScope = scopeChecker(taskType, readinessOptions);
    const check = await checkScope(null);

    const appOverrides = {};
    const enabledAppIds = new Set();
    for (let i = 0; i < activeApps.length; i++) {
      const override = allOverrides[i][taskType];
      if (override) {
        appOverrides[activeApps[i].id] = {
          enabled: isEnabledForApp(override),
          interval: override.interval || null,
          // Surface the per-app provider/model pin: it OUTRANKS the global pin at
          // spawn for every task type (#4783), so omitting it here made the Schedule
          // page's provider read as authoritative when it wasn't (an app pinned to
          // another provider ran on that one with no hint why).
          ...(override.providerId && { providerId: override.providerId }),
          ...(override.model && { model: override.model }),
          ...(override.taskMetadata && { taskMetadata: override.taskMetadata })
        };
      }
      if (isEnabledForApp(override)) {
        enabledAppIds.add(activeApps[i].id);
      }
    }

    // Cadences that are INVISIBLE from the global row: an enabled app pinning a
    // cron expression the task itself does not carry. The reported case is a
    // task left 'on-demand' globally while one app schedules it — the app is
    // genuinely clock-driven, so a Schedule card reading "Manual trigger only"
    // and a Timeline filing it under "no clock time" are both wrong.
    // An app that inherits, or that restates the global expression, adds
    // nothing to show and is left out so the count answers "how many apps run
    // this on a schedule you can't see here".
    const appSchedules = await resolveHiddenAppSchedules(taskType, interval, activeApps, allOverrides, checkScope);

    const failureParks = describeFailureParks(execution, appNames);
    const appOverrideById = new Map(activeApps.map((app, i) => [app.id, allOverrides[i][taskType]]));
    const scopes = dispatchScopes(taskType, interval, activeApps, id => appOverrideById.get(id));
    const viewed = await statusForScopes(taskType, interval, scopes, check, { checkScope, hasActiveTask, now });
    const unparkedAppRun = interval.enabled && failureParks.length
      ? unparkedAppRunSummary(appOverrides, failureParks, viewed)
      : null;

    const auditMeta = getAuditScheduleMetadata(taskType);
    const suggestedAfter = normalizeSuggestedAfter(interval.suggestedAfter ?? AUDIT_SUGGESTED_AFTER[taskType], taskType);
    // The prompt bodies are the bulk of this payload and no list row renders
    // them; the drawer loads them from getTaskPromptDetail() on demand.
    const { prompt: storedPrompt, ...intervalFields } = interval;
    const taskStatus = {
      ...intervalFields,
      hasCustomPrompt: isCustomPrompt(taskType, storedPrompt),
      ...auditMeta,
      displayName: scheduleTaskDisplayName(taskType, interval, auditMeta),
      labels: interval.labels || [],
      // Advisory ordering: WHICH tasks to run first, named by task type. Never
      // a dispatch gate — that is `runAfter`, spread in from `interval` above.
      //
      // Layered at READ time like every other catalog-derived field here
      // (displayName, defaultLabels, runGuidance): a stored value wins, and an
      // absent one inherits the shipped order — so editing AUDIT_SUGGESTED_AFTER
      // reaches existing installs without a migration. An explicit `[]` is a
      // user's clear and is key-present, so `??` keeps it.
      suggestedAfter,
      globalOverrideFields: globalOverrideFields(taskType, interval, suggestedAfter),
      // WHY this task sits where it does — rationale for the order above, not
      // the order itself.
      runGuidance: AUDIT_RUN_GUIDANCE[taskType] || (isAuditTaskType(taskType) ? 'Run when this area has a concrete need; coordinate overlapping fixes and validate after each merge.' : null),
      lastRun: execution.lastRun,
      runCount: execution.count,
      globalLastRun: execution.lastRun,
      globalRunCount: execution.count,
      // The triage lane's last ranked "Recommended next audits" (#12085).
      recommendedAudits: execution.recommendedAudits || null,
      perAppCount: Object.keys(execution.perApp).length,
      appOverrides,
      enabledAppCount: enabledAppIds.size,
      totalAppCount,
      appSchedules,
      failureParks,
      ...(unparkedAppRun && { unparkedAppRun }),
      status: viewed,
      description: interval.description || getTaskTypeDescription(taskType),
      promptMode: promptInfo.mode,
      ...(promptInfo.description ? { promptDescription: promptInfo.description } : {}),
      invocation,
      // Whether a "Run Now" with NO app is this type's real run (it sweeps every
      // managed app in one dispatch). Served from the server registry rather than
      // mirrored in client constants, so the UI cannot drift from the set the
      // dispatch engines actually treat as install-wide.
      installWide: INSTALL_WIDE_TASK_TYPES.has(taskType),
      // Whether PortOS executes this type ITSELF (services/scheduledHandlers/)
      // rather than dispatching an agent. Served from the registry rather than
      // mirrored in client constants for the same reason as `installWide`: the
      // UI must not drift from the set the dispatch engines actually treat as
      // programmatic. It drives the Run Now affordance (no app picker — these
      // never target a managed app) and the prompt panel (there is no prompt).
      programmatic: isProgrammaticScheduledTaskType(taskType)
    };

    // "When agents are done": the last start, and the next one or what it waits for.
    const quietMinutes = quietStartMinutes(interval);
    if (interval.enabled && quietMinutes !== null) {
      const { getQuietStartView } = await import('./cos/cosQuietStart.js');
      taskStatus.quietStart = { minutes: quietMinutes, lastRunAt: execution.quietStartedAt ?? null, ...getQuietStartView(taskType) };
    }

    // Include default stage prompts for pipeline tasks so UI can display them
    if (interval.taskMetadata?.pipeline?.stages?.length > 0) {
      taskStatus.hasPipelinePrompts = true;
    }

    // Surface agent-managed flags so the UI can lock the corresponding toggles
    if (MANAGED_AGENT_OPTIONS[taskType]) {
      taskStatus.managedAgentOptions = MANAGED_AGENT_OPTIONS[taskType];
    }

    // These file to the app's tracker. With an issue tracker they commit nothing,
    // whatever worktree and PR say.
    if (!isAuditTaskType(taskType) && TRACKER_FILING_TASK_TYPES.has(taskType)) taskStatus.filesToTracker = true;

    if (isAuditTaskType(taskType)) {
      taskStatus.fileIssuesCapable = true;
      taskStatus.defaultFileIssues = defaultFileIssuesFor(taskType);
      if (auditDoWorkRequiresWorktree(taskType)) {
        taskStatus.doWorkRequiresWorktree = true;
      }
    } else if (taskType === 'user-action-review') {
      // Not an audit-catalog type (no mode-contract injection — its
      // alternative to filing issues is queueing CoS tasks, not editing code),
      // but its deliverable posture is the same fileIssues toggle, so the
      // schedule UI surfaces the switch the same way.
      taskStatus.fileIssuesCapable = true;
      taskStatus.defaultFileIssues = true;
    }

    // The global readiness check cannot see per-app parks. Roll up the enabled
    // scopes, and take each recheck time from the readiness check.
    if (interval.perpetual) {
      const { automaticAppIds, manualOnly } = perpetualAutomation(taskType, interval, enabledAppIds, id => appOverrideById.get(id));
      // With no automatic scope, still report why the last manual drain parked.
      const parks = aggregatePerpetualParks(execution, Date.now(),
        perpetualScopes(taskType, interval, manualOnly ? enabledAppIds : automaticAppIds));
      // An app with no record counts once it is due; until then nothing about
      // it is draining or parked.
      const unrecorded = manualOnly ? [] : scopes.filter(appId => appId !== null && !execution.perApp?.[appId]);
      const dueUnrecorded = await mapWithConcurrency(unrecorded, 8, async appId =>
        (await checkScope(appId)).shouldRun);
      // A scope with no time (failure-parked, manual, disabled) promises none.
      const rechecks = manualOnly ? [] : await mapWithConcurrency(parks.parkedScopes, 8, async ({ appId }) =>
        Date.parse((await checkScope(appId)).nextRunAt));
      const recheckTimes = rechecks.filter(Number.isFinite);
      // Named apart from the `perpetual` BOOLEAN this config carries: the flag
      // says the task drains, this says what its drain is doing right now.
      taskStatus.perpetualStatus = {
        globalParked: parks.globalParked,
        parkedAppCount: parks.parkedAppCount,
        trackedAppCount: parks.trackedAppCount + dueUnrecorded.filter(Boolean).length,
        nextRecheckAt: recheckTimes.length ? new Date(Math.min(...recheckTimes)).toISOString() : null,
        ...(manualOnly && { manualOnly }),
        parkReason: parks.parkReason,
        ...(parks.parkCounts != null && { parkCounts: parks.parkCounts }),
        ...(parks.parkSkipCauses != null && { parkSkipCauses: parks.parkSkipCauses }),
        // A stall means the probe (e.g. gh/glab) has failed several evaluations
        // in a row WITHOUT parking — the drain keeps ticking, so it can be
        // present at the same time `globalParked`/`parkedAppCount` read "not
        // parked". Null when the probe is healthy.
        // A stalled probe matters on a manual drain too, so every enabled app counts.
        stall: aggregatePerpetualStall(execution, perpetualScopes(taskType, interval, enabledAppIds))
      };
    }

    if (taskType === 'branch-reconcile') {
      const outcomes = [
        ...Object.entries(execution.perApp || {}).filter(([appId, record]) => appNames.has(appId) && record.branchReconcileOutcome)
          .map(([appId, record]) => [appId, record.branchReconcileOutcome]),
      ];
      // Raw persisted outcomes. The HTTP boundary adds the missing-checkout
      // annotations (branchReconcileOutcome.annotateMissingCheckouts) so this
      // module never reaches the receipt ledger.
      taskStatus.reconcileOutcomes = Object.fromEntries(outcomes);
    }
    status.tasks[taskType] = taskStatus;
  }

  return status;
}

export async function getUpcomingTasks(limit = 10) {
  const [schedule, hasActiveTask] = await Promise.all([loadSchedule(), loadActiveTypeCheck()]);
  const now = Date.now();
  const upcoming = [];
  const featureEnabled = createFeatureGate();
  const readinessOptions = { featureEnabled, schedule, hasActiveTask };
  // The improvement daemon queues per-app work, so its wake-up preview must
  // include app-scoped cadence overrides. In particular, an app can opt into a
  // cron expression while the global task remains on-demand; omitting that
  // boundary leaves the hourly fallback as the only chance to notice the slot.
  //
  // Strict on purpose (#7527): a rejected inventory/override read used to be
  // swallowed into [] / {}, which looked like "no apps configured" rather than
  // "the calculation is unavailable" — cosJobScheduler.scheduleNextImprovementCheck
  // would then arm its 1h fallback and could sleep through a cron minute a
  // healthy read would have caught. Let the rejection propagate; the caller
  // owns the retry.
  const activeApps = await getActiveApps();
  const activeAppOverrides = activeApps.length > 0
    ? await mapWithConcurrency(activeApps, 8, (app) => getAppTaskTypeOverrides(app.id))
    : [];

  for (const [taskType, interval] of Object.entries(schedule.tasks)) {
    if (!interval.enabled) continue;
    if (!(await featureEnabled(interval))) continue;
    if (getTaskTypeInvocation(taskType).visibility === 'hidden') continue;

    const execution = schedule.executions[`task:${taskType}`] || { lastRun: null, count: 0 };

    // Ask about exactly what the queue path dispatches. `shouldRunTask` resolves
    // the same cadence and gates, so any due scope makes the task ready, and the
    // soonest future time across all scopes still wakes the daemon.
    const overrideByApp = new Map(activeApps.map((app, i) => [app.id, activeAppOverrides[i]?.[taskType]]));
    const scopes = dispatchScopes(taskType, interval, activeApps, id => overrideByApp.get(id));
    const { ready, nextAt: nextScheduledAt } = await predictRun(scopes, scopeChecker(taskType, readinessOptions), now);
    // No due or wall-clock candidate (a plain on-demand task, or one blocked by
    // a weekday or dependency gate) has no place in an upcoming preview.
    if (!ready && nextScheduledAt === null) continue;
    const taskStatus = ready ? 'ready' : 'scheduled';
    const eligibleAt = ready ? now : nextScheduledAt;

    upcoming.push({
      taskType,
      intervalType: interval.type,
      nextScheduledAt,
      status: taskStatus,
      eligibleAt,
      eligibleIn: eligibleAt - now,
      eligibleInFormatted: formatTimeRemaining(eligibleAt - now),
      lastRun: execution.lastRun,
      lastRunFormatted: execution.lastRun ? formatRelativeTime(new Date(execution.lastRun).getTime()) : 'never',
      runCount: execution.count,
      description: interval.description || getTaskTypeDescription(taskType)
    });
  }

  upcoming.sort((a, b) => {
    if (a.status === 'ready' && b.status !== 'ready') return -1;
    if (b.status === 'ready' && a.status !== 'ready') return 1;
    return a.eligibleAt - b.eligibleAt;
  });

  return upcoming.slice(0, limit);
}

function formatTimeRemaining(ms) {
  if (ms <= 0) return 'now';
  const minutes = Math.floor(ms / 60000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ${hours % 24}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m`;
  return '< 1m';
}

function formatRelativeTime(timestamp) {
  const now = Date.now();
  const diff = now - timestamp;
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ago`;
  if (hours > 0) return `${hours}h ago`;
  if (minutes > 0) return `${minutes}m ago`;
  return 'just now';
}
