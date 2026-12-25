// @vitest-environment node
import { describe, it, expect } from 'vitest';

import { bucketEventsByDay, buildSubcalendarColorMap, eventChipStyle, eventOccursOnDay } from './calendarUtils';
import { chipColors, parseColor, contrastRatio, chipBackdrop } from '../../lib/chipContrast';

describe('eventOccursOnDay', () => {
  const day = (date) => new Date(2026, 8, date);
  const event = (start, end, isAllDay = true) => ({
    startTime: day(start).toISOString(), endTime: day(end).toISOString(), isAllDay,
  });

  it('treats the end midnight as exclusive for one-day and three-day all-day events', () => {
    const oneDay = event(23, 24);
    expect([22, 23, 24].map(date => eventOccursOnDay(oneDay, day(date))))
      .toEqual([false, true, false]);

    const threeDays = event(21, 24);
    expect([20, 21, 22, 23, 24].map(date => eventOccursOnDay(threeDays, day(date))))
      .toEqual([false, true, true, true, false]);
  });

  it('includes an all-day event that began before the visible range', () => {
    expect(eventOccursOnDay(event(19, 22), day(21))).toBe(true);
  });

  it('handles a timed event crossing midnight and rejects an end at midnight', () => {
    const overnight = {
      startTime: new Date(2026, 8, 23, 23).toISOString(),
      endTime: new Date(2026, 8, 24, 1).toISOString(),
      isAllDay: false,
    };
    expect(eventOccursOnDay(overnight, day(23))).toBe(true);
    expect(eventOccursOnDay(overnight, day(24))).toBe(true);
    expect(eventOccursOnDay(overnight, day(25))).toBe(false);
    expect(eventOccursOnDay({ ...overnight, endTime: day(24).toISOString() }, day(24))).toBe(false);
  });

  it('reads a Z-stamped all-day midnight as that calendar date', () => {
    const outlook = {
      startTime: '2026-07-04T00:00:00.000Z',
      endTime: '2026-07-05T00:00:00.000Z',
      isAllDay: true,
    };
    expect(eventOccursOnDay(outlook, new Date(2026, 6, 3))).toBe(false);
    expect(eventOccursOnDay(outlook, new Date(2026, 6, 4))).toBe(true);
    expect(eventOccursOnDay(outlook, new Date(2026, 6, 5))).toBe(false);
  });

  it('uses local midnight across daylight-saving transitions', () => {
    const spring = {
      startTime: new Date(2026, 2, 7).toISOString(),
      endTime: new Date(2026, 2, 9).toISOString(),
      isAllDay: true,
    };
    expect(eventOccursOnDay(spring, new Date(2026, 2, 8))).toBe(true);
    expect(eventOccursOnDay(spring, new Date(2026, 2, 9))).toBe(false);
  });
});

