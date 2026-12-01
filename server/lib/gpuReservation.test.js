import { describe, expect, it } from 'vitest';
import { getGpuReservationState, nextGpuReservationChange } from './gpuReservation.js';

const evaluate = (config, iso) => getGpuReservationState(config, Date.parse(iso), 'America/New_York');

describe('GPU reservation wall-clock windows', () => {
  it('assigns the tail of a midnight-wrapping window to its starting weekday', () => {
    const config = { schedule: { enabled: true, start: '22:00', end: '06:00', daysOfWeek: [5] } };
    expect(evaluate(config, '2026-01-10T08:00:00Z')).toMatchObject({
      reserved: true, source: 'schedule', nextEligibleAt: '2026-01-10T11:00:00.000Z',
    });
    expect(evaluate(config, '2026-01-10T11:00:00Z').reserved).toBe(false);
    expect(evaluate(config, '2026-01-11T08:00:00Z').reserved).toBe(false);
  });

  it('ends at the spring-forward jump when the scheduled end time is skipped', () => {
    const config = { schedule: { enabled: true, start: '01:30', end: '02:30' } };
    expect(evaluate(config, '2026-03-08T06:45:00Z').nextEligibleAt).toBe('2026-03-08T07:00:00.000Z');
    expect(evaluate(config, '2026-03-08T07:00:00Z').reserved).toBe(false);
  });

  it('arms the next weekly window even when the first occurrence is skipped', () => {
    const config = { schedule: { enabled: true, start: '02:00', end: '02:30', daysOfWeek: [0] } };
    const now = '2026-03-01T07:31:00Z';
    expect(nextGpuReservationChange(config, Date.parse(now), evaluate(config, now), 'America/New_York'))
      .toBe(Date.parse('2026-03-15T06:00:00Z'));
  });

  it('honors both occurrences of repeated wall-clock minutes', () => {
    const config = { schedule: { enabled: true, start: '01:30', end: '01:50' } };
    expect(evaluate(config, '2026-11-01T05:35:00Z').nextEligibleAt).toBe('2026-11-01T05:50:00.000Z');
    expect(evaluate(config, '2026-11-01T06:15:00Z').reserved).toBe(false);
    expect(evaluate(config, '2026-11-01T06:35:00Z').nextEligibleAt).toBe('2026-11-01T06:50:00.000Z');
  });

  it('carries the eligible time through overlapping manual and scheduled holds', () => {
    const config = {
      schedule: { enabled: true, start: '20:00', end: '22:00' },
      reservedUntil: '2026-01-10T02:00:00.000Z',
    };
    expect(evaluate(config, '2026-01-10T00:00:00Z')).toMatchObject({
      source: 'manual', until: config.reservedUntil, nextEligibleAt: '2026-01-10T03:00:00.000Z',
    });
    const resumed = { ...config, reservedUntil: null, scheduleResumedUntil: '2026-01-10T03:00:00Z' };
    expect(evaluate(resumed, '2026-01-10T02:00:00Z').reserved).toBe(false);
    expect(evaluate(resumed, '2026-01-11T02:00:00Z').reserved).toBe(true);
  });
});
