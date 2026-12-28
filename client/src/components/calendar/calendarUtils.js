import { localDateKey } from '../../lib/formatters';
import { chipColors } from '../../lib/chipContrast';

/**
 * Local clock minutes for the portion of a timed event inside one calendar day.
 * The next midnight is exclusive and maps to 1440, including on DST days whose
 * elapsed duration is not 24 hours. A non-intersecting event returns null.
 */
export function getEventDayMinutes(event, day) {
  const start = new Date(event.startTime);
  const end = new Date(event.endTime);
  const dayStart = new Date(day);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(dayStart);
  dayEnd.setDate(dayEnd.getDate() + 1);
  if (![start, end, dayStart].every(date => Number.isFinite(date.getTime()))
    || end < start || start >= dayEnd || end <= dayStart) return null;

  return {
    startMin: start <= dayStart ? 0 : start.getHours() * 60 + start.getMinutes(),
    endMin: end >= dayEnd ? 1440 : end.getHours() * 60 + end.getMinutes(),
  };
}

/** Whole minutes of a timed event inside one calendar day; null when it has none there. */
export function eventMinutesOnDay(event, day) {
  const dayStart = new Date(day);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(dayStart);
  dayEnd.setDate(dayEnd.getDate() + 1);
  const ms = Math.min(new Date(event.endTime), dayEnd) - Math.max(new Date(event.startTime), dayStart);
  return ms > 0 ? Math.round(ms / 60000) : null;
}

// Google all-day values are `YYYY-MM-DDT00:00:00` and Outlook stamps that same
// midnight with `Z`. Neither is an absolute instant: `new Date` of the Z form
// is UTC midnight, so a July 4 all-day event starts on July 3 for anyone west
// of UTC. Read the calendar date in the display's local timezone.
const ALL_DAY_MIDNIGHT = /^(\d{4})-(\d{2})-(\d{2})T00:00:00(?:\.0+)?(?:Z|[+-]\d{2}:?\d{2})?$/;

export function allDayCalendarDate(value) {
  if (typeof value !== 'string') return new Date(value);
  const match = ALL_DAY_MIDNIGHT.exec(value.trim());
  if (!match) return new Date(value);
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

/** An event occupies a local calendar day when its half-open interval overlaps it. */
export function eventOccursOnDay(event, day) {
  if (!event.isAllDay) return getEventDayMinutes(event, day) !== null;

  const start = allDayCalendarDate(event.startTime);
  const end = allDayCalendarDate(event.endTime);
  const dayStart = new Date(day);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(dayStart);
  dayEnd.setDate(dayEnd.getDate() + 1);
  return [start, end, dayStart].every(date => Number.isFinite(date.getTime()))
    && end > start && start < dayEnd && end > dayStart;
}

/**
 * Bucket events into the ordered local calendar `days` in a single pass,
 * matching `eventOccursOnDay`'s exact overlap and validity rules.
 *
 * Returns `Event[][]` aligned by index with `days`, or `{ timed, allDay }`
 * (each `Event[][]`) when `{ splitAllDay: true }` is passed.
 */
export function bucketEventsByDay(events, days, { splitAllDay = false } = {}) {
  const dayCount = days.length;
  const timed = Array.from({ length: dayCount }, () => []);
  const allDay = splitAllDay ? Array.from({ length: dayCount }, () => []) : null;
  if (dayCount === 0 || !events?.length) {
    return splitAllDay ? { timed, allDay } : timed;
  }

  const dayRanges = [];
  let windowStartMs = Infinity;
  let windowEndMs = -Infinity;
  let isSorted = true;
  let prevStartMs = -Infinity;
  let prevEndMs = -Infinity;
  for (let i = 0; i < dayCount; i++) {
    const dayStart = new Date(days[i]);
    dayStart.setHours(0, 0, 0, 0);
    const startMs = dayStart.getTime();
    if (!Number.isFinite(startMs)) continue;
    const dayEnd = new Date(dayStart);
    dayEnd.setDate(dayEnd.getDate() + 1);
    const endMs = dayEnd.getTime();
    if (startMs < prevStartMs || endMs < prevEndMs) isSorted = false;
    prevStartMs = startMs;
    prevEndMs = endMs;
    dayRanges.push({ index: i, startMs, endMs });
    if (startMs < windowStartMs) windowStartMs = startMs;
    if (endMs > windowEndMs) windowEndMs = endMs;
  }
  const rangeCount = dayRanges.length;
  if (rangeCount === 0) {
    return splitAllDay ? { timed, allDay } : timed;
  }

  for (let e = 0; e < events.length; e++) {
    const event = events[e];
    const isAllDay = Boolean(event.isAllDay);
    const start = isAllDay ? allDayCalendarDate(event.startTime) : new Date(event.startTime);
    const end = isAllDay ? allDayCalendarDate(event.endTime) : new Date(event.endTime);
    const startMs = start.getTime();
    const endMs = end.getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    if (isAllDay ? endMs <= startMs : endMs < startMs) continue;
    if (endMs <= windowStartMs || startMs >= windowEndMs) continue;

    const target = splitAllDay && isAllDay ? allDay : timed;
    if (isSorted) {
      let lo = 0;
      let hi = rangeCount;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (dayRanges[mid].endMs <= startMs) lo = mid + 1;
        else hi = mid;
      }
      for (let d = lo; d < rangeCount && dayRanges[d].startMs < endMs; d++) {
        target[dayRanges[d].index].push(event);
      }
    } else {
      for (let d = 0; d < rangeCount; d++) {
        const range = dayRanges[d];
        if (startMs < range.endMs && endMs > range.startMs) {
          target[range.index].push(event);
        }
      }
    }
  }

  return splitAllDay ? { timed, allDay } : timed;
}

