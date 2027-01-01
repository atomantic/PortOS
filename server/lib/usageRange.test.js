import { describe, it, expect } from 'vitest';
import { todayInTimezone } from './timezone.js';
import { resolveUsageRange } from './usageRange.js';

describe('resolveUsageRange', () => {
  it('counts period days back from today inclusive', () => {
    expect(resolveUsageRange({ period: '30d' }, '2026-03-10')).toEqual({ from: '2026-02-09', to: '2026-03-10' });
  });

  it.each([
    ['Australia/Sydney', '2026-12-15', '2026-12-09'],
    ['America/Los_Angeles', '2026-12-14', '2026-12-08'],
  ])('covers seven local days ending today in %s', (timezone, to, from) => {
    const today = todayInTimezone(timezone, new Date('2026-12-14T22:30:00Z'));
    expect(resolveUsageRange({ period: '7d' }, today)).toEqual({ from, to });
  });

  it('defaults to 7d when nothing is given', () => {
    expect(resolveUsageRange({}, '2026-03-10')).toEqual({ from: '2026-03-04', to: '2026-03-10' });
  });

  it('resolves period=all to an unbounded range', () => {
    expect(resolveUsageRange({ period: 'all' }, '2026-03-10')).toEqual({ from: null, to: null });
  });

  it('lets explicit dates win over period', () => {
    expect(resolveUsageRange({ period: '90d', from: '2026-01-01' }, '2026-03-10')).toEqual({ from: '2026-01-01', to: null });
    expect(resolveUsageRange({ from: '2026-01-01', to: '2026-02-01' }, '2026-03-10')).toEqual({ from: '2026-01-01', to: '2026-02-01' });
  });
});
