import { describe, expect, it } from 'vitest';
import {
  PORTOS_METRICS_SCHEMA,
  PORTOS_METRICS_VERSION,
  buildDailySeries,
  buildPortosMetricsReport,
  summarizeBenchmark,
  summarizeDifficulty,
  summarizeDomainTrends,
  summarizeDrillTrends,
  summarizeMemory,
  summarizeRecallHorizons,
  summarizeSkillRetention,
  summarizeTransfer,
} from './report.js';
import { POST_BENCHMARK_DOMAINS } from '../../lib/post/postDrillTypes.js';
import { POST_BENCHMARK_PROTOCOL } from '../meatspace/postBenchmark.js';

const today = '2026-08-30';
const okPost = { status: 'ok', today, completedToday: true, activeDaysLast30: 2, adherenceLast30Percent: 100 };
const creative = { status: 'ok', unreviewedRenders: 1 };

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

describe('summarizeDrillTrends', () => {
  it('summarizes built-in drill enums over 14-day windows and drops non-enum keys', () => {
    const trends = summarizeDrillTrends({
      multiplication: [
        { date: '2026-08-10', score: 70 },
        { date: '2026-08-25', score: 80 },
        { date: '2026-08-30', score: 90 },
      ],
      'n-back': [{ date: '2026-08-01', score: 60 }],
      'private-user-drill-name': [{ date: '2026-08-30', score: 100 }],
    }, today);
    expect(trends).toEqual([
      { drill: 'multiplication', recentScore: 85, priorScore: 70, change: 15, recentDays: 2 },
      { drill: 'n-back', recentScore: null, priorScore: null, change: null, recentDays: 0 },
    ]);
  });
});

describe('summarizeDifficulty', () => {
  it('exposes level and floorLevel for ladders and filters cognitive keys by built-in enum', () => {
    expect(summarizeDifficulty({
      multiplication: { level: 3, floorLevel: 2, description: '2x2-digit' },
      powers: { level: 2, floorLevel: 1, description: 'Double up' },
      appliedNumeracy: { level: 2, floorLevel: 1, levels: [] },
      cognitive: {
        'n-back': { level: 4, floorLevel: 3, label: 'ignored' },
        'custom-secret-key': { level: 9, floorLevel: 9 },
      },
    })).toEqual({
      multiplication: { level: 3, floorLevel: 2 },
      powers: { level: 2, floorLevel: 1 },
      appliedNumeracy: { level: 2, floorLevel: 1 },
      cognitive: { 'n-back': { level: 4, floorLevel: 3 } },
    });

    expect(summarizeDifficulty({ appliedNumeracy: { level: null, floorLevel: null } })).toEqual({
      multiplication: null,
      powers: null,
      appliedNumeracy: { level: null, floorLevel: null },
      cognitive: {},
    });
  });
});

