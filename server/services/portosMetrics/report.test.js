import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/fileUtils.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-metrics-report-'),
}));
vi.mock('../../lib/paths.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-metrics-report-'),
}));

import { PATHS } from '../../lib/fileUtils.js';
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
  summarizeNewMaterial,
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
  it('compares the last two weeks with the two before, keeps idle built-in domains visible, and drops unknown domains', () => {
    const trends = summarizeDomainTrends({
      'mental-math': [
        { date: '2026-08-10', score: 60 },
        { date: '2026-08-12', score: 70 },
        { date: '2026-08-25', score: 80 },
        { date: '2026-08-30', score: 90 },
      ],
      memory: [{ date: '2026-08-01', score: 50 }],
      undefined: [{ date: '2026-08-30', score: 10 }],
      'private-custom-domain': [{ date: '2026-08-30', score: 99 }],
    }, today);
    expect(trends).toEqual([
      { domain: 'memory', recentScore: null, priorScore: null, change: null, recentDays: 0 },
      { domain: 'mental-math', recentScore: 85, priorScore: 65, change: 20, recentDays: 2 },
    ]);
  });
});

describe('summarizeDrillTrends', () => {
  it('summarizes built-in drill enums including memory-spaced over 14-day windows and drops non-enum keys', () => {
    const trends = summarizeDrillTrends({
      multiplication: [
        { date: '2026-08-10', score: 70 },
        { date: '2026-08-25', score: 80 },
        { date: '2026-08-30', score: 90 },
      ],
      'n-back': [{ date: '2026-08-01', score: 60 }],
      'memory-spaced': [{ date: '2026-08-28', score: 88 }],
      'private-user-drill-name': [{ date: '2026-08-30', score: 100 }],
    }, today);
    expect(trends).toEqual([
      { drill: 'memory-spaced', recentScore: 88, priorScore: null, change: null, recentDays: 1 },
      { drill: 'multiplication', recentScore: 85, priorScore: 70, change: 15, recentDays: 2 },
      { drill: 'n-back', recentScore: null, priorScore: null, change: null, recentDays: 0 },
    ]);
  });
});

