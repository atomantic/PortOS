/**
 * Where a scheduled step came from: the PROVENANCE carried on an on-demand scheduled-task request, and the metadata an on-demand engine stamps from it.
 *
 * A maintenance-run step asks the schedule to run a task the user owns (`scheduledStepInvoke.js` → `taskSchedule.triggerOnDemandTask` with `origin: 'quota-burn'`). Acceptance is ASYNCHRONOUS
 * (`cosDequeue.js#spawnDequeuePriority0OnDemand` generates the task later), so the "which step was this?" facts ride ON the request.
 *
 * Pure and import-light (`objects.js` only): `taskScheduleConstants.js` declares the origin strings and is reached by much of the server suite, so this must not pull a larger
 * graph in (server/AGENTS.md "Import scoping"); hence `onDemandOrigin` is copied as an opaque string, not validated against the enum.
 *
 * `isCooldownExemptTask` and the maintenance run's completion continuation read the keys off the task and the finished agent. `STEP_PROVENANCE_FIELDS` is the one place they are named.
 * The stored names (`origin: 'quota-burn'`, `burn`, `quotaBurn*`, `taskQuotaBurn*`) are a data contract with existing tasks, agent records and older peers, named after the removed Quota Burn feature: do not rename them.
 */

import { isPlainObject, POLLUTING_KEYS } from './objects.js';
import { trimTo } from './textUtils.js';

/** The `origin` a scheduled step's on-demand request carries; declared here so the stamp can gate on it without importing upward (`taskScheduleConstants.js` re-exports it as `ON_DEMAND_ORIGINS.SCHEDULED_STEP`). */
export const SCHEDULED_STEP_ORIGIN = 'quota-burn';

/** Explicit runs bypass cadence switches; an automated step and a refill do not. */
export function isManualOnDemandRequest(request) {
  return (request.origin ?? 'user') === 'user'
    || (request.origin === 'refill' && request.taskType === 'branch-reconcile' && request.manualReconcile === true)
    || (request.origin === SCHEDULED_STEP_ORIGIN && Boolean(normalizeStepProvenance(request.burn)?.maintenanceRunId));
}

const MAX_FIELD = 64;

/**
 * THE provenance block: the facts that say which step a task runs. Every hop that persists or projects them derives from this table, so a new fact is one row
 * (`quotaBurnStepId` once reached disk but not the agent, #6406). Hops: `onDemandRequestMetadata` (on-demand engines), `cosTaskStore.js#addTask`,
 * `agentLifecycle.js` (the agent projection `maintenanceRun.js` reads).
 *
 * The PERSISTED and cross-peer shape stays FLAT (`quotaBurnFamily`, …), not nested: CoS tasks federate as markdown between independently upgrading peers (`cosTaskMerge.js`),
 * and a nested-only write would read as an ordinary task on an older peer. `stepProvenance` still ACCEPTS a nested block.
 * Readers coerce because rows stored before #16407 and peers on older versions hold every scalar as a string.
 */
const asId = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const asEpochMs = (value) => {
  const numeric = typeof value === 'number' ? value : (asId(value) === undefined ? NaN : Number(value));
  return Number.isFinite(numeric) ? numeric : undefined;
};

export const STEP_PROVENANCE_FIELDS = Object.freeze([
  // The provider family this run spends. ABSENT (never a placeholder) on a manual run pinned to a provider outside every
  // subscription family; `maintenanceRunId` is that run's attribution (see `normalizeStepProvenance`).
  { field: 'family', taskKey: 'quotaBurnFamily', agentKey: 'taskQuotaBurnFamily', read: asId },
  // Reset of the family's short rolling window. Only older records and peers carry a value.
  { field: 'limitingResetAt', taskKey: 'quotaBurnLimitingResetAt', agentKey: 'taskQuotaBurnLimitingResetAt', read: asEpochMs },
  // Which STEP asked.
  { field: 'stepId', taskKey: 'quotaBurnStepId', agentKey: 'taskQuotaBurnStepId', read: asId },
  // The on-demand REQUEST this task was generated for; absent (never null or synthesized) on tasks queued without one, where a fake id would corrupt joins.
  { field: 'requestId', taskKey: 'quotaBurnRequestId', agentKey: 'taskQuotaBurnRequestId', read: asId },
  // The MANUAL maintenance run that asked (`services/maintenanceRun.js`); absent on an old automatic burn. The ONLY attribution
  // a family-less manual run has, so `hasStepProvenance` accepts either key.
  { field: 'maintenanceRunId', taskKey: 'quotaBurnMaintenanceRunId', agentKey: 'taskQuotaBurnMaintenanceRunId', read: asId },
].map(Object.freeze));

/** Read the provenance block off task metadata, an `addTask` payload or a producer's `quotaBurn` block; a field not carried (or unreadable) is ABSENT from the result. */
export function stepProvenance(source) {
  const block = {};
  if (!isPlainObject(source)) return block;
  const nested = isPlainObject(source.quotaBurn) ? source.quotaBurn : null;
  for (const { field, taskKey, read } of STEP_PROVENANCE_FIELDS) {
    const value = read(nested?.[field] ?? source[taskKey]);
    if (value !== undefined) block[field] = value;
  }
  return block;
}

