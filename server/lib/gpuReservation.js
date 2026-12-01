/** Evaluate media GPU reservations against the host's local wall clock. */

import { getLocalParts, isWithinTimeWindow, parseHHMM } from './timezone.js';

const MINUTE_MS = 60_000;
// A once-a-week window can disappear entirely in a daylight-saving gap.
const TRANSITION_SEARCH_MS = 15 * 24 * 60 * MINUTE_MS;

const processTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function scheduleMatches(schedule, time, timeZone) {
  if (schedule?.enabled !== true) return false;
  const { hour, minute, dayOfWeek } = getLocalParts(new Date(time), timeZone);
  const nowMinutes = hour * 60 + minute;
  if (!isWithinTimeWindow({ start: schedule.start, end: schedule.end, nowMinutes })) return false;
  if (schedule.daysOfWeek === undefined) return true;
  if (!Array.isArray(schedule.daysOfWeek)) return false;
  // An overnight window belongs to the day it starts, including after midnight.
  const overnightTail = parseHHMM(schedule.start) > parseHHMM(schedule.end) && nowMinutes < parseHHMM(schedule.end);
  return schedule.daysOfWeek.includes((dayOfWeek + (overnightTail ? 6 : 0)) % 7);
}

export function isGpuReserved(config, now = Date.now(), timeZone = processTimeZone) {
  return Date.parse(config?.reservedUntil) > now
    || (!(Date.parse(config?.scheduleResumedUntil) > now) && scheduleMatches(config?.schedule, now, timeZone));
}

// Travel through real instants rather than setting local hours on a Date.
// That preserves skipped minutes and both occurrences of a repeated minute.
function findScheduleChange(schedule, from, current, timeZone) {
  for (let time = (Math.floor(from / MINUTE_MS) + 1) * MINUTE_MS; time <= from + TRANSITION_SEARCH_MS; time += MINUTE_MS) {
    if (scheduleMatches(schedule, time, timeZone) !== current) return time;
  }
  return null;
}

export function getGpuReservationState(config, now = Date.now(), timeZone = processTimeZone) {
  const time = Number(now);
  const manualUntil = Date.parse(config?.reservedUntil);
  const manual = manualUntil > time;
  const resumedUntil = Date.parse(config?.scheduleResumedUntil);
  if (!isGpuReserved(config, time, timeZone)) {
    return { reserved: false, source: null, until: null, nextEligibleAt: null, reason: null };
  }
  const candidate = manual ? manualUntil : time;
  const scheduleEnd = !(resumedUntil > candidate) && scheduleMatches(config?.schedule, candidate, timeZone)
    ? findScheduleChange(config.schedule, candidate, true, timeZone) : null;
  const source = manual ? 'manual' : 'schedule';
  const until = new Date(manual ? manualUntil : scheduleEnd).toISOString();
  return {
    reserved: true, source, until,
    nextEligibleAt: scheduleEnd ? new Date(scheduleEnd).toISOString() : until,
    reason: manual ? 'Manual GPU reservation' : 'Scheduled GPU quiet hours',
  };
}

export function nextGpuReservationChange(config, now, state, timeZone = processTimeZone) {
  if (state.reserved) return Date.parse(state.until);
  if (config?.schedule?.enabled !== true || config.schedule.start === config.schedule.end) return null;
  const resumedUntil = Date.parse(config.scheduleResumedUntil);
  if (resumedUntil > now) return resumedUntil;
  return findScheduleChange(config.schedule, now, false, timeZone);
}