describe('summarizeDifficulty', () => {
  const missingLadder = {
    status: 'unavailable',
    reason: 'ladder-progress-unavailable',
    level: null,
    floorLevel: null,
  };
  const disabledMissingLadder = {
    status: 'disabled',
    level: null,
    floorLevel: null,
  };
  const canonicalMath = (overrides = {}, fallback = missingLadder) => ({
    'doubling-chain': fallback,
    estimation: fallback,
    'serial-subtraction': fallback,
    ...overrides,
  });
  const canonicalCognitive = (overrides = {}, fallback = missingLadder) => ({
    'digit-span': fallback,
    flanker: fallback,
    'go-no-go': fallback,
    'mental-rotation': fallback,
    'n-back': fallback,
    'schulte-table': fallback,
    stroop: fallback,
    'task-switching': fallback,
    ...overrides,
  });

  it('emits canonical math and cognitive ladders, excludes reaction-time and non-enum keys, and reports missing entries', () => {
    expect(summarizeDifficulty({
      multiplication: { level: 3, floorLevel: 2, description: '2x2-digit' },
      powers: { level: 2, floorLevel: 1, description: 'Double up' },
      appliedNumeracy: { level: 2, floorLevel: 1, levels: [] },
      mathLadders: {
        'doubling-chain': { level: 2, floorLevel: 1, label: '10 steps' },
        'serial-subtraction': { level: 1, floorLevel: 1, label: '8 steps' },
        estimation: { level: 3, floorLevel: 2, label: '±5% tolerance' },
        'custom-math-secret': { level: 7, floorLevel: 7 },
      },
      cognitive: {
        'n-back': { level: 4, floorLevel: 3, label: 'ignored' },
        'reaction-time': { level: 2, floorLevel: 1 },
        'custom-secret-key': { level: 9, floorLevel: 9 },
      },
    })).toEqual({
      multiplication: { level: 3, floorLevel: 2 },
      powers: { level: 2, floorLevel: 1 },
      appliedNumeracy: { level: 2, floorLevel: 1 },
      mathLadders: canonicalMath({
        'doubling-chain': { level: 2, floorLevel: 1 },
        estimation: { level: 3, floorLevel: 2 },
        'serial-subtraction': { level: 1, floorLevel: 1 },
      }),
      cognitive: canonicalCognitive({
        'n-back': { level: 4, floorLevel: 3 },
      }),
      morse: null,
    });

    expect(summarizeDifficulty({ appliedNumeracy: { level: null, floorLevel: null } })).toEqual({
      multiplication: missingLadder,
      powers: missingLadder,
      appliedNumeracy: { level: null, floorLevel: null },
      mathLadders: canonicalMath(),
      cognitive: canonicalCognitive(),
      morse: null,
    });

    expect(summarizeDifficulty(null)).toEqual({
      multiplication: missingLadder,
      powers: missingLadder,
      appliedNumeracy: missingLadder,
      mathLadders: canonicalMath(),
      cognitive: canonicalCognitive(),
      morse: null,
    });

    expect(summarizeDifficulty({
      multiplication: 'corrupt',
      powers: [],
      appliedNumeracy: null,
      mathLadders: {
        'doubling-chain': { level: 1, floorLevel: 2, recovery: { active: true, fromLevel: 2, thresholdAccuracy: 0.5 } },
        estimation: { level: 0, floorLevel: 0, recovery: { active: false, fromLevel: null, thresholdAccuracy: 0.5 } },
        'serial-subtraction': null,
      },
      cognitive: {
        'n-back': null,
      },
    })).toEqual({
      multiplication: missingLadder,
      powers: missingLadder,
      appliedNumeracy: missingLadder,
      mathLadders: canonicalMath({
        'doubling-chain': { level: 1, floorLevel: 2, recovering: true },
        estimation: { level: 0, floorLevel: 0 },
        'serial-subtraction': missingLadder,
      }),
      cognitive: canonicalCognitive(),
      morse: null,
    });
  });

  it('marks disabled drills and modules as disabled before checking missing entries, enabled level-0 drills as ok, and unreadable config as unavailable', () => {
    const mastery = {
      multiplication: { level: 0, floorLevel: 0 },
      powers: { level: 1, floorLevel: 0 },
      appliedNumeracy: { level: 0, floorLevel: 0 },
      mathLadders: {
        'doubling-chain': { level: 0, floorLevel: 0 },
        estimation: { level: 1, floorLevel: 0, recovery: { active: true } },
      },
      cognitive: {
        'n-back': { level: 0, floorLevel: 0 },
        'task-switching': { level: 0, floorLevel: 0 },
        'go-no-go': { level: 0, floorLevel: 0 },
        flanker: { level: 0, floorLevel: 0 },
      },
    };
    const postConfig = {
      mentalMath: {
        enabled: true,
        drillTypes: {
          multiplication: { enabled: true },
          powers: { enabled: false },
          'applied-numeracy': { enabled: true },
          'doubling-chain': { enabled: true },
          estimation: { enabled: false },
          'serial-subtraction': { enabled: false },
        },
      },
      cognitive: {
        enabled: true,
        drillTypes: {
          'n-back': { enabled: true },
          'task-switching': { enabled: false },
          'go-no-go': { enabled: false },
          flanker: { enabled: false },
          stroop: { enabled: false },
        },
      },
    };
    expect(summarizeDifficulty(mastery, postConfig)).toEqual({
      multiplication: { status: 'ok', level: 0, floorLevel: 0 },
      powers: { status: 'disabled', level: 1, floorLevel: 0 },
      appliedNumeracy: { status: 'ok', level: 0, floorLevel: 0 },
      mathLadders: canonicalMath({
        'doubling-chain': { status: 'ok', level: 0, floorLevel: 0 },
        estimation: { status: 'disabled', level: 1, floorLevel: 0, recovering: true },
        'serial-subtraction': disabledMissingLadder,
      }),
      cognitive: canonicalCognitive({
        flanker: { status: 'disabled', level: 0, floorLevel: 0 },
        'go-no-go': { status: 'disabled', level: 0, floorLevel: 0 },
        'n-back': { status: 'ok', level: 0, floorLevel: 0 },
        stroop: disabledMissingLadder,
        'task-switching': { status: 'disabled', level: 0, floorLevel: 0 },
      }),
      morse: null,
    });

    // Unreadable postConfig reports post-config-read-failed for present entries and ladder-progress-unavailable for missing entries.
    expect(summarizeDifficulty(mastery, { status: 'unavailable', reason: 'post-config-read-failed' })).toEqual({
      multiplication: { status: 'unavailable', reason: 'post-config-read-failed', level: 0, floorLevel: 0 },
      powers: { status: 'unavailable', reason: 'post-config-read-failed', level: 1, floorLevel: 0 },
      appliedNumeracy: { status: 'unavailable', reason: 'post-config-read-failed', level: 0, floorLevel: 0 },
      mathLadders: canonicalMath({
        'doubling-chain': { status: 'unavailable', reason: 'post-config-read-failed', level: 0, floorLevel: 0 },
        estimation: { status: 'unavailable', reason: 'post-config-read-failed', level: 1, floorLevel: 0, recovering: true },
        'serial-subtraction': missingLadder,
      }),
      cognitive: canonicalCognitive({
        flanker: { status: 'unavailable', reason: 'post-config-read-failed', level: 0, floorLevel: 0 },
        'go-no-go': { status: 'unavailable', reason: 'post-config-read-failed', level: 0, floorLevel: 0 },
        'n-back': { status: 'unavailable', reason: 'post-config-read-failed', level: 0, floorLevel: 0 },
        'task-switching': { status: 'unavailable', reason: 'post-config-read-failed', level: 0, floorLevel: 0 },
      }),
      morse: null,
    });
  });

  it('marks ladders disabled when practice topics are off or progressive is off while retaining level data', () => {
    const mastery = {
      multiplication: { level: 4, floorLevel: 3 },
      powers: { level: 2, floorLevel: 1 },
      appliedNumeracy: { level: 3, floorLevel: 2 },
      mathLadders: {
        'doubling-chain': { level: 2, floorLevel: 1 },
        estimation: { level: 3, floorLevel: 2 },
      },
      cognitive: {
        'n-back': { level: 5, floorLevel: 4 },
        stroop: { level: 2, floorLevel: 1 },
      },
    };

    // Topics switched off in Practice Plan even though module/drill flags remain true (including ladders missing from mastery).
    expect(summarizeDifficulty(mastery, {
      topics: { math: { enabled: false }, cognitive: { enabled: false } },
      mentalMath: {
        enabled: true,
        drillTypes: {
          multiplication: { enabled: true, progressive: true },
          powers: { enabled: true, progressive: true },
          'applied-numeracy': { enabled: true, progressive: true },
          'doubling-chain': { enabled: true, progressive: true },
          estimation: { enabled: true, progressive: true },
        },
      },
      cognitive: {
        enabled: true,
        drillTypes: {
          'n-back': { enabled: true, progressive: true },
          stroop: { enabled: true, progressive: true },
        },
      },
    })).toEqual({
      multiplication: { status: 'disabled', level: 4, floorLevel: 3 },
      powers: { status: 'disabled', level: 2, floorLevel: 1 },
      appliedNumeracy: { status: 'disabled', level: 3, floorLevel: 2 },
      mathLadders: canonicalMath({
        'doubling-chain': { status: 'disabled', level: 2, floorLevel: 1 },
        estimation: { status: 'disabled', level: 3, floorLevel: 2 },
      }, disabledMissingLadder),
      cognitive: canonicalCognitive({
        'n-back': { status: 'disabled', level: 5, floorLevel: 4 },
        stroop: { status: 'disabled', level: 2, floorLevel: 1 },
      }, disabledMissingLadder),
      morse: null,
    });

    // Null mastery maps with disabled topics still emit every canonical ladder as disabled.
    expect(summarizeDifficulty(
      { mathLadders: null, cognitive: null },
      { topics: { math: { enabled: false }, cognitive: { enabled: false } } },
    )).toEqual({
      multiplication: disabledMissingLadder,
      powers: disabledMissingLadder,
      appliedNumeracy: disabledMissingLadder,
      mathLadders: canonicalMath({}, disabledMissingLadder),
      cognitive: canonicalCognitive({}, disabledMissingLadder),
      morse: null,
    });

    // Per-drill progressive switch turned off while topics and drill enabled flags stay on.
    expect(summarizeDifficulty(mastery, {
      topics: { math: { enabled: true }, cognitive: { enabled: true } },
      mentalMath: {
        enabled: true,
        drillTypes: {
          multiplication: { enabled: true, progressive: false },
          powers: { enabled: true, progressive: true },
          'applied-numeracy': { enabled: true, progressive: false },
          'doubling-chain': { enabled: true, progressive: true },
          estimation: { enabled: true, progressive: false },
        },
      },
      cognitive: {
        enabled: true,
        drillTypes: {
          'n-back': { enabled: true, progressive: false },
          stroop: { enabled: true, progressive: true },
        },
      },
    })).toEqual({
      multiplication: { status: 'disabled', level: 4, floorLevel: 3 },
      powers: { status: 'ok', level: 2, floorLevel: 1 },
      appliedNumeracy: { status: 'disabled', level: 3, floorLevel: 2 },
      mathLadders: canonicalMath({
        'doubling-chain': { status: 'ok', level: 2, floorLevel: 1 },
        estimation: { status: 'disabled', level: 3, floorLevel: 2 },
      }),
      cognitive: canonicalCognitive({
        'n-back': { status: 'disabled', level: 5, floorLevel: 4 },
        stroop: { status: 'ok', level: 2, floorLevel: 1 },
      }),
      morse: null,
    });
  });

  it('summarizes Morse Koch difficulty across fresh, active, disabled, and unreadable states', () => {
    const freshMastery = { morse: { level: 2, maxLevel: 41, levelSet: false, settings: { wpm: 20 } } };
    const activeMastery = { morse: { level: 12, maxLevel: 41, levelSet: true, rounds: [{ sent: 'K' }] } };

    // Fresh install (enabled by default).
    expect(summarizeDifficulty(freshMastery, { morse: { enabled: true } }).morse).toEqual({
      status: 'ok',
      level: 2,
      maxLevel: 41,
      levelSet: false,
    });

    // Active progress drops any extra fields (settings/rounds) and reports ok.
    expect(summarizeDifficulty(activeMastery, { topics: { morse: { enabled: true } }, morse: { enabled: true } }).morse).toEqual({
      status: 'ok',
      level: 12,
      maxLevel: 41,
      levelSet: true,
    });

    // Disabled via topics.morse.enabled === false retains last known level.
    expect(summarizeDifficulty(activeMastery, { topics: { morse: { enabled: false } }, morse: { enabled: true } }).morse).toEqual({
      status: 'disabled',
      level: 12,
      maxLevel: 41,
      levelSet: true,
    });

    // Disabled via postConfig.morse.enabled === false retains last known level.
    expect(summarizeDifficulty(activeMastery, { topics: { morse: { enabled: true } }, morse: { enabled: false } }).morse).toEqual({
      status: 'disabled',
      level: 12,
      maxLevel: 41,
      levelSet: true,
    });

    // Unreadable Morse progress store reports morse-progress-read-failed.
    expect(summarizeDifficulty({ morse: null }, { morse: { enabled: true } }).morse).toEqual({
      status: 'unavailable',
      reason: 'morse-progress-read-failed',
      level: null,
      maxLevel: null,
      levelSet: null,
    });

    // Unreadable POST config reports post-config-read-failed while retaining readable Koch level.
    expect(summarizeDifficulty(activeMastery, { status: 'unavailable', reason: 'post-config-read-failed' }).morse).toEqual({
      status: 'unavailable',
      reason: 'post-config-read-failed',
      level: 12,
      maxLevel: 41,
      levelSet: true,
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
        reviewsTaken: 3,
        reviewsPassed: 2,
        retentionPct: 67,
        states: { fresh: 1, due: 1, 'needs-refresh': 1, permanent: 1 },
        stages: [
          { intervalDays: 7, tracked: 2, due: 1, reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
          { intervalDays: 30, tracked: 1, due: 0, reviewsTaken: 1, reviewsPassed: 0, retentionPct: 0 },
          { intervalDays: 90, tracked: 1, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
        ],
        refresh: { reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
        unattributed: { reviewsTaken: 1, reviewsPassed: 0 },
      },
      newMaterial: {
        windowDays: 30,
        totalCards: 10,
        dueCount: 4,
        states: { new: 3, due: 1, scheduled: 4, learned: 2 },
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
      reviewsTaken: 3,
      reviewsPassed: 2,
      retentionPct: 67,
      states: { fresh: 1, due: 1, 'needs-refresh': 1, permanent: 1 },
      stages: [
        { intervalDays: 7, tracked: 2, due: 1, reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
        { intervalDays: 30, tracked: 1, due: 0, reviewsTaken: 1, reviewsPassed: 0, retentionPct: 0 },
        { intervalDays: 90, tracked: 1, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      ],
      refresh: { reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
      unattributed: { reviewsTaken: 1, reviewsPassed: 0 },
    });
    expect(horizons.learn).toEqual({
      status: 'ok',
      windowDays: 30,
      totalCards: 10,
      dueCount: 4,
      states: { new: 3, due: 1, scheduled: 4, learned: 2 },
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

  it('marks skills, learn, and memory horizons unavailable on postConfig failure', () => {
    const mastery = {
      reviews: {
        windowDays: 90,
        trackedCount: 2,
        dueCount: 0,
        retentionPct: 90,
        states: { fresh: 2, due: 0, 'needs-refresh': 0, permanent: 0 },
        stages: [{ intervalDays: 7, tracked: 2, due: 0, reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 }],
      },
      newMaterial: {
        windowDays: 30,
        intervals: [{ intervalDays: 1, cards: 2, reviews: 2, passed: 2, recallPct: 100 }],
      },
      memoryItems: [{ id: 'm1', title: 'Private', overallPct: 80, dueCount: 0 }],
      delayedRecall: { reviews: 2, recallPct: 80 },
      delayedRecall90: { reviews: 2, recallPct: 80 },
    };

    const unavailable = summarizeRecallHorizons(mastery, { status: 'unavailable', reason: 'post-config-read-failed' });
    expect(unavailable.skills).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(unavailable.learn).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(unavailable.memory).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });

    const nullConfig = summarizeRecallHorizons(mastery, null);
    expect(nullConfig.skills).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(nullConfig.learn).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(nullConfig.memory).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
  });

  it('marks skills recall horizons disabled only when both math/mentalMath and cognitive are disabled', () => {
    const mastery = {
      reviews: {
        windowDays: 90,
        trackedCount: 2,
        dueCount: 1,
        reviewsTaken: 2,
        reviewsPassed: 1,
        retentionPct: 50,
        states: { fresh: 1, due: 1, 'needs-refresh': 0, permanent: 0 },
        stages: [{ intervalDays: 7, tracked: 2, due: 1, reviewsTaken: 2, reviewsPassed: 1, retentionPct: 50 }],
      },
      newMaterial: { windowDays: 30, intervals: [] },
      memoryItems: [],
      delayedRecall: { reviews: 0, recallPct: null },
      delayedRecall90: { reviews: 0, recallPct: null },
    };

    for (const postConfig of [
      { topics: { math: { enabled: false }, cognitive: { enabled: false } } },
      { mentalMath: { enabled: false }, cognitive: { enabled: false } },
      { topics: { math: { enabled: false } }, cognitive: { enabled: false } },
      { mentalMath: { enabled: false }, topics: { cognitive: { enabled: false } } },
    ]) {
      expect(summarizeRecallHorizons(mastery, postConfig).skills).toEqual({ status: 'disabled' });
    }

    for (const postConfig of [
      { topics: { math: { enabled: false }, cognitive: { enabled: true } } },
      { mentalMath: { enabled: false }, cognitive: { enabled: true } },
      { topics: { math: { enabled: true }, cognitive: { enabled: false } } },
      { mentalMath: { enabled: true }, cognitive: { enabled: false } },
    ]) {
      expect(summarizeRecallHorizons(mastery, postConfig).skills.status).toBe('ok');
    }

    // Stored skill entries exist, but zero remain enabled under a readable postConfig -> disabled.
    const allDrillsDisabled = summarizeRecallHorizons({
      ...mastery,
      reviews: {
        windowDays: 90,
        storedCount: 2,
        trackedCount: 0,
        dueCount: 0,
        reviewsTaken: 0,
        reviewsPassed: 0,
        retentionPct: null,
        skills: [],
        states: { fresh: 0, due: 0, 'needs-refresh': 0, permanent: 0 },
        stages: [],
      },
    }, { mentalMath: { enabled: true }, cognitive: { enabled: true } });
    expect(allDrillsDisabled.skills).toEqual({ status: 'disabled' });

    // Fresh install (storedCount: 0, trackedCount: 0) stays ok.
    const zeroStoredSkills = summarizeRecallHorizons({
      ...mastery,
      reviews: {
        windowDays: 90,
        storedCount: 0,
        trackedCount: 0,
        dueCount: 0,
        reviewsTaken: 0,
        reviewsPassed: 0,
        retentionPct: null,
        skills: [],
        states: { fresh: 0, due: 0, 'needs-refresh': 0, permanent: 0 },
        stages: [],
      },
    }, { mentalMath: { enabled: true }, cognitive: { enabled: true } });
    expect(zeroStoredSkills.skills.status).toBe('ok');
  });

  it('marks memory recall horizons disabled when all stored memory items are disabled while keeping zero stored items ok', () => {
    const allDisabledFiltered = summarizeRecallHorizons({
      reviews: { windowDays: 90, trackedCount: 0, dueCount: 0, retentionPct: null, states: {}, stages: [] },
      newMaterial: { windowDays: 30, intervals: [] },
      memoryItems: [],
      memoryStoredCount: 2,
      delayedRecall: { reviews: 0, recallPct: null },
      delayedRecall90: { reviews: 0, recallPct: null },
    }, { memory: { enabled: true } });
    expect(allDisabledFiltered.memory).toEqual({ status: 'disabled' });

    const allDisabledByConfig = summarizeRecallHorizons({
      reviews: { windowDays: 90, trackedCount: 0, dueCount: 0, retentionPct: null, states: {}, stages: [] },
      newMaterial: { windowDays: 30, intervals: [] },
      memoryItems: [{ id: 'm1', title: 'Private', overallPct: 80, dueCount: 1 }],
      memoryStoredCount: 1,
      delayedRecall: { reviews: 2, recallPct: 80 },
      delayedRecall90: { reviews: 2, recallPct: 80 },
    }, { memory: { enabled: true, items: { m1: { enabled: false } } } });
    expect(allDisabledByConfig.memory).toEqual({ status: 'disabled' });

    const zeroStored = summarizeRecallHorizons({
      reviews: { windowDays: 90, trackedCount: 0, dueCount: 0, retentionPct: null, states: {}, stages: [] },
      newMaterial: { windowDays: 30, intervals: [] },
      memoryItems: [],
      memoryStoredCount: 0,
      delayedRecall: { reviews: 0, recallPct: null },
      delayedRecall90: { reviews: 0, recallPct: null },
    }, { memory: { enabled: true } });
    expect(zeroStored.memory.status).toBe('ok');
  });

  it('sanitizes missing or negative Learn inventory counts to zero in recallHorizons.learn', () => {
    const horizons = summarizeRecallHorizons({
      reviews: { windowDays: 90, trackedCount: 0, dueCount: 0, retentionPct: null, states: {}, stages: [] },
      newMaterial: {
        windowDays: 30,
        totalCards: -5,
        dueCount: Number.NaN,
        states: { new: -1, due: 'bad', scheduled: undefined, learned: 0 },
        intervals: [],
      },
      memoryItems: [],
      delayedRecall: { reviews: 0, recallPct: null },
      delayedRecall90: { reviews: 0, recallPct: null },
    });
    expect(horizons.learn).toMatchObject({
      status: 'ok',
      windowDays: 30,
      totalCards: 0,
      dueCount: 0,
      states: { new: 0, due: 0, scheduled: 0, learned: 0 },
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
      status: 'ok',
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
      status: 'ok',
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
      status: 'ok',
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

    expect(summarizeBenchmark(null)).toEqual({
      status: 'unavailable',
      reason: 'benchmark-series-unavailable',
    });
    expect(summarizeBenchmark(undefined)).toEqual({
      status: 'unavailable',
      reason: 'benchmark-series-unavailable',
    });
    expect(summarizeBenchmark([])).toEqual({
      status: 'unavailable',
      reason: 'benchmark-series-unavailable',
    });
  });

  it('keeps POST_BENCHMARK_DOMAINS aligned with POST_BENCHMARK_PROTOCOL domains', () => {
    const protocolDomains = [...new Set(POST_BENCHMARK_PROTOCOL.forms.flatMap((form) => form.tasks.map((task) => task.domain)))];
    expect(POST_BENCHMARK_DOMAINS).toEqual(protocolDomains);
  });

  it('gates benchmark summaries on postConfig availability and shared math+cognitive eligibility', () => {
    const rawBenchmark = {
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v2',
      byDay: [],
      byDomain: {},
      excludedCount: 0,
    };

    expect(summarizeBenchmark(rawBenchmark, { postConfig: { topics: { math: { enabled: false } } } })).toEqual({
      status: 'disabled',
    });
    expect(summarizeBenchmark(rawBenchmark, { postConfig: { topics: { cognitive: { enabled: false } } } })).toEqual({
      status: 'disabled',
    });
    expect(summarizeBenchmark(rawBenchmark, { postConfig: { mentalMath: { enabled: false } } })).toEqual({
      status: 'disabled',
    });
    expect(summarizeBenchmark(rawBenchmark, { postConfig: { cognitive: { enabled: false } } })).toEqual({
      status: 'disabled',
    });
    expect(summarizeBenchmark(rawBenchmark, {
      postConfig: { topics: { math: { enabled: false }, cognitive: { enabled: false } } },
    })).toEqual({
      status: 'disabled',
    });

    expect(summarizeBenchmark(rawBenchmark, { postConfig: null })).toEqual({
      status: 'unavailable',
      reason: 'post-config-read-failed',
    });
    expect(summarizeBenchmark(rawBenchmark, { postConfig: { status: 'unavailable' } })).toEqual({
      status: 'unavailable',
      reason: 'post-config-read-failed',
    });
    expect(summarizeBenchmark(rawBenchmark, {
      postConfig: { status: 'unavailable', reason: 'post-config-corrupt' },
    })).toEqual({
      status: 'unavailable',
      reason: 'post-config-corrupt',
    });

    expect(summarizeBenchmark(rawBenchmark, {
      postConfig: { topics: { math: { enabled: true }, cognitive: { enabled: true }, memory: { enabled: false } } },
    })).toMatchObject({
      status: 'ok',
      sessions: 0,
    });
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
      status: 'ok',
      benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
      trainedDomainsCount: 2,
      bothBenchmarkDomainsImproved: true,
      untrainedBenchmarkDomainsCount: 1,
      untrainedDomainBenchmarkDelta: 8,
      untrainedDeltaState: 'measured',
    });

    // When both benchmark domains were trained, untrainedDomainBenchmarkDelta is null with explicit state.
    expect(summarizeTransfer(twoDayBenchmark, {
      fromDate: '2026-07-01',
      toDate: '2026-08-20',
      byDomain: {
        'mental-math': 4,
        cognitive: 3,
      },
    })).toEqual({
      status: 'ok',
      benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
      trainedDomainsCount: 2,
      bothBenchmarkDomainsImproved: true,
      untrainedBenchmarkDomainsCount: 0,
      untrainedDomainBenchmarkDelta: null,
      untrainedDeltaState: 'all-benchmark-domains-trained',
    });
  });

  it('handles benchmark-only runs with zero non-benchmark training without classifying benchmark domains as trained', () => {
    expect(summarizeTransfer(twoDayBenchmark, {
      fromDate: '2026-07-01',
      toDate: '2026-08-20',
      byDomain: {},
    })).toEqual({
      status: 'ok',
      benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
      trainedDomainsCount: 0,
      bothBenchmarkDomainsImproved: true,
      untrainedBenchmarkDomainsCount: 2,
      untrainedDomainBenchmarkDelta: 12,
      untrainedDeltaState: 'measured',
    });
  });

  it('distinguishes exposure-unknown, insufficient-benchmark-days, and unavailable benchmark inputs', () => {
    // Missing/null exposure on a valid two-day benchmark -> deltas remain, exposure metrics are null.
    expect(summarizeTransfer(twoDayBenchmark, null)).toEqual({
      status: 'ok',
      benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
      trainedDomainsCount: null,
      bothBenchmarkDomainsImproved: true,
      untrainedBenchmarkDomainsCount: null,
      untrainedDomainBenchmarkDelta: null,
      untrainedDeltaState: 'exposure-unknown',
    });

    // Mismatched interval dates -> exposure cannot be established for this baseline-to-retest span.
    expect(summarizeTransfer(twoDayBenchmark, {
      fromDate: '2026-07-21',
      toDate: '2026-08-20',
      byDomain: { 'mental-math': 2 },
    })).toEqual({
      status: 'ok',
      benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
      trainedDomainsCount: null,
      bothBenchmarkDomainsImproved: true,
      untrainedBenchmarkDomainsCount: null,
      untrainedDomainBenchmarkDelta: null,
      untrainedDeltaState: 'exposure-unknown',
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
      status: 'ok',
      benchmarkDomainDeltas: { 'mental-math': null, cognitive: null },
      trainedDomainsCount: null,
      bothBenchmarkDomainsImproved: null,
      untrainedBenchmarkDomainsCount: null,
      untrainedDomainBenchmarkDelta: null,
      untrainedDeltaState: 'insufficient-benchmark-days',
    });

    expect(summarizeTransfer(null, null)).toEqual({
      status: 'unavailable',
      reason: 'benchmark-series-unavailable',
    });
    expect(summarizeTransfer({ status: 'unavailable', reason: 'benchmark-series-unavailable' }, null)).toEqual({
      status: 'unavailable',
      reason: 'benchmark-series-unavailable',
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
      status: 'ok',
      benchmarkDomainDeltas: { 'mental-math': 10, cognitive: -10 },
      trainedDomainsCount: 1,
      bothBenchmarkDomainsImproved: false,
      untrainedBenchmarkDomainsCount: 1,
      untrainedDomainBenchmarkDelta: -10,
      untrainedDeltaState: 'measured',
    });
  });

  it('gates transfer summaries on postConfig availability, benchmark topic eligibility, and disabled benchmark summaries', () => {
    const exposure = {
      fromDate: '2026-07-01',
      toDate: '2026-08-20',
      byDomain: { 'mental-math': 2 },
    };

    expect(summarizeTransfer(twoDayBenchmark, exposure, {
      postConfig: { topics: { math: { enabled: false } } },
    })).toEqual({ status: 'disabled' });
    expect(summarizeTransfer(twoDayBenchmark, exposure, {
      postConfig: { topics: { cognitive: { enabled: false } } },
    })).toEqual({ status: 'disabled' });
    expect(summarizeTransfer(twoDayBenchmark, exposure, {
      postConfig: { mentalMath: { enabled: false } },
    })).toEqual({ status: 'disabled' });
    expect(summarizeTransfer(twoDayBenchmark, exposure, {
      postConfig: { cognitive: { enabled: false } },
    })).toEqual({ status: 'disabled' });
    expect(summarizeTransfer(twoDayBenchmark, exposure, {
      postConfig: { topics: { math: { enabled: false }, cognitive: { enabled: false } } },
    })).toEqual({ status: 'disabled' });
    expect(summarizeTransfer({ status: 'disabled' }, exposure)).toEqual({ status: 'disabled' });

    expect(summarizeTransfer(twoDayBenchmark, exposure, { postConfig: null })).toEqual({
      status: 'unavailable',
      reason: 'post-config-read-failed',
    });
    expect(summarizeTransfer(twoDayBenchmark, exposure, { postConfig: { status: 'unavailable' } })).toEqual({
      status: 'unavailable',
      reason: 'post-config-read-failed',
    });
    expect(summarizeTransfer(twoDayBenchmark, exposure, {
      postConfig: { status: 'unavailable', reason: 'post-config-corrupt' },
    })).toEqual({
      status: 'unavailable',
      reason: 'post-config-corrupt',
    });

    expect(summarizeTransfer(twoDayBenchmark, exposure, {
      postConfig: { topics: { math: { enabled: true }, cognitive: { enabled: true } } },
    })).toMatchObject({
      status: 'ok',
      untrainedDeltaState: 'measured',
    });
  });

  it('preserves untrainedDeltaState: "measured" when same-day pre-baseline and post-retest drills occur in the untrained benchmark domain', async () => {
    const { getPostProgress } = await import('../meatspace/postProgress.js');
    const benchmarkMeta = {
      protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
      protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
      scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
      formId: POST_BENCHMARK_PROTOCOL.forms[0].id,
    };
    const progress = await getPostProgress({
      days: 30,
      now: new Date('2026-08-20T23:00:00.000Z'),
      postConfig: { topics: { math: { enabled: true }, cognitive: { enabled: true } } },
      history: {
        sessions: [
          // Pre-baseline same-day cognitive drill -> excluded from interval exposure.
          {
            date: '2026-07-01',
            startedAt: '2026-07-01T07:50:00.000Z',
            completedAt: '2026-07-01T08:00:00.000Z',
            durationMs: 60000,
            score: 72,
            tasks: [{ module: 'cognitive', type: 'n-back', score: 72 }],
          },
          // Baseline benchmark at 10:00Z.
          {
            date: '2026-07-01',
            startedAt: '2026-07-01T09:50:00.000Z',
            completedAt: '2026-07-01T10:00:00.000Z',
            durationMs: 60000,
            score: 70,
            tasks: [
              { module: 'mental-math', type: 'doubling-chain', score: 70 },
              { module: 'cognitive', type: 'task-switching', score: 70 },
            ],
            benchmark: benchmarkMeta,
          },
          // In-interval mental-math practice -> included.
          {
            date: '2026-07-15',
            startedAt: '2026-07-15T11:50:00.000Z',
            completedAt: '2026-07-15T12:00:00.000Z',
            durationMs: 60000,
            score: 82,
            tasks: [{ module: 'mental-math', type: 'multiplication', score: 82 }],
          },
          // Retest benchmark at 14:00Z.
          {
            date: '2026-08-20',
            startedAt: '2026-08-20T13:50:00.000Z',
            completedAt: '2026-08-20T14:00:00.000Z',
            durationMs: 60000,
            score: 82,
            tasks: [
              { module: 'mental-math', type: 'doubling-chain', score: 86 },
              { module: 'cognitive', type: 'task-switching', score: 78 },
            ],
            benchmark: benchmarkMeta,
          },
          // Post-retest same-day cognitive drill -> excluded from interval exposure.
          {
            date: '2026-08-20',
            startedAt: '2026-08-20T15:50:00.000Z',
            completedAt: '2026-08-20T16:00:00.000Z',
            durationMs: 60000,
            score: 85,
            tasks: [{ module: 'cognitive', type: 'n-back', score: 85 }],
          },
        ],
        training: [
          // Post-retest same-day cognitive training entry -> excluded from interval exposure.
          {
            id: 'post-retest-cog-train',
            date: '2026-08-20',
            timestamp: '2026-08-20T17:00:00.000Z',
            module: 'cognitive',
            drillType: 'stroop',
            totalMs: 30000,
            score: 84,
          },
        ],
      },
    });

    expect(progress.series.benchmark.trainingExposure).toEqual({
      fromDate: '2026-07-01',
      toDate: '2026-08-20',
      byDomain: { 'mental-math': 1 },
    });
    expect(summarizeTransfer(progress.series.benchmark)).toEqual({
      status: 'ok',
      benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
      trainedDomainsCount: 1,
      bothBenchmarkDomainsImproved: true,
      untrainedBenchmarkDomainsCount: 1,
      untrainedDomainBenchmarkDelta: 8,
      untrainedDeltaState: 'measured',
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
    expect(summarizeMemory([], { storedCount: 0, postConfig: { memory: { enabled: true } } })).toEqual({
      status: 'ok',
      items: 0,
      due: 0,
      averageMasteryPct: null,
    });
  });

  it('reports disabled when all stored memory items are disabled and unavailable when postConfig fails to load', () => {
    expect(summarizeMemory([], { storedCount: 1, postConfig: { memory: { enabled: true } } })).toEqual({
      status: 'disabled',
    });
    expect(summarizeMemory(
      [{ id: 'm1', title: 'Private Poem', overallPct: 50, dueCount: 1 }],
      { postConfig: { memory: { enabled: true, items: { m1: { enabled: false } } } } },
    )).toEqual({ status: 'disabled' });
    expect(summarizeMemory(
      [
        { id: 'm1', title: 'Enabled Poem', overallPct: 80, dueCount: 0 },
        { id: 'm2', title: 'Disabled Poem', overallPct: 10, dueCount: 1 },
      ],
      { postConfig: { memory: { enabled: true, items: { m2: { enabled: false } } } } },
    )).toEqual({ status: 'ok', items: 1, due: 0, averageMasteryPct: 80 });
    expect(summarizeMemory(
      [{ id: 'm1', overallPct: 50, dueCount: 1 }],
      { postConfig: { status: 'unavailable', reason: 'post-config-read-failed' } },
    )).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
  });
});

describe('summarizeSkillRetention', () => {
  it('distinguishes unavailable review data from a valid empty review report and exposes scheduled counts', () => {
    expect(summarizeSkillRetention(null)).toEqual({ status: 'unavailable', reason: 'review-schedule-read-failed' });
    expect(summarizeSkillRetention({ retentionPct: null })).toEqual({
      status: 'ok',
      reviewsTaken: 0,
      reviewsPassed: 0,
      retentionPct: null,
    });
    expect(summarizeSkillRetention({ reviewsTaken: 3, reviewsPassed: 2, retentionPct: 67 })).toEqual({
      status: 'ok',
      reviewsTaken: 3,
      reviewsPassed: 2,
      retentionPct: 67,
    });
  });
  it('propagates partial and unavailable historical status from skill retention', () => {
    expect(summarizeSkillRetention({
      status: 'unavailable',
      reason: 'truncated-review-history',
      unreconstructableCount: 2,
    })).toEqual({
      status: 'unavailable',
      reason: 'truncated-review-history',
      unreconstructableCount: 2,
    });
    expect(summarizeSkillRetention({
      status: 'partial',
      reason: 'truncated-review-history',
      unreconstructableCount: 1,
      reviewsTaken: 4,
      reviewsPassed: 3,
      retentionPct: 75,
    })).toEqual({
      status: 'partial',
      reason: 'truncated-review-history',
      unreconstructableCount: 1,
      reviewsTaken: 4,
      reviewsPassed: 3,
      retentionPct: 75,
    });
  });

  it('gates skill retention on postConfig availability and math/cognitive module enablement', () => {
    const activeReviews = { reviewsTaken: 3, reviewsPassed: 2, retentionPct: 67 };

    expect(summarizeSkillRetention(activeReviews, { postConfig: null })).toEqual({
      status: 'unavailable',
      reason: 'post-config-read-failed',
    });
    expect(summarizeSkillRetention(activeReviews, {
      postConfig: { status: 'unavailable', reason: 'post-config-corrupt' },
    })).toEqual({
      status: 'unavailable',
      reason: 'post-config-corrupt',
    });

    for (const postConfig of [
      { topics: { math: { enabled: false }, cognitive: { enabled: false } } },
      { mentalMath: { enabled: false }, cognitive: { enabled: false } },
      { topics: { math: { enabled: false } }, cognitive: { enabled: false } },
      { mentalMath: { enabled: false }, topics: { cognitive: { enabled: false } } },
    ]) {
      expect(summarizeSkillRetention(activeReviews, { postConfig })).toEqual({ status: 'disabled' });
    }

    expect(summarizeSkillRetention(activeReviews, {
      postConfig: { topics: { math: { enabled: false } }, cognitive: { enabled: true } },
    })).toEqual({
      status: 'ok',
      reviewsTaken: 3,
      reviewsPassed: 2,
      retentionPct: 67,
    });

    // Stored skill entries exist, but every tracked drill is disabled -> status: 'disabled'.
    expect(summarizeSkillRetention({
      storedCount: 2,
      trackedCount: 0,
      reviewsTaken: 0,
      reviewsPassed: 0,
      retentionPct: null,
      skills: [],
    }, {
      postConfig: { mentalMath: { enabled: true }, cognitive: { enabled: true } },
    })).toEqual({ status: 'disabled' });

    // Fresh install (storedCount: 0) stays ok rather than disabled.
    expect(summarizeSkillRetention({
      storedCount: 0,
      trackedCount: 0,
      reviewsTaken: 0,
      reviewsPassed: 0,
      retentionPct: null,
      skills: [],
    }, {
      postConfig: { mentalMath: { enabled: true }, cognitive: { enabled: true } },
    })).toEqual({
      status: 'ok',
      reviewsTaken: 0,
      reviewsPassed: 0,
      retentionPct: null,
    });
  });
});

describe('summarizeNewMaterial', () => {
  it('propagates partial and unavailable historical status from Learn metrics and recall horizons', () => {
    expect(summarizeNewMaterial({
      status: 'unavailable',
      reason: 'truncated-review-history',
      unreconstructableCount: 1,
    })).toEqual({
      status: 'unavailable',
      reason: 'truncated-review-history',
      unreconstructableCount: 1,
    });
    expect(summarizeNewMaterial({
      status: 'partial',
      reason: 'deleted-history-unreconstructable',
      windowDays: 30,
      deckCount: 1,
      totalCards: 2,
      dueCount: 0,
      states: { new: 2, due: 0, scheduled: 0, learned: 0 },
      cardsAdded: 2,
      reviews: 0,
      recallPct: null,
      cardsCheckedAt7Days: 0,
      cardsRetainedAt7Days: null,
    })).toMatchObject({
      status: 'partial',
      reason: 'deleted-history-unreconstructable',
      totalCards: 2,
    });

    const horizons = summarizeRecallHorizons({
      reviews: {
        status: 'partial',
        reason: 'truncated-review-history',
        unreconstructableCount: 1,
        trackedCount: 2,
        dueCount: 0,
        states: { fresh: 1, due: 0, 'needs-refresh': 0, permanent: 0 },
        stages: [],
      },
      newMaterial: {
        status: 'unavailable',
        reason: 'truncated-review-history',
        unreconstructableCount: 3,
      },
      memoryItems: [],
    });
    expect(horizons.skills).toMatchObject({
      status: 'partial',
      reason: 'truncated-review-history',
      unreconstructableCount: 1,
    });
    expect(horizons.learn).toEqual({
      status: 'unavailable',
      reason: 'truncated-review-history',
      unreconstructableCount: 3,
    });

    const difficulty = summarizeDifficulty({
      morse: {
        status: 'unavailable',
        reason: 'untracked-koch-level-history',
        level: null,
        maxLevel: 41,
        levelSet: null,
        lastPracticedLevel: 3,
      },
    });
    expect(difficulty.morse).toEqual({
      status: 'unavailable',
      reason: 'untracked-koch-level-history',
      level: null,
      maxLevel: 41,
      levelSet: null,
      lastPracticedLevel: 3,
    });
  });

  it('allowlists inventory and 30-day fields, sanitizes counts, and strips card and deck text', () => {
    expect(summarizeNewMaterial(null)).toEqual({ status: 'unavailable', reason: 'learn-cards-read-failed' });
    expect(summarizeNewMaterial({
      windowDays: 30,
      deckCount: 1,
      totalCards: 94,
      dueCount: 94,
      states: { new: 94, due: 0, scheduled: 0, learned: 0 },
      cardsAdded: 0,
      reviews: 0,
      recallPct: null,
      cardsCheckedAt7Days: 0,
      cardsRetainedAt7Days: null,
      deckTitle: 'Private Deck',
      prompt: 'Private Prompt',
      answer: 'Private Answer',
    })).toEqual({
      status: 'ok',
      windowDays: 30,
      deckCount: 1,
      totalCards: 94,
      newCards: 94,
      dueCards: 94,
      learnedCards: 0,
      cardsAdded: 0,
      reviews: 0,
      recallPct: null,
      cardsCheckedAt7Days: 0,
      cardsRetainedAt7Days: null,
    });
    expect(summarizeNewMaterial({
      windowDays: 30,
      cardsAdded: 0,
      reviews: 0,
      recallPct: null,
      cardsCheckedAt7Days: 0,
      cardsRetainedAt7Days: null,
    })).toEqual({
      status: 'ok',
      windowDays: 30,
      deckCount: 0,
      totalCards: 0,
      newCards: 0,
      dueCards: 0,
      learnedCards: 0,
      cardsAdded: 0,
      reviews: 0,
      recallPct: null,
      cardsCheckedAt7Days: 0,
      cardsRetainedAt7Days: null,
    });
  });
});

describe('buildDailySeries', () => {
  it('fills every day in the window, oldest first, and marks sub-30s training-only days active', () => {
    const series = buildDailySeries([
      { date: '2026-08-29', score: null, minutes: 0, sessions: 0, trainingEntries: 1 },
      { date: today, score: 72, minutes: 9, sessions: 1, trainingEntries: 0 },
    ], today, 3);
    expect(series).toEqual([
      { date: '2026-08-28', postActive: false, postScore: null, postMinutes: 0 },
      { date: '2026-08-29', postActive: true, postScore: null, postMinutes: 0 },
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
      mathLadders: {
        'doubling-chain': { level: 2, floorLevel: 1, label: 'Private math label' },
        'serial-subtraction': { level: 1, floorLevel: 0 },
        estimation: { level: 0, floorLevel: 0 },
        'Secret custom math': { level: 5, floorLevel: 5 },
      },
      cognitive: { 'n-back': { level: 3, floorLevel: 2 } },
      morse: { level: 9, maxLevel: 41, levelSet: true, secretConfusion: 'K->M' },
      memoryItems: [{ id: 'm1', title: 'Top Secret Memory Title', overallPct: 80, dueCount: 1 }],
      reviews: {
        windowDays: 90,
        trackedCount: 1,
        dueCount: 0,
        reviewsTaken: 4,
        reviewsPassed: 3,
        retentionPct: 75,
        skills: [{ skillId: 'multiplication:L0', label: 'Private Skill Label' }],
        states: { fresh: 1, due: 0, 'needs-refresh': 0, permanent: 0 },
        stages: [{ intervalDays: 7, tracked: 1, due: 0, reviewsTaken: 4, reviewsPassed: 3, retentionPct: 75 }],
        refresh: { reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
        unattributed: { reviewsTaken: 0, reviewsPassed: 0 },
      },
      delayedRecall: { reviews: 1, recallPct: 90 },
      delayedRecall90: { reviews: 2, recallPct: 85 },
      newMaterial: {
        windowDays: 30,
        deckCount: 2,
        totalCards: 12,
        dueCount: 5,
        states: { new: 4, due: 1, scheduled: 5, learned: 2 },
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
          newMaterial: {
            status: 'ok',
            windowDays: 30,
            deckCount: 2,
            totalCards: 12,
            newCards: 4,
            dueCards: 5,
            learnedCards: 2,
            cardsAdded: 3,
            reviews: 5,
            recallPct: 80,
            cardsCheckedAt7Days: 2,
            cardsRetainedAt7Days: 2,
          },
          skillRetention: { status: 'ok', reviewsTaken: 4, reviewsPassed: 3, retentionPct: 75 },
          skillRetentionPct: 75,
          recallHorizons: {
            skills: {
              status: 'ok',
              reviewsTaken: 4,
              reviewsPassed: 3,
              retentionPct: 75,
              refresh: { reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
              unattributed: { reviewsTaken: 0, reviewsPassed: 0 },
            },
            learn: {
              status: 'ok',
              windowDays: 30,
              totalCards: 12,
              dueCount: 5,
              states: { new: 4, due: 1, scheduled: 5, learned: 2 },
            },
          },
          drills: [{ drill: 'multiplication', recentScore: 92, priorScore: null, change: null, recentDays: 1 }],
          difficulty: {
            multiplication: { level: 2, floorLevel: 1 },
            powers: { level: 1, floorLevel: 0 },
            appliedNumeracy: { level: 2, floorLevel: 1 },
            mathLadders: {
              'doubling-chain': { level: 2, floorLevel: 1 },
              estimation: { level: 0, floorLevel: 0 },
              'serial-subtraction': { level: 1, floorLevel: 0 },
            },
            cognitive: { 'n-back': { level: 3, floorLevel: 2 } },
            morse: { status: 'ok', level: 9, maxLevel: 41, levelSet: true },
          },
          benchmark: {
            status: 'ok',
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
            status: 'ok',
            benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
            trainedDomainsCount: 1,
            bothBenchmarkDomainsImproved: true,
            untrainedBenchmarkDomainsCount: 1,
            untrainedDomainBenchmarkDelta: 8,
            untrainedDeltaState: 'measured',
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
      'Private math label',
      'Secret custom math',
      'Secret benchmark domain',
      'Secret exposure domain',
      'secretConfusion',
      'K->M',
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
      status: 'ok',
      benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
      trainedDomainsCount: null,
      bothBenchmarkDomainsImproved: true,
      untrainedBenchmarkDomainsCount: null,
      untrainedDomainBenchmarkDelta: null,
      untrainedDeltaState: 'exposure-unknown',
    });

    // When progress.series.benchmark is missing, both benchmark and transfer report unavailable.
    const withoutBenchmark = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: {
        ...progress,
        series: { ...progress.series, benchmark: null },
      },
      generatedAt: '2026-08-30T12:00:00.000Z',
    });
    expect(withoutBenchmark.post.learning.benchmark).toEqual({
      status: 'unavailable',
      reason: 'benchmark-series-unavailable',
    });
    expect(withoutBenchmark.post.learning.transfer).toEqual({
      status: 'unavailable',
      reason: 'benchmark-series-unavailable',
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
    expect(memoryFailed.post.learning.skillRetention).toEqual({ status: 'ok', reviewsTaken: 0, reviewsPassed: 0, retentionPct: 75 });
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

  it('keeps disabled and failed reads distinct from empty history and emits dailyStatus', () => {
    const disabled = buildPortosMetricsReport({
      engagement: { today, post: { status: 'disabled' }, creativeCommissions: creative },
      progress: null,
    });
    expect(disabled.post).toEqual({ status: 'disabled' });
    expect(disabled.daily).toEqual([]);
    expect(disabled.dailyStatus).toEqual({ status: 'disabled' });

    const learningFailed = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: null,
    });
    expect(learningFailed.post.learning).toEqual({ status: 'unavailable', reason: 'post-progress-read-failed' });
    expect(learningFailed.daily).toEqual([]);
    expect(learningFailed.dailyStatus).toEqual({ status: 'unavailable', reason: 'post-progress-read-failed' });

    const unreadable = buildPortosMetricsReport({
      engagement: { today, post: { status: 'unavailable', reason: 'post-read-failed' }, creativeCommissions: creative },
      progress: null,
    });
    expect(unreadable.post).toEqual({ status: 'unavailable', reason: 'post-read-failed' });
    expect(unreadable.daily).toEqual([]);
    expect(unreadable.dailyStatus).toEqual({ status: 'unavailable', reason: 'post-read-failed' });

    const settingsCorrupt = buildPortosMetricsReport({
      engagement: { today, post: { status: 'unavailable', reason: 'settings-read-failed' }, creativeCommissions: creative },
      progress: null,
    });
    expect(settingsCorrupt.post).toEqual({ status: 'unavailable', reason: 'settings-read-failed' });
    expect(settingsCorrupt.daily).toEqual([]);
    expect(settingsCorrupt.dailyStatus).toEqual({ status: 'unavailable', reason: 'settings-read-failed' });
  });

  it('marks disabled memory and learn modules or practice topics as disabled across summaries and recall horizons', () => {
    const moduleDisabled = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress,
      postConfig: {
        mentalMath: { enabled: true, drillTypes: {} },
        cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: true } } },
        memory: { enabled: false },
        learn: { enabled: false },
      },
    });
    expect(moduleDisabled.dailyStatus).toEqual({ status: 'ok' });
    expect(moduleDisabled.post.learning.memory).toEqual({ status: 'disabled' });
    expect(moduleDisabled.post.learning.newMaterial).toEqual({ status: 'disabled' });
    expect(moduleDisabled.post.learning.recallHorizons.memory).toEqual({ status: 'disabled' });
    expect(moduleDisabled.post.learning.recallHorizons.learn).toEqual({ status: 'disabled' });
    expect(moduleDisabled.post.learning.recallHorizons.skills.status).toBe('ok');

    // Practice Plan topic switches turned off while module blocks stay enabled and historical data is retained.
    const topicDisabled = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress,
      postConfig: {
        topics: { memory: { enabled: false }, learn: { enabled: false } },
        mentalMath: { enabled: true, drillTypes: {} },
        cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: true } } },
        memory: { enabled: true },
        learn: { enabled: true, drillTypes: { 'learn-cards': { enabled: true } } },
      },
    });
    expect(topicDisabled.post.learning.memory).toEqual({ status: 'disabled' });
    expect(topicDisabled.post.learning.newMaterial).toEqual({ status: 'disabled' });
    expect(topicDisabled.post.learning.recallHorizons.memory).toEqual({ status: 'disabled' });
    expect(topicDisabled.post.learning.recallHorizons.learn).toEqual({ status: 'disabled' });

    // Learn drill-type switch turned off while topic and module remain enabled.
    const learnDrillDisabled = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress,
      postConfig: {
        topics: { learn: { enabled: true } },
        learn: { enabled: true, drillTypes: { 'learn-cards': { enabled: false } } },
      },
    });
    expect(learnDrillDisabled.post.learning.newMaterial).toEqual({ status: 'disabled' });
    expect(learnDrillDisabled.post.learning.recallHorizons.learn).toEqual({ status: 'disabled' });

    // All individual memory items disabled while memory module stays enabled.
    const allMemoryItemsDisabled = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: {
        ...progress,
        mastery: {
          ...progress.mastery,
          memoryItems: [],
          memoryStoredCount: 1,
          delayedRecall: { reviews: 0, recallPct: null },
          delayedRecall90: { reviews: 0, recallPct: null },
        },
      },
      postConfig: {
        memory: { enabled: true, items: { m1: { enabled: false } } },
      },
    });
    expect(allMemoryItemsDisabled.post.learning.memory).toEqual({ status: 'disabled' });
    expect(allMemoryItemsDisabled.post.learning.recallHorizons.memory).toEqual({ status: 'disabled' });
    expect(JSON.stringify(allMemoryItemsDisabled)).not.toContain('Top Secret Memory Title');
    expect(JSON.stringify(allMemoryItemsDisabled)).not.toContain('m1');
  });

  it('marks all config-gated learning blocks unavailable when postConfig fails to load', () => {
    const report = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress,
      postConfig: { status: 'unavailable', reason: 'post-config-read-failed' },
    });
    expect(report.post.learning.status).toBe('ok');
    expect(report.post.learning.configStatus).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.memory).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.newMaterial).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.recallHorizons.memory).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.recallHorizons.learn).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.benchmark).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.transfer).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.skillRetention).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.skillRetentionPct).toBeNull();
    expect(report.post.learning.recallHorizons.skills).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(report.post.learning.difficulty.multiplication).toMatchObject({
      status: 'unavailable',
      reason: 'post-config-read-failed',
      level: 2,
      floorLevel: 1,
    });

    const nullConfigReport = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress,
      postConfig: null,
    });
    expect(nullConfigReport.post.learning.benchmark).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(nullConfigReport.post.learning.transfer).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(nullConfigReport.post.learning.skillRetention).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
    expect(nullConfigReport.post.learning.skillRetentionPct).toBeNull();
    expect(nullConfigReport.post.learning.recallHorizons.skills).toEqual({ status: 'unavailable', reason: 'post-config-read-failed' });
  });

  it('marks skill retention disabled when both math/mentalMath and cognitive are disabled and preserves partial retentionPct', () => {
    const bothDisabled = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress,
      postConfig: {
        topics: { math: { enabled: false }, cognitive: { enabled: false } },
      },
    });
    expect(bothDisabled.post.learning.skillRetention).toEqual({ status: 'disabled' });
    expect(bothDisabled.post.learning.skillRetentionPct).toBeNull();
    expect(bothDisabled.post.learning.recallHorizons.skills).toEqual({ status: 'disabled' });

    // Single benchmark module disabled -> benchmark & transfer disabled, and all-drills-disabled skill retention -> disabled.
    const singleModuleDisabled = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: {
        ...progress,
        mastery: {
          ...progress.mastery,
          reviews: {
            ...progress.mastery.reviews,
            storedCount: 2,
            trackedCount: 0,
            reviewsTaken: 0,
            reviewsPassed: 0,
            retentionPct: null,
            skills: [],
          },
        },
      },
      postConfig: {
        mentalMath: { enabled: false },
        cognitive: { enabled: true },
      },
    });
    expect(singleModuleDisabled.post.learning.benchmark).toEqual({ status: 'disabled' });
    expect(singleModuleDisabled.post.learning.transfer).toEqual({ status: 'disabled' });
    expect(singleModuleDisabled.post.learning.skillRetention).toEqual({ status: 'disabled' });
    expect(singleModuleDisabled.post.learning.skillRetentionPct).toBeNull();
    expect(singleModuleDisabled.post.learning.recallHorizons.skills).toEqual({ status: 'disabled' });

    const partialReviews = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: {
        ...progress,
        mastery: {
          ...progress.mastery,
          reviews: {
            ...progress.mastery.reviews,
            status: 'partial',
            reason: 'truncated-review-history',
            unreconstructableCount: 2,
            retentionPct: 67,
          },
        },
      },
      postConfig: {
        mentalMath: { enabled: true },
        cognitive: { enabled: true },
      },
    });
    expect(partialReviews.post.learning.skillRetention).toMatchObject({
      status: 'partial',
      reason: 'truncated-review-history',
      unreconstructableCount: 2,
      retentionPct: 67,
    });
    expect(partialReviews.post.learning.skillRetentionPct).toBe(67);
    expect(partialReviews.post.learning.recallHorizons.skills).toMatchObject({
      status: 'partial',
      reason: 'truncated-review-history',
      unreconstructableCount: 2,
      retentionPct: 67,
    });
  });

  it('marks benchmark and transfer disabled when math or cognitive topics are disabled, and ok when both are enabled', () => {
    for (const topics of [
      { math: { enabled: false } },
      { cognitive: { enabled: false } },
      { math: { enabled: false }, cognitive: { enabled: false } },
    ]) {
      const disabled = buildPortosMetricsReport({
        engagement: { today, post: okPost, creativeCommissions: creative },
        progress,
        postConfig: { topics },
      });
      expect(disabled.post.learning.benchmark).toEqual({ status: 'disabled' });
      expect(disabled.post.learning.transfer).toEqual({ status: 'disabled' });
    }

    const enabledZeroRuns = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: {
        ...progress,
        series: {
          ...progress.series,
          benchmark: {
            protocolId: 'post-foundation-battery',
            protocolVersion: 1,
            scorerVersion: 'post-deterministic-v2',
            byDay: [],
            byDomain: {},
            excludedCount: 0,
          },
        },
      },
      postConfig: { topics: { math: { enabled: true }, cognitive: { enabled: true } } },
    });
    expect(enabledZeroRuns.post.learning.benchmark).toMatchObject({
      status: 'ok',
      sessions: 0,
    });
    expect(enabledZeroRuns.post.learning.transfer).toMatchObject({
      status: 'ok',
      untrainedDeltaState: 'insufficient-benchmark-days',
    });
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
    expect(empty.post.learning.skillRetention).toEqual({ status: 'ok', reviewsTaken: 0, reviewsPassed: 0, retentionPct: null });
    expect(empty.post.learning.recallHorizons.memory.status).toBe('ok');
    expect(empty.post.learning.recallHorizons.skills.status).toBe('ok');
  });

  it('surfaces unavailable and partial historical memory statuses and truncated recall horizons without leaking titles or misclassifying as disabled', () => {
    // Full post-cutoff mutation: memoryItems is [] and memoryStoredCount is 1,
    // yet memory must report unavailable (not disabled) and recallHorizons.memory
    // remains active (or partial when truncated).
    const allMutated = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: {
        ...progress,
        mastery: {
          ...progress.mastery,
          memoryItems: [],
          memoryStoredCount: 1,
          memoryStatus: {
            status: 'unavailable',
            reason: 'post-cutoff-mutation',
            unreconstructableCount: 1,
          },
          delayedRecall: { reviews: 1, recallPct: 80 },
          delayedRecall90: { status: 'partial', reason: 'truncated-recall-history', reviews: 2, recallPct: 75 },
        },
      },
      postConfig: { memory: { enabled: true } },
    });
    expect(allMutated.post.learning.memory).toEqual({
      status: 'unavailable',
      reason: 'post-cutoff-mutation',
      unreconstructableCount: 1,
    });
    expect(allMutated.post.learning.recallHorizons.memory).toEqual({
      status: 'partial',
      reason: 'truncated-recall-history',
      horizons: [
        { windowDays: 30, reviews: 1, recallPct: 80 },
        { windowDays: 90, reviews: 2, recallPct: 75 },
      ],
    });

    // Partial post-cutoff mutation: reconstructable subset is summarized with
    // status: 'partial', unreconstructableCount, and delayed recall preserved.
    const partialMutated = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: {
        ...progress,
        mastery: {
          ...progress.mastery,
          memoryItems: [{ id: 'secret-id', title: 'Secret Private Poem', overallPct: 64, dueCount: 1 }],
          memoryStoredCount: 2,
          memoryStatus: {
            status: 'partial',
            reason: 'post-cutoff-mutation',
            unreconstructableCount: 1,
          },
          delayedRecall: { status: 'partial', reason: 'truncated-recall-history', reviews: 3, recallPct: 90 },
          delayedRecall90: { reviews: 3, recallPct: 90 },
        },
      },
      postConfig: { memory: { enabled: true } },
    });
    expect(partialMutated.post.learning.memory).toEqual({
      status: 'partial',
      reason: 'post-cutoff-mutation',
      unreconstructableCount: 1,
      items: 1,
      due: 1,
      averageMasteryPct: 64,
      delayedRecallPct: 90,
      delayedRecallReviews: 3,
    });
    expect(partialMutated.post.learning.recallHorizons.memory).toEqual({
      status: 'partial',
      reason: 'truncated-recall-history',
      horizons: [
        { windowDays: 30, reviews: 3, recallPct: 90 },
        { windowDays: 90, reviews: 3, recallPct: 90 },
      ],
    });
    expect(JSON.stringify(partialMutated)).not.toContain('Secret Private Poem');
    expect(JSON.stringify(partialMutated)).not.toContain('secret-id');

    // Direct summarizeMemory checks: disabled config still wins over historical status.
    expect(summarizeMemory([], {
      postConfig: { memory: { enabled: false } },
      storedCount: 1,
      memoryStatus: { status: 'unavailable', reason: 'post-cutoff-mutation', unreconstructableCount: 1 },
    })).toEqual({ status: 'disabled' });

    // Direct summarizeRecallHorizons: 30d truncation alone triggers partial.
    const horizons30 = summarizeRecallHorizons({
      memoryItems: [{ id: 'm1', overallPct: 50, dueCount: 0 }],
      memoryStoredCount: 1,
      delayedRecall: { status: 'partial', reason: 'truncated-recall-history', reviews: 2, recallPct: 50 },
      delayedRecall90: { reviews: 2, recallPct: 50 },
    }, { memory: { enabled: true } });
    expect(horizons30.memory).toEqual({
      status: 'partial',
      reason: 'truncated-recall-history',
      horizons: [
        { windowDays: 30, reviews: 2, recallPct: 50 },
        { windowDays: 90, reviews: 2, recallPct: 50 },
      ],
    });
  });

  it('reconciles sum(daily[].postMinutes) with post.learning.minutesLast30 when fed from getPostProgress', async () => {
    const { getPostProgress } = await import('../meatspace/postProgress.js');
    const asOf = new Date('2026-08-30T12:00:00.000Z');
    const history = {
      sessions: [
        {
          date: '2026-08-25',
          durationMs: 40000,
          score: 80,
          tasks: [{ module: 'mental-math', type: 'multiplication', score: 80, questions: [{ correct: true, responseMs: 2000 }] }],
        },
        {
          date: '2026-08-26',
          durationMs: 40000,
          score: 85,
          tasks: [{ module: 'mental-math', type: 'multiplication', score: 85, questions: [{ correct: true, responseMs: 2000 }] }],
        },
        {
          date: '2026-08-27',
          durationMs: 0,
          actualDurationMs: 18000,
          score: 100,
          tasks: [{ module: 'mental-math', type: 'multiplication', score: 100, questions: [{ correct: true, responseMs: 1500 }] }],
        },
        {
          date: '2026-08-28',
          durationMs: 0,
          score: 90,
          tasks: [{ module: 'mental-math', type: 'multiplication', score: 90, questions: [{ correct: true, responseMs: 1800 }] }],
        },
      ],
      training: [
        {
          date: '2026-08-29',
          module: 'morse',
          drillType: 'morse-copy',
          questionCount: 5,
          correctCount: 5,
          totalMs: 90000,
        },
      ],
    };

    const liveProgress = await getPostProgress({ days: 30, history, now: asOf, postConfig: {} });
    const report = buildPortosMetricsReport({
      engagement: { today, post: okPost, creativeCommissions: creative },
      progress: liveProgress,
      generatedAt: asOf.toISOString(),
      postConfig: {},
    });

    const dailySum = report.daily.reduce((sum, day) => sum + day.postMinutes, 0);
    expect(report.daily.find((day) => day.date === '2026-08-27')).toMatchObject({ postActive: true, postMinutes: 1 });
    expect(report.daily.find((day) => day.date === '2026-08-28')).toMatchObject({ postActive: true, postMinutes: 0 });
    expect(report.daily.find((day) => day.date === '2026-08-29')).toMatchObject({ postActive: true, postMinutes: 2 });
    expect(dailySum).toBe(5);
    expect(report.post.learning.minutesLast30).toBe(dailySum);
  });
});

