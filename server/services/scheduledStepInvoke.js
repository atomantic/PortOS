/**
 * The ONE path a scheduled step takes to run its work. Maintenance runs dispatch
 * through it.
 *
 * A step REFERENCES a built-in agent task the user already owns (`taskRef`), so running it
 * means invoking that task the way anything else does, never re-implementing it (which
 * would walk past canonical task generation and its gates):
 * `taskSchedule.triggerOnDemandTask(type, appId, { origin: SCHEDULED_STEP, burn })`.
 * Acceptance is ASYNCHRONOUS; step provenance rides on the request.
 */

import {
  STEP_UNAVAILABLE,
  enabledAppIdsByTaskType,
  resolveStepAvailability,
} from '../lib/onDemandEligibility.js';
import { isAuditTaskType } from '../lib/auditCatalog.js';
import { ON_DEMAND_ORIGINS } from './taskScheduleConstants.js';

const declined = (reason) => ({ dispatched: false, reason });
/** Who asked, for a log line and the queued task's context. */
const stepCaller = (maintenanceRunId) => (maintenanceRunId ? `Maintenance run ${maintenanceRunId}` : 'Scheduled step');
// `Object.hasOwn` so a reference naming an inherited key like `constructor` resolves to nothing.
const entryOf = (map, key) => (map && Object.hasOwn(map, key) ? map[key] : null);

/**
 * The live task catalog `resolveStepAvailability` resolves a reference
 * against: `{ builtin: { [taskType]: { enabled, featureEnabled, feature,
 * eligible, appIds } }, improvementEnabled }`.
 *
 * Each entry is the `entry` shape `evaluateOnDemandEligibility` reads, so the
 * verdict comes from the ladder that decides dispatch. The instance-FEATURE gate
 * is its own field so the ladder can say which switch is off. `eligible` excludes a type
 * another automation owns (`userInvokable: false`).
 * `appIds` is the ACTIVE apps with the type on, so a removed app resolves as wrong-scope.
 * `improvementEnabled` is the master Improve switch, `null` when unreadable (fails
 * CLOSED).
 *
 * Entries also carry their source record and the catalog the `queued` on-demand set, all
 * from ONE snapshot: `loadSchedule()` is uncached, so per-step reads would pay its full
 * cost per step. Manual maintenance catalogs bypass built-in cadence
 * switches without changing saved settings.
 */
export async function getScheduledStepCatalog({ manual = false } = {}) {
  const [{ loadSchedule }, { getTaskTypeInvocation }, { getActiveApps }, { createFeatureGate }, { isImprovementEnabled, loadState }] =
    await Promise.all([
      import('./taskScheduleStore.js'),
      import('./taskScheduleRegistry.js'),
      import('./apps.js'),
      import('./taskSchedule.js'),
      import('./cos/cosState.js'),
    ]);

  const [schedule, apps, state] = await Promise.all([
    loadSchedule(),
    getActiveApps().catch(() => []),
    loadState().catch(() => null),
  ]);

  // Overrides come off the app records already loaded; `getAppTaskTypeOverrides` would
  // re-enter the app store per app, and its legacy migration only synthesizes
  // `{ enabled: false }` entries that are discarded here.
  const appIdsByTaskType = enabledAppIdsByTaskType(apps);

  // The schedule's own gate, so the verdict agrees with `triggerOnDemandTask`.
  const featureEnabled = createFeatureGate();
  const builtin = {};
  await Promise.all(Object.entries(schedule?.tasks || {}).map(async ([taskType, config]) => {
    builtin[taskType] = {
      enabled: manual || config?.enabled === true,
      featureEnabled: await featureEnabled(config),
      feature: config?.feature || null,
      eligible: getTaskTypeInvocation(taskType).userInvokable !== false,
      appIds: manual ? undefined : appIdsByTaskType.get(taskType) || [],
      config,
    };
  }));

  return {
    builtin,
    improvementEnabled: state ? isImprovementEnabled(state) : null,
    queued: queuedOnDemandKeys(schedule),
  };
}

/** `taskType` + app scope of every on-demand request already waiting to drain. */
const onDemandKey = (taskType, appId) => `${taskType}::${appId ?? ''}`;
const queuedOnDemandKeys = (schedule) =>
  new Set((schedule?.onDemandRequests || []).map((request) => onDemandKey(request.taskType, request.appId)));

/**
 * Resolve a step against the live catalog into everything an invocation needs, or the
 * `unavailable` verdict. `effective` is the step's overrides layered over the task's SAVED
 * settings; nothing is written back.
 */
export async function resolveScheduledStep(step, catalog = null) {
  const resolvedCatalog = catalog || await getScheduledStepCatalog();
  const unavailable = resolveStepAvailability(step, resolvedCatalog);
  if (unavailable) return { unavailable };

  const ref = step.taskRef;
  const interval = entryOf(resolvedCatalog.builtin, ref.taskType)?.config;
  if (!interval) {
    return { unavailable: { code: STEP_UNAVAILABLE.UNKNOWN_TASK, reason: `scheduled task "${ref.taskType}" could not be read` } };
  }
  const effective = effectiveSettings(step, interval);
  const notApplicable = await notApplicableReason(ref, effective.params);
  if (notApplicable) return { unavailable: { code: STEP_UNAVAILABLE.NOT_APPLICABLE, reason: notApplicable } };
  return {
    // Lets callers keep reading one snapshot instead of the uncached schedule store.
    catalog: resolvedCatalog,
    ref,
    interval,
    effective,
  };
}

