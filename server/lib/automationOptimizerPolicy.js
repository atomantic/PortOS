/**
 * Automation optimizer policy (pure): settings normalization, app scope, run-window checks and
 * per-change validation for plans the optimizer agent submits.
 *
 * (`normalizeOptimizerSettings`, `DEFAULT_OPTIMIZER_SETTINGS`,
 * `resolveAppScope`, `cronFitsRunWindow`, `validatePlanChange`.)
 *
 * The owner's settings bind the AGENT, never the owner: a plan change outside the run window or
 * scope is refused with a reason, while the owner's own edits on the Schedule page stay unguarded.
 */

import { cronWeekdayHours } from './cronFields.js';
import { findCronExpressionError, isCronShaped } from './cronValidation.js';

export const OPTIMIZER_APPLY_MODES = Object.freeze(['auto', 'review']);
export const OPTIMIZER_MIN_GAP_BOUNDS = Object.freeze({ min: 0, max: 240 });

export const DEFAULT_OPTIMIZER_SETTINGS = Object.freeze({
  // Only an explicit owner opt-in lets the optimizer tune PortOS itself.
  portosMaintainer: false,
  excludedAppIds: Object.freeze([]),
  // Allowed launch hours in the owner's timezone; end is exclusive and may wrap past midnight.
  // null = any hour.
  runWindow: null,
  weekdaysOnly: false,
  avoidOverlap: true,
  minGapMinutes: 15,
  applyMode: 'auto',
});

const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

function normalizeRunWindow(value) {
  if (!value || typeof value !== 'object') return null;
  const startHour = clampInt(value.startHour, 0, 23, null);
  const endHour = clampInt(value.endHour, 1, 24, null);
  if (startHour === null || endHour === null || startHour === endHour % 24) return null;
  return { startHour, endHour };
}

/** Normalize a stored or partially-patched settings object onto the full shape. */
export function normalizeOptimizerSettings(value = {}) {
  const input = value && typeof value === 'object' ? value : {};
  return {
    portosMaintainer: input.portosMaintainer === true,
    excludedAppIds: Array.isArray(input.excludedAppIds)
      ? [...new Set(input.excludedAppIds.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))]
      : [],
    runWindow: normalizeRunWindow(input.runWindow),
    weekdaysOnly: input.weekdaysOnly === true,
    avoidOverlap: input.avoidOverlap !== false,
    minGapMinutes: clampInt(input.minGapMinutes, OPTIMIZER_MIN_GAP_BOUNDS.min, OPTIMIZER_MIN_GAP_BOUNDS.max, DEFAULT_OPTIMIZER_SETTINGS.minGapMinutes),
    applyMode: OPTIMIZER_APPLY_MODES.includes(input.applyMode) ? input.applyMode : DEFAULT_OPTIMIZER_SETTINGS.applyMode,
  };
}

/**
 * Which apps the optimizer examines, each with the reason it is in or out. The PortOS app is in
 * only when this install is a maintainer; every other app is in unless the owner excluded it.
 */
export function resolveAppScope(apps = [], settings, { portosAppId, maintainer }) {
  const excluded = new Set(settings.excludedAppIds);
  return apps.map(app => {
    const isPortos = app.id === portosAppId;
    let reason = 'included';
    if (isPortos && !maintainer) reason = 'not-maintainer';
    else if (excluded.has(app.id)) reason = 'excluded';
    return { id: app.id, name: app.name || app.id, isPortos, included: reason === 'included', reason };
  });
}

const windowHours = ({ startHour, endHour }) => {
  const hours = new Set();
  for (let h = startHour; h !== endHour % 24 || hours.size === 0; h = (h + 1) % 24) {
    hours.add(h);
    if (hours.size === 24) break;
  }
  return hours;
};

/**
 * Whether every launch a cron expression can make lands inside the owner's run window and
 * weekday preference. Returns `{ ok, reason }` with a reason the agent can act on.
 */
export function cronFitsRunWindow(cronExpression, settings) {
  const cells = cronWeekdayHours(cronExpression);
  if (!cells) return { ok: false, reason: 'not a 5-field cron expression' };
  if (settings.weekdaysOnly && cells.days.some(day => day === 0 || day === 6)) {
    return { ok: false, reason: 'runs on a weekend; the owner allows weekdays only (use day-of-week 1-5)' };
  }
  if (settings.runWindow) {
    const allowed = windowHours(settings.runWindow);
    const outside = cells.hours.filter(hour => !allowed.has(hour));
    if (outside.length > 0) {
      return { ok: false, reason: `launches at hour(s) ${outside.join(', ')} outside the allowed ${settings.runWindow.startHour}:00-${settings.runWindow.endHour}:00 window` };
    }
  }
  return { ok: true, reason: null };
}

