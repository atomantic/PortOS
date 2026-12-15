import { describe, expect, it } from 'vitest';
import { isInQuietHours, nextQuietHoursEnd } from './featureAgentQuietHours.js';

const utc = 'UTC';
const pacific = 'America/Los_Angeles';
const hours = (start, end, daysOfWeek) => ({ start, end, daysOfWeek });

describe('Feature Agent quiet windows', () => {
  it('uses half-open bounds and attributes an overnight tail to the start day', () => {
    const windows = [hours('09:00', '10:00'), hours('22:00', '07:00', [1])];
    for (const [time, quiet] of [
      ['2026-12-14T08:59:59Z', false], ['2026-12-14T09:00:00Z', true],
      ['2026-12-14T10:00:00Z', false], ['2026-12-14T22:00:00Z', true],
      ['2026-12-15T06:59:59Z', true], ['2026-12-15T07:00:00Z', false],
      ['2026-12-15T22:00:00Z', false],
    ]) expect(isInQuietHours(windows, Date.parse(time), utc), time).toBe(quiet);
  });

  it('finds a single end for overlapping and adjacent windows', () => {
    const windows = [hours('22:00', '07:00'), hours('06:00', '08:00'), hours('08:00', '09:00')];
    expect(nextQuietHoursEnd(windows, Date.parse('2026-12-14T23:04:11Z'), utc)).toBe(Date.parse('2026-12-15T09:00:00Z'));
  });

  it('ends at the spring-forward jump when the nominal end is skipped', () => {
    const windows = [hours('01:00', '02:30', [0])];
    expect(nextQuietHoursEnd(windows, Date.parse('2026-03-08T09:15:00Z'), pacific)).toBe(Date.parse('2026-03-08T10:00:00Z'));
  });

  it('tests each real instant during the repeated fall-back hour', () => {
    const windows = [hours('01:30', '02:00', [0])];
    expect(nextQuietHoursEnd(windows, Date.parse('2026-11-01T08:45:00Z'), pacific)).toBe(Date.parse('2026-11-01T09:00:00Z'));
    expect(isInQuietHours(windows, Date.parse('2026-11-01T09:30:00Z'), pacific)).toBe(true);
    expect(nextQuietHoursEnd(windows, Date.parse('2026-11-01T09:45:00Z'), pacific)).toBe(Date.parse('2026-11-01T10:00:00Z'));
  });

  it('finds no eligible minute for windows that cover the entire week', () => {
    const windows = [hours('00:00', '12:00'), hours('12:00', '00:00')];
    expect(nextQuietHoursEnd(windows, Date.parse('2026-12-15T00:00:00Z'), utc)).toBeNull();
  });
});