/**
 * Neutral chip for an event whose subcalendar has no color (or one we can't
 * parse). `--port-accent` is a space-separated RGB triple, so it only becomes a
 * color inside `rgb()` — the older `var(--port-accent, #3b82f6)` idiom resolved
 * to the literal `59 130 246`, which is not a valid color, so the browser
 * dropped the declaration and the text quietly inherited instead of painting
 * the accent.
 */
const ACCENT = 'rgb(var(--port-accent, 59 130 246))';
const NEUTRAL_EVENT_STYLE = Object.freeze({
  color: ACCENT,
  borderColor: ACCENT,
  backgroundColor: 'rgb(var(--port-accent, 59 130 246) / 0.15)',
});

/**
 * Inline style for one calendar event chip/block: `{ color, borderColor,
 * backgroundColor }` ready to spread into a `style` prop.
 *
 * A subcalendar color is Google Calendar data — picked by whoever created the
 * subcalendar, against whatever surface their calendar app uses — so it can't
 * be painted verbatim as text: Google's palette includes several pale entries
 * that land near 1:1 against a day theme's card. `chipColors` keeps the hue and
 * moves only the lightness until it clears WCAG AA on the ACTIVE theme mode.
 *
 * Callers must NOT also put an `!important` theme utility (`text-white`,
 * `text-gray-*`, `bg-port-bg`, `border-port-border`) on the element carrying
 * this style — `index.css` remaps those with `!important`, which beats an inline
 * declaration and would silently kill the graded color.
 *
 * @param {string|null|undefined} color subcalendar color (hex)
 * @param {'day'|'night'|undefined} mode active theme mode
 */
export function eventChipStyle(color, mode) {
  return chipColors(color, mode) || NEUTRAL_EVENT_STYLE;
}

const RSVP = {
  accepted: { label: 'Accepted', className: 'bg-port-success/20 text-port-success' },
  declined: { label: 'Declined', className: 'bg-port-error/20 text-port-error' },
  tentative: { label: 'Tentative', className: 'bg-port-warning/20 text-port-warning' },
  organizer: { label: 'Organizer', className: 'bg-port-border text-port-text-muted' },
};
const NO_REPLY = { label: 'No reply', className: 'bg-port-border text-port-text-muted' };

/** `{ label, className }` of a reply to an invitation; Google and Outlook name an open one differently. */
export const rsvpChip = (status) => RSVP[status] || NO_REPLY;

/**
 * Build a Map of subcalendarId → color from the accounts array.
 * Used by Day, Week, and Month views for event color coding.
 */
export function buildSubcalendarColorMap(accounts) {
  const map = new Map();
  for (const account of (accounts || [])) {
    for (const sc of (account.subcalendars || [])) {
      if (sc.color) map.set(sc.calendarId, sc.color);
    }
  }
  return map;
}

/** Stable React/layout key for a calendar event scoped to its account. */
export function eventKey(event) {
  return `${event.accountId}-${event.id}`;
}

/** Validate a URL's calendar date at local midnight, falling back to today. */
export function calendarDateFromParam(value) {
  const parsed = /^[1-9]\d{3}-\d{2}-\d{2}$/.test(value || '') ? new Date(`${value}T00:00:00`) : null;
  if (parsed && Number.isFinite(parsed.getTime()) && localDateKey(parsed) === value) return parsed;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return today;
}