/**
 * Validate one submitted change against scope, task catalog and preferences.
 *
 * @param {{ appId: string, taskType: string, enabled?: boolean, interval?: string|null }} change
 * @param {{ scope: Map<string, {included: boolean, reason: string}>, taskTypes: Set<string>, settings: object, appInterval?: (appId: string, taskType: string) => string|null, globalInterval?: (taskType: string) => string|null, selfStarting?: (taskType: string) => boolean }} context
 *   `appInterval` names the app's own override (null when it inherits), so enabling an automation
 *   without restating its cadence is still held to the run window. `globalInterval` names the task's
 *   global cadence, which a `null` interval (inherit) switches the app to even when it has an
 *   override. `selfStarting` is true when inheriting the global cadence launches at any hour.
 * @returns {{ ok: boolean, reason: string|null, patch: { enabled?: boolean, interval?: string|null }|null }}
 */
export function validatePlanChange(change, { scope, taskTypes, settings, appInterval = () => null, globalInterval = () => null, selfStarting = () => false }) {
  const app = scope.get(change.appId);
  if (!app) return { ok: false, reason: 'unknown or archived app', patch: null };
  if (!app.included) {
    return { ok: false, reason: app.reason === 'not-maintainer' ? 'PortOS automations are only managed when this instance is a PortOS maintainer' : 'the owner excluded this app from the optimizer', patch: null };
  }
  if (!taskTypes.has(change.taskType)) return { ok: false, reason: `unknown task type '${change.taskType}'`, patch: null };
  const patch = {};
  if (typeof change.enabled === 'boolean') patch.enabled = change.enabled;
  if (change.interval !== undefined) {
    if (change.interval === null || change.interval === 'on-demand') {
      patch.interval = change.interval;
    } else if (isCronShaped(change.interval)) {
      const error = findCronExpressionError(change.interval);
      if (error) return { ok: false, reason: `invalid cron: ${error}`, patch: null };
      // A disabled automation never launches, so its cadence cannot break the window.
      if (patch.enabled !== false) {
        const fit = cronFitsRunWindow(change.interval, settings);
        if (!fit.ok) return { ok: false, reason: fit.reason, patch: null };
      }
      patch.interval = change.interval.trim();
    } else {
      return { ok: false, reason: "interval must be a 5-field cron expression, 'on-demand' or null (inherit)", patch: null };
    }
  }
  // An inherited self-starting cadence has no hours to check, so a window or weekdays-only refuses it.
  // An app's own `on-demand` is manual and stays allowed.
  const inherits = change.interval === null
    || (patch.enabled === true && patch.interval === undefined && !appInterval(change.appId, change.taskType));
  if (inherits && patch.enabled !== false && (settings.runWindow || settings.weekdaysOnly) && selfStarting(change.taskType)) {
    return { ok: false, reason: 'this automation starts itself at any hour; set a cron interval inside the window', patch: null };
  }
  // `null` makes the app inherit the global cadence, so that cadence must fit too unless the change
  // leaves the automation disabled.
  if (change.interval === null && patch.enabled !== false) {
    const inheritedGlobal = globalInterval(change.taskType);
    if (isCronShaped(inheritedGlobal)) {
      const fit = cronFitsRunWindow(inheritedGlobal, settings);
      if (!fit.ok) return { ok: false, reason: `inheriting the global cadence ${inheritedGlobal} ${fit.reason}; set an interval that fits with the change`, patch: null };
    }
  }
  if (patch.enabled === true && patch.interval === undefined) {
    const inherited = appInterval(change.appId, change.taskType) || globalInterval(change.taskType);
    if (isCronShaped(inherited)) {
      const fit = cronFitsRunWindow(inherited, settings);
      if (!fit.ok) return { ok: false, reason: `its current cadence ${inherited} ${fit.reason}; set an interval with the change`, patch: null };
    }
  }
  if (Object.keys(patch).length === 0) return { ok: false, reason: 'the change sets neither enabled nor interval', patch: null };
  return { ok: true, reason: null, patch };
}
