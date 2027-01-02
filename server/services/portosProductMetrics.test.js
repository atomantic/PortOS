import { describe, it, expect } from 'vitest';
import { computeUnifiedStreak, hasPostActivityOnDay } from '../lib/post/postStreak.js';
import {
  summarizePostEngagement,
  isPostBenchmarkDue,
  summarizeCreativeFeedback,
  buildProductActions,
  toProductMetricsAggregate,
} from './portosProductMetrics.js';
import { POST_BENCHMARK_PROTOCOL } from './meatspace/postBenchmark.js';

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

  it('excludes lapsed scored sessions (including zero-evidence manual saves) and lapsed training entries', () => {
    const sessions = [
      { id: 'completed-yesterday', startedAt: '2026-08-23T12:00:00.000Z', date: '2026-08-23', score: 85 },
      { id: 'lapsed-partial-today', startedAt: '2026-08-24T09:00:00.000Z', date: '2026-08-24', status: 'lapsed', score: 40 },
      {
        id: 'lapsed-zero-manual-save',
        startedAt: '2026-08-24T10:00:00.000Z',
        date: '2026-08-24',
        status: 'lapsed',
        score: 0,
        tasks: [{ module: 'mental-math', type: 'multiplication', score: 0, answeredCount: 0, questions: [] }],
      },
    ];
    const trainingEntries = [
      { id: 'lapsed-training-today', timestamp: '2026-08-24T11:00:00.000Z', date: '2026-08-24', status: 'lapsed' },
    ];

    const engagement = summarizePostEngagement({ timezone, today, sessions, trainingEntries });
    expect(engagement).toMatchObject({
      status: 'ok',
      completedToday: false,
      firstActiveDate: '2026-08-23',
      lastActiveDate: '2026-08-23',
      daysSinceActivity: 1,
      currentStreak: 1,
      longestStreak: 1,
      activeDaysLast7: 1,
      activeDaysLast30: 1,
      scoredSessionsLast7: 1,
      scoredSessionsLast30: 1,
      trainingEntriesLast7: 0,
      trainingEntriesLast30: 0,
    });
    expect(computeUnifiedStreak(sessions, trainingEntries, today, timezone)).toMatchObject({
      completedToday: false,
      current: 1,
      longest: 1,
      lastActiveDate: '2026-08-23',
    });
    expect(hasPostActivityOnDay(sessions, trainingEntries, today, timezone)).toBe(false);
  });

  it('excludes future-dated sessions and training entries on backdated snapshots', () => {
    const result = summarizePostEngagement({
      timezone,
      today: '2026-08-24',
      sessions: [
        { startedAt: '2026-08-22T12:00:00.000Z', date: '2026-08-22', score: 80 },
        { startedAt: '2026-08-25T12:00:00.000Z', date: '2026-08-25', score: 90 },
        { startedAt: '2026-08-26T12:00:00.000Z', date: '2026-08-26', score: 92 },
        { startedAt: '2026-08-27T12:00:00.000Z', date: '2026-08-27', score: 94 },
      ],
      trainingEntries: [
        { timestamp: '2026-08-28T12:00:00.000Z', date: '2026-08-28' },
      ],
    });

    expect(result).toMatchObject({
      status: 'ok',
      completedToday: false,
      firstActiveDate: '2026-08-22',
      lastActiveDate: '2026-08-22',
      daysSinceActivity: 2,
      currentStreak: 0,
      longestStreak: 1,
      activeDaysLast7: 1,
      activeDaysLast30: 1,
      adherenceLast30Percent: 33,
      scoredSessionsLast7: 1,
      scoredSessionsLast30: 1,
      trainingEntriesLast7: 0,
      trainingEntriesLast30: 0,
    });
  });

  it('returns null dates, null daysSinceActivity, and null adherence when all records occur after today', () => {
    const result = summarizePostEngagement({
      timezone,
      today: '2026-08-20',
      sessions: [
        { startedAt: '2026-08-22T12:00:00.000Z', date: '2026-08-22', score: 85 },
        { startedAt: '2026-08-23T12:00:00.000Z', date: '2026-08-23', score: 88 },
      ],
      trainingEntries: [
        { timestamp: '2026-08-24T12:00:00.000Z', date: '2026-08-24' },
      ],
    });

    expect(result).toMatchObject({
      status: 'ok',
      today: '2026-08-20',
      completedToday: false,
      firstActiveDate: null,
      lastActiveDate: null,
      daysSinceActivity: null,
      currentStreak: 0,
      longestStreak: 0,
      activeDaysLast7: 0,
      activeDaysLast30: 0,
      adherenceLast30Percent: null,
      scoredSessionsLast7: 0,
      scoredSessionsLast30: 0,
      trainingEntriesLast7: 0,
      trainingEntriesLast30: 0,
    });
  });

  it('excludes non-lapsed provably zero-evidence sessions from engagement, streaks, and adherence while preserving compact historical records', () => {
    const zeroEvidenceSession = {
      id: 'manual-zero',
      startedAt: '2026-08-24T12:00:00.000Z',
      date: '2026-08-24',
      score: 0,
      tasks: [{
        module: 'mental-math',
        type: 'multiplication',
        score: 0,
        answeredCount: 0,
        questions: [
          { prompt: '6 × 7', expected: 42, answered: null, correct: false, responseMs: 0 },
        ],
      }],
    };
    const compactYesterday = {
      id: 'compact-prev',
      startedAt: '2026-08-23T12:00:00.000Z',
      date: '2026-08-23',
      score: 0,
      tasks: [],
    };
    const sessions = [compactYesterday, zeroEvidenceSession];

    const engagement = summarizePostEngagement({ timezone, today: '2026-08-24', sessions, trainingEntries: [] });
    const unified = computeUnifiedStreak(sessions, [], '2026-08-24', timezone);
    const activeToday = hasPostActivityOnDay(sessions, [], '2026-08-24', timezone);

    expect(activeToday).toBe(false);
    expect(unified).toEqual({
      current: 1,
      longest: 1,
      lastActiveDate: '2026-08-23',
      completedToday: false,
    });
    expect(engagement).toMatchObject({
      status: 'ok',
      completedToday: false,
      firstActiveDate: '2026-08-23',
      lastActiveDate: '2026-08-23',
      daysSinceActivity: 1,
      currentStreak: 1,
      longestStreak: 1,
      activeDaysLast7: 1,
      activeDaysLast30: 1,
      adherenceLast30Percent: 50,
      scoredSessionsLast7: 1,
      scoredSessionsLast30: 1,
    });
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

  const now = new Date(`${today}T12:00:00.000Z`);
  const ranAt = '2026-08-23T02:00:00.000Z';

  it('counts each picture of an idea-set run as one render, reviewed by its own reaction', () => {
    const result = summarizeCreativeFeedback({
      now,
      commissions: [{
        id: 'commission-example',
        runs: [{ id: 'run-set', projectId: null, sketchIds: ['a', 'b', 'c'], ranAt, status: 'completed' }],
        // The copy of the idea's rating must not count it a second time.
        feedback: [{ runId: 'run-set', rating: 'up', at: ranAt }],
      }],
      sketches: [
        { run_id: 'run-set', rating: 'good', note: null },
        { run_id: 'run-set', rating: null, note: null },
        { run_id: 'run-set', rating: null, note: null },
      ],
    });

    expect(result).toMatchObject({ completedRenders: 3, reviewedRenders: 1, unreviewedRenders: 2, feedbackCoveragePercent: 33 });
  });

  it('counts a project run once when its finished work is also an idea', () => {
    const result = summarizeCreativeFeedback({
      now,
      commissions: [{
        id: 'commission-example',
        runs: [{ id: 'run-project', projectId: 'project-one', ranAt, status: 'started' }],
        // A reaction to the run and one to its idea.
        feedback: [{ runId: 'run-project', rating: 'up', at: ranAt }, { runId: 'run-project', rating: 'down', at: ranAt }],
      }],
      projects: [{ id: 'project-one', status: 'complete' }],
      sketches: [{ run_id: 'run-project', rating: 'bad', note: null }],
    });

    expect(result).toMatchObject({ completedRenders: 1, reviewedRenders: 1, unreviewedRenders: 0 });
  });
});

