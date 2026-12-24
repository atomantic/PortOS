import { describe, expect, it } from 'vitest';
import { isLimitStale, staleThresholdMs, windowPeriodHours } from './quotaWindows.js';

// The scope/label vocabulary the four in-tree adapters actually emit — the point
// of the classifier is that each of these resolves, so a real card never
// has an "unknown period".
describe('windowPeriodHours', () => {
  it('classifies every shape the providerUsage adapters emit', () => {
    expect(windowPeriodHours({ scope: 'session', label: 'Current session' })).toBe(5);
    expect(windowPeriodHours({ scope: 'week', label: 'Current week (all models)' })).toBe(168);
    expect(windowPeriodHours({ scope: 'week', label: 'Current week (Opus)' })).toBe(168);
    expect(windowPeriodHours({ scope: '5-hour', label: 'Gemini · 5-hour' })).toBe(5);
    expect(windowPeriodHours({ scope: 'weekly', label: 'Gemini · Weekly' })).toBe(168);
    expect(windowPeriodHours({ scope: 'month', label: 'Monthly' })).toBe(720);
  });

  it('prefers a stated periodHours over the scope word', () => {
    // Codex's telemetry states window_minutes exactly. A plan whose primary
    // window is 7h must not be read as the 5h `session` default.
    expect(windowPeriodHours({ scope: 'session', periodHours: 7 })).toBe(7);
    // Zero / negative / non-numeric are not statements — fall through.
    expect(windowPeriodHours({ scope: 'session', periodHours: 0 })).toBe(5);
    expect(windowPeriodHours({ scope: 'week', periodHours: 'soon' })).toBe(168);
  });

  it('reads a numeric unit out of a label before any keyword', () => {
    expect(windowPeriodHours({ label: 'Current 5h window' })).toBe(5);
    expect(windowPeriodHours({ label: 'Current 2 days' })).toBe(48);
    expect(windowPeriodHours({ label: 'Current 45m window' })).toBeCloseTo(0.75, 5);
  });

  it('returns null — not zero — for a window it cannot classify', () => {
    // Null must stay distinct from a real period: an unknown window has
    // no age limit. Only the vocabulary the adapters actually emit is classified.
    expect(windowPeriodHours({ scope: 'image', label: 'Agy · imagen' })).toBeNull();
    expect(windowPeriodHours({ scope: 'annual', label: 'Yearly' })).toBeNull();
    expect(windowPeriodHours({})).toBeNull();
    expect(windowPeriodHours(null)).toBeNull();
  });
});

describe('staleThresholdMs / isLimitStale', () => {
  it('scales the threshold to 10% of the window, floored at 5 minutes', () => {
    // 5h session: 10% is 30min, well above the floor.
    expect(staleThresholdMs(5)).toBe(30 * 60 * 1000);
    // Weekly: 10% of 168h is ~16.8h.
    expect(staleThresholdMs(168)).toBe(16.8 * 60 * 60 * 1000);
    // A hypothetical fast-moving window still floors at 5 minutes rather than
    // going permanently stale.
    expect(staleThresholdMs(0.5)).toBe(5 * 60 * 1000);
  });

  it('returns null for an unclassifiable period', () => {
    expect(staleThresholdMs(null)).toBeNull();
    expect(staleThresholdMs(0)).toBeNull();
    expect(staleThresholdMs(-1)).toBeNull();
  });

  it('flags a 5-hour session meter read 55 minutes ago, but not a weekly one read 70 minutes ago', () => {
    const session = { scope: 'session', label: 'Current session' };
    const weekly = { scope: 'week', label: 'Weekly' };
    expect(isLimitStale(session, 55 * 60 * 1000)).toBe(true);
    expect(isLimitStale(weekly, 70 * 60 * 1000)).toBe(false);
  });

  it('never flags a window whose period is unknown, however old the reading', () => {
    expect(isLimitStale({ scope: 'burst', label: 'Burst' }, 999 * 60 * 60 * 1000)).toBe(false);
  });

  it('never flags an unparseable age', () => {
    expect(isLimitStale({ scope: 'session' }, null)).toBe(false);
    expect(isLimitStale({ scope: 'session' }, NaN)).toBe(false);
  });
});
