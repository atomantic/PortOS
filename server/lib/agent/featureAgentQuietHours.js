/** Evaluate Feature Agent quiet windows in the schedule's timezone. */

import { getLocalParts, isWithinTimeWindow, parseHHMM } from '../timezone.js';

const MINUTE_MS = 60_000;
const SEARCH_MS = 15 * 24 * 60 * MINUTE_MS;
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

function matchesLocalMinute(windows, nowMinutes, dayOfWeek) {
  return windows.some(({ start, end, daysOfWeek }) => {
    if (!isWithinTimeWindow({ start, end, nowMinutes })) return false;
    if (!daysOfWeek) return true;
    // The minutes after midnight belong to the day the window started.
    const overnightTail = start > end && nowMinutes < parseHHMM(end);
    return daysOfWeek.includes(overnightTail ? (dayOfWeek + 6) % 7 : dayOfWeek);
  });
}

export function isInQuietHours(windows, time, timezone) {
  if (!windows?.length) return false;
  const { hour, minute, dayOfWeek } = getLocalParts(new Date(time), timezone);
  return matchesLocalMinute(windows, hour * 60 + minute, dayOfWeek);
}

export function quietHoursCoverWeek(windows) {
  // A break can only begin at a window's end. If all ends are covered,
  // every local minute is quiet regardless of timezone transitions.
  return !!windows?.length && windows.every(({ start, end, daysOfWeek = EVERY_DAY }) => {
    const endMinutes = parseHHMM(end);
    return daysOfWeek.every(day => matchesLocalMinute(windows, endMinutes, (day + (start > end ? 1 : 0)) % 7));
  });
}

export function nextQuietHoursEnd(windows, from, timezone) {
  if (!isInQuietHours(windows, from, timezone)) return from;
  if (quietHoursCoverWeek(windows)) return null;
  // Stepping through UTC instants preserves DST gaps and repeated wall times.
  for (let time = (Math.floor(from / MINUTE_MS) + 1) * MINUTE_MS; time <= from + SEARCH_MS; time += MINUTE_MS) {
    if (!isInQuietHours(windows, time, timezone)) return time;
  }
  return null;
}
