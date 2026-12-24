/**
 * Classify a provider quota window by its PERIOD (`windowPeriodHours`).
 *
 * `staleThresholdMs` / `isLimitStale` judge a reading's age against 10% of ITS OWN window period (floored at 5min). Pure: no I/O, no provider knowledge beyond the vocabulary the adapters in `providerUsage.js` emit (`scope`, `label`, optional `periodHours` for a provider stating its window length exactly).
 */

/** Window periods, in hours, for the scope/label words the adapters emit; only shipped vocabulary, anything else falls to the `null` → soonest-reset fallback rather than being guessed. */
const PERIOD_WORDS = Object.freeze([
  [/\bsession\b/i, 5],
  [/\b(?:day|daily)\b/i, 24],
  [/\b(?:week|weekly)\b/i, 7 * 24],
  [/\b(?:month|monthly)\b/i, 30 * 24],
]);

/** `5-hour`, `5h window`, `2 days`, `45m window` → hours; mirrors `humanizeWindowMinutes` in `services/provider/quotaAdapters/codexRateLimits.js`. */
const PERIOD_UNITS = Object.freeze([
  [/(\d+(?:\.\d+)?)\s*-?\s*(?:h|hr|hrs|hour|hours)\b/i, 1],
  [/(\d+(?:\.\d+)?)\s*-?\s*(?:d|day|days)\b/i, 24],
  [/(\d+(?:\.\d+)?)\s*-?\s*(?:m|min|mins|minute|minutes)\b/i, 1 / 60],
]);

function periodFromText(text) {
  if (typeof text !== 'string' || !text) return null;
  // Units before words: `5-hour` must read as 5, and a digitless `Weekly` falls through to the word map.
  for (const [pattern, factor] of PERIOD_UNITS) {
    const match = text.match(pattern);
    if (match) {
      const hours = Number(match[1]) * factor;
      if (Number.isFinite(hours) && hours > 0) return hours;
    }
  }
  for (const [pattern, hours] of PERIOD_WORDS) {
    if (pattern.test(text)) return hours;
  }
  return null;
}

/**
 * How long this window's allowance lasts, in hours, or null when unreadable. Null is a real answer, not zero: an unclassifiable window has no age limit. `periodHours` on the limit wins (codex states `window_minutes` exactly; a 7-hour primary window must not read as 5 because the adapter calls it a session).
 */
export function windowPeriodHours(limit) {
  const stated = Number(limit?.periodHours);
  if (Number.isFinite(stated) && stated > 0) return stated;
  return periodFromText(limit?.scope) ?? periodFromText(limit?.label);
}

// Tolerable age is a FRACTION of the window's own period: a weekly meter read 70 minutes ago is fine, a 5-hour meter read 55 minutes ago is ~18% out of date. 10% keeps a weekly meter quiet for most of a day; floored so a fast window (30-minute) isn't permanently captioned.
const STALE_FRACTION = 0.1;
const STALE_FLOOR_MS = 5 * 60 * 1000;

/** How old a reading of a window with this period may be before it counts as stale, in ms; null when the period is unknown (can't be asserted stale or fresh). */
export function staleThresholdMs(periodHours) {
  if (!Number.isFinite(periodHours) || periodHours <= 0) return null;
  return Math.max(STALE_FLOOR_MS, periodHours * 60 * 60 * 1000 * STALE_FRACTION);
}

/** Is this limit's reading stale given `ageMs`? Takes an age (not timestamp + `now`) to keep this module free of date parsing; an unknown period or unparseable age reads "not stale". */
export function isLimitStale(limit, ageMs) {
  const threshold = staleThresholdMs(windowPeriodHours(limit));
  if (threshold === null || !Number.isFinite(ageMs)) return false;
  return ageMs > threshold;
}
