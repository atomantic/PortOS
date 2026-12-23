import { describe, expect, it } from 'vitest';
import {
  PORTOS_METRICS_SCHEMA,
  PORTOS_METRICS_VERSION,
  buildDailySeries,
  buildPortosMetricsReport,
  summarizeDomainTrends,
  summarizeMemory,
} from './report.js';

const today = '2026-08-30';
const okPost = { status: 'ok', today, completedToday: true, activeDaysLast30: 2, adherenceLast30Percent: 100 };
const creative = { status: 'ok', unreviewedRenders: 1, pendingReviews: [{ commissionName: 'Private brief' }] };

describe('summarizeDomainTrends', () => {
  it('compares the last two weeks with the two before and keeps idle domains visible', () => {
    const trends = summarizeDomainTrends({
      math: [
        { date: '2026-08-10', score: 60 },
        { date: '2026-08-12', score: 70 },
        { date: '2026-08-25', score: 80 },
        { date: '2026-08-30', score: 90 },
      ],
      memory: [{ date: '2026-08-01', score: 50 }],
      undefined: [{ date: '2026-08-30', score: 10 }],
    }, today);
    expect(trends).toEqual([
      { domain: 'math', recentScore: 85, priorScore: 65, change: 20, recentDays: 2 },
      { domain: 'memory', recentScore: null, priorScore: null, change: null, recentDays: 0 },
    ]);
  });
});

describe('summarizeMemory', () => {
  it('reports counts and mastery without item titles', () => {
    const memory = summarizeMemory([
      { id: 'a', title: 'Private poem', overallPct: 40, dueCount: 1 },
      { id: 'b', title: 'Another', overallPct: 80, dueCount: 0 },
    ]);
    expect(memory).toEqual({ items: 2, due: 1, averageMasteryPct: 60 });
  });
});

describe('buildDailySeries', () => {
  it('fills every day in the window, oldest first', () => {
    const series = buildDailySeries([{ date: today, score: 72, minutes: 9, sessions: 1 }], today, 3);
    expect(series).toEqual([
      { date: '2026-08-28', postActive: false, postScore: null, postMinutes: 0 },
      { date: '2026-08-29', postActive: false, postScore: null, postMinutes: 0 },
      { date: today, postActive: true, postScore: 72, postMinutes: 9 },
    ]);
  });
});

describe('buildPortosMetricsReport', () => {
  const progress = {
    totals: { minutesTrained: 42 },
    series: { byDay: [{ date: today, score: 72, minutes: 9, sessions: 1 }], byDomain: {} },
    mastery: { memoryItems: [], reviews: { retentionPct: 75 } },
  };

  it('builds a versioned aggregate report and drops record names', () => {
    const report = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress,
      generatedAt: '2026-08-30T12:00:00.000Z',
    });
    expect(report).toMatchObject({
      schema: PORTOS_METRICS_SCHEMA,
      version: PORTOS_METRICS_VERSION,
      today,
      post: { status: 'ok', adherenceLast30Percent: 100, learning: { status: 'ok', minutesLast30: 42, skillRetentionPct: 75 } },
    });
    expect(report.daily).toHaveLength(30);
    const outputs = { mediaGen: { status: 'unavailable', reason: 'mediaGen-read-failed' } };
    expect(buildPortosMetricsReport({ engagement: { today, post: okPost }, progress, outputs }).outputs).toBe(outputs);
    expect(JSON.stringify(report)).not.toContain('Private brief');
  });

  it('keeps disabled and failed reads distinct from empty history', () => {
    const disabled = buildPortosMetricsReport({
      engagement: { today, post: { status: 'disabled' }, creativeCommissions: creative },
      progress: null,
    });
    expect(disabled.post).toEqual({ status: 'disabled' });
    expect(disabled.daily).toEqual([]);

    const learningFailed = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: null,
    });
    expect(learningFailed.post.learning).toEqual({ status: 'unavailable', reason: 'post-progress-read-failed' });

    const unreadable = buildPortosMetricsReport({
      engagement: { today, post: { status: 'unavailable', reason: 'post-read-failed' }, creativeCommissions: creative },
      progress: null,
    });
    expect(unreadable.post).toEqual({ status: 'unavailable', reason: 'post-read-failed' });
  });
});
