/** Task scheduling constants shared by registry and runtime modules. */

import { SCHEDULED_STEP_ORIGIN } from '../lib/scheduledStepOrigin.js';
import { INTERVAL_TYPES, decodeIntervalType, isCronExpression } from '../lib/cos/scheduleCadence.js';
import { quietStartMinutes } from '../lib/cos/quietStart.js';
import { isQueuedWithoutApp } from '../lib/taskTargetScope.js';

export {
  INTERVAL_TYPES, LEGACY_INTERVAL_TYPES, DEFAULT_DAILY_CRON, DEFAULT_WEEKLY_CRON, WEEK,
  isCronExpression, cronFromIntervalMs, isKnownIntervalType, decodeIntervalType,
} from '../lib/cos/scheduleCadence.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const DEFAULT_PERPETUAL_RECHECK_MS = DAY_MS;
export const FAILURE_BACKOFF_BASE_MS = HOUR_MS;
export const FAILURE_BACKOFF_CAP_MS = DAY_MS;
export const FAILURE_PARK_THRESHOLD = 5;
/**
 * Who asked for an on-demand run.
 *
 *   USER       — a human pressed Run. The only origin that clears the drain's
 *                brakes (park, convergence signature, dispatch counter) and the
 *                only one written to the operator-action ledger.
 *   REFILL     — the perpetual drain re-issuing ITSELF through the same lane.
 *   SCHEDULED_STEP — a maintenance-run step invoking a task the user
 *                already owns (`scheduledStepInvoke.js`). It clears no
 *                brakes; it carries a `burn` provenance block
 *                (`lib/scheduledStepOrigin.js`) naming the step, and it is
 *                subject to the SAME invocation-eligibility gate a human Run
 *                faces. Stored as `'quota-burn'`, its historical name.
 *
 *   AGENTS_DONE — the quiet time of a "When agents are done" task passed
 *                (`cos/cosQuietStart.js`). It clears no brakes.
 *
 * A request written before `origin` existed carries none, which reads as USER.
 */
export const ON_DEMAND_ORIGINS = { USER: 'user', REFILL: 'refill', SCHEDULED_STEP: SCHEDULED_STEP_ORIGIN, GITHUB_NOTIFICATION: 'github-notification', AGENTS_DONE: 'agents-done' };
export const isRefillRequest = (request) => request?.origin === ON_DEMAND_ORIGINS.REFILL;
/**
 * Whether a human asked for this run. Absent origin reads as USER (see above),
 * so this is NOT `!isRefillRequest` — every automated origin added later fails
 * CLOSED into "not a human" instead of silently inheriting a human's brakes.
 */
export const isUserOriginRequest = (request) =>
  (request?.origin ?? ON_DEMAND_ORIGINS.USER) === ON_DEMAND_ORIGINS.USER;
const RECONCILE_DRAIN_TASK_TYPES = new Set(['branch-reconcile', 'issue-reconcile']);
export const isReconcileDrainTaskType = (taskType) => RECONCILE_DRAIN_TASK_TYPES.has(taskType);

/**
 * Normalize a persisted task config IN PLACE onto the two-variant model.
 * Returns true when something changed, so callers (loadSchedule, the migration)
 * can decide whether the normalized shape needs persisting.
 *
 * A `perpetual: true` already on the record is preserved — the flag is
 * orthogonal, so it survives whatever the type decodes to.
 */
export function normalizeIntervalConfig(config) {
  if (!config || typeof config !== 'object') return false;
  const decoded = decodeIntervalType(config.type, { intervalMs: config.intervalMs });
  const perpetual = config.perpetual === true || decoded.perpetual;
  // Keep an already-valid cron expression; only supply one when the decode had
  // to invent the cadence (a retired named type) or the stored one is unusable.
  const cronExpression = decoded.type === INTERVAL_TYPES.CRON
    ? (isCronExpression(config.cronExpression) ? config.cronExpression.trim() : decoded.cronExpression)
    : null;

  let changed = false;
  if (config.type !== decoded.type) { config.type = decoded.type; changed = true; }
  if (config.perpetual !== perpetual) { config.perpetual = perpetual; changed = true; }
  if ((config.cronExpression ?? null) !== (cronExpression ?? null)) {
    config.cronExpression = cronExpression;
    changed = true;
  }
  return changed;
}

/**
 * Resolve the cadence ONE app actually runs a task on.
 *
 * An app's `taskTypeOverrides[taskType].interval` outranks the task's global
 * cadence — including the case that reads as a contradiction: a task left
 * `on-demand` globally while one app pins a cron expression. That app IS
 * clock-scheduled, and anything reading only the global row (the Schedule
 * card, the Schedule Timeline) would otherwise call it "manual trigger only".
 *
 * `inherited: true` means the app stated no cadence of its own and simply runs
 * the global one, so callers surfacing "schedules you cannot see from the
 * global row" skip it. Enablement is NOT checked here — a disabled app is the
 * caller's own rung (`shouldRunTask` answers 'disabled-for-app').
 */
export function resolveAppOverrideCadence(override, interval = {}) {
  const decoded = override?.interval
    ? decodeIntervalType(override.interval, { intervalMs: override.intervalMs ?? null })
    : null;
  return decoded
    ? { type: decoded.type, cronExpression: decoded.cronExpression, inherited: false }
    : { type: interval.type, cronExpression: interval.cronExpression || null, inherited: true };
}

/** Whether an app that takes the task follows its "When agents are done" choice instead of a cadence of its own. */
export const startsWhenAgentsDone = (override, interval) =>
  quietStartMinutes(interval) !== null && resolveAppOverrideCadence(override, interval).inherited;

/** The scopes a "When agents are done" task starts for: `null` for the install, else app ids. Empty when it starts some other way. */
export function quietStartScopes(taskType, interval, activeApps) {
  if (!interval?.enabled || quietStartMinutes(interval) === null) return [];
  const appIds = activeApps.filter(app => {
    const override = app.taskTypeOverrides?.[taskType];
    return override?.enabled === true && startsWhenAgentsDone(override, interval);
  }).map(app => app.id);
  return isQueuedWithoutApp(taskType) ? [null, ...appIds] : appIds;
}
