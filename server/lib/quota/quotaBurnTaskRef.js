/**
 * Quota-burn step → scheduled-task REFERENCE, plus its per-invocation overrides. A step stores a reference instead of a copied prompt, so preset identity no longer depends on prompt text.
 *
 * Two reference kinds, discriminated on `kind`:
 *   - `builtin`: a PortOS scheduled task TYPE (`ux`, `security`, …) plus the managed app it targets when the type requires one (scope rules from `taskTargetScope.js`).
 *   - `custom`: an app custom scheduled job by id. The job owns its app scope, so the reference stores no `appId` (a second copy could disagree).
 * Anything the burn wants to do differently from the task's saved settings lives in `overrides` (provider/model/effort/params); unset inherits, and nothing writes back to the schedule.
 *
 * Pure: shape and normalization; no storage, provider I/O, or imports out of `lib/`. Whether a step can run is decided in `lib/onDemandEligibility.js`.
 */

import { QUOTA_BURN_TASK_REF_KIND } from './quotaBurnTaskRefKind.js';
import { isPlainObject, POLLUTING_KEYS } from '../objects.js';
import { resolveStepAvailability } from '../onDemandEligibility.js';
import { auditDomainFor, currentTaskTypeName } from '../scheduledTaskTypes.js';
import { trimTo } from '../textUtils.js';

export { QUOTA_BURN_TASK_REF_KIND };

const MAX_REF_FIELD = 64;

const nullable = (value, max) => trimTo(value, max) || null;

/**
 * Normalize a stored/submitted task reference, or `null` when there is no usable one (the caller decides if that is a legacy step). Never GUESSES a kind:
 * inferring one from `taskType` would silently downgrade a reference.
 */
export function normalizeQuotaBurnTaskRef(raw) {
  if (!isPlainObject(raw)) return null;
  if (raw.kind === QUOTA_BURN_TASK_REF_KIND.BUILTIN) {
    // A step saved before a task rename (TASK_TYPE_RENAMES) resolves to the current name, or it reads as an unknown task and never runs.
    const taskType = auditDomainFor(currentTaskTypeName(trimTo(raw.taskType, MAX_REF_FIELD)));
    if (!taskType) return null;
    return { kind: QUOTA_BURN_TASK_REF_KIND.BUILTIN, taskType, appId: nullable(raw.appId, MAX_REF_FIELD) };
  }
  if (raw.kind === QUOTA_BURN_TASK_REF_KIND.CUSTOM) {
    const jobId = trimTo(raw.jobId, MAX_REF_FIELD);
    if (!jobId) return null;
    return { kind: QUOTA_BURN_TASK_REF_KIND.CUSTOM, jobId };
  }
  return null;
}

/**
 * A step's per-invocation overrides bag, normalized to JSON-ish scalars. `params` stays free-form (each task type owns what it reads) but its DEPTH is enforced.
 * The two length caps are REQUIRED and injected: this module must stay free of `quotaBurnConfig.js` (which imports it), and defaults here would be a second bounds table.
 */
export function normalizeQuotaBurnOverrides(raw, { maxParamLength, maxFieldLength }) {
  const value = isPlainObject(raw) ? raw : {};
  return {
    providerId: nullable(value.providerId, maxFieldLength),
    model: nullable(value.model, maxFieldLength),
    effort: nullable(value.effort, maxFieldLength),
    ...(value.executionOptions !== undefined ? { executionOptions: value.executionOptions } : {}),
    params: normalizeQuotaBurnParams(value.params, maxParamLength),
  };
}

/** The scalar-only `params` map shared by the overrides bag and the legacy job bag; `maxParamLength` comes from `QUOTA_BURN_BOUNDS`. */
export function normalizeQuotaBurnParams(raw, maxParamLength) {
  if (!isPlainObject(raw)) return {};
  const clean = {};
  for (const [key, value] of Object.entries(raw)) {
    if (POLLUTING_KEYS.has(key)) continue;
    if (typeof value === 'string') clean[key] = value.slice(0, maxParamLength);
    else if (typeof value === 'number' && Number.isFinite(value)) clean[key] = value;
    else if (typeof value === 'boolean' || value === null) clean[key] = value;
  }
  return clean;
}

/** `resolveStepAvailability` across a whole normalized config, returning a new config; non-mutating so the derived verdict (true only RIGHT NOW) never reaches disk. */
export function applyQuotaBurnAvailability(config, catalog = {}) {
  const families = Object.fromEntries(Object.entries(config?.families || {}).map(([id, family]) => [
    id,
    { ...family, jobs: (family?.jobs || []).map((job) => ({ ...job, unavailable: resolveStepAvailability(job, catalog) })) },
  ]));
  return { ...config, families };
}

/**
 * Whether a step may be dispatched through the reference path. Three independent gates: user switched it off, catalog says it cannot run, or it has no reference
 * (an un-migrated legacy step: #6381 retired the quota-only executor, so it stays visible and refused).
 */
export function quotaBurnStepIsDispatchable(step) {
  return step?.enabled !== false && !step?.unavailable && Boolean(step?.taskRef);
}
