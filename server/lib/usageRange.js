/**
 * `resolveUsageRange({ period, from, to }, today)` — pure period→inclusive-YYYY-MM-DD range resolution for
 * the usage cost report (explicit dates win; `all` unbounded; default 7d).
 *
 * Date-range resolution for the /devtools/usage cost report — pure, shared by
 * the usage route and any future consumer (dashboard widget, voice tool,
 * scheduled report) that needs "period → inclusive YYYY-MM-DD range".
 */

import { ymdShift } from './post/postStreak.js';

const PERIOD_DAYS = { '7d': 7, '30d': 30, '90d': 90 };

/**
 * Resolve validated usage-query params to an inclusive { from, to } date range
 * (YYYY-MM-DD, null = unbounded). Explicit from/to win; otherwise a preset
 * period counting back from today (default 7d, matching the page's charts).
 * `today` is the user's local day (`userLocalToday`), the calendar usage days are keyed by.
 * @param {{ period?: '7d'|'30d'|'90d'|'all', from?: string, to?: string }} query
 * @param {string} today YYYY-MM-DD
 * @returns {{ from: string|null, to: string|null }}
 */
export function resolveUsageRange({ period, from, to }, today) {
  if (from || to) return { from: from || null, to: to || null };
  if (period === 'all') return { from: null, to: null };
  const days = PERIOD_DAYS[period] || PERIOD_DAYS['7d'];
  return { from: ymdShift(today, -(days - 1)), to: today };
}