/** Why an audit step cannot apply to its app, or null — honoring the user's explicit override. */
async function notApplicableReason(ref, params) {
  if (!ref.appId || params?.runInapplicableAudit === true || !isAuditTaskType(ref.taskType)) return null;
  const { inapplicableAuditReason } = await import('./appQualitySchedule.js');
  const reason = await inapplicableAuditReason(ref.appId, ref.taskType);
  return reason ? `"${ref.taskType}" does not apply to this app: ${reason}` : null;
}

/**
 * Layer a step's overrides over saved settings. `??` is correct because an unset override
 * is already `null`; `params` MERGE key-by-key.
 */
export function effectiveSettings(step, saved) {
  const overrides = step?.overrides || {};
  return {
    providerId: overrides.providerId ?? saved?.providerId ?? null,
    model: overrides.model ?? saved?.model ?? null,
    effort: overrides.effort ?? saved?.effort ?? null,
    ...((overrides.executionOptions ?? saved?.executionOptions) !== undefined ? { executionOptions: overrides.executionOptions ?? saved.executionOptions } : {}),
    params: { ...(saved?.taskMetadata || {}), ...(overrides.params || {}) },
  };
}

/** The provider the step's agent will spend, or `{ error }`. */
async function resolveStepProvider(effective, family) {
  const { resolveFamilyProvider } = await import('./scheduledHandlers/providerPick.js');
  return resolveFamilyProvider({ job: { providerId: effective.providerId }, family });
}

/**
 * Whether this built-in task already has an on-demand request waiting; otherwise two
 * evaluations stack requests and only `addTask` dedup catches it.
 */
async function queuedOnDemandReason(queued, taskType, appId) {
  const pending = queued instanceof Set
    ? queued.has(onDemandKey(taskType, appId))
    // No snapshot: ask the schedule directly rather than reporting "nothing queued".
    : (await import('./taskSchedule.js')
      .then(({ getOnDemandRequests }) => getOnDemandRequests())
      .catch(() => []))
      .some((request) => onDemandKey(request.taskType, request.appId) === onDemandKey(taskType, appId));
  return pending ? `an on-demand run of "${taskType}" is already queued` : null;
}

/**
 * Invoke one step through the schedule's on-demand lane, so every gate is enforced by
 * `triggerOnDemandTask` via `evaluateOnDemandEligibility`, the same ladder
 * `resolveScheduledStep` ran. Returns `{ dispatched, summary?, reason?, code?, detail?,
 * awaiting? }`.
 *
 * A decline is reported, never thrown. `awaiting` marks a dispatch not yet accepted.
 */
export async function invokeScheduledStep({ step, family, catalog = null, maintenanceRunId = null } = {}) {
  const resolved = await resolveScheduledStep(step, catalog);
  // The code lets a caller tell "does not apply" (skipped) from a refusal to hold on.
  if (resolved.unavailable) return { ...declined(resolved.unavailable.reason), code: resolved.unavailable.code };

  // `triggerOnDemandTask` appends unconditionally, so two evaluations would double-queue.
  const queued = await queuedOnDemandReason(resolved.catalog?.queued, resolved.ref.taskType, resolved.ref.appId);
  if (queued) return declined(queued);

  const picked = await resolveStepProvider(resolved.effective, family);
  if (picked.error) return declined(picked.error);

  const { triggerOnDemandTask } = await import('./taskSchedule.js');
  const request = await triggerOnDemandTask(resolved.ref.taskType, resolved.ref.appId, {
    origin: ON_DEMAND_ORIGINS.SCHEDULED_STEP,
    burn: {
      // Omitted, not null, when no subscription is spent (`maintenanceRunId` attributes).
      ...(family.id ? { family: family.id } : {}),
      stepId: step.id,
      // Attributes the task to its run; `maintenanceRun.js` walks its ladder by it.
      ...(maintenanceRunId ? { maintenanceRunId } : {}),
      overrides: {
        // The RESOLVED provider, not the step's pin, so an unpinned step lands on this family.
        providerId: picked.provider.id,
        model: resolved.effective.model,
        effort: resolved.effective.effort,
        ...(resolved.effective.executionOptions !== undefined ? { executionOptions: resolved.effective.executionOptions } : {}),
        // Run params, handed to the generator as `runOverrides` before the mode banner and
        // prompt are built. The generator merges saved global/app metadata itself; resending
        // defaults here would overwrite app-specific claim filters.
        params: step.overrides?.params || {},
      },
    },
  });
  if (request?.error) return declined(request.error);

  console.log(`🧹 ${stepCaller(maintenanceRunId)} requested scheduled task ${resolved.ref.taskType} (${request.id})`);
  return {
    dispatched: true,
    awaiting: { requestId: request.id },
    summary: `Requested "${resolved.ref.taskType}"${resolved.ref.appId ? ` for ${resolved.ref.appId}` : ''}`,
    detail: {
      requestId: request.id,
      taskType: resolved.ref.taskType,
      appId: resolved.ref.appId,
      providerId: picked.provider.id,
      model: resolved.effective.model,
      effort: resolved.effective.effort,
      ...(resolved.effective.executionOptions !== undefined ? { executionOptions: resolved.effective.executionOptions } : {}),
    },
  };
}
