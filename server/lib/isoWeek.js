/**
 * ISO-8601 week identity (pure).
 *
 * ISO-8601 week identity — the single source of the `YYYY-Www` week id. `getWeekId(date)` keys on the
 * ISO week-numbering **year** (the calendar year of that week's Thursday), not `date.getFullYear()`,
 * so one ISO week is never split across two ids and two weeks never collide on one. Also
 * `getWeekIdForDay` (the same for a `YYYY-MM-DD` day), `isoWeekParts`, `getIsoWeekNumber`,
 * `getIsoWeekYear`, `parseWeekId` (null on garbage), `weekDatesFromWeekId` (that id's Monday
 * and Sunday as `YYYY-MM-DD`; null when there is no such week), and `isoWeeksInYear(year)`
 * (52, or 53 in a leap-week year). Shared by weekly digest filenames.
 *
 * `2025-12-29` (Mon) and `2026-01-01` (Thu) are both `2026-W01`. Dates are read
 * through their LOCAL calendar components (a task completed at 23:00 local
 * belongs to that local day); the arithmetic then runs in UTC so DST
 * transitions can't shift a day boundary.
 */

const MS_PER_DAY = 86400000;

/**
 * UTC-midnight Date for the Thursday of the ISO week containing `date`.
 * Thursday is the ISO anchor: it always falls in the week's own numbering year.
 */
function isoWeekThursday(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const isoDay = d.getUTCDay() || 7; // Mon=1 … Sun=7
  d.setUTCDate(d.getUTCDate() + 4 - isoDay);
  return d;
}

/**
 * Split a date into its ISO week-numbering `{ year, week }`.
 * @param {Date} [date]
 * @returns {{ year: number, week: number }}
 */
export function isoWeekParts(date = new Date()) {
  const thursday = isoWeekThursday(date);
  const year = thursday.getUTCFullYear();
  const week = Math.ceil(((thursday.getTime() - Date.UTC(year, 0, 1)) / MS_PER_DAY + 1) / 7);
  return { year, week };
}

/** ISO week number (1–53) for a date. */
export function getIsoWeekNumber(date = new Date()) {
  return isoWeekParts(date).week;
}

/** ISO week-numbering year for a date — NOT `date.getFullYear()`. */
export function getIsoWeekYear(date = new Date()) {
  return isoWeekParts(date).year;
}

/**
 * Week id in `YYYY-Www` form (zero-padded), keyed on the ISO week-numbering year.
 * @param {Date} [date]
 * @returns {string}
 */
export function getWeekId(date = new Date()) {
  const { year, week } = isoWeekParts(date);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/**
 * Week id of a `YYYY-MM-DD` calendar day.
 * @param {string} day
 * @returns {string}
 */
export function getWeekIdForDay(day) {
  return getWeekId(new Date(`${day}T12:00:00`));
}

/**
 * Parse a `YYYY-Www` week id into `{ year, week }`; null for anything else (never NaN).
 * @param {string} weekId
 * @returns {{ year: number, week: number } | null}
 */
export function parseWeekId(weekId) {
  if (typeof weekId !== 'string') return null;
  const match = /^(\d{4})-W(\d{1,2})$/.exec(weekId);
  if (!match) return null;
  const year = Number(match[1]);
  const week = Number(match[2]);
  if (week < 1 || week > 53) return null;
  return { year, week };
}

/**
 * Monday and Sunday of the ISO week `weekId` names, as `YYYY-MM-DD` calendar dates.
 * Inverse of `getWeekIdForDay`; null for an id that names no week, including week 53 of
 * a year that has 52.
 *
 * @param {string} weekId
 * @returns {{ weekStart: string, weekEnd: string } | null}
 */
export function weekDatesFromWeekId(weekId) {
  const parsed = parseWeekId(weekId);
  if (!parsed || parsed.week > isoWeeksInYear(parsed.year)) return null;
  // Jan 4 is always in ISO week 1 of its year.
  const monday = isoWeekThursday(new Date(parsed.year, 0, 4));
  monday.setUTCDate(monday.getUTCDate() - 3 + (parsed.week - 1) * 7);
  const sunday = new Date(monday.getTime() + 6 * MS_PER_DAY);
  return { weekStart: monday.toISOString().slice(0, 10), weekEnd: sunday.toISOString().slice(0, 10) };
}

/**
 * How many ISO weeks a week-numbering year holds — 52, or 53 in a "leap week"
 * year. December 28th is always in the last ISO week of its own year, which
 * reuses the same math as every other export.
 *
 * @param {number} year
 * @returns {number} 52 or 53
 */
export function isoWeeksInYear(year) {
  return isoWeekParts(new Date(year, 11, 28)).week;
}
