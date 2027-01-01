/** The times "Send later" offers, and how a chosen time reads, in the browser's local time. */
import { formatTimeOfDay, formatWeekdayDate, localDateKey, shiftISODate } from '../../lib/formatters';

export const inOneHour = (now = Date.now()) => new Date(now + 60 * 60 * 1000);

export function tomorrowMorning(now = Date.now()) {
  const today = new Date(now);
  // Calendar fields, not 24 hours, so a clock change tonight does not move 8:00.
  return new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, 8, 0);
}

/** "today at 9:30 AM", "tomorrow at 8:00 AM" or "Fri, Jan 8 at 8:00 AM". */
export function describeSendTime(sendAt, now = Date.now()) {
  const date = new Date(sendAt);
  const current = new Date(now);
  const today = localDateKey(current);
  const named = { [today]: 'today', [shiftISODate(today, 1)]: 'tomorrow' };
  const day = named[localDateKey(date)]
    ?? formatWeekdayDate(date, { weekday: 'short', year: date.getFullYear() !== current.getFullYear() });
  return `${day} at ${formatTimeOfDay(date)}`;
}