describe('POST sub-store shape guards and clean ENOENT defaults', () => {
  let getPostConfig;
  let loadMemoryItems;
  let getReviewSchedule;
  let getLearnMetrics;

  beforeAll(async () => {
    ({ getPostConfig } = await import('../meatspace/postConfig.js'));
    ({ loadMemoryItems } = await import('../meatspace/meatspacePostMemory/store.js'));
    ({ getReviewSchedule } = await import('../meatspace/meatspacePostReview.js'));
    ({ getLearnMetrics } = await import('../meatspace/meatspacePostLearn.js'));
  });

  beforeEach(async () => {
    await rm(PATHS.meatspace, { recursive: true, force: true });
    await mkdir(PATHS.meatspace, { recursive: true });
  });

  afterAll(cleanupTempDataRoots);

  const seedStore = (filename, content) => writeFile(join(PATHS.meatspace, filename), content, 'utf8');

  it('rejects scalar, null, and array JSON in post-config.json while preserving ENOENT defaults', async () => {
    const clean = await getPostConfig();
    expect(clean.mentalMath.enabled).toBe(true);
    expect(clean.reminder.enabled).toBe(false);

    for (const malformed of ['null', '42', '"hello"', 'true', '[]', '[1, 2]']) {
      await seedStore('post-config.json', malformed);
      await expect(getPostConfig()).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    }
  });

  it('rejects malformed post-memory-items.json instead of seeding defaults, while preserving ENOENT seeding', async () => {
    const clean = await loadMemoryItems();
    expect(Array.isArray(clean)).toBe(true);
    expect(clean.some((item) => item.id === 'elements-song')).toBe(true);

    for (const malformed of ['null', '42', '"bad"', '[]', '{}', '{"items": null}', '{"items": {}}', '{"items": "nope"}']) {
      await seedStore('post-memory-items.json', malformed);
      await expect(loadMemoryItems()).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    }
  });

  it('rejects malformed post-review-schedule.json while preserving ENOENT defaults', async () => {
    expect(await getReviewSchedule()).toEqual([]);

    for (const malformed of ['null', '42', '"bad"', '[]', '{}', '{"skills": null}', '{"skills": []}', '{"skills": "nope"}']) {
      await seedStore('post-review-schedule.json', malformed);
      await expect(getReviewSchedule()).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    }
  });

  it('rejects malformed post-learn-decks.json while preserving ENOENT defaults', async () => {
    expect(await getLearnMetrics(new Date('2026-08-30T12:00:00.000Z'))).toMatchObject({
      windowDays: 30,
      deckCount: 0,
      totalCards: 0,
      dueCount: 0,
      states: { new: 0, due: 0, scheduled: 0, learned: 0 },
      cardsAdded: 0,
      reviews: 0,
      recallPct: null,
      cardsCheckedAt7Days: 0,
      cardsRetainedAt7Days: null,
    });

    for (const malformed of ['null', '42', '"bad"', '[]', '{}', '{"decks": null}', '{"decks": {}}', '{"decks": "nope"}']) {
      await seedStore('post-learn-decks.json', malformed);
      await expect(getLearnMetrics(new Date('2026-08-30T12:00:00.000Z'))).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    }
  });
});