describe('bucketEventsByDay', () => {
  const buildDays = (year, month, startDate, count) =>
    Array.from({ length: count }, (_, i) => new Date(year, month, startDate + i));

  const assertMatchesEventOccursOnDay = (events, days) => {
    const combined = bucketEventsByDay(events, days);
    const expectedCombined = days.map(day => events.filter(event => eventOccursOnDay(event, day)));
    expect(combined).toEqual(expectedCombined);

    const split = bucketEventsByDay(events, days, { splitAllDay: true });
    expect(split.timed).toEqual(days.map(day => events.filter(event => !event.isAllDay && eventOccursOnDay(event, day))));
    expect(split.allDay).toEqual(days.map(day => events.filter(event => event.isAllDay && eventOccursOnDay(event, day))));
  };

  it('matches eventOccursOnDay across timed, overnight, all-day, Z-stamped, zero-duration, out-of-range, and invalid events', () => {
    const days = buildDays(2026, 6, 1, 10); // July 1..10, 2026
    const events = [
      // Normal timed event
      { id: 'timed-normal', isAllDay: false, startTime: new Date(2026, 6, 3, 9, 0).toISOString(), endTime: new Date(2026, 6, 3, 10, 30).toISOString() },
      // Overnight timed event crossing midnight
      { id: 'timed-overnight', isAllDay: false, startTime: new Date(2026, 6, 3, 23, 0).toISOString(), endTime: new Date(2026, 6, 4, 1, 30).toISOString() },
      // Timed event ending at exact local midnight (exclusive on next day)
      { id: 'timed-end-midnight', isAllDay: false, startTime: new Date(2026, 6, 4, 21, 0).toISOString(), endTime: new Date(2026, 6, 5, 0, 0).toISOString() },
      // Timed event ending 1ms past local midnight (inclusive on next day)
      { id: 'timed-past-midnight', isAllDay: false, startTime: new Date(2026, 6, 4, 23, 0).toISOString(), endTime: new Date(2026, 6, 5, 0, 0, 0, 1).toISOString() },
      // Zero-duration timed event strictly inside a day (included)
      { id: 'timed-zero-inside', isAllDay: false, startTime: new Date(2026, 6, 6, 12, 0).toISOString(), endTime: new Date(2026, 6, 6, 12, 0).toISOString() },
      // Zero-duration timed event at exact local midnight (excluded)
      { id: 'timed-zero-midnight', isAllDay: false, startTime: new Date(2026, 6, 6, 0, 0).toISOString(), endTime: new Date(2026, 6, 6, 0, 0).toISOString() },
      // Multi-day timed event starting before window and ending inside
      { id: 'timed-clamped-start', isAllDay: false, startTime: new Date(2026, 5, 29, 14, 0).toISOString(), endTime: new Date(2026, 6, 2, 8, 0).toISOString() },
      // Multi-day timed event starting inside window and ending after
      { id: 'timed-clamped-end', isAllDay: false, startTime: new Date(2026, 6, 9, 18, 0).toISOString(), endTime: new Date(2026, 6, 13, 9, 0).toISOString() },
      // Single-day and multi-day all-day events
      { id: 'allday-one', isAllDay: true, startTime: new Date(2026, 6, 2).toISOString(), endTime: new Date(2026, 6, 3).toISOString() },
      { id: 'allday-multi', isAllDay: true, startTime: new Date(2026, 6, 5).toISOString(), endTime: new Date(2026, 6, 8).toISOString() },
      // All-day spanning entire visible window
      { id: 'allday-full-span', isAllDay: true, startTime: new Date(2026, 5, 25).toISOString(), endTime: new Date(2026, 6, 20).toISOString() },
      // Outlook Z-stamped all-day midnight
      { id: 'allday-outlook-z', isAllDay: true, startTime: '2026-07-04T00:00:00.000Z', endTime: '2026-07-05T00:00:00.000Z' },
      // Out-of-range events (before, ending at window start, starting at window end, after)
      { id: 'before-window', isAllDay: false, startTime: new Date(2026, 5, 20, 10, 0).toISOString(), endTime: new Date(2026, 5, 20, 11, 0).toISOString() },
      { id: 'ends-at-window-start', isAllDay: false, startTime: new Date(2026, 5, 30, 22, 0).toISOString(), endTime: new Date(2026, 6, 1, 0, 0).toISOString() },
      { id: 'starts-at-window-end', isAllDay: false, startTime: new Date(2026, 6, 11, 0, 0).toISOString(), endTime: new Date(2026, 6, 11, 1, 0).toISOString() },
      { id: 'after-window', isAllDay: true, startTime: new Date(2026, 6, 15).toISOString(), endTime: new Date(2026, 6, 16).toISOString() },
      // Reversed and zero-duration all-day events (rejected)
      { id: 'timed-reversed', isAllDay: false, startTime: new Date(2026, 6, 4, 12, 0).toISOString(), endTime: new Date(2026, 6, 4, 11, 0).toISOString() },
      { id: 'allday-zero', isAllDay: true, startTime: new Date(2026, 6, 4).toISOString(), endTime: new Date(2026, 6, 4).toISOString() },
      { id: 'allday-reversed', isAllDay: true, startTime: new Date(2026, 6, 5).toISOString(), endTime: new Date(2026, 6, 4).toISOString() },
      // Invalid / non-finite dates (rejected)
      { id: 'invalid-start', isAllDay: false, startTime: 'not-a-date', endTime: new Date(2026, 6, 4, 10, 0).toISOString() },
      { id: 'invalid-end', isAllDay: false, startTime: new Date(2026, 6, 4, 9, 0).toISOString(), endTime: undefined },
      { id: 'invalid-allday', isAllDay: true, startTime: 'invalid', endTime: '2026-07-05T00:00:00.000Z' },
    ];

    assertMatchesEventOccursOnDay(events, days);
    // Spot-check specific edge cases
    const combined = bucketEventsByDay(events, days);
    expect(combined[5].map(e => e.id)).toContain('timed-zero-inside');
    expect(combined[5].map(e => e.id)).not.toContain('timed-zero-midnight');
    expect(combined[4].map(e => e.id)).not.toContain('timed-end-midnight');
    expect(combined[4].map(e => e.id)).toContain('timed-past-midnight');
    expect(combined[3].map(e => e.id)).toContain('allday-outlook-z');
    expect(combined[2].map(e => e.id)).not.toContain('allday-outlook-z');
  });

  it('matches eventOccursOnDay across spring-forward and fall-back DST transitions', () => {
    const springDays = buildDays(2026, 2, 6, 5); // March 6..10, 2026 (DST spring forward Mar 8)
    const springEvents = [
      { id: 'spring-allday', isAllDay: true, startTime: new Date(2026, 2, 7).toISOString(), endTime: new Date(2026, 2, 9).toISOString() },
      { id: 'spring-timed', isAllDay: false, startTime: new Date(2026, 2, 7, 23, 30).toISOString(), endTime: new Date(2026, 2, 9, 0, 30).toISOString() },
      { id: 'spring-midnight-end', isAllDay: false, startTime: new Date(2026, 2, 8, 22, 0).toISOString(), endTime: new Date(2026, 2, 9, 0, 0).toISOString() },
    ];
    assertMatchesEventOccursOnDay(springEvents, springDays);

    const fallDays = buildDays(2026, 9, 30, 5); // Oct 30..Nov 3, 2026 (DST fall back Nov 1)
    const fallEvents = [
      { id: 'fall-allday', isAllDay: true, startTime: new Date(2026, 9, 31).toISOString(), endTime: new Date(2026, 10, 2).toISOString() },
      { id: 'fall-timed', isAllDay: false, startTime: new Date(2026, 9, 31, 23, 30).toISOString(), endTime: new Date(2026, 10, 2, 0, 30).toISOString() },
      { id: 'fall-midnight-end', isAllDay: false, startTime: new Date(2026, 10, 1, 22, 0).toISOString(), endTime: new Date(2026, 10, 2, 0, 0).toISOString() },
    ];
    assertMatchesEventOccursOnDay(fallEvents, fallDays);
  });

  it('handles empty days and empty events cleanly', () => {
    expect(bucketEventsByDay([], [])).toEqual([]);
    expect(bucketEventsByDay([], [], { splitAllDay: true })).toEqual({ timed: [], allDay: [] });
    const days = buildDays(2026, 6, 1, 3);
    expect(bucketEventsByDay([], days)).toEqual([[], [], []]);
    expect(bucketEventsByDay([], days, { splitAllDay: true })).toEqual({
      timed: [[], [], []],
      allDay: [[], [], []],
    });
  });
});

