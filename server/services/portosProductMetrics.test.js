import { describe, it, expect } from 'vitest';
import { computeUnifiedStreak, hasPostActivityOnDay } from '../lib/post/postStreak.js';
import {
  summarizePostEngagement,
  summarizeCreativeFeedback,
  buildProductActions,
  toProductMetricsAggregate,
} from './portosProductMetrics.js';

const timezone = 'UTC';
const today = '2026-08-24';

describe('summarizePostEngagement', () => {
  it('combines scored and training activity without losing feature-specific counts', () => {
    const result = summarizePostEngagement({
      timezone,
      today,
      sessions: [{ startedAt: '2026-08-23T12:00:00.000Z', date: '2026-08-23' }],
      trainingEntries: [{ timestamp: '2026-08-22T12:00:00.000Z', date: '2026-08-22' }],
    });

    expect(result).toMatchObject({
      status: 'ok',
      completedToday: false,
      firstActiveDate: '2026-08-22',
      lastActiveDate: '2026-08-23',
      daysSinceActivity: 1,
      // Two active days out of the three since POST was first used.
      adherenceLast30Percent: 67,
      currentStreak: 2,
      activeDaysLast7: 2,
      scoredSessionsLast7: 1,
      trainingEntriesLast7: 1,
    });
  });

  it('counts training as today activity and returns an explicit invalid-day sentinel', () => {
    expect(summarizePostEngagement({ timezone, today, sessions: [], trainingEntries: [
      { date: today, timestamp: `${today}T08:00:00.000Z` },
    ] }).completedToday).toBe(true);
    expect(summarizePostEngagement({ timezone, today: null })).toEqual({
      status: 'unavailable',
      reason: 'missing-local-day',
    });
  });

  it('agrees with computeUnifiedStreak and hasPostActivityOnDay on scored-only, training-only, and inactive days', () => {
    const laTz = 'America/Los_Angeles';
    const laToday = '2026-07-17';
    const cases = [
      { sessions: [{ date: '2026-07-17', startedAt: '2026-07-18T04:00:00.000Z' }], trainingEntries: [], expected: true },
      { sessions: [], trainingEntries: [{ date: '2026-07-18', timestamp: '2026-07-18T04:00:00.000Z' }], expected: true },
      { sessions: [], trainingEntries: [], expected: false },
    ];
    for (const { sessions, trainingEntries, expected } of cases) {
      const engagement = summarizePostEngagement({ timezone: laTz, today: laToday, sessions, trainingEntries });
      const unified = computeUnifiedStreak(sessions, trainingEntries, laToday, laTz);
      const handled = hasPostActivityOnDay(sessions, trainingEntries, laToday, laTz);
      expect(engagement.completedToday).toBe(expected);
      expect(unified.completedToday).toBe(expected);
      expect(handled).toBe(expected);
    }
  });
});

describe('summarizeCreativeFeedback', () => {
  it('counts only completed successful projects', () => {
    const result = summarizeCreativeFeedback({
      now: new Date(`${today}T12:00:00.000Z`),
      commissions: [{
        id: 'commission-example',
        name: 'Example Nightly Commission',
        runs: [
          { id: 'run-old', projectId: 'project-old', ranAt: '2026-08-20T02:00:00.000Z', status: 'started' },
          { id: 'run-rated', projectId: 'project-rated', ranAt: '2026-08-23T02:00:00.000Z', status: 'started' },
          { id: 'run-future', projectId: 'project-future', ranAt: '2026-08-25T02:00:00.000Z', status: 'started' },
          { id: 'run-failed', projectId: 'project-failed', ranAt: '2026-08-22T02:00:00.000Z', status: 'failed' },
          { id: 'run-active', projectId: 'project-active', ranAt: '2026-08-21T02:00:00.000Z', status: 'started' },
        ],
        feedback: [{ runId: 'run-rated', rating: 'up', at: '2026-08-23T10:00:00.000Z' }],
      }],
      projects: [
        { id: 'project-old', status: 'complete' },
        { id: 'project-rated', status: 'complete' },
        { id: 'project-future', status: 'complete' },
        { id: 'project-failed', status: 'complete' },
        { id: 'project-active', status: 'rendering' },
      ],
    });

    expect(result).toMatchObject({
      status: 'ok',
      configuredCount: 1,
      completedRenders: 2,
      reviewedRenders: 1,
      unreviewedRenders: 1,
      oldestUnreviewedAgeDays: 4,
      feedbackCoveragePercent: 50,
    });
  });

});

describe('buildProductActions', () => {
  it('offers the daily POST, and nothing for unrated creative work', () => {
    const actions = buildProductActions({
      post: {
        status: 'ok', completedToday: false, daysSinceActivity: 30,
        activeDaysLast7: 2, currentStreak: 1, today,
      },
      creativeCommissions: {
        status: 'ok', unreviewedRenders: 1, oldestUnreviewedAgeDays: 4, feedbackCoveragePercent: 0,
      },
    });

    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      type: 'post_engagement',
      // A long break does not raise it.
      severity: 'normal',
      link: '/post/launcher',
      featureId: 'post',
      featureLabel: 'POST',
      required: false,
      isRecommendation: true,
      occurrence: today,
    });
  });

  it('does not create actions from unavailable metrics', () => {
    expect(buildProductActions({
      post: { status: 'unavailable' },
      creativeCommissions: { status: 'unavailable' },
    })).toEqual([]);
  });
});

describe('toProductMetricsAggregate', () => {
  it('keeps user-facing action details out of the Layered Intelligence payload', () => {
    const result = toProductMetricsAggregate({
      today,
      post: { status: 'ok', completedToday: false },
      creativeCommissions: {
        status: 'ok',
        unreviewedRenders: 1,
      },
      actions: [{ title: 'Daily POST', link: '/post/launcher' }],
    });

    expect(result).toEqual({
      today,
      post: { status: 'ok', completedToday: false },
      creativeCommissions: { status: 'ok', unreviewedRenders: 1 },
    });
  });

  it('omits disabled features from the intelligence aggregate', () => {
    const result = toProductMetricsAggregate({
      today,
      post: { status: 'disabled', reason: 'instance-feature-disabled' },
      creativeCommissions: { status: 'unavailable', reason: 'creative-read-failed' },
    });

    expect(result).toEqual({
      today,
      creativeCommissions: { status: 'unavailable', reason: 'creative-read-failed' },
    });
  });
});
