import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toDateTimeInput } from '../../lib/dateTimeInput.js';
import { describeSendTime, inOneHour, tomorrowMorning } from './sendTimes.js';

// New York leaves standard time on 2027-03-14 at 2:00 and returns on 2027-11-07 at 2:00.
describe('send times across a clock change', () => {
  beforeEach(() => vi.stubEnv('TZ', 'America/New_York'));
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['spring', '2027-03-14T03:30:00.000Z', '2027-03-14T12:00:00.000Z'],
    ['autumn', '2027-11-07T03:30:00.000Z', '2027-11-07T13:00:00.000Z'],
  ])('keeps tomorrow at 8:00 on the clock in %s', (_season, now, expected) => {
    const chosen = tomorrowMorning(Date.parse(now));
    expect(chosen.toISOString()).toBe(expected);
    expect(describeSendTime(chosen.toISOString(), Date.parse(now))).toMatch(/^tomorrow at 8:00/);
    expect(toDateTimeInput(chosen.toISOString())).toMatch(/T08:00$/);
  });

  it('offers one hour of real time over the change', () => {
    const now = Date.parse('2027-03-14T06:30:00.000Z');
    expect(toDateTimeInput(now)).toBe('2027-03-14T01:30');
    expect(toDateTimeInput(inOneHour(now))).toBe('2027-03-14T03:30');
  });

  it('names today, tomorrow and other days by the local calendar', () => {
    const now = Date.parse('2027-01-05T04:30:00.000Z'); // Monday, 11:30 PM
    expect(describeSendTime('2027-01-05T04:45:00.000Z', now)).toMatch(/^today at 11:45/);
    expect(describeSendTime('2027-01-05T05:15:00.000Z', now)).toMatch(/^tomorrow at 12:15/);
    expect(describeSendTime('2027-01-08T13:00:00.000Z', now)).toMatch(/Fri.*8.* at 8:00/);
    expect(describeSendTime('2028-01-08T13:00:00.000Z', now)).toMatch(/2028.* at 8:00/);
  });
});
