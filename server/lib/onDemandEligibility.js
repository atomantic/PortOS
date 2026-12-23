/**
 * May this scheduled task be invoked on demand right now, and if not, why?
 *
 * `evaluateOnDemandEligibility` is the one gate ladder for a built-in task. `taskSchedule.triggerOnDemandTask` refuses through it, and `resolveStepAvailability` reads it for a
 * scheduled step (a maintenance run's or a quota burn's), so both give the same reasons (#6405).
 *
 * Pure: the task catalog is an argument. No storage, provider I/O, or imports out of `lib/`.
 */

import { isPlainObject } from './objects.js';
import { QUOTA_BURN_TASK_REF_KIND } from './quota/quotaBurnTaskRefKind.js';
import { requiresInstallWideTarget, requiresManagedAppTarget } from './taskTargetScope.js';

/**
 * Why a step is retained but not dispatchable: a code the client can react to plus a human-readable `reason`. A step is never DELETED for being unavailable
 * (its label, order, overrides and run-once state are the user's, and a returning task should find its step intact).
 */
export const STEP_UNAVAILABLE = Object.freeze({
  /** A legacy `jobType` payload that migration has not converted to a reference yet. */
  LEGACY_UNMIGRATED: 'legacy-unmigrated',
  /** A `builtin` reference naming a task type this install does not ship. */
  UNKNOWN_TASK: 'unknown-task',
  /** A `custom` reference whose job id no longer exists. */
  DANGLING_JOB: 'dangling-job',
  /** The referenced task/job exists but is switched off. */
  DISABLED: 'disabled',
  /** A type that requires a managed app, with none named. */
  MISSING_APP: 'missing-app',
  /** An app named that the type cannot target (install-wide type, or an app that is gone). */
  WRONG_SCOPE: 'wrong-scope',
  /** The task exists and is enabled, but is not something that may be invoked on demand. */
  INCOMPATIBLE: 'incompatible',
  /** The master CoS Improve switch is off or unreadable (fails closed). Its own code, not `DISABLED`: the fix is in CoS → Config and every step reports it at once. */
  IMPROVEMENT_DISABLED: 'improvement-disabled',
  /** A quality audit the target repo cannot have findings for (see `resolveAuditApplicability`); exempt with the step's `runInapplicableAudit` override. */
  NOT_APPLICABLE: 'not-applicable',
});

const unavailable = (code, reason) => ({ code, reason });

/**
 * The master Improve rung, shared by every step kind and the schedule's on-demand lane. `undefined` = caller did not check (unjudged), `null` = checked and could not tell
 * (fails CLOSED), boolean = the answer.
 */
function improvementVerdict(improvementEnabled) {
  if (improvementEnabled === undefined || improvementEnabled === true) return null;
  return unavailable(
    STEP_UNAVAILABLE.IMPROVEMENT_DISABLED,
    improvementEnabled === null
      ? 'CoS state could not be read, so Improvement cannot be confirmed'
      : 'Improvement is disabled — enable it in CoS → Config to run on-demand tasks',
  );
}

/**
 * The ONE gate ladder deciding whether a built-in scheduled task may be invoked on demand, read by `taskSchedule.triggerOnDemandTask` and the scheduled-step catalog,
 * so a gate added here reaches both. Pure; the catalog is an ARGUMENT supplied as `entry`:
 *
 *   entry === undefined  no catalog: every per-type rung goes unjudged (a read before the schedule store is up must not mass-orphan a plan).
 *   entry === null       the catalog was read and this type is not on it.
 *   entry === object     `{ enabled, featureEnabled, feature, eligible, appIds }`, each `undefined` when unknown.
 *     `eligible`  false for a type another automation owns (`invocation.userInvokable === false`).
 *     `appIds`    managed apps with this type switched ON; supplied only by a caller that ENFORCES per-app enablement (see `enabledAppIdsByTaskType`);
 *                 omitted, the rung is skipped (a human "Run Now" keeps its override of the cadence switch).
 *
 * Target SCOPE is judged with or without an entry: it is a property of the reference itself.
 */
