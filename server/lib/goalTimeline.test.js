import { describe, it, expect } from 'vitest';
import { goalStall, goalTimeline } from './goalTimeline.js';

describe('goalTimeline', () => {
  it('merges history and dated check-ins oldest first, one value per day', () => {
    expect(goalTimeline({
      createdDate: '2026-01-01',
      progressHistory: [{ date: '2026-03-01', value: 30, timestamp: '2026-03-01T12:00:00.000Z' }],
      checkIns: [
        { date: '2026-03-01', progressPct: 35 },
        { date: '2026-02-01', progressPct: 0 },
        { date: '2026-04-01', note: 'no number' },
        { id: 'ci-example', date: '2026-05-01', actualProgress: 90, note: 'assessed by PortOS' },
      ],
    })).toEqual({
      createdAt: '2026-01-01',
      points: [{ date: '2026-02-01', value: 0 }, { date: '2026-03-01', value: 35 }],
      lastUpdateAt: '2026-04-01',
    });
  });

  it('counts a logged entry as an update without a number', () => {
    const now = Date.now();
    const daysAgo = (days) => new Date(now - days * 86_400_000).toISOString();
    const goal = { createdAt: daysAgo(90), progressHistory: [{ date: daysAgo(40).slice(0, 10), value: 30, timestamp: daysAgo(40) }] };
    const logged = (days) => ({ ...goal, progressLog: [{ id: 'prog-1', date: daysAgo(days).slice(0, 10), note: 'Two hours', durationMinutes: 120 }] });
    expect(goalStall(goal).stalledAt).toBeLessThan(now);
    expect(goalStall(logged(0)).stalledAt).toBeGreaterThan(now);
    expect(goalStall(logged(21)).stalledAt).toBeLessThan(now);
    expect(goalTimeline(logged(0)).points).toEqual(goalTimeline(goal).points);
  });

  it('skips unusable dates and values instead of passing them on', () => {
    expect(goalTimeline({
      createdAt: 'not a date',
      createdDate: '2026-01-01',
      progressHistory: [{ value: 5 }, { date: 'soon', value: 6 }, null],
      checkIns: [{ date: '2026-02-01', progressPct: null }, { date: '', progressPct: 7 }],
    })).toEqual({ createdAt: '2026-01-01', points: [], lastUpdateAt: null });
    expect(goalTimeline({})).toEqual({ createdAt: null, points: [], lastUpdateAt: null });
  });
});
