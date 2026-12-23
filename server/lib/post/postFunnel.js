/** Pure rules for the daily POST prompt funnel: surfaces, step marking and the 7/30-day rollup. */

import { ymdShift } from './postStreak.js';

// Surfaces that prompt for POST, and so the only values accepted from `?from=`.
export const POST_PROMPT_SURFACES = ['dashboard', 'review', 'reminder', 'render'];
// Practice on a day when the launcher was not opened from any prompt.
const POST_DIRECT_SURFACE = 'direct';
const POST_FUNNEL_STEPS = ['shown', 'opened', 'started', 'completed'];
export const POST_FUNNEL_RETENTION_DAYS = 30;

/**
 * Mark one step on a day's `{ surface: { step: true } }` record. Each step is a
 * flag, so it counts at most once per surface per local day however often a
 * surface re-renders. A later step implies the earlier ones, which keeps every
 * conversion at or below 100%.
 *
 * `shown` and `opened` name their surface. `started` and `completed` are
 * credited to every surface the launcher was opened from that day, or to
 * `direct` when there was none, so attribution survives reloads and trainers.
 */
export function markPostFunnelStep(day, step, surface) {
  const opened = POST_PROMPT_SURFACES.filter((id) => day[id]?.opened);
  const targets = surface ? [surface] : opened.length ? opened : [POST_DIRECT_SURFACE];
  const reached = POST_FUNNEL_STEPS.slice(0, POST_FUNNEL_STEPS.indexOf(step) + 1);
  const next = { ...day };
  for (const target of targets) {
    // Direct practice was never prompted, so it has no shown or opened step.
    const steps = target === POST_DIRECT_SURFACE ? reached.filter((s) => s === 'started' || s === 'completed') : reached;
    next[target] = { ...day[target], ...Object.fromEntries(steps.map((s) => [s, true])) };
  }
  return next;
}

const percent = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : null);

function countWindow(days, surface, from, today) {
  const rows = Object.entries(days).filter(([date]) => date >= from && date <= today);
  const [shown, opened, started, completed] = POST_FUNNEL_STEPS
    .map((step) => rows.filter(([, record]) => record?.[surface]?.[step]).length);
  return {
    shown,
    opened,
    started,
    completed,
    conversionPct: {
      opened: percent(opened, shown),
      started: percent(started, opened),
      completed: percent(completed, started),
    },
  };
}

const ALL_FUNNEL_SURFACES = [...POST_PROMPT_SURFACES, POST_DIRECT_SURFACE];

function reconcileActiveDays(days, activeDates) {
  if (!Array.isArray(activeDates) || activeDates.length === 0) return days;
  const reconciled = { ...days };
  for (const date of activeDates) {
    if (typeof date !== 'string' || !date) continue;
    const existing = reconciled[date] || {};
    const hasCompletion = ALL_FUNNEL_SURFACES.some((surface) => Boolean(existing[surface]?.completed));
    if (!hasCompletion) {
      reconciled[date] = markPostFunnelStep(existing, 'completed', POST_DIRECT_SURFACE);
    }
  }
  return reconciled;
}

/** Per-surface counts of local days on which each step happened. */
export function summarizePostFunnel(days, today, { reminderStatus = 'ok', activeDates = [] } = {}) {
  const reconciledDays = reconcileActiveDays(days, activeDates);
  return Object.fromEntries(ALL_FUNNEL_SURFACES.map((surface) => {
    if (surface === 'reminder') {
      if (reminderStatus === 'disabled') return [surface, { status: 'disabled' }];
      if (reminderStatus === 'unavailable') return [surface, { status: 'unavailable', reason: 'reminder-config-read-failed' }];
      return [surface, {
        status: 'ok',
        last7: countWindow(reconciledDays, surface, ymdShift(today, -6), today),
        last30: countWindow(reconciledDays, surface, ymdShift(today, -29), today),
      }];
    }
    return [surface, {
      last7: countWindow(reconciledDays, surface, ymdShift(today, -6), today),
      last30: countWindow(reconciledDays, surface, ymdShift(today, -29), today),
    }];
  }));
}