describe('buildSubcalendarColorMap', () => {
  it('flattens every account\'s colored subcalendars into one id → color map', () => {
    const map = buildSubcalendarColorMap([
      { subcalendars: [{ calendarId: 'a', color: '#fef2c0' }, { calendarId: 'b', color: null }] },
      { subcalendars: [{ calendarId: 'c', color: '#3b82f6' }] },
    ]);
    expect(map.get('a')).toBe('#fef2c0');
    expect(map.get('c')).toBe('#3b82f6');
    // A subcalendar with no color is omitted, so the caller's `|| null` branch
    // (the neutral chip) is what runs.
    expect(map.has('b')).toBe(false);
  });

  it('tolerates missing accounts / subcalendars', () => {
    expect(buildSubcalendarColorMap(undefined).size).toBe(0);
    expect(buildSubcalendarColorMap([{}]).size).toBe(0);
  });
});

describe('eventChipStyle', () => {
  // Google's subcalendar palette includes several pale entries; #fbd75b is one
  // of the pale ones the day themes rendered at ~1.2:1.
  const PALE = '#fbd75b';

  it('grades the subcalendar color for the mode it is handed', () => {
    expect(eventChipStyle(PALE, 'day')).toEqual(chipColors(PALE, 'day'));
    // parseColor on both sides — the point is that the two modes disagree, and
    // a hardcoded mode would make them identical.
    expect(parseColor(eventChipStyle(PALE, 'day').color))
      .not.toEqual(parseColor(eventChipStyle(PALE, 'night').color));
  });

  it('clears WCAG AA against the chip\'s own backdrop on both modes', () => {
    for (const mode of ['day', 'night']) {
      const graded = parseColor(eventChipStyle(PALE, mode).color);
      expect(contrastRatio(graded, chipBackdrop(parseColor(PALE), mode))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('falls back to the accent chip when there is no usable color', () => {
    for (const missing of [null, undefined, '', 'rebeccapurple']) {
      const style = eventChipStyle(missing, 'day');
      // Regression guard for `var(--port-accent, #3b82f6)`: `--port-accent` is a
      // space-separated triple, so that idiom resolved to `59 130 246` — not a
      // color — and the browser dropped the declaration entirely.
      expect(style.color).toMatch(/^rgb\(var\(--port-accent/);
      expect(style.borderColor).toMatch(/^rgb\(var\(--port-accent/);
      expect(style.backgroundColor).toMatch(/^rgb\(var\(--port-accent/);
    }
  });
});
