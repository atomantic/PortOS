import { describe, expect, it } from 'vitest';
import {
  PORTOS_METRICS_SCHEMA,
  PORTOS_METRICS_VERSION,
  buildDailySeries,
  buildPortosMetricsReport,
  summarizeDomainTrends,
  summarizeMemory,
  summarizeSkillRetention,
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
    expect(memory).toEqual({ status: 'ok', items: 2, due: 1, averageMasteryPct: 60 });
  });

  it('distinguishes unavailable memory data from an empty memory list', () => {
    expect(summarizeMemory(null)).toEqual({ status: 'unavailable', reason: 'memory-items-read-failed' });
    expect(summarizeMemory([])).toEqual({ status: 'ok', items: 0, due: 0, averageMasteryPct: null });
  });
});

describe('summarizeSkillRetention', () => {
  it('distinguishes unavailable review data from a valid empty review report', () => {
    expect(summarizeSkillRetention(null)).toEqual({ status: 'unavailable', reason: 'review-schedule-read-failed' });
    expect(summarizeSkillRetention({ retentionPct: null })).toEqual({ status: 'ok', retentionPct: null });
    expect(summarizeSkillRetention({ retentionPct: 82 })).toEqual({ status: 'ok', retentionPct: 82 });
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
      post: {
        status: 'ok',
        adherenceLast30Percent: 100,
        learning: {
          status: 'ok',
          minutesLast30: 42,
          memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
          skillRetention: { status: 'ok', retentionPct: 75 },
          skillRetentionPct: 75,
        },
      },
    });
    expect(report.daily).toHaveLength(30);
    const outputs = { mediaGen: { status: 'unavailable', reason: 'mediaGen-read-failed' } };
    expect(buildPortosMetricsReport({ engagement: { today, post: okPost }, progress, outputs }).outputs).toBe(outputs);
    expect(JSON.stringify(report)).not.toContain('Private brief');
  });

  it('degrades only memory or skill retention when those sub-stores are null', () => {
    const memoryFailed = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: {
        ...progress,
        mastery: { memoryItems: null, delayedRecall: null, reviews: { retentionPct: 75 }, newMaterial: { windowDays: 30, cardsAdded: 2, reviews: 4, recallPct: 75, cardsCheckedAt7Days: 2, cardsRetainedAt7Days: 1 } },
      },
    });
    expect(memoryFailed.post.learning.status).toBe('ok');
    expect(memoryFailed.post.learning.minutesLast30).toBe(42);
    expect(memoryFailed.post.learning.memory).toEqual({ status: 'unavailable', reason: 'memory-items-read-failed' });
    expect(memoryFailed.post.learning.skillRetention).toEqual({ status: 'ok', retentionPct: 75 });
    expect(memoryFailed.post.learning.skillRetentionPct).toBe(75);
    expect(memoryFailed.daily).toHaveLength(30);

    const reviewsFailed = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: {
        ...progress,
        mastery: { memoryItems: [], delayedRecall: { reviews: 0, recallPct: null }, reviews: null },
      },
    });
    expect(reviewsFailed.post.learning.status).toBe('ok');
    expect(reviewsFailed.post.learning.skillRetention).toEqual({ status: 'unavailable', reason: 'review-schedule-read-failed' });
    expect(reviewsFailed.post.learning.skillRetentionPct).toBeNull();
    expect(reviewsFailed.post.learning.memory).toMatchObject({ status: 'ok', items: 0, due: 0 });
    expect(reviewsFailed.daily).toHaveLength(30);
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