describe('summarizeRecallHorizons', () => {
  it('summarizes [7, 30, 90] skill stages, [1, 3, 7, 30, 90] learn intervals, and 30/90d memory checks', () => {
    const horizons = summarizeRecallHorizons({
      reviews: {
        windowDays: 90,
        trackedCount: 4,
        dueCount: 1,
        retentionPct: 80,
        states: { fresh: 1, due: 1, 'needs-refresh': 1, permanent: 1 },
        stages: [
          { intervalDays: 7, tracked: 2, due: 1, reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
          { intervalDays: 30, tracked: 1, due: 0, reviewsTaken: 1, reviewsPassed: 0, retentionPct: 0 },
          { intervalDays: 90, tracked: 1, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
        ],
      },
      newMaterial: {
        windowDays: 30,
        intervals: [
          { intervalDays: 1, cards: 4, reviews: 5, passed: 4, recallPct: 80 },
          { intervalDays: 7, cards: 2, reviews: 2, passed: 2, recallPct: 100 },
        ],
      },
      memoryItems: [{ id: 'm1', title: 'Private Poem Title', overallPct: 90, dueCount: 0 }],
      delayedRecall: { reviews: 2, recallPct: 75 },
      delayedRecall90: { reviews: 5, recallPct: 82 },
    });

    expect(horizons.skills).toEqual({
      status: 'ok',
      windowDays: 90,
      trackedCount: 4,
      dueCount: 1,
      retentionPct: 80,
      states: { fresh: 1, due: 1, 'needs-refresh': 1, permanent: 1 },
      stages: [
        { intervalDays: 7, tracked: 2, due: 1, reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
        { intervalDays: 30, tracked: 1, due: 0, reviewsTaken: 1, reviewsPassed: 0, retentionPct: 0 },
        { intervalDays: 90, tracked: 1, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      ],
    });
    expect(horizons.learn).toEqual({
      status: 'ok',
      windowDays: 30,
      intervals: [
        { intervalDays: 1, cards: 4, reviews: 5, passed: 4, recallPct: 80 },
        { intervalDays: 3, cards: 0, reviews: 0, passed: 0, recallPct: null },
        { intervalDays: 7, cards: 2, reviews: 2, passed: 2, recallPct: 100 },
        { intervalDays: 30, cards: 0, reviews: 0, passed: 0, recallPct: null },
        { intervalDays: 90, cards: 0, reviews: 0, passed: 0, recallPct: null },
      ],
    });
    expect(horizons.memory).toEqual({
      status: 'ok',
      horizons: [
        { windowDays: 30, reviews: 2, recallPct: 75 },
        { windowDays: 90, reviews: 5, recallPct: 82 },
      ],
    });
  });

  it('marks unreadable backing stores as unavailable with explicit reasons', () => {
    const horizons = summarizeRecallHorizons({
      reviews: null,
      newMaterial: null,
      memoryItems: null,
      delayedRecall: null,
      delayedRecall90: null,
    });
    expect(horizons).toEqual({
      skills: { status: 'unavailable', reason: 'review-schedule-read-failed' },
      learn: { status: 'unavailable', reason: 'learn-cards-read-failed' },
      memory: { status: 'unavailable', reason: 'memory-items-read-failed' },
    });
  });
});

describe('summarizeBenchmark', () => {
  it('computes sessions, firstDate, latestDate, latestScore, deltaFromFirst, excludedCount, and allowlisted byDomain', () => {
    expect(summarizeBenchmark({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v2',
      byDay: [
        { date: '2026-07-05', score: 70, sessions: 1 },
        { date: '2026-08-20', score: 84, sessions: 2 },
      ],
      byDomain: {
        'mental-math': [
          { date: '2026-07-05', score: 68, sessions: 1 },
          { date: '2026-08-20', score: 82, sessions: 2 },
        ],
        cognitive: [
          { date: '2026-07-05', score: 72, sessions: 1 },
          { date: '2026-08-20', score: 86, sessions: 2 },
        ],
        'private-secret-domain': [
          { date: '2026-07-05', score: 10, sessions: 1 },
          { date: '2026-08-20', score: 99, sessions: 1 },
        ],
      },
      excludedCount: 3,
    })).toEqual({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v2',
      sessions: 3,
      firstDate: '2026-07-05',
      latestDate: '2026-08-20',
      latestScore: 84,
      deltaFromFirst: 14,
      excludedCount: 3,
      byDomain: {
        'mental-math': { sessions: 3, latestScore: 82, deltaFromFirst: 14 },
        cognitive: { sessions: 3, latestScore: 86, deltaFromFirst: 14 },
      },
    });

    expect(summarizeBenchmark({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v2',
      byDay: [{ date: '2026-08-20', score: 84, sessions: 1 }],
      byDomain: {
        'mental-math': [{ date: '2026-08-20', score: 86, count: 1 }],
        cognitive: [{ date: '2026-08-20', score: 82, count: 1 }],
      },
      excludedCount: 0,
    })).toEqual({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v2',
      sessions: 1,
      firstDate: '2026-08-20',
      latestDate: '2026-08-20',
      latestScore: 84,
      deltaFromFirst: null,
      excludedCount: 0,
      byDomain: {
        'mental-math': { sessions: 1, latestScore: 86, deltaFromFirst: null },
        cognitive: { sessions: 1, latestScore: 82, deltaFromFirst: null },
      },
    });

    expect(summarizeBenchmark({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v2',
      byDay: [],
      excludedCount: 2,
    })).toEqual({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v2',
      sessions: 0,
      firstDate: null,
      latestDate: null,
      latestScore: null,
      deltaFromFirst: null,
      excludedCount: 2,
      byDomain: {
        'mental-math': { sessions: 0, latestScore: null, deltaFromFirst: null },
        cognitive: { sessions: 0, latestScore: null, deltaFromFirst: null },
      },
    });

    expect(summarizeBenchmark(null)).toBeNull();
  });

  it('keeps POST_BENCHMARK_DOMAINS aligned with POST_BENCHMARK_PROTOCOL domains', () => {
    const protocolDomains = [...new Set(POST_BENCHMARK_PROTOCOL.forms.flatMap((form) => form.tasks.map((task) => task.domain)))];
    expect(POST_BENCHMARK_DOMAINS).toEqual(protocolDomains);
  });
});

describe('summarizeTransfer', () => {
  const twoDayBenchmark = summarizeBenchmark({
    protocolId: 'post-foundation-battery',
    protocolVersion: 1,
    scorerVersion: 'post-deterministic-v2',
    byDay: [
      { date: '2026-07-01', score: 70, sessions: 1 },
      { date: '2026-08-20', score: 82, sessions: 1 },
    ],
    byDomain: {
      'mental-math': [
        { date: '2026-07-01', score: 70, sessions: 1 },
        { date: '2026-08-20', score: 86, sessions: 1 },
      ],
      cognitive: [
        { date: '2026-07-01', score: 70, sessions: 1 },
        { date: '2026-08-20', score: 78, sessions: 1 },
      ],
    },
    excludedCount: 0,
  });

  it('computes domain deltas, trained domain count, both-improved flag, and untrained domain transfer delta when trained in only one domain', () => {
    // Trained only mental-math and memory (+ unknown domain dropped); cognitive is untrained.
    expect(summarizeTransfer(twoDayBenchmark, {
      fromDate: '2026-07-01',
      toDate: '2026-08-20',
      byDomain: {
        'mental-math': 4,
        memory: 2,
        'private-user-domain': 9,
      },
    })).toEqual({
      benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
      trainedDomainsCount: 2,
      bothBenchmarkDomainsImproved: true,
      untrainedDomainBenchmarkDelta: 8,
    });

    // When both benchmark domains were trained, untrainedDomainBenchmarkDelta is null.
    expect(summarizeTransfer(twoDayBenchmark, {
      fromDate: '2026-07-01',
      toDate: '2026-08-20',
      byDomain: {
        'mental-math': 4,
        cognitive: 3,
      },
    })).toEqual({
      benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
      trainedDomainsCount: 2,
      bothBenchmarkDomainsImproved: true,
      untrainedDomainBenchmarkDelta: null,
    });
  });

  it('handles benchmark-only runs with zero non-benchmark training without classifying benchmark domains as trained', () => {
    expect(summarizeTransfer(twoDayBenchmark, {
      fromDate: '2026-07-01',
      toDate: '2026-08-20',
      byDomain: {},
    })).toEqual({
      benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
      trainedDomainsCount: 0,
      bothBenchmarkDomainsImproved: true,
      untrainedDomainBenchmarkDelta: 12,
    });
  });

  it('returns null exposure metrics when exposure/history cannot be established or fewer than two benchmark days exist', () => {
    // Missing/null exposure on a valid two-day benchmark -> deltas remain, exposure metrics are null.
    expect(summarizeTransfer(twoDayBenchmark, null)).toEqual({
      benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
      trainedDomainsCount: null,
      bothBenchmarkDomainsImproved: true,
      untrainedDomainBenchmarkDelta: null,
    });

    // Mismatched interval dates -> exposure cannot be established for this baseline-to-retest span.
    expect(summarizeTransfer(twoDayBenchmark, {
      fromDate: '2026-07-21',
      toDate: '2026-08-20',
      byDomain: { 'mental-math': 2 },
    })).toEqual({
      benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
      trainedDomainsCount: null,
      bothBenchmarkDomainsImproved: true,
      untrainedDomainBenchmarkDelta: null,
    });

    const emptyBenchmark = summarizeBenchmark({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v2',
      byDay: [],
      byDomain: {},
      excludedCount: 0,
    });
    expect(summarizeTransfer(emptyBenchmark, {
      fromDate: '2026-07-01',
      toDate: '2026-08-20',
      byDomain: { 'mental-math': 2 },
    })).toEqual({
      benchmarkDomainDeltas: { 'mental-math': null, cognitive: null },
      trainedDomainsCount: null,
      bothBenchmarkDomainsImproved: null,
      untrainedDomainBenchmarkDelta: null,
    });

    expect(summarizeTransfer(null, null)).toEqual({
      benchmarkDomainDeltas: { 'mental-math': null, cognitive: null },
      trainedDomainsCount: null,
      bothBenchmarkDomainsImproved: null,
      untrainedDomainBenchmarkDelta: null,
    });
  });

  it('reports bothBenchmarkDomainsImproved as false when one domain did not improve', () => {
    const mixed = summarizeBenchmark({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v2',
      byDay: [
        { date: '2026-07-01', score: 75, sessions: 1 },
        { date: '2026-08-20', score: 75, sessions: 1 },
      ],
      byDomain: {
        'mental-math': [
          { date: '2026-07-01', score: 70, sessions: 1 },
          { date: '2026-08-20', score: 80, sessions: 1 },
        ],
        cognitive: [
          { date: '2026-07-01', score: 80, sessions: 1 },
          { date: '2026-08-20', score: 70, sessions: 1 },
        ],
      },
      excludedCount: 0,
    });
    expect(summarizeTransfer(mixed, {
      fromDate: '2026-07-01',
      toDate: '2026-08-20',
      byDomain: { 'mental-math': 2 },
    })).toEqual({
      benchmarkDomainDeltas: { 'mental-math': 10, cognitive: -10 },
      trainedDomainsCount: 1,
      bothBenchmarkDomainsImproved: false,
      untrainedDomainBenchmarkDelta: -10,
    });
  });
});

describe('summarizeMemory', () => {
  it('reports counts and mastery without item titles, preserving real zeros and unavailable states', () => {
    const memory = summarizeMemory([
      { id: 'a', title: 'Private poem', overallPct: 40, dueCount: 1 },
      { id: 'b', title: 'Another', overallPct: 80, dueCount: 0 },
    ]);
    expect(memory).toEqual({ status: 'ok', items: 2, due: 1, averageMasteryPct: 60 });
  });

  it('distinguishes unavailable memory data from an empty memory list', () => {
    expect(summarizeMemory(null)).toEqual({ status: 'unavailable', reason: 'memory-items-read-failed' });
    expect(summarizeMemory(undefined)).toEqual({ status: 'unavailable', reason: 'memory-items-read-failed' });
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
    series: {
      byDay: [{ date: today, score: 72, minutes: 9, sessions: 1 }],
      byDomain: {
        'mental-math': [{ date: today, score: 90 }],
      },
      byDrill: {
        multiplication: [{ date: today, score: 92 }],
        'Secret custom drill': [{ date: today, score: 100 }],
      },
      benchmark: {
        protocolId: 'post-foundation-battery',
        protocolVersion: 1,
        scorerVersion: 'post-deterministic-v2',
        byDay: [
          { date: '2026-07-10', score: 76, sessions: 1 },
          { date: today, score: 88, sessions: 1 },
        ],
        byDomain: {
          'mental-math': [
            { date: '2026-07-10', score: 74, sessions: 1 },
            { date: today, score: 90, sessions: 1 },
          ],
          cognitive: [
            { date: '2026-07-10', score: 78, sessions: 1 },
            { date: today, score: 86, sessions: 1 },
          ],
          'Secret benchmark domain': [
            { date: '2026-07-10', score: 50, sessions: 1 },
            { date: today, score: 100, sessions: 1 },
          ],
        },
        excludedCount: 1,
        trainingExposure: {
          fromDate: '2026-07-10',
          toDate: today,
          byDomain: {
            'mental-math': 3,
            'Secret exposure domain': 2,
          },
        },
      },
    },
    mastery: {
      multiplication: { level: 2, floorLevel: 1, description: 'Secret note' },
      powers: { level: 1, floorLevel: 0 },
      appliedNumeracy: { level: 2, floorLevel: 1 },
      cognitive: { 'n-back': { level: 3, floorLevel: 2 } },
      memoryItems: [{ id: 'm1', title: 'Top Secret Memory Title', overallPct: 80, dueCount: 1 }],
      reviews: {
        windowDays: 90,
        trackedCount: 1,
        dueCount: 0,
        retentionPct: 75,
        skills: [{ skillId: 'multiplication:L0', label: 'Private Skill Label' }],
        states: { fresh: 1, due: 0, 'needs-refresh': 0, permanent: 0 },
        stages: [{ intervalDays: 7, tracked: 1, due: 0, reviewsTaken: 4, reviewsPassed: 3, retentionPct: 75 }],
      },
      delayedRecall: { reviews: 1, recallPct: 90 },
      delayedRecall90: { reviews: 2, recallPct: 85 },
      newMaterial: {
        windowDays: 30,
        cardsAdded: 3,
        reviews: 5,
        recallPct: 80,
        cardsCheckedAt7Days: 2,
        cardsRetainedAt7Days: 2,
        deckTitle: 'Private Deck Title',
        prompt: 'Private Card Prompt',
        answer: 'Private Card Answer',
        notes: 'Private User Note',
        intervals: [{ intervalDays: 1, cards: 2, reviews: 3, passed: 2, recallPct: 67 }],
      },
    },
  };

  it('builds a versioned aggregate report with additive v1 rollups and drops personal content', () => {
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
          memory: { status: 'ok', items: 1, due: 1, averageMasteryPct: 80, delayedRecallPct: 90, delayedRecallReviews: 1 },
          skillRetention: { status: 'ok', retentionPct: 75 },
          skillRetentionPct: 75,
          drills: [{ drill: 'multiplication', recentScore: 92, priorScore: null, change: null, recentDays: 1 }],
          difficulty: {
            multiplication: { level: 2, floorLevel: 1 },
            powers: { level: 1, floorLevel: 0 },
            appliedNumeracy: { level: 2, floorLevel: 1 },
            cognitive: { 'n-back': { level: 3, floorLevel: 2 } },
          },
          benchmark: {
            protocolId: 'post-foundation-battery',
            protocolVersion: 1,
            scorerVersion: 'post-deterministic-v2',
            sessions: 2,
            firstDate: '2026-07-10',
            latestDate: today,
            latestScore: 88,
            deltaFromFirst: 12,
            excludedCount: 1,
            byDomain: {
              'mental-math': { sessions: 2, latestScore: 90, deltaFromFirst: 16 },
              cognitive: { sessions: 2, latestScore: 86, deltaFromFirst: 8 },
            },
          },
          transfer: {
            benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
            trainedDomainsCount: 1,
            bothBenchmarkDomainsImproved: true,
            untrainedDomainBenchmarkDelta: 8,
          },
        },
      },
    });
    expect(report.daily).toHaveLength(30);
    const outputs = { mediaGen: { status: 'unavailable', reason: 'mediaGen-read-failed' } };
    expect(buildPortosMetricsReport({ engagement: { today, post: okPost }, progress, outputs }).outputs).toBe(outputs);

    const serialized = JSON.stringify(report);
    for (const forbidden of [
      'Private brief',
      'Top Secret Memory Title',
      'Private Deck Title',
      'Private Card Prompt',
      'Private Card Answer',
      'Private User Note',
      'Private Skill Label',
      'Secret custom drill',
      'Secret benchmark domain',
      'Secret exposure domain',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    // When trainingExposure is absent, buildPortosMetricsReport does NOT fall back to windowed series.byDomain.
    const withoutExposure = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: {
        ...progress,
        series: {
          ...progress.series,
          benchmark: { ...progress.series.benchmark, trainingExposure: null },
        },
      },
      generatedAt: '2026-08-30T12:00:00.000Z',
    });
    expect(withoutExposure.post.learning.transfer).toEqual({
      benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
      trainedDomainsCount: null,
      bothBenchmarkDomainsImproved: true,
      untrainedDomainBenchmarkDelta: null,
    });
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

  it('keeps partial unavailable sub-stores consistent across summary fields and recall horizons, while preserving real zeros', () => {
    const partial = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: {
        ...progress,
        mastery: {
          ...progress.mastery,
          memoryItems: null,
          delayedRecall: null,
          delayedRecall90: null,
          reviews: null,
        },
      },
    });
    expect(partial.post.learning.memory).toEqual({ status: 'unavailable', reason: 'memory-items-read-failed' });
    expect(partial.post.learning.skillRetention).toEqual({ status: 'unavailable', reason: 'review-schedule-read-failed' });
    expect(partial.post.learning.skillRetentionPct).toBeNull();
    expect(partial.post.learning.recallHorizons.memory).toEqual({ status: 'unavailable', reason: 'memory-items-read-failed' });
    expect(partial.post.learning.recallHorizons.skills).toEqual({ status: 'unavailable', reason: 'review-schedule-read-failed' });

    const empty = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: {
        ...progress,
        mastery: {
          ...progress.mastery,
          memoryItems: [],
          delayedRecall: { reviews: 0, recallPct: null },
          delayedRecall90: { reviews: 0, recallPct: null },
          reviews: { windowDays: 90, trackedCount: 0, dueCount: 0, retentionPct: null, states: { fresh: 0, due: 0, 'needs-refresh': 0, permanent: 0 }, stages: [] },
        },
      },
    });
    expect(empty.post.learning.memory).toEqual({
      status: 'ok',
      items: 0,
      due: 0,
      averageMasteryPct: null,
      delayedRecallPct: null,
      delayedRecallReviews: 0,
    });
    expect(empty.post.learning.skillRetention).toEqual({ status: 'ok', retentionPct: null });
    expect(empty.post.learning.recallHorizons.memory.status).toBe('ok');
    expect(empty.post.learning.recallHorizons.skills.status).toBe('ok');
  });
});