describe('buildPortosMetricsReport — unified zero-evidence filtering', () => {
  it('aligns daily[].postActive counts with post.activeDaysLast30 and excludes zero-evidence minutes', async () => {
    const [{ summarizePostEngagement }, { getPostProgress }] = await Promise.all([
      import('../portosProductMetrics.js'),
      import('../meatspace/postProgress.js'),
    ]);
    const history = {
      sessions: [
        {
          id: 'real-day',
          date: '2026-08-28',
          startedAt: '2026-08-28T10:00:00.000Z',
          completedAt: '2026-08-28T10:03:00.000Z',
          durationMs: 180000,
          score: 88,
          activityEvidence: true,
          tasks: [{ module: 'mental-math', type: 'multiplication', score: 88, answeredCount: 5 }],
        },
        {
          id: 'zero-evidence-session',
          date: '2026-08-29',
          startedAt: '2026-08-29T10:00:00.000Z',
          completedAt: '2026-08-29T10:04:00.000Z',
          durationMs: 240000,
          score: 0,
          activityEvidence: false,
          tasks: [{ module: 'mental-math', type: 'multiplication', score: 0, answeredCount: 0, questions: [] }],
        },
      ],
      training: [
        {
          id: 'zero-evidence-training',
          date: today,
          timestamp: `${today}T09:00:00.000Z`,
          module: 'cognitive',
          drillType: 'stroop',
          totalMs: 120000,
          score: 0,
          activityEvidence: false,
        },
      ],
    };

    const postEngagement = summarizePostEngagement({
      sessions: history.sessions,
      trainingEntries: history.training,
      today,
      timezone: 'UTC',
    });
    const progress = await getPostProgress({
      days: 30,
      now: `${today}T12:00:00.000Z`,
      timezone: 'UTC',
      history,
      postConfig: { mentalMath: { enabled: true }, cognitive: { enabled: true } },
    });
    const report = buildPortosMetricsReport({
      engagement: { today, post: postEngagement, creativeCommissions: creative },
      progress,
      outputs: { status: 'ok' },
      generatedAt: `${today}T12:00:00.000Z`,
      postConfig: { mentalMath: { enabled: true }, cognitive: { enabled: true } },
    });

    const activeDailyRows = report.daily.filter((row) => row.postActive);
    expect(report.post.activeDaysLast30).toBe(1);
    expect(activeDailyRows).toHaveLength(report.post.activeDaysLast30);
    expect(activeDailyRows.map((row) => row.date)).toEqual(['2026-08-28']);
    expect(report.daily.find((row) => row.date === '2026-08-29')).toMatchObject({ postActive: false, postMinutes: 0 });
    expect(report.daily.find((row) => row.date === today)).toMatchObject({ postActive: false, postMinutes: 0 });
    expect(report.post.learning.minutesLast30).toBe(3);
  });
});