describe('isPostBenchmarkDue', () => {
  const compatibleBenchmark = {
    protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
    protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
    scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
    formId: 'a',
  };

  it('returns true when no compatible benchmark exists and both topics are enabled', () => {
    expect(isPostBenchmarkDue({
      sessions: [{ date: '2026-08-23', startedAt: '2026-08-23T12:00:00.000Z', score: 80 }],
      config: {},
      today,
      timezone,
    })).toBe(true);
  });

  it('returns false when a compatible benchmark ran within the 14-day cadence and true once 14 days pass', () => {
    expect(isPostBenchmarkDue({
      sessions: [{ date: '2026-08-24', startedAt: '2026-08-24T09:00:00.000Z', benchmark: compatibleBenchmark }],
      config: {},
      today,
      timezone,
    })).toBe(false);

    expect(isPostBenchmarkDue({
      sessions: [{ date: '2026-08-11', startedAt: '2026-08-11T09:00:00.000Z', benchmark: compatibleBenchmark }],
      config: {},
      today,
      timezone,
    })).toBe(false);

    expect(isPostBenchmarkDue({
      sessions: [{ date: '2026-08-10', startedAt: '2026-08-10T09:00:00.000Z', benchmark: compatibleBenchmark }],
      config: {},
      today,
      timezone,
    })).toBe(true);
  });

  it('fails closed when config is unavailable or required benchmark topics/modules are disabled', () => {
    expect(isPostBenchmarkDue({ sessions: [], config: null, today, timezone })).toBe(false);
    expect(isPostBenchmarkDue({ sessions: [], config: { topics: { math: { enabled: false } } }, today, timezone })).toBe(false);
    expect(isPostBenchmarkDue({ sessions: [], config: { topics: { cognitive: { enabled: false } } }, today, timezone })).toBe(false);
    expect(isPostBenchmarkDue({ sessions: [], config: { mentalMath: { enabled: false } }, today, timezone })).toBe(false);
    expect(isPostBenchmarkDue({ sessions: [], config: { cognitive: { enabled: false } }, today, timezone })).toBe(false);
  });
});

describe('buildProductActions', () => {
  it('offers the daily POST, and nothing for unrated creative work', () => {
    const actions = buildProductActions({
      post: {
        status: 'ok', completedToday: false, daysSinceActivity: 30,
        activeDaysLast7: 2, currentStreak: 1, today, benchmarkDue: true,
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
      benchmarkDue: true,
      occurrence: today,
      metadata: expect.objectContaining({ benchmarkDue: true }),
    });
  });

  it('defaults benchmarkDue to false when absent or false on post metrics', () => {
    const actions = buildProductActions({
      post: {
        status: 'ok', completedToday: false, daysSinceActivity: 1,
        activeDaysLast7: 2, currentStreak: 1, today,
      },
    });

    expect(actions[0]).toMatchObject({
      id: 'daily-post',
      benchmarkDue: false,
      metadata: expect.objectContaining({ benchmarkDue: false }),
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
  it('keeps user-facing action details out of the aggregate', () => {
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

  it('omits disabled features from the aggregate', () => {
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
