import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toDateTimeInput } from './dateTimeInput.js';

// New York leaves standard time on 2027-03-14 at 2:00 and returns on 2027-11-07 at 2:00.
describe('toDateTimeInput', () => {
  beforeEach(() => vi.stubEnv('TZ', 'America/New_York'));
  afterEach(() => vi.unstubAllEnvs());

  it.each([null, undefined, ''])('returns an empty value for an absent value (%j)', value => {
    expect(toDateTimeInput(value)).toBe('');
    expect(toDateTimeInput(value, { seconds: true })).toBe('');
  });

  it('treats epoch 0 as a real instant, not an absent one', () => {
    expect(toDateTimeInput(0)).toBe('1969-12-31T19:00');
  });

  it.each(['not a date', new Date('nope'), Number.NaN])('returns an empty value for an invalid value (%s)', value => {
    expect(toDateTimeInput(value)).toBe('');
    expect(toDateTimeInput(value, { seconds: true })).toBe('');
  });

  it('omits seconds by default and keeps them with { seconds: true }', () => {
    const iso = '2027-06-01T13:05:09.000Z'; // 09:05:09 EDT
    expect(toDateTimeInput(iso)).toBe('2027-06-01T09:05');
    expect(toDateTimeInput(iso, { seconds: true })).toBe('2027-06-01T09:05:09');
    expect(toDateTimeInput(new Date(iso), { seconds: true })).toBe('2027-06-01T09:05:09');
  });

  it('reads the wall clock on each side of the spring change', () => {
    expect(toDateTimeInput('2027-03-14T06:30:45.000Z', { seconds: true })).toBe('2027-03-14T01:30:45');
    expect(toDateTimeInput('2027-03-14T07:30:00.000Z')).toBe('2027-03-14T03:30');
  });

  it('reads the wall clock on each side of the autumn change', () => {
    expect(toDateTimeInput('2027-11-07T05:30:00.000Z')).toBe('2027-11-07T01:30');
    expect(toDateTimeInput('2027-11-07T07:30:00.000Z', { seconds: true })).toBe('2027-11-07T02:30:00');
  });
});