/** The flat metadata keys a block persists as. Absent fields stay absent. */
export function stepTaskMetadata(block) {
  const metadata = {};
  if (!isPlainObject(block)) return metadata;
  for (const { field, taskKey, read } of STEP_PROVENANCE_FIELDS) {
    const value = read(block[field]);
    if (value !== undefined) metadata[taskKey] = value;
  }
  return metadata;
}

/**
 * The provenance projection `agentLifecycle` stamps onto the agent record. agent.metadata is a hand-picked projection of task.metadata, so EVERY persisted field is listed
 * by construction. `null` (not absent) for a field the task never carried.
 */
export function stepAgentMetadata(taskMetadata) {
  const block = stepProvenance(taskMetadata);
  return Object.fromEntries(
    STEP_PROVENANCE_FIELDS.map(({ field, agentKey }) => [agentKey, block[field] ?? null]),
  );
}

/**
 * Whether a task carries attributable step provenance. EITHER key suffices: a family names the subscription spent, a `maintenanceRunId` names the manual ladder. A manual run on a
 * provider outside every subscription family carries only the latter and must still be cooldown-exempt.
 */
export const hasStepProvenance = (taskMetadata) => {
  const block = stepProvenance(taskMetadata);
  return Boolean(block.family || block.maintenanceRunId);
};

const nullable = (value, max = MAX_FIELD) => trimTo(value, max) || null;

const scalarParams = (raw) => {
  if (!isPlainObject(raw)) return {};
  const clean = {};
  for (const [key, value] of Object.entries(raw)) {
    if (POLLUTING_KEYS.has(key)) continue;
    if (typeof value === 'string' || typeof value === 'boolean' || value === null) clean[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) clean[key] = value;
  }
  return clean;
};

/**
 * Normalize the `burn` block of an on-demand request. Returns `null` unless it names the step AND an attribution: an unattributable step would make `isCooldownExemptTask`
 * treat an ordinary task as exempt.
 *
 * Attribution is the provider family OR the manual maintenance run. A run pinned outside every subscription family omits `family` (`null` means "spends no subscription").
 *
 * `overrides` carries provider, model and reasoning effort (absorbed AFTER generation off `task.metadata`) plus the step's run `params`. Params must reach the PROMPT, so the on-demand drain hands
 * them to `prepareManagedAppImprovementTask` as `runOverrides`, layered over the saved `taskMetadata` before the mode banner is chosen (an issues-only run pins
 * `fileIssues: true` even against a default-false audit type). Shallow scalars only; the generator validates them via `sanitizeTaskMetadata`.
 */
export function normalizeStepProvenance(raw) {
  if (!isPlainObject(raw)) return null;
  const family = trimTo(raw.family, MAX_FIELD);
  const stepId = trimTo(raw.stepId, MAX_FIELD);
  const maintenanceRunId = nullable(raw.maintenanceRunId);
  if (!stepId || (!family && !maintenanceRunId)) return null;
  const limitingResetAt = Number(raw.limitingResetAt);
  const overrides = isPlainObject(raw.overrides) ? raw.overrides : {};
  return {
    ...(family ? { family } : {}),
    stepId,
    limitingResetAt: Number.isFinite(limitingResetAt) ? limitingResetAt : null,
    ...(maintenanceRunId ? { maintenanceRunId } : {}),
    overrides: {
      providerId: nullable(overrides.providerId),
      model: nullable(overrides.model),
      effort: nullable(overrides.effort),
      params: scalarParams(overrides.params),
    },
  };
}

/**
 * The metadata the on-demand drain (`onDemandDrain.js`, run by `cosDequeue.js#spawnDequeuePriority0OnDemand`) merges onto the task it generated.
 * `onDemand` says the task came from the request queue; `onDemandOrigin` says WHO asked (read by `perpetualRefillPlan`); separate keys keep a step distinguishable from a Run Now.
 * A `null` origin is "not recorded" and every reader treats it as a human Run.
 *
 * Step keys are gated on the ORIGIN, not merely a parseable `burn` block: `triggerOnDemandTask` refuses to persist one on another origin, so only a hand-edited schedule could disagree,
 * and stamping there would make a human Run cooldown-exempt.
 */
export function onDemandRequestMetadata(request) {
  const burn = request?.origin === SCHEDULED_STEP_ORIGIN
    ? normalizeStepProvenance(request.burn)
    : null;
  const requestId = trimTo(request?.id, 128);
  return {
    onDemand: true,
    onDemandOrigin: nullable(request?.origin),
    ...(burn ? {
      // One spread of the shared block so this path carries the same keys as the non-raw `addTask` mapping; an unreadable reset or unnamed request drops out rather than being written null.
      ...stepTaskMetadata({ ...burn, requestId }),
      ...(burn.overrides.providerId ? { provider: burn.overrides.providerId } : {}),
      ...(burn.overrides.model ? { model: burn.overrides.model } : {}),
      ...(burn.overrides.effort ? { effort: burn.overrides.effort } : {}),
    } : {}),
  };
}