export function evaluateOnDemandEligibility({ taskType, appId = null, entry, improvementEnabled } = {}) {
  if (entry === null) return unavailable(STEP_UNAVAILABLE.UNKNOWN_TASK, `Unknown task type '${taskType}'`);
  if (isPlainObject(entry)) {
    if (entry.enabled === false) {
      return unavailable(STEP_UNAVAILABLE.DISABLED, `Task type '${taskType}' is disabled`);
    }
    if (entry.featureEnabled === false) {
      return unavailable(STEP_UNAVAILABLE.DISABLED, `Task type '${taskType}' requires the '${entry.feature}' feature`);
    }
    if (entry.eligible === false) {
      return unavailable(STEP_UNAVAILABLE.INCOMPATIBLE, `Task type '${taskType}' is managed by another automation and cannot be invoked on demand`);
    }
  }

  if (requiresManagedAppTarget(taskType) && !appId) {
    return unavailable(STEP_UNAVAILABLE.MISSING_APP, `Task type '${taskType}' requires a managed app target`);
  }
  if (requiresInstallWideTarget(taskType) && appId) {
    return unavailable(STEP_UNAVAILABLE.WRONG_SCOPE, `Task type '${taskType}' requires an install-wide target (no app)`);
  }
  if (appId && Array.isArray(entry?.appIds) && !entry.appIds.includes(appId)) {
    return unavailable(STEP_UNAVAILABLE.WRONG_SCOPE, `Task type '${taskType}' is not enabled for app '${appId}'`);
  }

  // The local maintainer role supplies its own standing grant and cadence.
  return taskType === 'development-watchdog' ? null : improvementVerdict(improvementEnabled);
}

/**
 * `Map<taskType, appId[]>` of apps with each built-in type switched ON, from already-loaded app records. No override means disabled (`apps.isTaskTypeEnabledForApp`),
 * matching the scheduled fire, so the step catalog and the on-demand lane agree.
 */
export function enabledAppIdsByTaskType(apps) {
  const byTaskType = new Map();
  for (const app of apps || []) {
    for (const [taskType, override] of Object.entries(app?.taskTypeOverrides || {})) {
      if (override?.enabled !== true) continue;
      if (!byTaskType.has(taskType)) byTaskType.set(taskType, []);
      byTaskType.get(taskType).push(app.id);
    }
  }
  return byTaskType;
}

/**
 * Resolve one normalized step against the live task catalog; returns `{ code, reason }` or `null` when good to run. The catalog is an ARGUMENT (it needs services; this stays in `lib/`):
 *
 *   builtin: { [taskType]: { enabled, featureEnabled, feature, eligible, appIds } }  (the `entry` shape `evaluateOnDemandEligibility` reads)
 *   custom:  { [jobId]: { name, enabled, eligible, appId } }
 *   improvementEnabled: master CoS Improve switch (`null` = unreadable).
 *
 * With no `builtin`/`custom` map, existence/enabled/eligibility/Improve go unjudged and the step keeps the normalizer's verdict (no mass-orphaning before the store is up).
 * Target SCOPE is judged either way (decidable from the payload alone).
 */
export function resolveStepAvailability(step, catalog = {}) {
  // A legacy step's verdict comes from the payload, not the catalog (its future reference doesn't exist yet).
  if (step?.unavailable?.code === STEP_UNAVAILABLE.LEGACY_UNMIGRATED) return step.unavailable;
  const ref = step?.taskRef;
  if (!ref) return step?.unavailable || null;

  // The reference's OWN problems outrank the master switch, so re-enabling Improve doesn't reveal a dangling job the page could have named.
  const specific = ref.kind === QUOTA_BURN_TASK_REF_KIND.CUSTOM
    ? customJobAvailability(ref, catalog)
    : evaluateOnDemandEligibility({
      taskType: ref.taskType,
      appId: ref.appId,
      entry: builtinEntry(ref.taskType, catalog),
    });
  return specific || improvementVerdict(catalog.improvementEnabled);
}

/** `undefined` when the caller passed no built-in map, `null` when it has no such type. */
function builtinEntry(taskType, catalog) {
  const types = isPlainObject(catalog.builtin) ? catalog.builtin : null;
  if (!types) return undefined;
  return Object.hasOwn(types, taskType) ? types[taskType] : null;
}

function customJobAvailability(ref, catalog) {
  const jobs = isPlainObject(catalog.custom) ? catalog.custom : null;
  if (!jobs) return null;
  const job = Object.hasOwn(jobs, ref.jobId) ? jobs[ref.jobId] : null;
  if (!job) return unavailable(STEP_UNAVAILABLE.DANGLING_JOB, `custom scheduled job "${ref.jobId}" no longer exists`);
  const name = job.name || ref.jobId;
  if (job.eligible === false) return unavailable(STEP_UNAVAILABLE.INCOMPATIBLE, `custom scheduled job "${name}" cannot be invoked by a quota burn`);
  if (job.enabled === false) return unavailable(STEP_UNAVAILABLE.DISABLED, `custom scheduled job "${name}" is disabled`);
  return null;
}
