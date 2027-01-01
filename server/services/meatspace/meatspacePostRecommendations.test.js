import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Recommendation composition (issue #2100). The pure functions
// (composePostRecommendations / weakestSkillsFromStats / stalledProgressions)
// need no mocks; getPostRecommendations is exercised through the same
// mocked-fileUtils harness the other POST service tests use.
const state = { sessions: [], training: [], memoryItems: [], reviewSchedule: { skills: {} }, morse: { kochLevel: null, settings: null, rounds: [] }, config: {}, learnDecks: [], learnDecksError: null };

vi.mock('../../lib/fileUtils.js', () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  PATHS: { data: '/tmp/test-data', meatspace: '/tmp/test-meatspace' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  readJSONFile: vi.fn((path, defaultValue) => {
    if (typeof path === 'string') {
      if (path.includes('post-sessions')) return Promise.resolve({ sessions: state.sessions });
      if (path.includes('post-training-log')) return Promise.resolve({ entries: state.training });
      if (path.includes('memory-items')) return Promise.resolve({ items: state.memoryItems });
      if (path.includes('post-review-schedule')) return Promise.resolve(state.reviewSchedule);
      if (path.includes('post-morse')) return Promise.resolve(state.morse);
      if (path.includes('post-config')) return Promise.resolve(state.config);
      if (path.includes('post-learn-decks')) {
        if (state.learnDecksError) return Promise.reject(state.learnDecksError);
        return Promise.resolve({ decks: state.learnDecks });
      }
    }
    return Promise.resolve(defaultValue);
  }),
}));

// POST recommendation and stats day keys derive from getUserTimezone → getSettings
// (issue #2681). Pin it to UTC by default so the day boundary is deterministic;
// tz-specific tests set the mutable state below.
const settingsState = vi.hoisted(() => ({ timezone: 'UTC' }));
vi.mock('../settings.js', () => ({
  getSettings: () => Promise.resolve(settingsState),
}));

import {
  composePostRecommendations,
  stalledProgressions,
  formatStalledProgressionDetail,
  updatePostConfig,
  isRecDrillRunnable,
  isRecDrillProgressive,
  memoryPracticeDeepLink,
  memoryDrillType,
  memoryItemIdFromReview,
  practicedTodayFromActivity,
  recentPracticeFromActivity,
  weakestSkillsFromStats,
} from './meatspacePost.js';
import { getPostRecommendations } from './meatspacePostRecommendations.js';
import { POST_BENCHMARK_PROTOCOL } from './postBenchmark.js';
import { applyReviewResult } from './meatspacePostReview.js';
import { atomicWrite } from '../../lib/fileUtils.js';

beforeEach(() => {
  state.sessions = [];
  state.training = [];
  state.memoryItems = [];
  state.reviewSchedule = { skills: {} };
  state.morse = { kochLevel: null, settings: null, rounds: [] };
  state.config = {};
  state.learnDecks = [];
  state.learnDecksError = null;
  settingsState.timezone = 'UTC';
  atomicWrite.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

// Read back the config object written to post-config.json by the most recent
// updatePostConfig call (atomicWrite is the mocked writer).
function lastWrittenConfig() {
  const call = [...atomicWrite.mock.calls].reverse().find(([p]) => typeof p === 'string' && p.includes('post-config'));
  return call?.[1];
}

describe('weakestSkillsFromStats sample filtering', () => {
  it('returns the lowest-accuracy drill with samples', () => {
    const stats = {
      byDrillAccuracy: { 'mental-math:multiplication': 0.9, 'cognitive:n-back': 0.5 },
      byDrillCount: { 'mental-math:multiplication': 4, 'cognitive:n-back': 3 },
    };
    const [w] = weakestSkillsFromStats(stats);
    expect(w.type).toBe('n-back');
    expect(w.module).toBe('cognitive');
    expect(w.accuracy).toBe(0.5);
  });

  it('ignores drills with zero samples', () => {
    const stats = {
      byDrillAccuracy: { 'cognitive:n-back': 0.2, 'mental-math:powers': 0.8 },
      byDrillCount: { 'cognitive:n-back': 0, 'mental-math:powers': 5 },
    };
    expect(weakestSkillsFromStats(stats).map(({ type }) => type)).toEqual(['powers']);
  });

  it('returns an empty ranking when there is no accuracy signal', () => {
    expect(weakestSkillsFromStats({ byDrillAccuracy: {}, byDrillCount: {} })).toEqual([]);
    expect(weakestSkillsFromStats(null)).toEqual([]);
  });
});

describe('stalledProgressions', () => {
  const stalledLadder = { level: 1, atHardest: false, currentMastered: false, thresholds: { minSamples: 12 }, levels: [
    { level: 0, label: '1×1-digit', samples: 20, mastered: true },
    { level: 1, label: '1×2-digit', samples: 4, mastered: false },
    { level: 2, label: '1×1×1-digit', samples: 0, mastered: false },
  ] };

  it('reports remaining reps to the next multiplication rung', () => {
    const out = stalledProgressions(stalledLadder, null, {}, {});
    expect(out).toHaveLength(1);
    expect(out[0].drillType).toBe('multiplication');
    expect(out[0].remaining).toBe(8); // 12 - 4
    expect(out[0].nextLabel).toBe('1×1×1-digit');
  });

  it('omits a ladder that is mastered-and-advancing or at its hardest rung', () => {
    expect(stalledProgressions({ ...stalledLadder, currentMastered: true }, null, {}, {})).toHaveLength(0);
    expect(stalledProgressions({ ...stalledLadder, atHardest: true }, null, {}, {})).toHaveLength(0);
  });

  it('reports an engaged Powers technique that still needs mastery reps', () => {
    const powers = {
      ...stalledLadder,
      levels: stalledLadder.levels.map(rung => ({ ...rung, label: `Technique ${rung.level}` })),
    };
    const out = stalledProgressions(null, powers, {}, {});
    expect(out).toEqual([expect.objectContaining({
      drillType: 'powers',
      label: 'Powers',
      remaining: 8,
      nextLabel: 'Technique 2',
    })]);
  });

  it('includes cognitive ladders and a Morse Koch step once level is set', () => {
    const cognitiveLadder = (label) => ({ level: 0, atHardest: false, currentMastered: false, thresholds: { minSamples: 3 }, levels: [
      { level: 0, label, samples: 1, mastered: false },
      { level: 1, label: `Harder ${label}`, samples: 0, mastered: false },
    ] });
    const cog = {
      'n-back': cognitiveLadder('1-back @ 2500ms'),
      'task-switching': cognitiveLadder('Two rules'),
      'go-no-go': cognitiveLadder('Distinct lures'),
      flanker: cognitiveLadder('Mostly congruent'),
    };
    const out = stalledProgressions(null, null, cog, { kochLevel: 5, kochLevelSet: true, maxKochLevel: 41 });
    const nback = out.find(o => o.drillType === 'n-back');
    expect(nback.remaining).toBe(2); // 3 - 1
    const morse = out.find(o => o.drillType === 'morse-copy');
    expect(morse.deepLink).toBe('/post/morse/copy');
    expect(morse.nextLabel).toBe('Koch level 6');
    expect(out).toEqual(expect.arrayContaining([
      expect.objectContaining({ drillType: 'task-switching', label: 'Task Switching' }),
      expect.objectContaining({ drillType: 'go-no-go', label: 'Go No Go' }),
      expect.objectContaining({ drillType: 'flanker', label: 'Flanker' }),
    ]));
  });

  it('does not surface Morse for a fresh install (level not set)', () => {
    const out = stalledProgressions(null, null, {}, { kochLevel: 2, kochLevelSet: false, maxKochLevel: 41 });
    expect(out.find(o => o.drillType === 'morse-copy')).toBeUndefined();
  });

  it('skips an untouched ladder (fresh install: level 0, no samples, no floor)', () => {
    const fresh = { level: 0, floorLevel: 0, atHardest: false, currentMastered: false, thresholds: { minSamples: 12 }, levels: [
      { level: 0, label: '1×1-digit', samples: 0, mastered: false },
      { level: 1, label: '1×2-digit', samples: 0, mastered: false },
    ] };
    expect(stalledProgressions(fresh, null, { 'n-back': fresh }, {})).toHaveLength(0);
  });

  it('surfaces a ladder once the user has earned a higher floor even with no windowed samples', () => {
    const earned = { level: 1, floorLevel: 1, atHardest: false, currentMastered: false, thresholds: { minSamples: 12 }, levels: [
      { level: 0, label: '1×1-digit', samples: 0, mastered: true },
      { level: 1, label: '1×2-digit', samples: 0, mastered: false },
      { level: 2, label: '1×1×1-digit', samples: 0, mastered: false },
    ] };
    const out = stalledProgressions(earned, null, {}, {});
    expect(out).toHaveLength(1);
    expect(out[0].remaining).toBe(12);
  });

  it('surfaces engaged unmastered math ladders and applied-numeracy with 1-based Level labels, skipping fresh or mastered ladders', () => {
    const mathLadders = {
      'doubling-chain': {
        type: 'doubling-chain',
        level: 1,
        floorLevel: 1,
        atHardest: false,
        currentMastered: false,
        thresholds: { minSamples: 3 },
        levels: [
          { level: 0, label: '6 steps', samples: 3, mastered: true },
          { level: 1, label: '8 steps', samples: 1, mastered: false },
          { level: 2, label: '10 steps', samples: 0, mastered: false },
        ],
      },
      'serial-subtraction': {
        type: 'serial-subtraction',
        level: 0,
        floorLevel: 0,
        atHardest: false,
        currentMastered: false,
        thresholds: { minSamples: 3 },
        levels: [
          { level: 0, label: '6 steps', samples: 2, mastered: false },
          { level: 1, label: '8 steps', samples: 0, mastered: false },
        ],
      },
      estimation: {
        type: 'estimation',
        level: 0,
        floorLevel: 0,
        atHardest: false,
        currentMastered: false,
        thresholds: { minSamples: 3 },
        levels: [
          { level: 0, label: '±15% tolerance', samples: 0, mastered: false },
          { level: 1, label: '±10% tolerance', samples: 0, mastered: false },
        ],
      },
    };
    const appliedNumeracy = {
      type: 'applied-numeracy',
      level: 1,
      floorLevel: 0,
      difficulty: 2,
      label: 'Level 2',
      atHardest: false,
      currentMastered: false,
      thresholds: { minSamples: 3 },
      levels: [
        { level: 0, difficulty: 1, samples: 3, mastered: true },
        { level: 1, difficulty: 2, samples: 1, mastered: false },
        { level: 2, difficulty: 3, samples: 0, mastered: false },
      ],
    };

    const out = stalledProgressions(null, null, {}, {}, mathLadders, appliedNumeracy);
    expect(out).toEqual([
      {
        drillType: 'doubling-chain',
        label: 'Doubling Chain',
        sampleUnit: 'runs',
        remaining: 2,
        remainingSamples: 2,
        remainingRatio: 2 / 3,
        blockingGates: ['samples'],
        targetAccuracy: null,
        targetMs: null,
        nextLabel: '10 steps',
        deepLink: '/post/launcher',
      },
      {
        drillType: 'serial-subtraction',
        label: 'Serial Subtraction',
        sampleUnit: 'runs',
        remaining: 1,
        remainingSamples: 1,
        remainingRatio: 1 / 3,
        blockingGates: ['samples'],
        targetAccuracy: null,
        targetMs: null,
        nextLabel: '8 steps',
        deepLink: '/post/launcher',
      },
      {
        drillType: 'applied-numeracy',
        label: 'Applied Numeracy',
        sampleUnit: 'runs',
        remaining: 2,
        remainingSamples: 2,
        remainingRatio: 2 / 3,
        blockingGates: ['samples'],
        targetAccuracy: null,
        targetMs: null,
        nextLabel: 'Level 3',
        deepLink: '/post/launcher',
      },
    ]);

    // Unengaged or mastered/atHardest applied-numeracy and estimation are skipped.
    const freshNumeracy = {
      ...appliedNumeracy,
      level: 0,
      floorLevel: 0,
      difficulty: 1,
      levels: [
        { level: 0, difficulty: 1, samples: 0, mastered: false },
        { level: 1, difficulty: 2, samples: 0, mastered: false },
      ],
    };
    expect(stalledProgressions(null, null, {}, {}, { estimation: mathLadders.estimation }, freshNumeracy)).toEqual([]);
    expect(stalledProgressions(null, null, {}, {}, {}, { ...appliedNumeracy, atHardest: true })).toEqual([]);
    expect(stalledProgressions(null, null, {}, {}, {}, { ...appliedNumeracy, currentMastered: true })).toEqual([]);
  });

  it('attaches sampleUnit, unclamped remainingSamples, remainingRatio, and blockingGates across ladder types', () => {
    const mulSpeedBlocked = {
      level: 0,
      atHardest: false,
      currentMastered: false,
      thresholds: { minSamples: 12, targetAccuracy: 0.9 },
      levels: [
        { level: 0, label: '1×1-digit', samples: 12, accuracy: 0.95, avgResponseMs: 6200, targetMs: 4400, mastered: false },
        { level: 1, label: '1×2-digit', samples: 0, mastered: false },
      ],
    };
    const powersPartial = {
      level: 0,
      atHardest: false,
      currentMastered: false,
      thresholds: { minSamples: 12, targetAccuracy: 0.9 },
      levels: [
        { level: 0, label: 'Powers of 2 — recall table', samples: 8, accuracy: 0.95, avgResponseMs: 2800, targetMs: 4000, mastered: false },
        { level: 1, label: 'Small squares & cubes', samples: 0, mastered: false },
      ],
    };
    const cogWithDecision = {
      stroop: {
        level: 0,
        atHardest: false,
        currentMastered: false,
        thresholds: { minSamples: 3, targetAccuracy: 0.9 },
        decision: { action: 'hold', reasons: ['accuracy', 'speed'] },
        levels: [
          {
            level: 0,
            label: 'Classic 4-color',
            samples: 4,
            accuracy: 0.82,
            avgResponseMs: 2600,
            targetMs: 2000,
            mastered: false,
          },
          { level: 1, label: 'Fast 4-color', samples: 0, mastered: false },
        ],
      },
    };
    const mathAccBlocked = {
      'serial-subtraction': {
        level: 0,
        atHardest: false,
        currentMastered: false,
        thresholds: { minSamples: 3, targetAccuracy: 0.9 },
        levels: [
          { level: 0, label: '5 steps (-3)', samples: 3, accuracy: 0.75, mastered: false },
          { level: 1, label: '7 steps (-4)', samples: 0, mastered: false },
        ],
      },
    };

    const out = stalledProgressions(
      mulSpeedBlocked,
      powersPartial,
      cogWithDecision,
      { kochLevel: 3, kochLevelSet: true, maxKochLevel: 41 },
      mathAccBlocked,
    );

    const mul = out.find((o) => o.drillType === 'multiplication');
    expect(mul).toMatchObject({
      sampleUnit: 'questions',
      remaining: 0,
      remainingSamples: 0,
      remainingRatio: 0,
      blockingGates: ['speed'],
      targetAccuracy: 0.9,
      targetMs: 4400,
    });

    const powers = out.find((o) => o.drillType === 'powers');
    expect(powers).toMatchObject({
      sampleUnit: 'questions',
      remaining: 4,
      remainingSamples: 4,
      blockingGates: ['samples'],
      targetAccuracy: 0.9,
      targetMs: 4000,
    });
    expect(powers.remainingRatio).toBeCloseTo(4 / 12, 6);

    const stroop = out.find((o) => o.drillType === 'stroop');
    expect(stroop).toMatchObject({
      sampleUnit: 'runs',
      remaining: 0,
      remainingSamples: 0,
      remainingRatio: 0,
      blockingGates: ['accuracy', 'speed'],
      targetAccuracy: 0.9,
      targetMs: 2000,
    });

    const sub = out.find((o) => o.drillType === 'serial-subtraction');
    expect(sub).toMatchObject({
      sampleUnit: 'runs',
      remaining: 0,
      remainingSamples: 0,
      remainingRatio: 0,
      blockingGates: ['accuracy'],
      targetAccuracy: 0.9,
      targetMs: null,
    });

    const morse = out.find((o) => o.drillType === 'morse-copy');
    expect(morse).toMatchObject({
      sampleUnit: null,
      remaining: null,
      remainingSamples: null,
      remainingRatio: null,
      blockingGates: [],
    });
  });

  it('flags timed_samples gate and remainingTimedSamples when multiplication or powers rung has enough samples but timedSamples < minSamples', () => {
    const mulUntimedOnly = {
      level: 0,
      atHardest: false,
      currentMastered: false,
      thresholds: { minSamples: 12, targetAccuracy: 0.9 },
      levels: [
        { level: 0, label: '1×1-digit', samples: 20, timedSamples: 0, accuracy: 1, avgResponseMs: 0, targetMs: 4400, mastered: false },
        { level: 1, label: '1×2-digit', samples: 0, timedSamples: 0, mastered: false },
      ],
    };
    const powersPartialTimed = {
      level: 0,
      atHardest: false,
      currentMastered: false,
      thresholds: { minSamples: 12, targetAccuracy: 0.9 },
      levels: [
        { level: 0, label: 'Powers of 2 — recall table', samples: 16, timedSamples: 4, accuracy: 1, avgResponseMs: 2800, targetMs: 4000, mastered: false },
        { level: 1, label: 'Small squares & cubes', samples: 0, timedSamples: 0, mastered: false },
      ],
    };

    const out = stalledProgressions(mulUntimedOnly, powersPartialTimed, {}, {});
    const mul = out.find((o) => o.drillType === 'multiplication');
    expect(mul).toMatchObject({
      remainingSamples: 0,
      remainingTimedSamples: 12,
      blockingGates: ['timed_samples'],
      targetMs: 4400,
    });
    const powers = out.find((o) => o.drillType === 'powers');
    expect(powers).toMatchObject({
      remainingSamples: 0,
      remainingTimedSamples: 8,
      blockingGates: ['timed_samples'],
      targetMs: 4000,
    });
  });

  it('emits timed_samples and remainingTimedSamples across all 4 speed-gated cognitive ladders when timedSamples < minSamples', () => {
    const makeCog = (nextLabel, timedSamples, avgResponseMs, targetMs, extraReasons = []) => ({
      level: 0,
      atHardest: false,
      currentMastered: false,
      thresholds: { minSamples: 3, targetAccuracy: 0.85 },
      decision: { action: 'hold', reasons: [...extraReasons, 'timed_samples'] },
      levels: [
        {
          level: 0,
          label: 'Level 0',
          samples: 4,
          timedSamples,
          accuracy: extraReasons.includes('accuracy') ? 0.75 : 0.95,
          avgResponseMs,
          targetMs,
          mastered: false,
          criteria: {
            speed: { actualMs: avgResponseMs, targetMs, timedSamples, met: false },
          },
        },
        { level: 1, label: nextLabel, samples: 0, timedSamples: 0, mastered: false },
      ],
    });
    const cog = {
      'schulte-table': makeCog('5×5', 0, 0, 2500),
      stroop: makeCog('65% conflict · 12 trials', 1, 1200, 1500),
      'task-switching': makeCog('2 rules · 50% switches · 50% conflict', 2, 1400, 1800),
      flanker: makeCog('40% conflict · distance 3 · strength 2', 0, 0, 1400, ['accuracy']),
    };

    const out = stalledProgressions(null, null, cog, {});
    expect(out.find((o) => o.drillType === 'schulte-table')).toMatchObject({
      sampleUnit: 'runs',
      remainingSamples: 0,
      remainingTimedSamples: 3,
      blockingGates: ['timed_samples'],
    });
    expect(out.find((o) => o.drillType === 'stroop')).toMatchObject({
      sampleUnit: 'runs',
      remainingSamples: 0,
      remainingTimedSamples: 2,
      blockingGates: ['timed_samples'],
    });
    expect(out.find((o) => o.drillType === 'task-switching')).toMatchObject({
      sampleUnit: 'runs',
      remainingSamples: 0,
      remainingTimedSamples: 1,
      blockingGates: ['timed_samples'],
    });
    expect(out.find((o) => o.drillType === 'flanker')).toMatchObject({
      sampleUnit: 'runs',
      remainingSamples: 0,
      remainingTimedSamples: 3,
      blockingGates: ['accuracy', 'timed_samples'],
    });
  });

  it('classifies timedSamples >= minSamples with avgResponseMs === 0 as timed_samples without fabricating a missing count', () => {
    const historicalMul = {
      level: 0,
      atHardest: false,
      currentMastered: false,
      thresholds: { minSamples: 12, targetAccuracy: 0.9 },
      levels: [
        { level: 0, label: '1×1-digit', samples: 12, timedSamples: 12, accuracy: 1, avgResponseMs: 0, targetMs: 4400, mastered: false },
        { level: 1, label: '1×2-digit', samples: 0, timedSamples: 0, mastered: false },
      ],
    };
    const out = stalledProgressions(historicalMul, null, {}, {});
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      drillType: 'multiplication',
      remainingSamples: 0,
      remainingTimedSamples: 0,
      blockingGates: ['timed_samples'],
      targetMs: 4400,
    });
    const detail = formatStalledProgressionDetail(out[0]);
    expect(detail).toBe('Complete timed Test answered questions to unlock the speed check and reach 1×2-digit');
    expect(detail).not.toMatch(/\b\d+\s+timed Test/);
  });

  it('derives blockingGates cleanly for minimal fixtures omitting sampleUnit, accuracy, targetMs, and decision', () => {
    const minimal = {
      level: 0,
      atHardest: false,
      currentMastered: false,
      thresholds: { minSamples: 3 },
      levels: [
        { level: 0, label: 'Start', samples: 3, mastered: false },
        { level: 1, label: 'Next', samples: 0, mastered: false },
      ],
    };
    const out = stalledProgressions(null, null, { 'n-back': minimal }, {});
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      drillType: 'n-back',
      sampleUnit: 'runs',
      remainingSamples: 0,
      remainingRatio: 0,
      blockingGates: [],
      targetAccuracy: null,
      targetMs: null,
    });
  });

  it('surfaces active soft recovery even when the stepped-down rung is mastered, using post-failure recovery progress and backoff', () => {
    const masteringLowerRung = {
      level: 1,
      floorLevel: 2,
      atHardest: false,
      currentMastered: true,
      thresholds: { minSamples: 3, targetAccuracy: 0.9 },
      recovery: {
        active: true,
        fromLevel: 2,
        thresholdAccuracy: 0.5,
        reprobe: false,
        progress: {
          completedSamples: 1,
          requiredSamples: 3,
          remainingSamples: 2,
          accuracy: 0.95,
          exitAccuracy: 0.9,
          failedReprobes: 0,
        },
      },
      levels: [
        { level: 0, label: '4 steps', samples: 3, mastered: true },
        { level: 1, label: '6 steps', samples: 4, accuracy: 0.95, mastered: true },
        { level: 2, label: '8 steps', samples: 3, accuracy: 0.3, mastered: false },
      ],
    };

    const agedOutLowerRung = {
      level: 0,
      floorLevel: 1,
      atHardest: false,
      currentMastered: false,
      thresholds: { minSamples: 3, targetAccuracy: 0.85 },
      recovery: {
        active: true,
        fromLevel: 1,
        thresholdAccuracy: 0.5,
        reprobe: false,
        progress: {
          completedSamples: 2,
          requiredSamples: 6,
          remainingSamples: 4,
          accuracy: 0.9,
          exitAccuracy: 0.85,
          failedReprobes: 1,
        },
      },
      levels: [
        { level: 0, label: 'forward 4–6', samples: 0, mastered: false },
        { level: 1, label: 'forward 5–7', samples: 4, accuracy: 0.35, mastered: false },
      ],
    };

    const accuracyBlockedRecovery = {
      level: 0,
      floorLevel: 1,
      atHardest: false,
      currentMastered: true,
      thresholds: { minSamples: 12, targetAccuracy: 0.9 },
      recovery: {
        active: true,
        fromLevel: 1,
        thresholdAccuracy: 0.5,
        reprobe: false,
        progress: {
          completedSamples: 12,
          requiredSamples: 12,
          remainingSamples: 0,
          accuracy: 0.75,
          exitAccuracy: 0.9,
          failedReprobes: 0,
        },
      },
      levels: [
        { level: 0, label: '1×1-digit', samples: 24, accuracy: 0.95, avgResponseMs: 3000, targetMs: 4400, mastered: true },
        { level: 1, label: '1×2-digit', samples: 12, accuracy: 0.4, avgResponseMs: 5000, targetMs: 6600, mastered: false },
      ],
    };

    const minimalRecovery = {
      level: 0,
      floorLevel: 1,
      atHardest: false,
      currentMastered: true,
      thresholds: { minSamples: 3, targetAccuracy: 0.85 },
      recovery: { active: true, fromLevel: 1, thresholdAccuracy: 0.5, reprobe: false },
      levels: [
        { level: 0, label: '1-back @ 2500ms', samples: 5, mastered: true },
        { level: 1, label: '2-back @ 2500ms', samples: 3, accuracy: 0.4, mastered: false },
      ],
    };

    const out = stalledProgressions(
      accuracyBlockedRecovery,
      null,
      { 'digit-span': agedOutLowerRung, 'n-back': minimalRecovery },
      {},
      { 'doubling-chain': masteringLowerRung },
    );

    const doubling = out.find((o) => o.drillType === 'doubling-chain');
    expect(doubling).toMatchObject({
      drillType: 'doubling-chain',
      sampleUnit: 'runs',
      remaining: 2,
      remainingSamples: 2,
      blockingGates: ['samples'],
      targetAccuracy: 0.9,
      targetMs: null,
      nextLabel: '8 steps',
      recovery: true,
    });
    expect(doubling.remainingRatio).toBeCloseTo(2 / 3, 6);

    const digitSpan = out.find((o) => o.drillType === 'digit-span');
    expect(digitSpan).toMatchObject({
      drillType: 'digit-span',
      sampleUnit: 'runs',
      remaining: 4,
      remainingSamples: 4,
      blockingGates: ['samples'],
      targetAccuracy: 0.85,
      targetMs: null,
      nextLabel: 'forward 5–7',
      recovery: true,
    });
    expect(digitSpan.remainingRatio).toBeCloseTo(4 / 6, 6);

    const mul = out.find((o) => o.drillType === 'multiplication');
    expect(mul).toMatchObject({
      drillType: 'multiplication',
      sampleUnit: 'questions',
      remaining: 0,
      remainingSamples: 0,
      remainingRatio: 0,
      blockingGates: ['accuracy'],
      targetAccuracy: 0.9,
      targetMs: null,
      nextLabel: '1×2-digit',
      recovery: true,
    });

    const nBack = out.find((o) => o.drillType === 'n-back');
    expect(nBack).toMatchObject({
      drillType: 'n-back',
      sampleUnit: 'runs',
      remaining: 3,
      remainingSamples: 3,
      remainingRatio: 1,
      blockingGates: ['samples'],
      targetAccuracy: 0.85,
      targetMs: null,
      nextLabel: '2-back @ 2500ms',
      recovery: true,
    });

    // Still skips atHardest or unengaged ladders even if recovery.active is set.
    expect(stalledProgressions({ ...accuracyBlockedRecovery, atHardest: true }, null, {}, {})).toEqual([]);
    expect(stalledProgressions(null, null, {
      'n-back': {
        level: 0,
        floorLevel: 0,
        atHardest: false,
        currentMastered: false,
        thresholds: { minSamples: 3, targetAccuracy: 0.85 },
        recovery: { active: true, fromLevel: 1 },
        levels: [
          { level: 0, label: '1-back @ 2500ms', samples: 0, mastered: false },
          { level: 1, label: '2-back @ 2500ms', samples: 0, mastered: false },
        ],
      },
    }, {})).toEqual([]);
  });
});

describe('formatStalledProgressionDetail and composePostRecommendations stalled copy', () => {
  it('formats question-counted, run-counted, gate-blocked, Morse, and backward-compatible stalled descriptors', () => {
    expect(formatStalledProgressionDetail({
      drillType: 'powers',
      sampleUnit: 'questions',
      remainingSamples: 4,
      nextLabel: 'Small squares & cubes',
    })).toBe('4 more answered questions to reach Small squares & cubes');

    expect(formatStalledProgressionDetail({
      drillType: 'multiplication',
      sampleUnit: 'questions',
      remainingSamples: 1,
      nextLabel: '1×2-digit',
    })).toBe('1 more answered question to reach 1×2-digit');

    expect(formatStalledProgressionDetail({
      drillType: 'serial-subtraction',
      sampleUnit: 'runs',
      remainingSamples: 2,
      nextLabel: '7 steps (-4)',
    })).toBe('2 more qualifying runs to reach 7 steps (-4)');

    expect(formatStalledProgressionDetail({
      drillType: 'doubling-chain',
      sampleUnit: 'runs',
      remainingSamples: 1,
      nextLabel: '8 steps',
    })).toBe('1 more qualifying run to reach 8 steps');

    const accDetail = formatStalledProgressionDetail({
      drillType: 'serial-subtraction',
      sampleUnit: 'runs',
      remainingSamples: 0,
      blockingGates: ['accuracy'],
      targetAccuracy: 0.9,
      nextLabel: '7 steps (-4)',
    });
    expect(accDetail).toBe('Hit 90% accuracy to reach 7 steps (-4)');
    expect(accDetail).not.toMatch(/clean rep/i);

    const speedDetail = formatStalledProgressionDetail({
      drillType: 'multiplication',
      sampleUnit: 'questions',
      remainingSamples: 0,
      blockingGates: ['speed'],
      targetMs: 4400,
      nextLabel: '1×2-digit',
    });
    expect(speedDetail).toBe('Hit ≤4.4s avg response to reach 1×2-digit');
    expect(speedDetail).not.toMatch(/clean rep/i);

    const bothDetail = formatStalledProgressionDetail({
      drillType: 'stroop',
      sampleUnit: 'runs',
      remainingSamples: 0,
      blockingGates: ['accuracy', 'speed'],
      targetAccuracy: 0.9,
      targetMs: 2000,
      nextLabel: 'Fast 4-color',
    });
    expect(bothDetail).toBe('Hit 90% accuracy and ≤2s avg response to reach Fast 4-color');
    expect(bothDetail).not.toMatch(/clean rep/i);

    // Distinct timed_samples copy across all 6 speed-gated drills
    expect(formatStalledProgressionDetail({
      drillType: 'multiplication',
      sampleUnit: 'questions',
      remainingSamples: 0,
      remainingTimedSamples: 12,
      blockingGates: ['timed_samples'],
      targetMs: 4400,
      nextLabel: '1×2-digit',
    })).toBe('Complete 12 timed Test answered questions to unlock the speed check and reach 1×2-digit');

    expect(formatStalledProgressionDetail({
      drillType: 'powers',
      sampleUnit: 'questions',
      remainingSamples: 0,
      remainingTimedSamples: 1,
      blockingGates: ['timed_samples'],
      targetMs: 4000,
      nextLabel: 'Small squares & cubes',
    })).toBe('Complete 1 timed Test answered question to unlock the speed check and reach Small squares & cubes');

    expect(formatStalledProgressionDetail({
      drillType: 'schulte-table',
      sampleUnit: 'runs',
      remainingSamples: 0,
      remainingTimedSamples: 3,
      blockingGates: ['timed_samples'],
      targetMs: 2500,
      nextLabel: '5×5',
    })).toBe('Complete 3 timed Test qualifying runs to unlock the speed check and reach 5×5');

    expect(formatStalledProgressionDetail({
      drillType: 'stroop',
      sampleUnit: 'runs',
      remainingSamples: 0,
      remainingTimedSamples: 2,
      blockingGates: ['timed_samples'],
      targetMs: 1500,
      nextLabel: '65% conflict · 12 trials',
    })).toBe('Complete 2 timed Test qualifying runs to unlock the speed check and reach 65% conflict · 12 trials');

    expect(formatStalledProgressionDetail({
      drillType: 'task-switching',
      sampleUnit: 'runs',
      remainingSamples: 0,
      remainingTimedSamples: 1,
      blockingGates: ['timed_samples'],
      targetMs: 1800,
      nextLabel: '2 rules · 50% switches · 50% conflict',
    })).toBe('Complete 1 timed Test qualifying run to unlock the speed check and reach 2 rules · 50% switches · 50% conflict');

    expect(formatStalledProgressionDetail({
      drillType: 'flanker',
      sampleUnit: 'runs',
      remainingSamples: 0,
      remainingTimedSamples: 3,
      blockingGates: ['accuracy', 'timed_samples'],
      targetAccuracy: 0.85,
      targetMs: 1400,
      nextLabel: '40% conflict · distance 3 · strength 2',
    })).toBe('Complete 3 timed Test qualifying runs and hit 85% accuracy to reach 40% conflict · distance 3 · strength 2');

    expect(formatStalledProgressionDetail({
      drillType: 'morse-copy',
      sampleUnit: null,
      remainingSamples: null,
      nextLabel: 'Koch level 6',
    })).toBe('Advance to Koch level 6');

    // Backward-compatible minimal fixture with only legacy `remaining`
    expect(formatStalledProgressionDetail({
      drillType: 'multiplication',
      remaining: 5,
      nextLabel: '2×2-digit',
    })).toBe('5 more answered questions to reach 2×2-digit');

    // Recovery copy: run-counted, question-counted, partial low-accuracy, and accuracy-blocked re-probe
    expect(formatStalledProgressionDetail({
      drillType: 'doubling-chain',
      sampleUnit: 'runs',
      remainingSamples: 2,
      targetAccuracy: 0.9,
      nextLabel: '8 steps',
      recovery: true,
    })).toBe('2 more recovery runs; recent recovery accuracy must reach 90% to re-probe 8 steps');

    // Partial low-accuracy recovery (e.g. 1 prior run at 30%, 2 remaining, 90% exit):
    // must keep sample count independent of the trailing-window accuracy gate instead
    // of promising that 2 runs at 90% will clear recovery.
    const partialLowAccDetail = formatStalledProgressionDetail({
      drillType: 'doubling-chain',
      sampleUnit: 'runs',
      remainingSamples: 2,
      blockingGates: ['samples', 'accuracy'],
      targetAccuracy: 0.9,
      nextLabel: '8 steps',
      recovery: true,
    });
    expect(partialLowAccDetail).toBe('2 more recovery runs; recent recovery accuracy must reach 90% to re-probe 8 steps');
    expect(partialLowAccDetail).not.toMatch(/more recovery runs at \d+% accuracy/i);

    expect(formatStalledProgressionDetail({
      drillType: 'digit-span',
      sampleUnit: 'runs',
      remainingSamples: 1,
      targetAccuracy: 0.85,
      nextLabel: 'forward 5–7',
      recovery: true,
    })).toBe('1 more recovery run; recent recovery accuracy must reach 85% to re-probe forward 5–7');

    expect(formatStalledProgressionDetail({
      drillType: 'multiplication',
      sampleUnit: 'questions',
      remainingSamples: 6,
      targetAccuracy: 0.9,
      nextLabel: '1×2-digit',
      recovery: true,
    })).toBe('6 more answered questions; recent recovery accuracy must reach 90% to re-probe 1×2-digit');

    expect(formatStalledProgressionDetail({
      drillType: 'doubling-chain',
      sampleUnit: 'runs',
      remainingSamples: 0,
      blockingGates: ['accuracy'],
      targetAccuracy: 0.9,
      nextLabel: '8 steps',
      recovery: true,
    })).toBe('Hit 90% accuracy to re-probe 8 steps');
  });

  it('uses unit-accurate and gate-accurate copy inside composePostRecommendations', () => {
    const recs = composePostRecommendations({
      stalled: [
        {
          drillType: 'powers',
          label: 'Powers',
          sampleUnit: 'questions',
          remaining: 4,
          remainingSamples: 4,
          remainingRatio: 4 / 12,
          blockingGates: ['samples'],
          nextLabel: 'Small squares & cubes',
          deepLink: '/post/launcher',
        },
        {
          drillType: 'stroop',
          label: 'Stroop',
          sampleUnit: 'runs',
          remaining: 0,
          remainingSamples: 0,
          remainingRatio: 0,
          blockingGates: ['speed'],
          targetMs: 2000,
          nextLabel: 'Fast 4-color',
          deepLink: '/post/launcher',
        },
      ],
      hasHistory: true,
    });
    expect(recs[0].detail).toBe('4 more answered questions to reach Small squares & cubes');
    expect(recs[1].detail).toBe('Hit ≤2s avg response to reach Fast 4-color');
    expect(recs[1].detail).not.toMatch(/clean rep/i);
  });
});

describe('isRecDrillRunnable (issue #2100)', () => {
  it('memory is always runnable (its own tab)', () => {
    expect(isRecDrillRunnable({ sessionModules: [] }, 'memory', 'memory-sequence')).toBe(true);
  });

  it('false when the module is excluded from session composition', () => {
    expect(isRecDrillRunnable({ sessionModules: ['mental-math'] }, 'cognitive', 'n-back')).toBe(false);
  });

  it('null/absent sessionModules means all modules allowed', () => {
    expect(isRecDrillRunnable({}, 'cognitive', 'n-back')).toBe(true);
  });

  it('false when the module or the specific drill is disabled', () => {
    expect(isRecDrillRunnable({ cognitive: { enabled: false } }, 'cognitive', 'n-back')).toBe(false);
    expect(isRecDrillRunnable({ cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: false } } } }, 'cognitive', 'n-back')).toBe(false);
  });

  it('true when the module and drill are both enabled and allowed', () => {
    expect(isRecDrillRunnable({ sessionModules: ['cognitive'], cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: true } } } }, 'cognitive', 'n-back')).toBe(true);
  });
});

describe('isRecDrillProgressive', () => {
  it('defaults to true when config or progressive flag is absent', () => {
    expect(isRecDrillProgressive({}, 'mental-math', 'estimation')).toBe(true);
    expect(isRecDrillProgressive({ mentalMath: { drillTypes: { estimation: { enabled: true, tolerancePct: 10 } } } }, 'mental-math', 'estimation')).toBe(true);
    expect(isRecDrillProgressive({}, 'cognitive', 'n-back')).toBe(true);
    expect(isRecDrillProgressive({}, 'morse', 'morse-copy')).toBe(true);
  });

  it('returns false only when progressive is explicitly false for that drill', () => {
    const config = {
      mentalMath: {
        drillTypes: {
          estimation: { enabled: true, progressive: false, tolerancePct: 10 },
          'doubling-chain': { enabled: true, progressive: true },
          'applied-numeracy': { enabled: true, progressive: false, difficulty: 2 },
        },
      },
      cognitive: {
        drillTypes: {
          'n-back': { enabled: true, progressive: false, n: 2 },
        },
      },
    };
    expect(isRecDrillProgressive(config, 'mental-math', 'estimation')).toBe(false);
    expect(isRecDrillProgressive(config, 'mental-math', 'doubling-chain')).toBe(true);
    expect(isRecDrillProgressive(config, 'mental-math', 'applied-numeracy')).toBe(false);
    expect(isRecDrillProgressive(config, 'cognitive', 'n-back')).toBe(false);
    expect(isRecDrillProgressive(config, 'cognitive', 'digit-span')).toBe(true);
  });
});

describe('isRecDrillRunnable topic/standalone gating (issue #3252)', () => {
  it('a disabled TOPIC blocks its drills even when the module is allowed', () => {
    const config = { sessionModules: ['cognitive'], topics: { cognitive: { enabled: false } } };
    expect(isRecDrillRunnable(config, 'cognitive', 'n-back')).toBe(false);
  });

  it('topic granularity splits the three llm-drills topics apart', () => {
    // wordplay / verbal / imagination all collapse into `llm-drills`, so only a
    // topic-level gate can express "wordplay only".
    const config = { sessionModules: ['llm-drills'], topics: { verbal: { enabled: false }, imagination: { enabled: false } } };
    expect(isRecDrillRunnable(config, 'llm-drills', 'bridge-word')).toBe(true);
    expect(isRecDrillRunnable(config, 'llm-drills', 'wit-comeback')).toBe(false);
    expect(isRecDrillRunnable(config, 'llm-drills', 'what-if')).toBe(false);
  });

  it('morse is gated by its own block, never by sessionModules (it is not a POST module)', () => {
    expect(isRecDrillRunnable({ sessionModules: ['mental-math'] }, 'morse', 'morse-copy')).toBe(true);
    expect(isRecDrillRunnable({ morse: { enabled: false } }, 'morse', 'morse-copy')).toBe(false);
    expect(isRecDrillRunnable({ topics: { morse: { enabled: false } } }, 'morse', 'morse-copy')).toBe(false);
  });

  it('memory honors the module block, the drill type, and the per-ITEM toggle', () => {
    expect(isRecDrillRunnable({ memory: { enabled: false } }, 'memory', 'memory-sequence')).toBe(false);
    expect(isRecDrillRunnable({ memory: { drillTypes: { 'memory-sequence': { enabled: false } } } }, 'memory', 'memory-sequence')).toBe(false);
    const perItem = { memory: { items: { 'elements-song': { enabled: false } } } };
    expect(isRecDrillRunnable(perItem, 'memory', 'memory-sequence', 'elements-song')).toBe(false);
    expect(isRecDrillRunnable(perItem, 'memory', 'memory-sequence', 'raven')).toBe(true);
    // No item id supplied → nothing to filter on.
    expect(isRecDrillRunnable(perItem, 'memory', 'memory-sequence')).toBe(true);
  });

  it('a legacy config with no topics/memory/morse keys runs everything (no migration)', () => {
    const legacy = { sessionModules: ['mental-math', 'cognitive', 'llm-drills', 'memory'] };
    expect(isRecDrillRunnable(legacy, 'memory', 'memory-sequence', 'elements-song')).toBe(true);
    expect(isRecDrillRunnable(legacy, 'morse', 'morse-copy')).toBe(true);
    expect(isRecDrillRunnable(legacy, 'llm-drills', 'wit-comeback')).toBe(true);
    expect(isRecDrillRunnable(legacy, 'cognitive', 'n-back')).toBe(true);
  });
});

describe('getPostRecommendations config filtering (issue #2100)', () => {
  it('drops a weakest-skill rec for a drill excluded from session composition', async () => {
    // History makes n-back the weakest skill, but the config excludes cognitive
    // from composition — so it must not surface as a runnable recommendation.
    state.config = { sessionModules: ['mental-math'] };
    state.sessions = [{
      date: new Date().toISOString().split('T')[0], durationMs: 60000, score: 40,
      tasks: [{ module: 'cognitive', type: 'n-back', score: 40, accuracy: 0.4, completion: 1, questions: [{ answered: 'match', correct: false }] }],
    }];
    const { recommendations } = await getPostRecommendations();
    expect(recommendations.some(r => r.kind === 'weak-skill')).toBe(false);
  });
});

describe('getPostRecommendations topic/item filtering (issue #3252)', () => {
  const dueItem = (id, title) => ({
    id, title, type: 'song', content: { chunks: [] },
    schedule: { ease: 2.5, intervalDays: 1, nextReview: new Date(Date.now() - 86400000).toISOString() },
    mastery: { overallPct: 40, chunks: {} },
  });

  it('drops a due memory item the user switched off, keeping its siblings', async () => {
    state.memoryItems = [dueItem('elements-song', 'The Elements'), dueItem('raven', 'The Raven')];
    state.config = { memory: { items: { 'elements-song': { enabled: false } } } };

    const { recommendations } = await getPostRecommendations();
    const dueIds = recommendations.filter(r => r.kind === 'memory-due').map(r => r.id);
    expect(dueIds).toContain('memory-due:raven');
    expect(dueIds).not.toContain('memory-due:elements-song');
  });

  it('a disabled memory TOPIC drops every due item', async () => {
    state.memoryItems = [dueItem('elements-song', 'The Elements'), dueItem('raven', 'The Raven')];
    state.config = { topics: { memory: { enabled: false } } };

    const { recommendations } = await getPostRecommendations();
    expect(recommendations.some(r => r.kind === 'memory-due')).toBe(false);
  });

  it('keeps every due item under a legacy config with no memory block', async () => {
    state.memoryItems = [dueItem('elements-song', 'The Elements'), dueItem('raven', 'The Raven')];
    state.config = {};

    const { recommendations } = await getPostRecommendations();
    const dueIds = recommendations.filter(r => r.kind === 'memory-due').map(r => r.id);
    expect(dueIds).toEqual(expect.arrayContaining(['memory-due:elements-song', 'memory-due:raven']));
  });

  // Regression: the due-item filter used to probe isRecDrillRunnable with a
  // hardcoded 'memory-sequence', so switching off that ONE practice mode blanked
  // the entire spaced-repetition feed — including items whose recs deep-link to
  // `spaced` / `element-flash` and never run memory-sequence at all.
  it('keeps due items when a single memory DRILL TYPE is switched off', async () => {
    state.memoryItems = [dueItem('elements-song', 'The Elements'), dueItem('raven', 'The Raven')];
    state.config = { memory: { drillTypes: { 'memory-sequence': { enabled: false } } } };

    const { recommendations } = await getPostRecommendations();
    const dueIds = recommendations.filter(r => r.kind === 'memory-due').map(r => r.id);
    expect(dueIds).toEqual(expect.arrayContaining(['memory-due:elements-song', 'memory-due:raven']));
  });

  it('drops every due item when the memory MODULE is switched off', async () => {
    state.memoryItems = [dueItem('elements-song', 'The Elements'), dueItem('raven', 'The Raven')];
    state.config = { memory: { enabled: false } };

    const { recommendations } = await getPostRecommendations();
    expect(recommendations.some(r => r.kind === 'memory-due')).toBe(false);
  });

  // Due re-verifications are config-dependent recs like weakest-skill and
  // stalled-progression, so they get the same gate — they used to pass through
  // ungated, surfacing "Re-verify N-Back" for a topic the user had switched off
  // while the stalled rec for that same ladder was correctly dropped.
  it('drops a ladder re-verification whose topic is switched off', async () => {
    state.reviewSchedule = {
      skills: {
        'n-back:L2': {
          skillId: 'n-back:L2', kind: 'cognitive', drillType: 'n-back', label: 'N-Back level 2',
          nextReview: new Date(Date.now() - 86400000).toISOString(), status: 'due',
        },
      },
    };
    state.config = {};
    const before = await getPostRecommendations();
    expect(before.recommendations.some(r => r.kind === 'skill-review')).toBe(true);

    state.config = { topics: { cognitive: { enabled: false } } };
    const after = await getPostRecommendations();
    expect(after.recommendations.some(r => r.kind === 'skill-review')).toBe(false);
  });

  it('suppresses the morse-copy stalled rec when Morse is switched off', async () => {
    // Mid-Koch progression: the stalled-progression rec fires for a user who has
    // engaged with Morse and isn't at the final level.
    state.morse = { kochLevel: 5, kochLevelSet: true, settings: null, rounds: [] };
    state.config = {};
    const before = await getPostRecommendations();
    expect(before.recommendations.some(r => r.drillType === 'morse-copy')).toBe(true);

    state.config = { morse: { enabled: false } };
    const after = await getPostRecommendations();
    expect(after.recommendations.some(r => r.drillType === 'morse-copy')).toBe(false);
  });

  it('surfaces math-ladder and applied-numeracy stalled nudges and respects per-drill disable flags', async () => {
    const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];
    state.sessions = [{
      date: yesterday,
      durationMs: 60000,
      score: 95,
      tasks: [
        { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 6 }, score: 95, accuracy: 0.95, completion: 1, totalCount: 6 },
        { module: 'mental-math', type: 'applied-numeracy', config: { difficulty: 1 }, score: 90, accuracy: 0.9, completion: 1 },
      ],
    }];
    state.config = {};
    const before = await getPostRecommendations({ limit: 10 });
    const stalledTypes = before.recommendations.filter(r => r.kind === 'stalled-progression').map(r => r.drillType);
    expect(stalledTypes).toEqual(expect.arrayContaining(['doubling-chain', 'applied-numeracy']));

    state.config = { mentalMath: { drillTypes: { 'doubling-chain': { enabled: false }, 'applied-numeracy': { enabled: false } } } };
    const after = await getPostRecommendations({ limit: 10 });
    const afterTypes = after.recommendations.filter(r => r.kind === 'stalled-progression').map(r => r.drillType);
    expect(afterTypes).not.toContain('doubling-chain');
    expect(afterTypes).not.toContain('applied-numeracy');
  });

  it('suppresses stalled-progression nudges for previously practiced drills configured with progressive: false', async () => {
    const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];
    state.sessions = [{
      date: yesterday,
      durationMs: 60000,
      score: 95,
      tasks: [
        { module: 'mental-math', type: 'estimation', config: { level: 0, tolerancePct: 15 }, score: 95, accuracy: 0.95, completion: 1, totalCount: 5 },
        { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 6 }, score: 95, accuracy: 0.95, completion: 1, totalCount: 6 },
        { module: 'mental-math', type: 'applied-numeracy', config: { difficulty: 1 }, score: 90, accuracy: 0.9, completion: 1 },
        { module: 'cognitive', type: 'n-back', config: { level: 0, n: 1 }, score: 90, accuracy: 0.9, completion: 1 },
      ],
    }];
    state.config = {
      mentalMath: {
        drillTypes: {
          estimation: { enabled: true, progressive: false, tolerancePct: 10 },
          'applied-numeracy': { enabled: true, progressive: false, difficulty: 2 },
        },
      },
      cognitive: {
        drillTypes: {
          'n-back': { enabled: true, progressive: false, n: 2 },
        },
      },
    };

    const { recommendations } = await getPostRecommendations({ limit: 10 });
    const stalledTypes = recommendations.filter(r => r.kind === 'stalled-progression').map(r => r.drillType);
    expect(stalledTypes).toContain('doubling-chain');
    expect(stalledTypes).not.toContain('estimation');
    expect(stalledTypes).not.toContain('applied-numeracy');
    expect(stalledTypes).not.toContain('n-back');
  });
});

describe('updatePostConfig goals (issue #2100)', () => {
  it('replaces the goals block wholesale so a goal can be cleared', async () => {
    state.config = { goals: { streakTarget: 5, dailyMinutes: 20 } };
    // A partial goals patch replaces (not deep-merges) — dailyMinutes drops.
    await updatePostConfig({ goals: { streakTarget: 10 } });
    expect(lastWrittenConfig().goals).toEqual({ streakTarget: 10 });
  });

  it('clears all goals when sent an empty goals object', async () => {
    state.config = { goals: { streakTarget: 5 } };
    await updatePostConfig({ goals: {} });
    expect(lastWrittenConfig().goals).toEqual({});
  });

  it('leaves goals untouched when the patch omits them', async () => {
    state.config = { goals: { streakTarget: 5 } };
    await updatePostConfig({ adaptive: { enabled: true } });
    expect(lastWrittenConfig().goals).toEqual({ streakTarget: 5 });
  });
});

describe('composePostRecommendations priority + composition', () => {
  it('orders due memory items ahead of weak skills and stalled progressions', () => {
    const recs = composePostRecommendations({
      dueMemoryItems: [{ id: 'song', title: 'Elements' }],
      weakestSkill: { key: 'cognitive:n-back', type: 'n-back', accuracy: 0.5 },
      stalled: [{ drillType: 'multiplication', label: 'Multiplication', remaining: 5, nextLabel: '2×2-digit', deepLink: '/post/launcher' }],
      hasHistory: true,
    });
    expect(recs.map(r => r.kind)).toEqual(['memory-due', 'weak-skill', 'stalled-progression']);
    expect(recs[0].deepLink).toBe('/post/memory/song/spaced');
    expect(recs.map(r => r.priority)).toEqual([0, 1, 2]);
  });

  it('places due skill re-verifications above weak skills', () => {
    const recs = composePostRecommendations({
      dueReviews: [{ skillId: 'multiplication:L1', label: 'Multiplication 1×2', drillType: 'multiplication', kind: 'multiplication', status: 'due' }],
      weakestSkill: { key: 'cognitive:n-back', type: 'n-back', accuracy: 0.5 },
      hasHistory: true,
    });
    expect(recs[0].kind).toBe('skill-review');
    expect(recs[0].deepLink).toBe('/post/launcher');
    expect(recs[1].kind).toBe('weak-skill');
  });

  it('routes a memory-chunk re-verification into a practice mode, not the launcher', () => {
    const recs = composePostRecommendations({
      dueReviews: [{ skillId: 'memory:song:c1', label: 'Elements — Chorus', kind: 'memory', status: 'due' }],
      hasHistory: true,
    });
    expect(recs[0].kind).toBe('skill-review');
    expect(recs[0].deepLink).toBe('/post/memory/song/spaced');
  });

  it('returns a sensible default for an empty (fresh) history', () => {
    const recs = composePostRecommendations({ hasHistory: false });
    expect(recs).toHaveLength(1);
    expect(recs[0].kind).toBe('default');
    expect(recs[0].deepLink).toBe('/post/launcher');
    expect(recs[0].title).toMatch(/first POST/i);
  });

  it('defaults to a keep-sharp prompt when history exists but nothing is actionable', () => {
    const recs = composePostRecommendations({ hasHistory: true });
    expect(recs[0].kind).toBe('default');
    expect(recs[0].title).toMatch(/streak/i);
  });

  it('caps the list at the limit', () => {
    const recs = composePostRecommendations({
      dueMemoryItems: Array.from({ length: 8 }, (_, i) => ({ id: `m${i}`, title: `Item ${i}` })),
      limit: 3,
    });
    expect(recs).toHaveLength(3);
  });
});

// "Continue Today's Routine" used to loop on one drill forever: it always took
// the #1 rec, and the signals behind that rec (windowed accuracy, ladder stall)
// barely move on a single rep, so it handed back the test just finished
// (issue #3563).
describe('practicedTodayFromActivity', () => {
  it('collects scored-session drill types for the local day only', () => {
    const done = practicedTodayFromActivity([
      { date: '2026-08-05', tasks: [{ type: 'digit-span' }, { type: 'n-back' }] },
      { date: '2026-08-04', tasks: [{ type: 'multiplication' }] },
    ], [], '2026-08-05');
    expect([...done.drillTypes].sort()).toEqual(['digit-span', 'n-back']);
    expect(done.completedSession).toBe(true);
  });

  it('collects both training-log shapes: drill practice and memory practice', () => {
    const done = practicedTodayFromActivity([], [
      { date: '2026-08-05', module: 'morse', drillType: 'morse-copy' },
      { date: '2026-08-05', memoryItemId: 'song', mode: 'spaced' },
      { date: '2026-08-04', drillType: 'wordplay-anagram' },
    ], '2026-08-05');
    expect([...done.drillTypes]).toEqual(['morse-copy']);
    expect([...done.memoryItemIds]).toEqual(['song']);
    // Practice-only days never complete a scored session.
    expect(done.completedSession).toBe(false);
  });

  it('normalizes an ISO-timestamped entry date to its day prefix', () => {
    // Some training-log entries (memory practice) store a full ISO timestamp; a
    // raw `!==` would read those as not-practiced and re-loop the routine.
    const done = practicedTodayFromActivity([], [
      { date: '2026-08-05T21:14:03.000Z', drillType: 'morse-copy' },
    ], '2026-08-05');
    expect([...done.drillTypes]).toEqual(['morse-copy']);
  });

  it('normalizes legacy ISO activity through the configured timezone', () => {
    const done = practicedTodayFromActivity([
      { date: '2026-07-17T15:30:00.000Z', tasks: [{ type: 'digit-span' }] },
    ], [], '2026-07-18', 'Asia/Tokyo');
    expect([...done.drillTypes]).toEqual(['digit-span']);
    expect(done.completedSession).toBe(true);
  });

  it('reports nothing practiced when the local day cannot be resolved', () => {
    const done = practicedTodayFromActivity([{ date: '2026-08-05', tasks: [{ type: 'digit-span' }] }], [], null);
    expect(done.drillTypes.size).toBe(0);
    expect(done.completedSession).toBe(false);
  });
});

describe('composePostRecommendations already-practiced demotion (issue #3563)', () => {
  const stalledDigitSpan = { drillType: 'digit-span', label: 'Digit Span', remaining: 3, nextLabel: 'Level 4', deepLink: '/post/launcher' };
  const stalledMultiplication = { drillType: 'multiplication', label: 'Multiplication', remaining: 5, nextLabel: '2×2-digit', deepLink: '/post/launcher' };

  it('sinks a stalled drill already practiced today below one that is not', () => {
    const recs = composePostRecommendations({
      stalled: [stalledDigitSpan, stalledMultiplication],
      hasHistory: true,
      practicedToday: { drillTypes: ['digit-span'] },
    });
    expect(recs.map(r => r.drillType)).toEqual(['multiplication', 'digit-span']);
    expect(recs.map(r => r.practicedToday)).toEqual([false, true]);
    // Priority is re-stamped AFTER the sort, so it still reads 0..n-1.
    expect(recs.map(r => r.priority)).toEqual([0, 1]);
  });

  it('demotes rather than drops, so a fully-practiced day still shows what is next', () => {
    const recs = composePostRecommendations({
      stalled: [stalledDigitSpan],
      hasHistory: true,
      practicedToday: { drillTypes: ['digit-span'] },
    });
    expect(recs).toHaveLength(1);
    expect(recs[0].practicedToday).toBe(true);
  });

  it('preserves the priority order within each group', () => {
    const recs = composePostRecommendations({
      dueMemoryItems: [{ id: 'song', title: 'Elements' }],
      weakestSkill: { key: 'cognitive:n-back', type: 'n-back', accuracy: 0.5 },
      stalled: [stalledDigitSpan, stalledMultiplication],
      hasHistory: true,
      practicedToday: { drillTypes: ['n-back', 'digit-span'] },
    });
    expect(recs.map(r => r.kind)).toEqual(['memory-due', 'stalled-progression', 'weak-skill', 'stalled-progression']);
    expect(recs.map(r => r.drillType)).toEqual(['memory-sequence', 'multiplication', 'n-back', 'digit-span']);
  });

  it('marks a due memory item practiced by its ITEM id, not its drill type', () => {
    const recs = composePostRecommendations({
      dueMemoryItems: [{ id: 'song', title: 'Elements' }, { id: 'pi', title: 'Pi' }],
      // Both recs carry drillType 'memory-sequence'; only the item id separates them.
      practicedToday: { memoryItemIds: ['song'], drillTypes: ['memory-sequence'] },
    });
    expect(recs.map(r => r.id)).toEqual(['memory-due:pi', 'memory-due:song']);
    expect(recs.map(r => r.practicedToday)).toEqual([false, true]);
  });

  it('marks memory-chunk re-verification by item id', () => {
    const recs = composePostRecommendations({
      dueReviews: [
        { skillId: 'memory:song:c1', label: 'Elements — Chorus', kind: 'memory', status: 'due' },
        { skillId: 'multiplication:L1', label: 'Multiplication 1×2', drillType: 'multiplication', kind: 'multiplication', status: 'due' },
      ],
      practicedToday: { memoryItemIds: ['song'], drillTypes: [] },
    });
    expect(recs.map(r => r.practicedToday)).toEqual([false, true]);
    expect(recs[0].drillType).toBe('multiplication');
  });

  it('demotes only the exact reviewed skill in primary recommendations', () => {
    const recs = composePostRecommendations({
      dueReviews: [1, 2].map(level => ({
        skillId: `multiplication:L${level}`, label: `Multiplication L${level}`,
        drillType: 'multiplication', kind: 'multiplication', status: 'due',
      })),
      practicedToday: { drillTypes: ['multiplication'], reviewedSkillIds: ['multiplication:L1'] },
    });
    expect(recs.map(r => [r.id, r.practicedToday])).toEqual([
      ['skill-review:multiplication:L2', false],
      ['skill-review:multiplication:L1', true],
    ]);
  });

  it('treats the fallback "run a full POST" as done once a scored session lands today', () => {
    const done = composePostRecommendations({ hasHistory: true, practicedToday: { completedSession: true } });
    expect(done[0].kind).toBe('default');
    expect(done[0].practicedToday).toBe(true);
    const notDone = composePostRecommendations({ hasHistory: true, practicedToday: { completedSession: false } });
    expect(notDone[0].practicedToday).toBe(false);
  });

  it('accepts the Set-bearing shape practicedTodayFromActivity returns', () => {
    const recs = composePostRecommendations({
      stalled: [stalledDigitSpan, stalledMultiplication],
      practicedToday: practicedTodayFromActivity([{ date: 'D', tasks: [{ type: 'digit-span' }] }], [], 'D'),
    });
    expect(recs.map(r => r.drillType)).toEqual(['multiplication', 'digit-span']);
  });

  it('leaves the order untouched when nothing has been practiced today', () => {
    const recs = composePostRecommendations({
      weakestSkill: { key: 'cognitive:digit-span', type: 'digit-span', accuracy: 0.4 },
      stalled: [stalledMultiplication],
      hasHistory: true,
      practicedToday: { drillTypes: [], memoryItemIds: [] },
    });
    expect(recs.map(r => r.kind)).toEqual(['weak-skill', 'stalled-progression']);
    expect(recs.every(r => r.practicedToday === false)).toBe(true);
  });
});

describe('getPostRecommendations (integration)', () => {
  it('surfaces a due memory item as the top recommendation', async () => {
    // A memory item overdue for review: nextReview in the past.
    state.memoryItems = [{
      id: 'song', title: 'Elements', type: 'song', content: { chunks: [] },
      schedule: { ease: 2.5, intervalDays: 1, nextReview: new Date(Date.now() - 86400000).toISOString() },
      mastery: { overallPct: 40, chunks: {} },
    }];
    const { recommendations } = await getPostRecommendations();
    expect(recommendations[0].kind).toBe('memory-due');
    // The built-in Elements Song is seeded (and also due), so address this
    // item's rec by id rather than assuming it sorts first.
    const songRec = recommendations.find(r => r.id === 'memory-due:song');
    expect(songRec.deepLink).toBe('/post/memory/song/spaced');
    // Every due-memory rec lands INSIDE a practice mode, not on the item list.
    for (const rec of recommendations.filter(r => r.kind === 'memory-due')) {
      expect(rec.deepLink).not.toBe('/post/memory');
      expect(rec.deepLink.split('/').length).toBeGreaterThan(3);
    }
  });

  it('stops handing back today\'s digit-span drill once it has been practiced (issue #3563)', async () => {
    // The exact loop the user hit: a stalled digit-span ladder pinned the #1
    // rec, "Continue Today's Routine" took rec[0], and the drill it started was
    // the drill just finished. Seed a scored session containing digit-span for
    // today plus a Morse practice track that has NOT been touched.
    const today = new Date().toISOString().slice(0, 10);
    state.sessions = [{
      id: 's1', date: today, score: 60, durationMs: 60000,
      tasks: [{ module: 'cognitive', type: 'digit-span', score: 60, accuracy: 0.4, completion: 1 }],
    }];
    state.morse = { kochLevel: 3, settings: { kochLevel: 3 }, rounds: [] };
    // Memory off, so the only recs left are the drill-shaped ones.
    state.config = { memory: { enabled: false }, topics: { memory: { enabled: false } } };

    const { recommendations } = await getPostRecommendations();
    const digitSpan = recommendations.filter(r => r.drillType === 'digit-span');
    expect(digitSpan.length).toBeGreaterThan(0);
    for (const rec of digitSpan) expect(rec.practicedToday).toBe(true);
    // Something the user has NOT done today outranks it, so the routine advances.
    expect(recommendations[0].practicedToday).toBe(false);
    expect(recommendations[0].drillType).not.toBe('digit-span');
  });

  it('uses the configured local day for legacy session dates', async () => {
    settingsState.timezone = 'Asia/Tokyo';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-18T00:30:00.000Z'));
    state.sessions = [{
      id: 'legacy-local-day',
      date: '2026-07-17T15:30:00.000Z',
      score: 60,
      durationMs: 60000,
      tasks: [{ module: 'cognitive', type: 'digit-span', score: 60, accuracy: 0.4, completion: 1 }],
    }];
    state.morse = { kochLevel: 3, settings: { kochLevel: 3 }, rounds: [] };
    state.config = { memory: { enabled: false }, topics: { memory: { enabled: false } } };

    const { recommendations } = await getPostRecommendations();
    const digitSpan = recommendations.filter(r => r.drillType === 'digit-span');
    expect(digitSpan.length).toBeGreaterThan(0);
    for (const rec of digitSpan) expect(rec.practicedToday).toBe(true);
  });

  it('never returns an empty list on a fresh install', async () => {
    // A fresh install still has the built-in Elements Song memory item (which
    // may be due) so the list is never empty; every entry carries a deep link.
    const { recommendations } = await getPostRecommendations();
    expect(recommendations.length).toBeGreaterThanOrEqual(1);
    for (const rec of recommendations) {
      expect(typeof rec.deepLink).toBe('string');
      expect(rec.deepLink.startsWith('/post')).toBe(true);
    }
  });
});

// An "Up next" rec should START the practice, not open a page the user still
// has to navigate — memory recs used to point at the bare item list, which cost
// 4 clicks to reach an actual drill (issue #3249).
describe('memoryPracticeDeepLink', () => {
  it('routes the built-in Elements Song to its own recall test', () => {
    expect(memoryPracticeDeepLink('elements-song')).toBe('/post/memory/elements/element-flash');
  });

  it('routes any other item to spaced repetition, which targets its weakest chunks', () => {
    expect(memoryPracticeDeepLink('raven')).toBe('/post/memory/raven/spaced');
  });

  it('degrades to the item list when there is no id to route to', () => {
    expect(memoryPracticeDeepLink(null)).toBe('/post/memory');
    expect(memoryPracticeDeepLink(undefined)).toBe('/post/memory');
    expect(memoryPracticeDeepLink('')).toBe('/post/memory');
  });
});

describe('memoryDrillType', () => {
  it('maps elements-song to memory-element-flash and other memory items to memory-sequence', () => {
    expect(memoryDrillType('elements-song')).toBe('memory-element-flash');
    expect(memoryDrillType('raven')).toBe('memory-sequence');
    expect(memoryDrillType(null)).toBe('memory-sequence');
  });

  it('applies memoryDrillType in composePostRecommendations', () => {
    const recs = composePostRecommendations({
      dueMemoryItems: [
        { id: 'elements-song', title: 'The Elements' },
        { id: 'raven', title: 'The Raven' },
      ],
    });
    expect(recs[0]).toMatchObject({
      id: 'memory-due:elements-song',
      kind: 'memory-due',
      drillType: 'memory-element-flash',
      deepLink: '/post/memory/elements/element-flash',
    });
    expect(recs[1]).toMatchObject({
      id: 'memory-due:raven',
      kind: 'memory-due',
      drillType: 'memory-sequence',
      deepLink: '/post/memory/raven/spaced',
    });
  });
});

describe('memoryItemIdFromReview', () => {
  it('prefers the explicit memoryItemId field', () => {
    expect(memoryItemIdFromReview({ memoryItemId: 'raven', skillId: 'memory:other:c1' })).toBe('raven');
  });

  it('falls back to parsing the memory:<itemId>:<chunkId> skillId', () => {
    expect(memoryItemIdFromReview({ skillId: 'memory:raven:v1' })).toBe('raven');
  });

  it('splits on the LAST colon so an item id containing one still resolves', () => {
    expect(memoryItemIdFromReview({ skillId: 'memory:poe:raven:v1' })).toBe('poe:raven');
  });

  it('returns null for a non-memory or unparseable entry', () => {
    expect(memoryItemIdFromReview({ skillId: 'multiplication:L1' })).toBeNull();
    expect(memoryItemIdFromReview({ skillId: 'memory:' })).toBeNull();
    expect(memoryItemIdFromReview({})).toBeNull();
    expect(memoryItemIdFromReview(null)).toBeNull();
  });
});

// Issue #5319: the heuristic tiers (weakest skill, stalled ladder) are driven by
// windowed averages a single rep barely moves, so before this they resolved to
// one fixed drill and the daily routine handed back the same practice every day.
describe('recentPracticeFromActivity (issue #5319)', () => {
  const day = (offset) => new Date(Date.UTC(2026, 2, 10 - offset)).toISOString().slice(0, 10);

  it('collects drill types and memory items across the three-day window, from BOTH feeds', () => {
    const recent = recentPracticeFromActivity(
      [{ date: day(1), tasks: [{ type: 'digit-span' }] }],
      [
        { date: day(2), drillType: 'morse-copy' },
        { date: day(0), memoryItemId: 'elements-song' },
      ],
      day(0),
      'UTC',
    );
    expect(recent.dayKey).toBe(day(0));
    expect([...recent.drillTypes].sort()).toEqual(['digit-span', 'morse-copy']);
    expect([...recent.memoryItemIds]).toEqual(['elements-song']);
  });

  it('excludes activity older than the window so a rotation comes back around', () => {
    const recent = recentPracticeFromActivity(
      [{ date: day(3), tasks: [{ type: 'digit-span' }] }],
      [],
      day(0),
      'UTC',
    );
    expect(recent.drillTypes.has('digit-span')).toBe(false);
  });

  it('re-derives each record\'s day in the CURRENT timezone, not its stored date', () => {
    // Written under a UTC-ish zone as "the 10th", but its instant is the 11th in
    // Tokyo — the window must read it as the local day it actually happened on.
    const recent = recentPracticeFromActivity(
      [{ date: '2026-03-10', startedAt: '2026-03-10T16:00:00.000Z', tasks: [{ type: 'n-back' }] }],
      [],
      '2026-03-11',
      'Asia/Tokyo',
    );
    expect(recent.drillTypes.has('n-back')).toBe(true);
  });

  it('reports an empty window rather than guessing when the local day is unresolvable', () => {
    const recent = recentPracticeFromActivity([{ date: day(0), tasks: [{ type: 'n-back' }] }], [], null, 'UTC');
    expect(recent.dayKey).toBeNull();
    expect(recent.drillTypes.size).toBe(0);
  });
});

describe('weakestSkillsFromStats ranking (issue #5319)', () => {
  it('ranks every sampled drill weakest-first so the caller can skip ineligible ones', () => {
    const stats = {
      byDrillAccuracy: { 'cognitive:digit-span': 0.4, 'mental-math:powers': 0.6, 'cognitive:n-back': 0.5 },
      byDrillCount: { 'cognitive:digit-span': 3, 'mental-math:powers': 3, 'cognitive:n-back': 3 },
    };
    expect(weakestSkillsFromStats(stats).map(s => s.type)).toEqual(['digit-span', 'n-back', 'powers']);
  });
});

describe('getPostRecommendations drill rotation (issue #5319)', () => {
  // Two enabled cognitive drills, both scored, both stalled — the exact shape
  // that used to pin digit-span to the #1 slot indefinitely.
  const scored = (date, type, accuracy) => ({
    id: `s-${date}-${type}`, date, score: Math.round(accuracy * 100), durationMs: 60000,
    tasks: [{ module: 'cognitive', type, score: Math.round(accuracy * 100), accuracy, completion: 1, questions: [{ answered: 'x', correct: false }] }],
  });
  // Memory off so the drill-shaped recs are the whole list.
  const drillsOnlyConfig = { memory: { enabled: false }, topics: { memory: { enabled: false } } };

  beforeEach(() => {
    settingsState.timezone = 'UTC';
    state.config = drillsOnlyConfig;
  });

  it('advances the top recommendation across days instead of repeating one drill', async () => {
    vi.useFakeTimers();
    // Baseline history OUTSIDE the three-day window, so both drills carry an
    // accuracy signal and neither starts out "recently practiced". Seed a
    // recent compatible benchmark (< 14 days old) so the benchmark tier stays
    // satisfied and this test isolates heuristic-tier rotation.
    state.sessions = [
      scored('2026-03-04', 'digit-span', 0.4),
      scored('2026-03-04', 'n-back', 0.4),
      {
        id: 'bench-recent',
        date: '2026-03-05',
        score: 80,
        durationMs: 60000,
        benchmark: {
          protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
          protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
          scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
          formId: 'a',
        },
        tasks: [],
      },
    ];

    const heads = [];
    // Three consecutive days. Each day the user practices whatever was
    // recommended, which is what feeds the next day's recency window.
    for (const today of ['2026-03-10', '2026-03-11', '2026-03-12']) {
      vi.setSystemTime(new Date(`${today}T12:00:00.000Z`));
      const { recommendations } = await getPostRecommendations();
      const head = recommendations[0];
      expect(head.drillType, 'expected a drill-shaped top recommendation').toBeTruthy();
      heads.push(head.drillType);
      state.sessions = [...state.sessions, scored(today, head.drillType, 0.4)];
    }
    // Nothing is served two days running, and the rotation actually varies.
    expect(new Set(heads).size).toBeGreaterThan(1);
    expect(heads[0]).not.toBe(heads[1]);
    expect(heads[1]).not.toBe(heads[2]);
  });

  it('picks the next eligible weakest skill when the lowest-accuracy one is excluded', async () => {
    const today = new Date().toISOString().slice(0, 10);
    state.sessions = [scored(today, 'digit-span', 0.3), scored(today, 'n-back', 0.5)];
    // digit-span is weakest but the user switched that ONE drill off — the tier
    // must walk past it rather than dropping the whole weak-skill slot.
    state.config = { ...drillsOnlyConfig, cognitive: { drillTypes: { 'digit-span': { enabled: false } } } };

    const { recommendations } = await getPostRecommendations();
    const weak = recommendations.find(r => r.kind === 'weak-skill');
    expect(weak?.drillType).toBe('n-back');
  });

  it('never deprioritizes a genuinely due memory item for being practiced yesterday', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00.000Z'));
    state.config = {};
    state.memoryItems = [{
      id: 'raven', title: 'Example Poem', type: 'poem', content: { chunks: [] },
      schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-03-10T00:00:00.000Z' },
      mastery: { overallPct: 40, chunks: {} },
    }];
    // Practiced YESTERDAY (inside the heuristic window) but not today, so the
    // unchanged same-day demotion doesn't apply either.
    state.training = [{ date: '2026-03-10', memoryItemId: 'raven', mode: 'spaced' }];

    const { recommendations } = await getPostRecommendations();
    expect(recommendations[0].kind).toBe('memory-due');
    expect(recommendations[0].practicedToday).toBe(false);
    expect(recommendations.find(r => r.id === 'memory-due:raven')).toBeTruthy();
  });

  it('reports the window it used so the client rotates Quick session off the same signal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00.000Z'));
    state.sessions = [scored('2026-03-10', 'digit-span', 0.4)];
    state.training = [{ date: '2026-03-11', memoryItemId: 'elements-song', mode: 'spaced' }];

    const { recentPractice } = await getPostRecommendations();
    expect(recentPractice.dayKey).toBe('2026-03-11');
    expect(recentPractice.drillTypes).toContain('digit-span');
    expect(recentPractice.memoryItemIds).toContain('elements-song');
  });
});


describe('daily challenge mix', () => {
  // Recent compatible benchmark (< 14 days old) for tests isolating daily-mix
  // slot reservation and rotation without a pending baseline benchmark.
  const recentCompatibleBenchmark = (date = '2026-03-08') => ({
    id: `bench-${date}`,
    date,
    score: 85,
    durationMs: 60000,
    benchmark: {
      protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
      protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
      scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
      formId: 'a',
    },
    tasks: [],
  });

  it('keeps a fixed five-challenge set through completion, varies by local day, and needs no mastery history', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    state.config = {
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { memory: { enabled: false }, learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    const firstResult = await getPostRecommendations();
    const first = firstResult.dailyRecommendations;
    expect(first).toHaveLength(5);
    expect(new Set(first.map(r => r.id)).size).toBe(5);
    expect(first.some(r => r.id === 'benchmark:foundation' && r.practicedToday === false)).toBe(true);
    expect(firstResult.benchmark.due).toBe(true);
    expect((await getPostRecommendations({ limit: 1 })).dailyRecommendations[0]).toEqual(first[0]);
    for (const rec of first) {
      if (rec.kind === 'benchmark-due') {
        state.sessions.push(recentCompatibleBenchmark('2026-03-11'));
      } else {
        state.training.push({ date: '2026-03-11', drillType: rec.drillType });
      }
    }
    const doneResult = await getPostRecommendations();
    const done = doneResult.dailyRecommendations;
    expect(done.map(r => r.id).sort()).toEqual(first.map(r => r.id).sort());
    expect(done.every(r => r.practicedToday)).toBe(true);
    expect(doneResult.benchmark.due).toBe(false);
    vi.setSystemTime(new Date('2026-03-12T12:00:00Z'));
    expect((await getPostRecommendations()).dailyRecommendations.map(r => r.id)).not.toEqual(first.map(r => r.id));
  });

  it('retains a completed memory slot after its review date advances and honors disabled topics', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    state.config = { topics: { math: { enabled: false }, cognitive: { enabled: false }, learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } } };
    const first = (await getPostRecommendations()).dailyRecommendations;
    expect(first).toHaveLength(1);
    expect(first[0].memoryItemId).toBe('elements-song');
    state.memoryItems = [{ id: 'elements-song', title: 'Example Elements', content: {}, schedule: { nextReview: '2026-03-15T00:00:00Z' }, mastery: { overallPct: 10 } }];
    state.training = [{ date: '2026-03-11', memoryItemId: 'elements-song', mode: 'element-flash' }];
    const done = (await getPostRecommendations()).dailyRecommendations;
    expect(done[0].id).toBe(first[0].id);
    expect(done[0].practicedToday).toBe(true);
    state.config.topics.memory = { enabled: false };
    expect((await getPostRecommendations()).dailyRecommendations).toEqual([]);
  });

  it('includes a low-priority Learn setup item linking to /post/learn when Learn is enabled and zero decks exist', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    state.config = {
      sessionModules: ['mental-math', 'cognitive', 'learn'],
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { memory: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    state.learnDecks = [];

    const { dailyRecommendations } = await getPostRecommendations();
    expect(dailyRecommendations).toHaveLength(5);
    const last = dailyRecommendations[dailyRecommendations.length - 1];
    expect(last).toMatchObject({
      id: 'daily:learn-setup',
      kind: 'learn-setup',
      deepLink: '/post/learn',
      drillType: null,
      practicedToday: false,
      priority: 4,
    });
    // Low-priority setup does not displace the top runnable drill when limit is 1.
    const topOnly = (await getPostRecommendations({ limit: 1 })).dailyRecommendations;
    expect(topOnly).toHaveLength(1);
    expect(topOnly[0].id).not.toBe('daily:learn-setup');
  });

  it('omits the Learn setup item when the user already has a deck with zero due cards (caught up)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    state.config = { sessionModules: ['mental-math', 'cognitive', 'learn'] };
    state.learnDecks = [{
      id: 'deck-1',
      title: 'Example Deck',
      createdAt: '2026-03-01T00:00:00Z',
      cards: [{
        id: 'card-1',
        prompt: 'Example prompt',
        answer: 'Example answer',
        addedAt: '2026-03-01T00:00:00Z',
        firstPracticedAt: '2026-03-01T00:00:00Z',
        weekCheck: null,
        review: { reviewStage: 1, status: 'scheduled', nextReviewAt: '2026-03-20T00:00:00Z', verificationPasses: 1, reviewHistory: [] },
      }],
    }];

    const { dailyRecommendations } = await getPostRecommendations();
    expect(dailyRecommendations.some(r => r.kind === 'learn-setup')).toBe(false);
    expect(dailyRecommendations.some(r => r.id === 'daily:learn-cards')).toBe(false);
  });

  it('omits the Learn setup item when Learn is disabled or removed from sessionModules', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    state.learnDecks = [];

    for (const config of [
      { learn: { enabled: false } },
      { learn: { enabled: true, drillTypes: { 'learn-cards': { enabled: false } } } },
      { topics: { learn: { enabled: false } } },
      { sessionModules: ['mental-math', 'cognitive'] },
    ]) {
      state.config = config;
      const { dailyRecommendations } = await getPostRecommendations();
      expect(dailyRecommendations.some(r => r.kind === 'learn-setup')).toBe(false);
    }
  });

  it('does not treat a Learn deck read failure as a zero-deck state', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    state.config = { sessionModules: ['mental-math', 'cognitive', 'learn'] };
    state.learnDecksError = new Error('corrupt decks json');

    const { dailyRecommendations } = await getPostRecommendations();
    expect(dailyRecommendations.some(r => r.kind === 'learn-setup')).toBe(false);
    expect(dailyRecommendations.some(r => r.id === 'daily:learn-cards')).toBe(false);
  });

  it('reserves leading slots for due memory items and due skill reviews with runnable kind and drillType', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    state.sessions = [recentCompatibleBenchmark()];
    state.config = {
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    state.memoryItems = [{
      id: 'elements-song',
      title: 'The Elements',
      type: 'song',
      content: { chunks: [] },
      schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-03-10T00:00:00Z' },
      mastery: { overallPct: 10, chunks: {} },
    }];
    state.reviewSchedule = {
      skills: {
        'multiplication:L1': {
          skillId: 'multiplication:L1',
          kind: 'multiplication',
          drillType: 'multiplication',
          label: 'Multiplication 1x2',
          nextReviewAt: '2026-03-10T00:00:00Z',
          status: 'needs-refresh',
        },
      },
    };

    const { dailyRecommendations, recommendations } = await getPostRecommendations();
    expect(dailyRecommendations).toHaveLength(5);
    expect(dailyRecommendations[0]).toMatchObject({
      id: 'memory-due:elements-song',
      kind: 'memory-due',
      memoryItemId: 'elements-song',
      drillType: 'memory-element-flash',
      deepLink: '/post/memory/elements/element-flash',
      practicedToday: false,
      priority: 0,
    });
    expect(dailyRecommendations[1]).toMatchObject({
      id: 'skill-review:multiplication:L1',
      kind: 'skill-review',
      drillType: 'multiplication',
      deepLink: '/post/launcher',
      practicedToday: false,
      priority: 1,
    });
    expect(dailyRecommendations.slice(2).every(r => r.kind === 'daily-mix')).toBe(true);
    // Variety drills do not duplicate the reserved skill-review drillType.
    expect(dailyRecommendations.slice(2).some(r => r.drillType === 'multiplication')).toBe(false);
    // composePostRecommendations agrees on elements-song drillType and deepLink.
    expect(recommendations.find(r => r.id === 'memory-due:elements-song')).toMatchObject({
      drillType: 'memory-element-flash',
      deepLink: '/post/memory/elements/element-flash',
    });
  });

  it('rotates reserved memory-due and learn-due items on alternating days ahead of skill-review with needs-refresh first', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    state.config = {
      sessionModules: ['mental-math', 'cognitive', 'learn'],
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      memory: { items: { 'elements-song': { enabled: false } } },
      topics: { morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    state.memoryItems = [{
      id: 'raven',
      title: 'The Raven',
      type: 'poem',
      content: { chunks: [] },
      schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-03-10T00:00:00Z' },
      mastery: { overallPct: 20, chunks: {} },
    }];
    state.learnDecks = [{
      id: 'deck-1',
      title: 'Example Deck',
      createdAt: '2026-03-01T00:00:00Z',
      cards: [{
        id: 'card-1',
        prompt: 'Example prompt',
        answer: 'Example answer',
        addedAt: '2026-03-01T00:00:00Z',
        firstPracticedAt: '2026-03-01T00:00:00Z',
        weekCheck: null,
        review: { reviewStage: 0, status: 'scheduled', nextReviewAt: '2026-03-10T00:00:00Z', verificationPasses: 0, reviewHistory: [] },
      }],
    }];
    state.reviewSchedule = {
      skills: {
        'digit-span:L1': {
          skillId: 'digit-span:L1',
          kind: 'cognitive',
          drillType: 'digit-span',
          label: 'Digit Span L1',
          nextReviewAt: '2026-03-09T00:00:00Z',
          status: 'fresh',
        },
        'n-back:L1': {
          skillId: 'n-back:L1',
          kind: 'cognitive',
          drillType: 'n-back',
          label: 'N-Back L1',
          nextReviewAt: '2026-03-10T00:00:00Z',
          status: 'needs-refresh',
        },
      },
    };

    const oddDay = await getPostRecommendations();
    const oddDayRepeat = await getPostRecommendations();
    expect(oddDay.dailyRecommendations).toEqual(oddDayRepeat.dailyRecommendations);
    expect(oddDay.dailyRecommendations).toHaveLength(5);
    expect(oddDay.dailyRecommendations.slice(0, 4).map(r => r.id)).toEqual([
      'learn-due',
      'memory-due:raven',
      'skill-review:n-back:L1',
      'skill-review:digit-span:L1',
    ]);
    expect(oddDay.dailyRecommendations[0]).toMatchObject({
      kind: 'learn-due',
      drillType: 'learn-cards',
      deepLink: '/post/launcher',
    });
    expect(oddDay.dailyRecommendations[1].drillType).toBe('memory-sequence');
    expect(oddDay.dailyRecommendations[4].kind).toBe('daily-mix');
    expect(oddDay.recommendations.slice(0, 2).map(r => r.id)).toEqual(['learn-due', 'memory-due:raven']);

    // Next local day rotates memory-due back to slot 0 ahead of learn-due.
    vi.setSystemTime(new Date('2026-03-12T12:00:00Z'));
    const evenDay = await getPostRecommendations();
    expect(evenDay.dailyRecommendations.slice(0, 4).map(r => r.id)).toEqual([
      'memory-due:raven',
      'learn-due',
      'skill-review:n-back:L1',
      'skill-review:digit-span:L1',
    ]);
    expect(evenDay.recommendations.slice(0, 2).map(r => r.id)).toEqual(['memory-due:raven', 'learn-due']);

    // On a memory-first day, practicing memory today promotes learn-due to slot 0.
    state.training.push({ date: '2026-03-12', memoryItemId: 'raven', mode: 'spaced' });
    const afterMemoryToday = await getPostRecommendations();
    expect(afterMemoryToday.dailyRecommendations[0].id).toBe('learn-due');
    expect(afterMemoryToday.recommendations[0].id).toBe('learn-due');
  });

  it('alternates learn-due into slot 0 in composePostRecommendations even with multiple due memory items', () => {
    const base = {
      dueMemoryItems: [
        { id: 'item-a', title: 'Item A' },
        { id: 'item-b', title: 'Item B' },
      ],
      dueLearnCards: 4,
    };
    const dayEven = composePostRecommendations({ ...base, dayKey: '2026-03-12' });
    const dayOdd = composePostRecommendations({ ...base, dayKey: '2026-03-11' });

    expect(dayEven.map(r => r.id)).toEqual(['memory-due:item-a', 'memory-due:item-b', 'learn-due']);
    expect(dayOdd.map(r => r.id)).toEqual(['learn-due', 'memory-due:item-a', 'memory-due:item-b']);
    expect(dayOdd[0].deepLink).toBe('/post/launcher');
    // Same day key stays deterministic.
    expect(composePostRecommendations({ ...base, dayKey: '2026-03-11' })).toEqual(dayOdd);
    // Practicing all due memory items today promotes learn-due to slot 0 even on a memory-first day.
    const practicedMemory = composePostRecommendations({
      ...base,
      dayKey: '2026-03-12',
      practicedToday: { memoryItemIds: ['item-a', 'item-b'] },
    });
    expect(practicedMemory[0].id).toBe('learn-due');
  });

  it('keeps completed scheduled items in the fixed daily set and demotes them instead of swapping new drills in', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    state.sessions = [recentCompatibleBenchmark()];
    state.config = {
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    state.memoryItems = [{
      id: 'elements-song',
      title: 'The Elements',
      type: 'song',
      content: { chunks: [] },
      schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-03-10T00:00:00Z' },
      mastery: { overallPct: 10, chunks: {} },
    }];
    state.reviewSchedule = {
      skills: {
        'multiplication:L1': {
          skillId: 'multiplication:L1',
          kind: 'multiplication',
          drillType: 'multiplication',
          label: 'Multiplication 1x2',
          nextReviewAt: '2026-03-10T00:00:00Z',
          status: 'needs-refresh',
        },
      },
    };

    const before = (await getPostRecommendations()).dailyRecommendations;
    expect(before.map(r => r.id).slice(0, 2)).toEqual(['memory-due:elements-song', 'skill-review:multiplication:L1']);

    // Complete both scheduled items so their nextReview/nextReviewAt advance into the future.
    state.memoryItems[0].schedule.nextReview = '2026-03-15T00:00:00Z';
    state.training.push({ date: '2026-03-11', memoryItemId: 'elements-song', mode: 'element-flash' });
    state.reviewSchedule.skills['multiplication:L1'].nextReviewAt = '2026-04-10T00:00:00Z';
    state.reviewSchedule.skills['multiplication:L1'].lastReviewedAt = '2026-03-11T12:00:00Z';
    state.reviewSchedule.skills['multiplication:L1'].status = 'fresh';

    const after = (await getPostRecommendations()).dailyRecommendations;
    expect(after.map(r => r.id).sort()).toEqual(before.map(r => r.id).sort());
    expect(after.slice(0, 3).every(r => r.practicedToday === false && r.kind === 'daily-mix')).toBe(true);
    expect(after.slice(3).map(r => r.id)).toEqual(['memory-due:elements-song', 'skill-review:multiplication:L1']);
    expect(after.slice(3).every(r => r.practicedToday === true)).toBe(true);
  });

  it('caps reserved routine reviews to keep at least 1 variety drill when limit >= 3, unless urgent items fill all slots', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    state.config = {
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { memory: { enabled: false }, learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    state.reviewSchedule = {
      skills: {
        'multiplication:L1': { skillId: 'multiplication:L1', kind: 'multiplication', drillType: 'multiplication', label: 'Mul L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'fresh' },
        'powers:L1': { skillId: 'powers:L1', kind: 'powers', drillType: 'powers', label: 'Powers L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'fresh' },
        'n-back:L1': { skillId: 'n-back:L1', kind: 'cognitive', drillType: 'n-back', label: 'N-Back L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'fresh' },
        'digit-span:L1': { skillId: 'digit-span:L1', kind: 'cognitive', drillType: 'digit-span', label: 'Digit Span L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'fresh' },
        'stroop:L1': { skillId: 'stroop:L1', kind: 'cognitive', drillType: 'stroop', label: 'Stroop L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'fresh' },
      },
    };

    const five = (await getPostRecommendations()).dailyRecommendations;
    expect(five).toHaveLength(5);
    expect(five.filter(r => r.kind === 'skill-review')).toHaveLength(4);
    expect(five.filter(r => r.kind === 'daily-mix')).toHaveLength(1);

    const three = (await getPostRecommendations({ limit: 3 })).dailyRecommendations;
    expect(three).toHaveLength(3);
    expect(three.filter(r => r.kind === 'skill-review')).toHaveLength(2);
    expect(three.filter(r => r.kind === 'daily-mix')).toHaveLength(1);

    // When all 5 slots are needed by overdue needs-refresh / due memory items, no variety slot is forced.
    for (const skill of Object.values(state.reviewSchedule.skills)) {
      skill.status = 'needs-refresh';
    }
    const allUrgent = (await getPostRecommendations()).dailyRecommendations;
    expect(allUrgent).toHaveLength(5);
    expect(allUrgent.every(r => r.kind === 'skill-review')).toBe(true);
  });

  it('tracks exact skill identity so reviewing one level of a drill does not demote another due level of the same drill', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-03-11T12:00:00Z');
    vi.setSystemTime(now);
    state.config = {
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { memory: { enabled: false }, learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    state.reviewSchedule = {
      skills: {
        'multiplication:L1': {
          skillId: 'multiplication:L1',
          kind: 'multiplication',
          drillType: 'multiplication',
          label: 'Multiplication L1',
          nextReviewAt: '2026-03-10T00:00:00Z',
          status: 'fresh',
          reviewStage: 0,
          reviewHistory: [],
        },
        'multiplication:L2': {
          skillId: 'multiplication:L2',
          kind: 'multiplication',
          drillType: 'multiplication',
          label: 'Multiplication L2',
          nextReviewAt: '2026-03-10T00:00:00Z',
          status: 'fresh',
          reviewStage: 0,
          reviewHistory: [],
        },
      },
    };

    // A normal (non-review) multiplication practice today must not mark either due skill review as practiced.
    state.sessions.push({
      id: 's-normal',
      date: '2026-03-11',
      tasks: [{ module: 'mental-math', type: 'multiplication', config: { level: 3 } }],
    });
    const afterNormal = await getPostRecommendations();
    const afterNormalPractice = afterNormal.dailyRecommendations;
    expect(afterNormal.recommendations.filter(r => r.kind === 'skill-review').map(r => [r.id, r.practicedToday])).toEqual([
      ['skill-review:multiplication:L1', false],
      ['skill-review:multiplication:L2', false],
    ]);
    expect(afterNormalPractice.slice(0, 2).map(r => r.id)).toEqual([
      'skill-review:multiplication:L1',
      'skill-review:multiplication:L2',
    ]);
    expect(afterNormalPractice.slice(0, 2).every(r => r.practicedToday === false)).toBe(true);

    // Completing only multiplication:L1 via review rep demotes L1 alone, leaving L2 unpracticed at the top.
    state.reviewSchedule.skills['multiplication:L1'] = applyReviewResult(
      state.reviewSchedule.skills['multiplication:L1'],
      true,
      now,
    );
    state.sessions.push({
      id: 's-review-l1',
      date: '2026-03-11',
      tasks: [{ module: 'mental-math', type: 'multiplication', config: { level: 1, review: true, reviewSkillId: 'multiplication:L1' } }],
    });

    const afterReview = await getPostRecommendations();
    expect(afterReview.recommendations[0]).toMatchObject({ id: 'skill-review:multiplication:L2', practicedToday: false });
    const afterL1Review = afterReview.dailyRecommendations;
    expect(afterL1Review[0]).toMatchObject({
      id: 'skill-review:multiplication:L2',
      practicedToday: false,
    });
    const l1 = afterL1Review.find(r => r.id === 'skill-review:multiplication:L1');
    expect(l1).toMatchObject({
      id: 'skill-review:multiplication:L1',
      practicedToday: true,
    });
    expect(afterL1Review[afterL1Review.length - 1].id).toBe('skill-review:multiplication:L1');
  });

  it('preserves fixed daily slot membership when a needs-refresh review passes in a full or overfull urgent pool', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-03-11T12:00:00Z');
    vi.setSystemTime(now);
    state.config = {
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { memory: { enabled: false }, learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    // 5 due needs-refresh reviews (exact full pool) + runnable variety drills available.
    state.reviewSchedule = {
      skills: {
        'digit-span:L1': { skillId: 'digit-span:L1', kind: 'cognitive', drillType: 'digit-span', label: 'Digit Span L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'needs-refresh', reviewStage: 0, reviewHistory: [] },
        'multiplication:L1': { skillId: 'multiplication:L1', kind: 'multiplication', drillType: 'multiplication', label: 'Mul L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'needs-refresh', reviewStage: 0, reviewHistory: [] },
        'n-back:L1': { skillId: 'n-back:L1', kind: 'cognitive', drillType: 'n-back', label: 'N-Back L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'needs-refresh', reviewStage: 0, reviewHistory: [] },
        'powers:L1': { skillId: 'powers:L1', kind: 'powers', drillType: 'powers', label: 'Powers L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'needs-refresh', reviewStage: 0, reviewHistory: [] },
        'stroop:L1': { skillId: 'stroop:L1', kind: 'cognitive', drillType: 'stroop', label: 'Stroop L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'needs-refresh', reviewStage: 0, reviewHistory: [] },
      },
    };

    const beforeFive = (await getPostRecommendations()).dailyRecommendations;
    expect(beforeFive.map(r => r.id)).toEqual([
      'skill-review:digit-span:L1',
      'skill-review:multiplication:L1',
      'skill-review:n-back:L1',
      'skill-review:powers:L1',
      'skill-review:stroop:L1',
    ]);

    // Pass one needs-refresh review: its status flips to `fresh` and nextReviewAt moves out.
    state.reviewSchedule.skills['digit-span:L1'] = applyReviewResult(
      state.reviewSchedule.skills['digit-span:L1'],
      true,
      now,
    );
    expect(state.reviewSchedule.skills['digit-span:L1'].status).toBe('fresh');

    const afterFive = (await getPostRecommendations()).dailyRecommendations;
    // Exact same 5 reserved identities remain — no variety drill swaps in; only digit-span:L1 is demoted.
    expect(afterFive.map(r => r.id)).toEqual([
      'skill-review:multiplication:L1',
      'skill-review:n-back:L1',
      'skill-review:powers:L1',
      'skill-review:stroop:L1',
      'skill-review:digit-span:L1',
    ]);
    expect(afterFive.slice(0, 4).every(r => r.practicedToday === false)).toBe(true);
    expect(afterFive[4].practicedToday).toBe(true);

    // Overfull urgent pool (6 due needs-refresh reviews + an alphabetically earlier due fresh review).
    state.reviewSchedule = {
      skills: {
        'applied-numeracy:D1': { skillId: 'applied-numeracy:D1', kind: 'applied-numeracy', drillType: 'applied-numeracy', label: 'Applied Numeracy D1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'fresh', reviewStage: 0, reviewHistory: [] },
        'digit-span:L1': { skillId: 'digit-span:L1', kind: 'cognitive', drillType: 'digit-span', label: 'Digit Span L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'needs-refresh', reviewStage: 0, reviewHistory: [] },
        'multiplication:L1': { skillId: 'multiplication:L1', kind: 'multiplication', drillType: 'multiplication', label: 'Mul L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'needs-refresh', reviewStage: 0, reviewHistory: [] },
        'n-back:L1': { skillId: 'n-back:L1', kind: 'cognitive', drillType: 'n-back', label: 'N-Back L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'needs-refresh', reviewStage: 0, reviewHistory: [] },
        'powers:L1': { skillId: 'powers:L1', kind: 'powers', drillType: 'powers', label: 'Powers L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'needs-refresh', reviewStage: 0, reviewHistory: [] },
        'stroop:L1': { skillId: 'stroop:L1', kind: 'cognitive', drillType: 'stroop', label: 'Stroop L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'needs-refresh', reviewStage: 0, reviewHistory: [] },
        'trail-making:L1': { skillId: 'trail-making:L1', kind: 'cognitive', drillType: 'trail-making', label: 'Trail Making L1', nextReviewAt: '2026-03-10T00:00:00Z', status: 'needs-refresh', reviewStage: 0, reviewHistory: [] },
      },
    };

    const beforeOverfull = (await getPostRecommendations()).dailyRecommendations;
    expect(beforeOverfull.map(r => r.id)).toEqual([
      'skill-review:digit-span:L1',
      'skill-review:multiplication:L1',
      'skill-review:n-back:L1',
      'skill-review:powers:L1',
      'skill-review:stroop:L1',
    ]);

    state.reviewSchedule.skills['multiplication:L1'] = applyReviewResult(
      state.reviewSchedule.skills['multiplication:L1'],
      true,
      now,
    );

    const afterOverfull = (await getPostRecommendations()).dailyRecommendations;
    // Neither trail-making:L1 (6th urgent) nor applied-numeracy:D1 (earlier fresh) displaces multiplication:L1.
    expect(afterOverfull.map(r => r.id)).toEqual([
      'skill-review:digit-span:L1',
      'skill-review:n-back:L1',
      'skill-review:powers:L1',
      'skill-review:stroop:L1',
      'skill-review:multiplication:L1',
    ]);
    expect(afterOverfull.slice(0, 4).every(r => r.practicedToday === false)).toBe(true);
    expect(afterOverfull[4].practicedToday).toBe(true);
  });

  it('appends a low-priority executive-control setup item when Cognitive is enabled and all three pack drills are disabled', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    state.config = {
      sessionModules: ['mental-math', 'cognitive'],
      topics: { memory: { enabled: false }, learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };

    const { dailyRecommendations } = await getPostRecommendations();
    expect(dailyRecommendations).toHaveLength(5);
    const last = dailyRecommendations[dailyRecommendations.length - 1];
    expect(last).toMatchObject({
      id: 'daily:executive-control-setup',
      kind: 'executive-control-setup',
      deepLink: '/post/config?tab=cognitive',
      drillType: null,
      practicedToday: false,
      priority: 4,
    });
    // Low-priority setup does not displace the top runnable drill when limit is 1.
    const topOnly = (await getPostRecommendations({ limit: 1 })).dailyRecommendations;
    expect(topOnly).toHaveLength(1);
    expect(topOnly[0].id).not.toBe('daily:executive-control-setup');
  });

  it('places executive-control setup behind Learn setup when both apply and respects limit=2', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    state.sessions = [recentCompatibleBenchmark()];
    state.config = {
      sessionModules: ['mental-math', 'cognitive', 'learn'],
      topics: { memory: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    state.learnDecks = [];

    const { dailyRecommendations } = await getPostRecommendations();
    expect(dailyRecommendations).toHaveLength(5);
    expect(dailyRecommendations[3]).toMatchObject({ id: 'daily:learn-setup', kind: 'learn-setup', priority: 3 });
    expect(dailyRecommendations[4]).toMatchObject({ id: 'daily:executive-control-setup', kind: 'executive-control-setup', priority: 4 });
    expect(dailyRecommendations.slice(0, 3).every(r => r.kind === 'daily-mix')).toBe(true);

    // At limit 2, keep one runnable challenge and Learn setup rather than two setup items.
    const topTwo = (await getPostRecommendations({ limit: 2 })).dailyRecommendations;
    expect(topTwo).toHaveLength(2);
    expect(topTwo[0].kind).toBe('daily-mix');
    expect(topTwo[1].id).toBe('daily:learn-setup');
  });

  it('omits the executive-control setup item when Cognitive is disabled, excluded, or any pack drill is enabled', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));

    for (const config of [
      { cognitive: { enabled: false } },
      { sessionModules: ['mental-math'] },
      { topics: { cognitive: { enabled: false } } },
      { cognitive: { drillTypes: { 'task-switching': { enabled: true } } } },
      { cognitive: { drillTypes: { 'go-no-go': { enabled: true } } } },
      { cognitive: { drillTypes: { flanker: { enabled: true } } } },
    ]) {
      state.config = config;
      const { dailyRecommendations } = await getPostRecommendations();
      expect(dailyRecommendations.some(r => r.id === 'daily:executive-control-setup')).toBe(false);
    }
  });

  it('reserves the trailing slot for executive-control setup when progression signals and due items are present, unless urgent due items fill all 5 slots', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    state.config = {
      sessionModules: ['mental-math', 'cognitive', 'memory', 'learn'],
      memory: { items: { 'elements-song': { enabled: false } } },
      topics: { morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    state.sessions = [{
      id: 'active-1',
      date: '2026-03-10',
      durationMs: 60000,
      score: 70,
      tasks: [
        { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 4 }, score: 90, accuracy: 0.9, completion: 1, totalCount: 4 },
        { module: 'cognitive', type: 'n-back', config: { level: 0, n: 1 }, score: 55, accuracy: 0.55, completion: 1, questions: [{ answered: 'match', correct: false }] },
      ],
    }];
    state.memoryItems = [{
      id: 'raven',
      title: 'The Raven',
      type: 'poem',
      content: { chunks: [] },
      schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-03-10T00:00:00Z' },
      mastery: { overallPct: 20, chunks: {} },
    }];
    // Even with learnDecks empty (showLearnSetup === true), active learner with due items + progression signals still sees executive-control opt-in in slot 5.
    state.learnDecks = [];

    const activeFeed = (await getPostRecommendations()).dailyRecommendations;
    expect(activeFeed).toHaveLength(5);
    expect(activeFeed[0].id).toBe('memory-due:raven');
    expect(activeFeed[4]).toMatchObject({
      id: 'daily:executive-control-setup',
      kind: 'executive-control-setup',
      priority: 4,
    });

    // limit=1 never surfaces the setup card.
    const topOne = (await getPostRecommendations({ limit: 1 })).dailyRecommendations;
    expect(topOne).toHaveLength(1);
    expect(topOne[0].id).toBe('memory-due:raven');

    // When 5 urgent due recall items fill all 5 slots, setup cards do not displace them.
    state.memoryItems = ['item-1', 'item-2', 'item-3', 'item-4', 'item-5'].map(id => ({
      id,
      title: id,
      type: 'poem',
      content: { chunks: [] },
      schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-03-10T00:00:00Z' },
      mastery: { overallPct: 20, chunks: {} },
    }));
    const fullUrgent = (await getPostRecommendations()).dailyRecommendations;
    expect(fullUrgent).toHaveLength(5);
    expect(fullUrgent.every(r => r.kind === 'memory-due')).toBe(true);
    expect(fullUrgent.some(r => r.id === 'daily:executive-control-setup')).toBe(false);
  });
});

describe('benchmark cadence recommendations', () => {
  const compatibleBenchmarkSession = (date, formId = 'a') => ({
    id: `bench-${date}-${formId}`,
    date,
    score: 84,
    durationMs: 90000,
    benchmark: {
      protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
      protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
      scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
      formId,
    },
    tasks: [],
  });

  const legacyBenchmarkSession = (date) => ({
    id: `bench-legacy-${date}`,
    date,
    score: 80,
    durationMs: 90000,
    benchmark: {
      protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
      protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
      scorerVersion: 'post-deterministic-v1',
      formId: 'a',
    },
    tasks: [],
  });

  it('places benchmark-due below recall tiers and above heuristic tiers in composePostRecommendations', () => {
    const recs = composePostRecommendations({
      dueMemoryItems: [{ id: 'song', title: 'Elements' }],
      dueLearnCards: 3,
      dueReviews: [{ skillId: 'multiplication:L1', label: 'Multiplication 1×2', drillType: 'multiplication', kind: 'multiplication', status: 'due' }],
      benchmark: { compatibleCount: 0, latestDate: null, daysSinceLatest: null, ranToday: false },
      weakestSkill: { key: 'cognitive:n-back', type: 'n-back', accuracy: 0.5 },
      stalled: [{ drillType: 'powers', label: 'Powers', remaining: 3, nextLabel: 'Level 2', deepLink: '/post/launcher' }],
      hasHistory: true,
      limit: 10,
    });
    expect(recs.map(r => r.kind)).toEqual([
      'memory-due',
      'learn-due',
      'skill-review',
      'benchmark-due',
      'weak-skill',
      'stalled-progression',
    ]);
    const bench = recs.find(r => r.kind === 'benchmark-due');
    expect(bench).toMatchObject({
      id: 'benchmark:foundation',
      kind: 'benchmark-due',
      deepLink: '/post/launcher?start=benchmark',
      drillType: null,
      practicedToday: false,
    });
  });

  it('does not demote benchmark-due for a regular daily session, and demotes it when a compatible benchmark ran today', () => {
    const afterRegularSession = composePostRecommendations({
      benchmark: { compatibleCount: 0, latestDate: null, daysSinceLatest: null, ranToday: false },
      weakestSkill: { key: 'cognitive:n-back', type: 'n-back', accuracy: 0.5 },
      practicedToday: { drillTypes: ['n-back'], completedSession: true, completedBenchmark: false },
    });
    expect(afterRegularSession[0]).toMatchObject({ id: 'benchmark:foundation', practicedToday: false });

    const afterBenchmarkToday = composePostRecommendations({
      benchmark: { compatibleCount: 0, latestDate: null, daysSinceLatest: null, ranToday: true },
      weakestSkill: { key: 'cognitive:n-back', type: 'n-back', accuracy: 0.5 },
      practicedToday: { drillTypes: [], completedSession: true, completedBenchmark: true },
    });
    expect(afterBenchmarkToday.map(r => r.kind)).toEqual(['weak-skill', 'benchmark-due']);
    expect(afterBenchmarkToday[1]).toMatchObject({ id: 'benchmark:foundation', practicedToday: true });
  });

  it('includes baseline benchmark:foundation when zero compatible runs exist (even with legacy runs)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00.000Z'));
    state.memoryItems = [{
      id: 'raven', title: 'The Raven', type: 'poem', content: { chunks: [] },
      schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-12-22T00:00:00.000Z' },
      mastery: { overallPct: 40, chunks: {} },
    }];
    state.sessions = [legacyBenchmarkSession('2026-12-22')];

    const { recommendations } = await getPostRecommendations({ limit: 10 });
    const memoryIdx = recommendations.findIndex(r => r.kind === 'memory-due');
    const benchIdx = recommendations.findIndex(r => r.id === 'benchmark:foundation');
    expect(memoryIdx).toBeGreaterThanOrEqual(0);
    expect(benchIdx).toBeGreaterThan(memoryIdx);
    expect(recommendations[benchIdx]).toMatchObject({
      id: 'benchmark:foundation',
      kind: 'benchmark-due',
      deepLink: '/post/launcher?start=benchmark',
      practicedToday: false,
    });
  });

  it('omits benchmark:foundation when a compatible run completed fewer than 14 days ago', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00.000Z'));
    state.config = { memory: { enabled: false }, topics: { memory: { enabled: false } } };

    // 13 days ago → omit
    state.sessions = [compatibleBenchmarkSession('2026-12-10')];
    const recent = await getPostRecommendations();
    expect(recent.recommendations.some(r => r.id === 'benchmark:foundation')).toBe(false);
    expect(recent.benchmark.due).toBe(false);

    // Voluntary same-day run when not due at start of day → omit
    state.sessions = [compatibleBenchmarkSession('2026-12-10'), compatibleBenchmarkSession('2026-12-23')];
    const voluntaryToday = await getPostRecommendations();
    expect(voluntaryToday.recommendations.some(r => r.id === 'benchmark:foundation')).toBe(false);
    expect(voluntaryToday.benchmark.due).toBe(false);
  });

  it('preserves a start-of-day due benchmark as a completed row after finishing today while flipping benchmark.due to false', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00.000Z'));
    state.config = {
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { memory: { enabled: false }, learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };

    // Baseline-due day: benchmark occupies 1 of the 5 daily slots.
    const beforeBaseline = await getPostRecommendations();
    expect(beforeBaseline.benchmark.due).toBe(true);
    expect(beforeBaseline.recommendations).toHaveLength(5);
    expect(beforeBaseline.recommendations.find(r => r.id === 'benchmark:foundation')).toMatchObject({
      kind: 'benchmark-due',
      practicedToday: false,
    });

    // Complete the compatible baseline benchmark today: row stays in the fixed
    // 5-item set demoted as practicedToday, while benchmark.due becomes false.
    state.sessions = [compatibleBenchmarkSession('2026-12-23')];
    const afterBaseline = await getPostRecommendations();
    expect(afterBaseline.benchmark.due).toBe(false);
    expect(afterBaseline.benchmark.ranToday).toBe(true);
    expect(afterBaseline.recommendations.map(r => r.id).sort()).toEqual(
      beforeBaseline.recommendations.map(r => r.id).sort(),
    );
    expect(afterBaseline.recommendations[0].practicedToday).toBe(false);
    expect(afterBaseline.recommendations[afterBaseline.recommendations.length - 1]).toMatchObject({
      id: 'benchmark:foundation',
      kind: 'benchmark-due',
      practicedToday: true,
    });

    // Next day: benchmark is no longer due and drops from the daily set.
    vi.setSystemTime(new Date('2026-12-24T12:00:00.000Z'));
    const nextDay = await getPostRecommendations();
    expect(nextDay.benchmark.due).toBe(false);
    expect(nextDay.recommendations.some(r => r.id === 'benchmark:foundation')).toBe(false);

    // Periodic 14-day check-in due at start of day → completed today also stays demoted.
    vi.setSystemTime(new Date('2027-01-06T12:00:00.000Z'));
    const beforePeriodic = await getPostRecommendations();
    expect(beforePeriodic.benchmark.due).toBe(true);
    expect(beforePeriodic.recommendations.find(r => r.id === 'benchmark:foundation')).toMatchObject({
      kind: 'benchmark-due',
      practicedToday: false,
    });

    state.sessions = [compatibleBenchmarkSession('2026-12-23', 'a'), compatibleBenchmarkSession('2027-01-06', 'b')];
    const afterPeriodic = await getPostRecommendations();
    expect(afterPeriodic.benchmark.due).toBe(false);
    expect(afterPeriodic.recommendations.map(r => r.id).sort()).toEqual(
      beforePeriodic.recommendations.map(r => r.id).sort(),
    );
    expect(afterPeriodic.recommendations[afterPeriodic.recommendations.length - 1]).toMatchObject({
      id: 'benchmark:foundation',
      kind: 'benchmark-due',
      practicedToday: true,
    });
  });

  it('includes periodic check-in benchmark:foundation when 14 or more local days have elapsed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00.000Z'));
    state.config = { memory: { enabled: false }, topics: { memory: { enabled: false } } };
    state.sessions = [compatibleBenchmarkSession('2026-12-09')];

    const { recommendations } = await getPostRecommendations();
    expect(recommendations[0]).toMatchObject({
      id: 'benchmark:foundation',
      kind: 'benchmark-due',
      deepLink: '/post/launcher?start=benchmark',
      practicedToday: false,
    });
    expect(recommendations[0].detail).toMatch(/14 days/);
  });

  it('omits benchmark:foundation when mentalMath.enabled or cognitive.enabled is false', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00.000Z'));
    state.sessions = [];

    state.config = { mentalMath: { enabled: false }, cognitive: { enabled: true } };
    const noMath = await getPostRecommendations();
    expect(noMath.recommendations.some(r => r.id === 'benchmark:foundation')).toBe(false);

    state.config = { mentalMath: { enabled: true }, cognitive: { enabled: false } };
    const noCognitive = await getPostRecommendations();
    expect(noCognitive.recommendations.some(r => r.id === 'benchmark:foundation')).toBe(false);
  });

  it('excludes lapsed sessions (including lapsed zero manual saves) and lapsed training from practicedToday and recentPractice', () => {
    const today = '2026-12-23';
    const lapsedPartialSession = {
      id: 'lapsed-partial',
      date: today,
      startedAt: `${today}T09:00:00.000Z`,
      status: 'lapsed',
      tasks: [
        { module: 'mental-math', type: 'multiplication', score: 50, config: { reviewSkillId: 'mental-math:multiplication' } },
        { module: 'memory', type: 'memory-fill-blank', memoryItemId: 'raven', score: 30 },
      ],
    };
    const lapsedZeroManualSave = {
      id: 'lapsed-zero-manual',
      date: today,
      startedAt: `${today}T10:00:00.000Z`,
      status: 'lapsed',
      score: 0,
      tasks: [{ module: 'cognitive', type: 'n-back', score: 0, answeredCount: 0, questions: [] }],
    };
    const lapsedTraining = {
      id: 'lapsed-training',
      date: today,
      timestamp: `${today}T11:00:00.000Z`,
      status: 'lapsed',
      module: 'memory',
      drillType: 'memory-fill-blank',
      memoryItemId: 'raven',
    };

    const practiced = practicedTodayFromActivity(
      [lapsedPartialSession, lapsedZeroManualSave],
      [lapsedTraining],
      today,
      'UTC',
    );
    expect(practiced.completedSession).toBe(false);
    expect([...practiced.drillTypes]).toEqual([]);
    expect([...practiced.memoryItemIds]).toEqual([]);
    expect([...practiced.reviewedSkillIds]).toEqual([]);

    const recent = recentPracticeFromActivity(
      [lapsedPartialSession, lapsedZeroManualSave],
      [lapsedTraining],
      today,
      'UTC',
    );
    expect([...recent.drillTypes]).toEqual([]);
    expect([...recent.memoryItemIds]).toEqual([]);
  });

  it('does not let lapsed partial attempts or lapsed zero manual saves suppress or demote due recommendations', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00.000Z'));
    state.learnDecks = [{ id: 'deck-1', title: 'Deck 1', dueCount: 0 }];
    state.memoryItems = [{
      id: 'raven', title: 'The Raven', type: 'poem', content: { chunks: [] },
      schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-12-22T00:00:00.000Z' },
      mastery: { overallPct: 40, chunks: {} },
    }];
    state.reviewSchedule = {
      skills: {
        'mental-math:multiplication': {
          skillId: 'mental-math:multiplication',
          kind: 'skill',
          drillType: 'multiplication',
          label: 'Multiplication',
          status: 'due',
          nextReviewAt: '2026-12-22T00:00:00.000Z',
          lastReviewedAt: '2026-12-10T00:00:00.000Z',
          reviewHistory: [],
        },
      },
    };
    state.sessions = [
      {
        id: 'lapsed-partial-today',
        date: '2026-12-23',
        startedAt: '2026-12-23T09:00:00.000Z',
        status: 'lapsed',
        score: 45,
        tasks: [
          {
            module: 'mental-math',
            type: 'multiplication',
            score: 45,
            config: { level: 1, reviewSkillId: 'mental-math:multiplication' },
            questions: [{ prompt: '2 × 3', answered: 6, correct: true, responseMs: 900 }],
          },
          { module: 'memory', type: 'memory-fill-blank', memoryItemId: 'raven', score: 20, questions: [] },
        ],
      },
      {
        id: 'lapsed-zero-manual-save',
        date: '2026-12-23',
        startedAt: '2026-12-23T10:00:00.000Z',
        status: 'lapsed',
        score: 0,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 0, answeredCount: 0, questions: [] }],
      },
    ];
    state.training = [
      {
        id: 'lapsed-training-today',
        runId: 'lapsed-training-run',
        date: '2026-12-23',
        timestamp: '2026-12-23T11:00:00.000Z',
        status: 'lapsed',
        module: 'memory',
        drillType: 'memory-fill-blank',
        memoryItemId: 'raven',
        correctCount: 1,
        questionCount: 4,
        totalMs: 1200,
      },
    ];

    const result = await getPostRecommendations({ limit: 10 });
    const dueMemory = result.recommendations.find((rec) => rec.id === 'memory-due:raven');
    const dueReview = result.recommendations.find((rec) => rec.id === 'skill-review:mental-math:multiplication');
    const dailyMemory = result.dailyRecommendations.find((rec) => rec.id === 'memory-due:raven');
    const dailyReview = result.dailyRecommendations.find((rec) => rec.id === 'skill-review:mental-math:multiplication');

    expect(dueMemory).toMatchObject({ kind: 'memory-due', practicedToday: false });
    expect(dueReview).toMatchObject({ kind: 'skill-review', practicedToday: false });
    expect(dailyMemory).toMatchObject({ kind: 'memory-due', practicedToday: false });
    expect(dailyReview).toMatchObject({ kind: 'skill-review', practicedToday: false });
    expect(result.recentPractice.drillTypes).toEqual([]);
    expect(result.recentPractice.memoryItemIds).toEqual([]);
  });

  it('merges scheduled items, closest-to-advancement stalled ladders, weakest skill, optional benchmark-due, and variety into one ranked list', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T12:00:00.000Z'));
    state.config = {
      sessionModules: ['mental-math', 'cognitive'],
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { memory: { enabled: false }, learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    state.sessions = [
      {
        id: 's1',
        date: '2026-12-20',
        score: 90,
        durationMs: 60000,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 6 }, score: 95, accuracy: 0.95, completion: 1, totalCount: 6 },
          { module: 'mental-math', type: 'serial-subtraction', config: { level: 0, steps: 6 }, score: 92, accuracy: 0.92, completion: 1, totalCount: 6 },
          { module: 'cognitive', type: 'n-back', score: 50, accuracy: 0.5, completion: 1 },
        ],
      },
      {
        id: 's2',
        date: '2026-12-21',
        score: 95,
        durationMs: 60000,
        tasks: [
          // doubling-chain now has 2 of 3 samples (1 rep left) — closest to advancement
          { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 6 }, score: 96, accuracy: 0.96, completion: 1, totalCount: 6 },
        ],
      },
    ];

    const result = await getPostRecommendations();
    const { recommendations, dailyRecommendations, benchmark } = result;
    expect(recommendations).toEqual(dailyRecommendations);
    expect(recommendations).toHaveLength(5);
    expect(benchmark.due).toBe(true);
    // Slot 0: stalled ladder closest to advancement (1 rep left)
    expect(recommendations[0]).toMatchObject({
      id: 'stalled:doubling-chain',
      kind: 'stalled-progression',
      drillType: 'doubling-chain',
      practicedToday: false,
      priority: 0,
    });
    // Weakest scored skill and optional baseline benchmark are both surfaced
    expect(recommendations.some(r => r.kind === 'weak-skill' && r.drillType === 'n-back')).toBe(true);
    expect(recommendations.some(r => r.id === 'benchmark:foundation' && r.kind === 'benchmark-due')).toBe(true);
    // At least one daily-mix variety slot is preserved
    expect(recommendations.some(r => r.kind === 'daily-mix')).toBe(true);

    // Practicing the top stalled drill today demotes it to the bottom without dropping it.
    state.training.push({ date: '2026-12-26', drillType: 'doubling-chain' });
    const afterPractice = await getPostRecommendations();
    const demoted = afterPractice.recommendations.find(r => r.id === 'stalled:doubling-chain');
    expect(demoted?.practicedToday).toBe(true);
    expect(afterPractice.recommendations[0].practicedToday).toBe(false);
    expect(afterPractice.recommendations[afterPractice.recommendations.length - 1].id).toBe('stalled:doubling-chain');
  });

  it('keeps scheduled items ahead of stalled progressions and benchmark-due while exposing benchmark.due metadata', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T12:00:00.000Z'));
    state.config = {
      sessionModules: ['mental-math', 'cognitive'],
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    state.memoryItems = [{
      id: 'elements-song',
      title: 'The Elements',
      type: 'song',
      content: { chunks: [] },
      schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-12-25T00:00:00Z' },
      mastery: { overallPct: 20, chunks: {} },
    }];
    state.reviewSchedule = {
      skills: {
        'multiplication:L1': {
          skillId: 'multiplication:L1',
          kind: 'multiplication',
          drillType: 'multiplication',
          label: 'Multiplication 1x2',
          nextReviewAt: '2026-12-25T00:00:00Z',
          status: 'needs-refresh',
        },
      },
    };
    state.sessions = [{
      id: 's1',
      date: '2026-12-20',
      score: 90,
      durationMs: 60000,
      tasks: [
        { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 6 }, score: 95, accuracy: 0.95, completion: 1, totalCount: 6 },
      ],
    }];

    const { recommendations, benchmark } = await getPostRecommendations();
    expect(benchmark.due).toBe(true);
    expect(recommendations.slice(0, 2).map(r => r.kind)).toEqual(['memory-due', 'skill-review']);
    expect(recommendations[2]).toMatchObject({ kind: 'stalled-progression', drillType: 'doubling-chain' });
    expect(recommendations[3]).toMatchObject({ kind: 'benchmark-due', id: 'benchmark:foundation' });
    expect(recommendations[4].kind).toBe('daily-mix');
  });

  it('omits learn-due once no Learn cards remain due even after practicing learn-cards today', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T12:00:00.000Z'));
    state.config = {
      sessionModules: ['mental-math', 'cognitive', 'learn'],
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
    };
    state.learnDecks = [{
      id: 'deck-1',
      title: 'Example Deck',
      createdAt: '2026-12-20T00:00:00Z',
      cards: [{
        id: 'card-1',
        prompt: 'Example prompt',
        answer: 'Example answer',
        addedAt: '2026-12-20T00:00:00Z',
        firstPracticedAt: '2026-12-20T00:00:00Z',
        weekCheck: null,
        review: { reviewStage: 0, status: 'scheduled', nextReviewAt: '2026-12-25T00:00:00Z', verificationPasses: 0, reviewHistory: [] },
      }],
    }];

    const before = await getPostRecommendations({ limit: 20 });
    expect(before.recommendations.filter(r => r.kind === 'learn-due')).toEqual([
      expect.objectContaining({
        id: 'learn-due',
        deepLink: '/post/launcher',
        detail: '1 card due for recall',
        practicedToday: false,
      }),
    ]);

    state.learnDecks[0].cards[0].review.nextReviewAt = '2026-12-29T00:00:00Z';
    state.training.push({ date: '2026-12-26', drillType: 'learn-cards' });

    const after = await getPostRecommendations({ limit: 20 });
    expect(after.recommendations.filter(r => r.kind === 'learn-due')).toEqual([]);
    expect(after.dailyRecommendations.filter(r => r.kind === 'learn-due')).toEqual([]);
  });

  it('deduplicates progression signals by drillType when the same drill is both weakest and stalled', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T12:00:00.000Z'));
    state.config = {
      sessionModules: ['mental-math', 'cognitive'],
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { memory: { enabled: false }, learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    // n-back is BOTH the weakest scored skill (50% accuracy) AND the sole stalled ladder.
    state.sessions = [{
      id: 's1',
      date: '2026-12-20',
      score: 50,
      durationMs: 60000,
      tasks: [
        { module: 'cognitive', type: 'n-back', config: { level: 0, n: 1 }, score: 50, accuracy: 0.5, completion: 1 },
      ],
    }];

    const { recommendations } = await getPostRecommendations();
    expect(recommendations).toHaveLength(5);
    const nBackRecs = recommendations.filter(r => r.drillType === 'n-back');
    expect(nBackRecs).toHaveLength(1);
    expect(nBackRecs[0]).toMatchObject({
      id: 'stalled:n-back',
      kind: 'stalled-progression',
      drillType: 'n-back',
    });
    expect(nBackRecs[0].detail).toMatch(/Weakest skill lately \(50% accuracy\)/);
    expect(recommendations.some(r => r.kind === 'weak-skill')).toBe(false);
    expect(recommendations.filter(r => r.kind === 'daily-mix')).toHaveLength(3);

    // Even with a second stalled ladder and a larger limit, n-back still occupies only one slot.
    state.sessions.push({
      id: 's2',
      date: '2026-12-21',
      score: 95,
      durationMs: 60000,
      tasks: [
        { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 6 }, score: 95, accuracy: 0.95, completion: 1, totalCount: 6 },
      ],
    });
    const expanded = await getPostRecommendations({ limit: 10 });
    expect(expanded.recommendations.filter(r => r.drillType === 'n-back')).toHaveLength(1);
    const drillTypes = expanded.recommendations.map(r => r.drillType).filter(Boolean);
    expect(new Set(drillTypes).size).toBe(drillTypes.length);
  });

  it('ranks a powers ladder with 4/12 remaining questions ahead of a run-counted ladder with 2/3 remaining runs and shows true units', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00.000Z'));
    state.config = {
      sessionModules: ['mental-math', 'cognitive'],
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { memory: { enabled: false }, learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    // Both drills practiced 7 days ago (identical recency status, outside 3-day window).
    // Powers: 8 answered level-0 questions out of 12 -> 4 remaining questions (ratio 4/12 = 0.333).
    // Serial subtraction: 1 qualifying run out of 3 -> 2 remaining runs (ratio 2/3 = 0.667).
    const powersQuestions = Array.from({ length: 8 }, (_, i) => ({
      prompt: `2^${i + 2}`,
      answered: 2 ** (i + 2),
      correct: true,
      responseMs: 2500,
    }));
    state.sessions = [{
      id: 'mixed-units-s1',
      date: '2026-12-20',
      score: 96,
      durationMs: 60000,
      tasks: [
        { module: 'mental-math', type: 'serial-subtraction', config: { level: 0, steps: 5, subtrahend: 3 }, score: 96, accuracy: 0.96, completion: 1, totalCount: 5 },
        { module: 'mental-math', type: 'powers', config: { level: 0 }, score: 100, accuracy: 1, completion: 1, questions: powersQuestions },
      ],
    }];

    const { recommendations } = await getPostRecommendations({ limit: 10 });
    const stalledRecs = recommendations.filter((r) => r.kind === 'stalled-progression');
    const powersIdx = stalledRecs.findIndex((r) => r.drillType === 'powers');
    const subIdx = stalledRecs.findIndex((r) => r.drillType === 'serial-subtraction');

    expect(powersIdx).toBeGreaterThanOrEqual(0);
    expect(subIdx).toBeGreaterThanOrEqual(0);
    expect(powersIdx).toBeLessThan(subIdx);
    expect(stalledRecs[powersIdx].detail).toContain('4 more answered questions to reach');
    expect(stalledRecs[subIdx].detail).toContain('2 more qualifying runs to reach');
  });

  it('surfaces gate-specific accuracy and speed guidance instead of "1 more clean rep" when minSamples is already met', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00.000Z'));
    state.config = {
      sessionModules: ['mental-math', 'cognitive'],
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { memory: { enabled: false }, learn: { enabled: false }, morse: { enabled: false }, wordplay: { enabled: false }, verbal: { enabled: false }, imagination: { enabled: false } },
    };
    // Multiplication: 12 answered level-0 questions (minSamples met), 100% accuracy, but slow (7000ms > 4400ms speed target).
    const slowMulQuestions = Array.from({ length: 12 }, () => ({
      prompt: '6 × 7',
      answered: 42,
      correct: true,
      responseMs: 7000,
    }));
    // Serial subtraction: 3 qualifying level-0 runs (minSamples met), but 70% accuracy (< 90% target).
    state.sessions = [
      {
        id: 'gate-s1',
        date: '2026-12-18',
        score: 85,
        durationMs: 60000,
        tasks: [
          { module: 'mental-math', type: 'multiplication', config: { level: 0 }, score: 90, accuracy: 1, completion: 1, questions: slowMulQuestions },
          { module: 'mental-math', type: 'serial-subtraction', config: { level: 0, steps: 5, subtrahend: 3 }, score: 70, accuracy: 0.7, completion: 1, totalCount: 5 },
        ],
      },
      {
        id: 'gate-s2',
        date: '2026-12-19',
        score: 70,
        durationMs: 60000,
        tasks: [
          { module: 'mental-math', type: 'serial-subtraction', config: { level: 0, steps: 5, subtrahend: 3 }, score: 70, accuracy: 0.7, completion: 1, totalCount: 5 },
        ],
      },
      {
        id: 'gate-s3',
        date: '2026-12-20',
        score: 70,
        durationMs: 60000,
        tasks: [
          { module: 'mental-math', type: 'serial-subtraction', config: { level: 0, steps: 5, subtrahend: 3 }, score: 70, accuracy: 0.7, completion: 1, totalCount: 5 },
        ],
      },
    ];

    const { recommendations } = await getPostRecommendations({ limit: 10 });
    const mulRec = recommendations.find((r) => r.kind === 'stalled-progression' && r.drillType === 'multiplication');
    const subRec = recommendations.find((r) => r.kind === 'stalled-progression' && r.drillType === 'serial-subtraction');

    expect(mulRec).toBeDefined();
    expect(mulRec.detail).toContain('Hit ≤4.4s avg response to reach 1×2-digit');
    expect(mulRec.detail).not.toMatch(/clean rep/i);

    expect(subRec).toBeDefined();
    expect(subRec.detail).toContain('Hit 90% accuracy to reach 7 steps (-4)');
    expect(subRec.detail).not.toMatch(/clean rep/i);
  });

  it('omits learn-due from reservedPool for unintroduced starter cards and offers non-reserved daily-mix intake', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
    state.config = {
      sessionModules: ['mental-math', 'cognitive', 'learn'],
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
    };
    state.learnDecks = [{
      id: 'starter-94',
      title: 'Starter Bundle',
      createdAt: '2026-12-28T00:00:00Z',
      cards: Array.from({ length: 94 }, (_, idx) => ({
        id: `new-${idx}`,
        prompt: `Prompt ${idx}`,
        answer: `Answer ${idx}`,
        addedAt: '2026-12-28T00:00:00Z',
        firstPracticedAt: null,
        weekCheck: null,
        review: { reviewStage: -1, status: 'fresh', nextReviewAt: '2026-12-28T00:00:00Z', verificationPasses: 0, reviewHistory: [] },
      })),
    }];

    const { recommendations } = await getPostRecommendations({ limit: 30 });
    expect(recommendations.filter(r => r.kind === 'learn-due')).toEqual([]);
    expect(JSON.stringify(recommendations)).not.toContain('94 cards due for recall');
    expect(recommendations).toContainEqual(expect.objectContaining({
      id: 'daily:learn-new',
      kind: 'daily-mix',
      title: 'Introduce new Learn cards',
      detail: 'Introduce up to 5 new cards today',
      deepLink: '/post/learn',
      drillType: 'learn-cards',
    }));

    // Once 5 cards are introduced today (cap reached) and 0 are due, neither learn-due nor daily:learn-new appears.
    for (let i = 0; i < 5; i += 1) {
      state.learnDecks[0].cards[i].firstPracticedAt = '2026-12-28T10:00:00.000Z';
      state.learnDecks[0].cards[i].review.nextReviewAt = '2026-12-29T10:00:00.000Z';
    }
    const capped = await getPostRecommendations({ limit: 30 });
    expect(capped.recommendations.filter(r => r.kind === 'learn-due')).toEqual([]);
    expect(capped.recommendations.filter(r => r.id === 'daily:learn-new')).toEqual([]);

    // Next local day: 5 introduced cards reach their review day -> learn-due returns to reservedPool with exact due count.
    vi.setSystemTime(new Date('2026-12-29T12:00:00.000Z'));
    const nextDay = await getPostRecommendations({ limit: 30 });
    expect(nextDay.recommendations.slice(0, 2)).toContainEqual(expect.objectContaining({
      id: 'learn-due',
      kind: 'learn-due',
      detail: '5 cards due for recall',
    }));
    expect(nextDay.recommendations.filter(r => r.id === 'daily:learn-new')).toEqual([]);
  });

  it('keeps daily:learn-new out of due recall slots in composePostRecommendations', () => {
    const newOnly = composePostRecommendations({
      dueLearnCards: 0,
      newLearnRemainingToday: 5,
      weakestSkill: { key: 'mental-math:multiplication', type: 'multiplication', accuracy: 0.6 },
    });
    expect(newOnly.map(r => r.id)).toEqual(['weak-skill:mental-math:multiplication', 'daily:learn-new']);
    expect(newOnly[1]).toMatchObject({
      kind: 'daily-mix',
      detail: 'Introduce up to 5 new cards today',
      deepLink: '/post/learn',
    });

    const withDue = composePostRecommendations({
      dueLearnCards: 2,
      newLearnRemainingToday: 5,
      weakestSkill: { key: 'mental-math:multiplication', type: 'multiplication', accuracy: 0.6 },
    });
    expect(withDue.map(r => r.id)).toEqual(['learn-due', 'weak-skill:mental-math:multiplication']);
    expect(withDue[0]).toMatchObject({ kind: 'learn-due', detail: '2 cards due for recall' });
  });

  it('keeps learn-due unpracticed when due cards remain after a partial batch today', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z'));
    state.config = {
      sessionModules: ['mental-math', 'cognitive', 'learn'],
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { memory: { enabled: false } },
    };
    state.learnDecks = [{
      id: 'deck-partial',
      title: 'Partial Batch Deck',
      createdAt: '2026-12-20T00:00:00Z',
      cards: Array.from({ length: 12 }, (_, idx) => ({
        id: `due-${idx}`,
        prompt: `Prompt ${idx}`,
        answer: `Answer ${idx}`,
        addedAt: '2026-12-20T00:00:00Z',
        firstPracticedAt: '2026-12-20T00:00:00Z',
        weekCheck: null,
        // 10 cards already reviewed today, 2 still due.
        review: {
          reviewStage: 0,
          status: 'scheduled',
          nextReviewAt: idx < 10 ? '2027-01-03T00:00:00Z' : '2026-12-30T00:00:00Z',
          verificationPasses: 0,
          reviewHistory: [],
        },
      })),
    }];
    state.sessions = [{
      id: 'partial-learn-session',
      date: '2026-12-31',
      score: 90,
      durationMs: 45000,
      tasks: [{ module: 'learn', type: 'learn-cards', score: 90, accuracy: 0.9, completion: 1 }],
    }];
    state.training = [{ date: '2026-12-31', drillType: 'learn-cards' }];

    const { recommendations } = await getPostRecommendations({ limit: 10 });
    expect(recommendations[0]).toMatchObject({
      id: 'learn-due',
      kind: 'learn-due',
      detail: '2 cards due for recall',
      practicedToday: false,
    });

    const composed = composePostRecommendations({
      dueLearnCards: 2,
      newLearnRemainingToday: 5,
      weakestSkill: { key: 'mental-math:multiplication', type: 'multiplication', accuracy: 0.6 },
      practicedToday: { drillTypes: ['learn-cards'] },
    });
    expect(composed[0]).toMatchObject({
      id: 'learn-due',
      kind: 'learn-due',
      detail: '2 cards due for recall',
      practicedToday: false,
    });
  });

  it('transitions from learn-due to unpracticed daily:learn-new on the same day after clearing due cards', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z'));
    state.config = {
      sessionModules: ['mental-math', 'cognitive', 'learn'],
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
    };
    const makeCard = (id, firstPracticedAt, nextReviewAt) => ({
      id,
      prompt: `Prompt ${id}`,
      answer: `Answer ${id}`,
      addedAt: '2026-12-20T00:00:00Z',
      firstPracticedAt,
      weekCheck: null,
      review: { reviewStage: firstPracticedAt ? 0 : -1, status: 'fresh', nextReviewAt, verificationPasses: 0, reviewHistory: [] },
    });
    state.learnDecks = [{
      id: 'deck-due-to-new',
      title: 'Starter Deck',
      createdAt: '2026-12-20T00:00:00Z',
      cards: [
        // 5 due cards just cleared today
        ...Array.from({ length: 5 }, (_, idx) => makeCard(`due-${idx}`, '2026-12-25T00:00:00Z', '2027-01-03T00:00:00Z')),
        // 10 unintroduced new cards still available today
        ...Array.from({ length: 10 }, (_, idx) => makeCard(`new-${idx}`, null, '2026-12-31T00:00:00Z')),
      ],
    }];
    state.training = [{ date: '2026-12-31', drillType: 'learn-cards' }];

    const afterDueCleared = await getPostRecommendations({ limit: 30 });
    expect(afterDueCleared.recommendations.filter(r => r.kind === 'learn-due')).toEqual([]);
    const learnNewRec = afterDueCleared.recommendations.find(r => r.id === 'daily:learn-new');
    expect(learnNewRec).toMatchObject({
      id: 'daily:learn-new',
      kind: 'daily-mix',
      detail: 'Introduce up to 5 new cards today',
      practicedToday: false,
    });

    // Introducing 2 of 5 new cards keeps daily:learn-new unpracticed with 3 remaining.
    for (let i = 5; i < 7; i += 1) {
      state.learnDecks[0].cards[i].firstPracticedAt = '2026-12-31T11:00:00.000Z';
      state.learnDecks[0].cards[i].review.nextReviewAt = '2027-01-01T11:00:00.000Z';
    }
    const partialNew = await getPostRecommendations({ limit: 30 });
    expect(partialNew.recommendations.find(r => r.id === 'daily:learn-new')).toMatchObject({
      id: 'daily:learn-new',
      detail: 'Introduce up to 3 new cards today',
      practicedToday: false,
    });

    // Once all 5 daily new-card slots are used, daily:learn-new is omitted.
    for (let i = 7; i < 10; i += 1) {
      state.learnDecks[0].cards[i].firstPracticedAt = '2026-12-31T11:30:00.000Z';
      state.learnDecks[0].cards[i].review.nextReviewAt = '2027-01-01T11:30:00.000Z';
    }
    const capped = await getPostRecommendations({ limit: 30 });
    expect(capped.recommendations.filter(r => r.kind === 'learn-due')).toEqual([]);
    expect(capped.recommendations.filter(r => r.id === 'daily:learn-new')).toEqual([]);

    // Pure composer also keeps daily:learn-new unpracticed when learn-cards ran today.
    const composed = composePostRecommendations({
      dueLearnCards: 0,
      newLearnRemainingToday: 5,
      weakestSkill: { key: 'mental-math:multiplication', type: 'multiplication', accuracy: 0.6 },
      practicedToday: { drillTypes: ['learn-cards', 'multiplication'] },
    });
    expect(composed.map(r => r.id)).toEqual(['daily:learn-new', 'weak-skill:mental-math:multiplication']);
    expect(composed[0]).toMatchObject({ id: 'daily:learn-new', practicedToday: false });
    expect(composed[1]).toMatchObject({ id: 'weak-skill:mental-math:multiplication', practicedToday: true });
  });

  it('excludes extraPractice Learn runs from practicedToday and recentPractice drillTypes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z'));
    const extraScoredSession = {
      id: 's-extra-learn',
      date: '2026-12-31',
      score: 95,
      durationMs: 30000,
      tasks: [
        { module: 'learn', type: 'learn-cards', extraPractice: true, score: 100, accuracy: 1, completion: 1 },
        { module: 'mental-math', type: 'multiplication', score: 90, accuracy: 0.9, completion: 1 },
      ],
    };
    const extraTrainingEntry = {
      date: '2026-12-31',
      drillType: 'learn-cards',
      extraPractice: true,
    };

    const practiced = practicedTodayFromActivity([extraScoredSession], [extraTrainingEntry], '2026-12-31', 'UTC');
    expect(practiced.drillTypes.has('learn-cards')).toBe(false);
    expect(practiced.drillTypes.has('multiplication')).toBe(true);

    const recent = recentPracticeFromActivity([extraScoredSession], [extraTrainingEntry], '2026-12-31', 'UTC');
    expect(recent.drillTypes.has('learn-cards')).toBe(false);
    expect(recent.drillTypes.has('multiplication')).toBe(true);

    // Non-extraPractice Learn runs still record learn-cards in activity drillTypes.
    const normalPracticed = practicedTodayFromActivity(
      [],
      [{ date: '2026-12-31', drillType: 'learn-cards', extraPractice: false }],
      '2026-12-31',
      'UTC',
    );
    expect(normalPracticed.drillTypes.has('learn-cards')).toBe(true);

    // End-to-end getPostRecommendations: extraPractice runs do not populate recentPractice
    // or demote learn-due / daily:learn-new.
    state.config = {
      sessionModules: ['mental-math', 'cognitive', 'learn'],
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
      topics: { memory: { enabled: false } },
    };
    state.sessions = [extraScoredSession];
    state.training = [extraTrainingEntry];
    state.learnDecks = [{
      id: 'deck-extra',
      title: 'Extra Practice Deck',
      createdAt: '2026-12-20T00:00:00Z',
      cards: [{
        id: 'due-1',
        prompt: 'Prompt 1',
        answer: 'Answer 1',
        addedAt: '2026-12-20T00:00:00Z',
        firstPracticedAt: '2026-12-20T00:00:00Z',
        weekCheck: null,
        review: { reviewStage: 0, status: 'scheduled', nextReviewAt: '2026-12-30T00:00:00Z', verificationPasses: 0, reviewHistory: [] },
      }],
    }];

    const withDue = await getPostRecommendations({ limit: 10 });
    expect(withDue.recentPractice.drillTypes).not.toContain('learn-cards');
    expect(withDue.recentPractice.drillTypes).toContain('multiplication');
    expect(withDue.recommendations[0]).toMatchObject({
      id: 'learn-due',
      practicedToday: false,
    });
  });
});

describe('weak-skill fallback and severity-aware progression priority', () => {
  const dueElementsSong = () => ({
    id: 'elements-song',
    title: 'The Elements',
    type: 'song',
    content: { chunks: [] },
    schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-12-27T00:00:00.000Z' },
    mastery: { overallPct: 19, chunks: {} },
  });

  const contentionConfig = () => ({
    sessionModules: ['mental-math', 'cognitive', 'memory'],
    mentalMath: { drillTypes: { 'applied-numeracy': { progressive: false } } },
    topics: {
      learn: { enabled: false },
      morse: { enabled: false },
      wordplay: { enabled: false },
      verbal: { enabled: false },
      imagination: { enabled: false },
    },
  });

  it('falls back past reserved memory-element-flash and prioritizes severe applied-numeracy under 5-slot contention', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
    state.config = contentionConfig();
    state.memoryItems = [dueElementsSong()];
    state.sessions = [{
      id: 'contention-1',
      date: '2026-12-20',
      score: 65,
      durationMs: 60000,
      tasks: [
        // Weakest overall drill (19% accuracy), but already occupies the memory-due slot.
        { module: 'memory', type: 'memory-element-flash', score: 19, accuracy: 0.19, completion: 1 },
        // Next weakest runnable drill (50% accuracy, severe < 70%).
        { module: 'mental-math', type: 'applied-numeracy', score: 50, accuracy: 0.5, completion: 1 },
        // Stalled ladder competing for the single remaining progression slot.
        { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 6 }, score: 95, accuracy: 0.95, completion: 1, totalCount: 6 },
      ],
    }];

    const { recommendations, benchmark } = await getPostRecommendations();
    expect(benchmark.due).toBe(true);
    expect(recommendations).toHaveLength(5);
    expect(recommendations.map((r) => r.kind)).toEqual([
      'memory-due',
      'weak-skill',
      'benchmark-due',
      'daily-mix',
      'executive-control-setup',
    ]);
    expect(recommendations[0]).toMatchObject({
      id: 'memory-due:elements-song',
      drillType: 'memory-element-flash',
    });
    expect(recommendations[1]).toMatchObject({
      id: 'weak-skill:mental-math:applied-numeracy',
      kind: 'weak-skill',
      title: 'Shore up Applied Numeracy',
      detail: 'Weakest skill lately — 50% accuracy',
      drillType: 'applied-numeracy',
      practicedToday: false,
    });
    expect(recommendations[4]).toMatchObject({
      id: 'daily:executive-control-setup',
      kind: 'executive-control-setup',
      priority: 4,
    });

    // limit=1 preserves top runnable drill and never surfaces setup cards.
    const single = await getPostRecommendations({ limit: 1 });
    expect(single.recommendations).toHaveLength(1);
    expect(single.recommendations[0]).toMatchObject({
      id: 'memory-due:elements-song',
      kind: 'memory-due',
    });

    // Completing applied-numeracy today demotes it behind unpracticed daily items
    // without swapping new drills into today's fixed slots when no other unpracticed
    // weak drill supersedes it.
    state.sessions = [{
      id: 'contention-1',
      date: '2026-12-20',
      score: 65,
      durationMs: 60000,
      tasks: [
        { module: 'memory', type: 'memory-element-flash', score: 19, accuracy: 0.19, completion: 1 },
        { module: 'mental-math', type: 'applied-numeracy', score: 50, accuracy: 0.5, completion: 1 },
      ],
    }];
    const beforePractice = (await getPostRecommendations()).recommendations;
    state.training.push({ date: '2026-12-28', drillType: 'applied-numeracy' });
    const afterPractice = (await getPostRecommendations()).recommendations;
    expect(afterPractice.map((r) => r.id).sort()).toEqual(beforePractice.map((r) => r.id).sort());
    expect(afterPractice[3]).toMatchObject({
      id: 'weak-skill:mental-math:applied-numeracy',
      kind: 'weak-skill',
      practicedToday: true,
    });
    expect(afterPractice[4].kind).toBe('executive-control-setup');
  });

  it('alternates stalled-progression and moderate weak-skill (>= 70% accuracy) across consecutive local days when progressionSlots is 1', async () => {
    vi.useFakeTimers();
    state.config = contentionConfig();
    state.memoryItems = [dueElementsSong()];
    state.sessions = [{
      id: 'moderate-1',
      date: '2026-12-20',
      score: 80,
      durationMs: 60000,
      tasks: [
        { module: 'memory', type: 'memory-element-flash', score: 19, accuracy: 0.19, completion: 1 },
        // Fallback weak drill with accuracy >= 70% (75%).
        { module: 'cognitive', type: 'n-back', score: 75, accuracy: 0.75, completion: 1 },
        { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 6 }, score: 95, accuracy: 0.95, completion: 1, totalCount: 6 },
      ],
    }];

    vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
    const dayOne = (await getPostRecommendations()).recommendations;
    vi.setSystemTime(new Date('2026-12-29T12:00:00.000Z'));
    const dayTwo = (await getPostRecommendations()).recommendations;

    expect(dayOne).toHaveLength(5);
    expect(dayTwo).toHaveLength(5);
    const progressionKinds = [dayOne[1].kind, dayTwo[1].kind];
    expect(new Set(progressionKinds)).toEqual(new Set(['stalled-progression', 'weak-skill']));

    // Deterministic within the same local day.
    vi.setSystemTime(new Date('2026-12-28T18:00:00.000Z'));
    const dayOneLater = (await getPostRecommendations()).recommendations;
    expect(dayOneLater[1].id).toBe(dayOne[1].id);
  });

  it('keeps stalledRecs[0] ahead of weakestSkillRec when progressionSlots is 2 or greater', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
    state.config = {
      ...contentionConfig(),
      // Enable an executive-control drill so no trailing setup slot is reserved,
      // leaving 2 progression slots alongside memory-due, benchmark-due, and daily-mix.
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
    };
    state.memoryItems = [dueElementsSong()];
    state.sessions = [{
      id: 'multi-slot-1',
      date: '2026-12-20',
      score: 70,
      durationMs: 60000,
      tasks: [
        { module: 'memory', type: 'memory-element-flash', score: 19, accuracy: 0.19, completion: 1 },
        { module: 'mental-math', type: 'applied-numeracy', score: 50, accuracy: 0.5, completion: 1 },
        { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 6 }, score: 95, accuracy: 0.95, completion: 1, totalCount: 6 },
      ],
    }];

    const { recommendations } = await getPostRecommendations();
    expect(recommendations).toHaveLength(5);
    expect(recommendations.map((r) => r.kind)).toEqual([
      'memory-due',
      'stalled-progression',
      'weak-skill',
      'benchmark-due',
      'daily-mix',
    ]);
    expect(recommendations[1]).toMatchObject({ id: 'stalled:doubling-chain', drillType: 'doubling-chain' });
    expect(recommendations[2]).toMatchObject({ id: 'weak-skill:mental-math:applied-numeracy', drillType: 'applied-numeracy' });
  });

  it('retains a due benchmark in the daily mix when progression signals compete for a single remaining signal slot', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
    state.config = contentionConfig();
    state.memoryItems = [dueElementsSong()];
    state.reviewSchedule = {
      skills: {
        'multiplication:L1': {
          skillId: 'multiplication:L1',
          kind: 'multiplication',
          drillType: 'multiplication',
          label: 'Multiplication 1x2',
          nextReviewAt: '2026-12-27T00:00:00.000Z',
          status: 'needs-refresh',
        },
      },
    };
    state.sessions = [{
      id: 'single-signal-slot-1',
      date: '2026-12-20',
      score: 65,
      durationMs: 60000,
      tasks: [
        { module: 'mental-math', type: 'applied-numeracy', score: 50, accuracy: 0.5, completion: 1 },
        { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 6 }, score: 95, accuracy: 0.95, completion: 1, totalCount: 6 },
      ],
    }];

    // 2 reserved slots (memory-due + skill-review), 1 trailing executive-control setup slot,
    // and 1 variety slot leave signalCapacity === 1 alongside progression signals.
    const { recommendations, benchmark } = await getPostRecommendations();
    expect(benchmark.due).toBe(true);
    expect(recommendations).toHaveLength(5);
    expect(recommendations.map((r) => r.kind)).toEqual([
      'memory-due',
      'skill-review',
      'benchmark-due',
      'daily-mix',
      'executive-control-setup',
    ]);
    expect(recommendations[2]).toMatchObject({
      id: 'benchmark:foundation',
      kind: 'benchmark-due',
      practicedToday: false,
    });

    // Under limit=2 with 1 reserved item practiced today (signalCapacity === 1),
    // the due benchmark stays in the returned slice ahead of the completed item.
    state.reviewSchedule = { skills: {} };
    state.training.push({ date: '2026-12-28', drillType: 'memory-element-flash', memoryItemId: 'elements-song' });
    const routineCheck = await getPostRecommendations({ limit: 2 });
    expect(routineCheck.benchmark.due).toBe(true);
    expect(routineCheck.recommendations.map((r) => r.kind)).toEqual(['benchmark-due', 'memory-due']);
    expect(routineCheck.recommendations[0]).toMatchObject({
      id: 'benchmark:foundation',
      practicedToday: false,
    });
    expect(routineCheck.recommendations[1]).toMatchObject({
      id: 'memory-due:elements-song',
      practicedToday: true,
    });
  });

  it('deduplicates when the fallback weak drill is also a stalled ladder and merges the accuracy label', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
    state.config = contentionConfig();
    state.memoryItems = [dueElementsSong()];
    state.sessions = [{
      id: 'merged-fallback-1',
      date: '2026-12-20',
      score: 70,
      durationMs: 60000,
      tasks: [
        { module: 'memory', type: 'memory-element-flash', score: 19, accuracy: 0.19, completion: 1 },
        // Fallback weak drill (50% accuracy) that is ALSO a stalled ladder.
        { module: 'cognitive', type: 'n-back', config: { level: 0, n: 1 }, score: 50, accuracy: 0.5, completion: 1 },
        // Closer stalled ladder (2 of 3 samples after s2 below) competing for the single slot.
        { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 6 }, score: 95, accuracy: 0.95, completion: 1, totalCount: 6 },
      ],
    }, {
      id: 'merged-fallback-2',
      date: '2026-12-21',
      score: 95,
      durationMs: 60000,
      tasks: [
        { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 6 }, score: 96, accuracy: 0.96, completion: 1, totalCount: 6 },
      ],
    }];

    const { recommendations } = await getPostRecommendations();
    expect(recommendations).toHaveLength(5);
    const nBackRecs = recommendations.filter((r) => r.drillType === 'n-back');
    expect(nBackRecs).toHaveLength(1);
    expect(nBackRecs[0]).toMatchObject({
      id: 'stalled:n-back',
      kind: 'stalled-progression',
      drillType: 'n-back',
    });
    expect(nBackRecs[0].detail).toContain('Weakest skill lately (50% accuracy)');
    expect(recommendations.some((r) => r.kind === 'weak-skill')).toBe(false);

    // Expanding limit still emits only one card for n-back.
    const expanded = await getPostRecommendations({ limit: 10 });
    expect(expanded.recommendations.filter((r) => r.drillType === 'n-back')).toHaveLength(1);
    expect(expanded.recommendations.some((r) => r.kind === 'weak-skill')).toBe(false);
  });

  it('surfaces a soft-recovering ladder with mastered stepped-down rung, deduplicates with weakestSkill, and respects runnable/progressive filters', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
    state.config = {
      ...contentionConfig(),
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
    };
    state.memoryItems = [];
    // Doubling chain: mastered rung 0 and rung 1, then failed 3 runs at rung 2 (level 2) -> enters soft recovery at rung 1
    // with currentMastered: true on rung 1, and is also the weakest skill.
    state.sessions = [
      {
        id: 'recov-1',
        date: '2026-12-18',
        score: 95,
        durationMs: 60000,
        tasks: Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'doubling-chain',
          config: { level: 0, steps: 4 },
          score: 95,
          accuracy: 0.95,
          completion: 1,
        })),
      },
      {
        id: 'recov-2',
        date: '2026-12-19',
        score: 95,
        durationMs: 60000,
        tasks: Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'doubling-chain',
          config: { level: 1, steps: 6 },
          score: 95,
          accuracy: 0.95,
          completion: 1,
        })),
      },
      {
        id: 'recov-3',
        date: '2026-12-20',
        score: 30,
        durationMs: 60000,
        tasks: Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'doubling-chain',
          config: { level: 2, steps: 8 },
          score: 30,
          accuracy: 0.3,
          completion: 1,
        })),
      },
      {
        id: 'recov-4',
        date: '2026-12-21',
        score: 95,
        durationMs: 60000,
        tasks: [{
          module: 'mental-math',
          type: 'doubling-chain',
          config: { level: 1, steps: 6 },
          score: 95,
          accuracy: 0.95,
          completion: 1,
        }],
      },
    ];

    const { recommendations } = await getPostRecommendations({ limit: 10 });
    const doublingRecs = recommendations.filter((r) => r.drillType === 'doubling-chain');
    expect(doublingRecs).toHaveLength(1);
    expect(doublingRecs[0]).toMatchObject({
      id: 'stalled:doubling-chain',
      kind: 'stalled-progression',
      title: 'Doubling Chain: recovery practice',
      drillType: 'doubling-chain',
    });
    expect(doublingRecs[0].detail).toContain('2 more recovery runs; recent recovery accuracy must reach 90% to re-probe 8 steps');
    expect(doublingRecs[0].detail).toContain('Weakest skill lately');
    expect(recommendations.some((r) => r.kind === 'weak-skill')).toBe(false);

    // Turning progressive: false filters out the recovering stalled-progression card.
    state.config = {
      ...state.config,
      mentalMath: { drillTypes: { 'doubling-chain': { enabled: true, progressive: false } } },
    };
    const nonProgressive = (await getPostRecommendations({ limit: 10 })).recommendations;
    expect(nonProgressive.some((r) => r.id === 'stalled:doubling-chain')).toBe(false);

    // Disabling the drill filters it out completely.
    state.config = {
      ...state.config,
      mentalMath: { drillTypes: { 'doubling-chain': { enabled: false } } },
    };
    const disabled = (await getPostRecommendations({ limit: 10 })).recommendations;
    expect(disabled.some((r) => r.drillType === 'doubling-chain')).toBe(false);
  });

  it('keeps partial low-accuracy recovery wording independent of trailing-window clearance', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
    state.config = {
      ...contentionConfig(),
      cognitive: { drillTypes: { 'task-switching': { enabled: true } } },
    };
    state.memoryItems = [];
    // Required 3 recovery runs at 90% exit accuracy; 1 prior recovery run at 30% leaves 2 runs remaining.
    state.sessions = [
      {
        id: 'low-recov-1',
        date: '2026-12-18',
        score: 95,
        durationMs: 60000,
        tasks: Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'doubling-chain',
          config: { level: 0, steps: 4 },
          score: 95,
          accuracy: 0.95,
          completion: 1,
        })),
      },
      {
        id: 'low-recov-2',
        date: '2026-12-19',
        score: 95,
        durationMs: 60000,
        tasks: Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'doubling-chain',
          config: { level: 1, steps: 6 },
          score: 95,
          accuracy: 0.95,
          completion: 1,
        })),
      },
      {
        id: 'low-recov-3',
        date: '2026-12-20',
        score: 30,
        durationMs: 60000,
        tasks: Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'doubling-chain',
          config: { level: 2, steps: 8 },
          score: 30,
          accuracy: 0.3,
          completion: 1,
        })),
      },
      {
        id: 'low-recov-4',
        date: '2026-12-21',
        score: 30,
        durationMs: 60000,
        tasks: [{
          module: 'mental-math',
          type: 'doubling-chain',
          config: { level: 1, steps: 6 },
          score: 30,
          accuracy: 0.3,
          completion: 1,
        }],
      },
    ];

    const partial = (await getPostRecommendations({ limit: 10 })).recommendations
      .find((r) => r.drillType === 'doubling-chain');
    expect(partial).toMatchObject({
      id: 'stalled:doubling-chain',
      kind: 'stalled-progression',
      title: 'Doubling Chain: recovery practice',
    });
    expect(partial.detail).toContain('2 more recovery runs; recent recovery accuracy must reach 90% to re-probe 8 steps');
    expect(partial.detail).not.toMatch(/2 more recovery runs at 90% accuracy/i);

    // Even two subsequent 100% runs leave the trailing 3-run accuracy at 76.7% (< 90%),
    // so recovery remains active and transitions to the accuracy-gate prompt.
    state.sessions.push({
      id: 'low-recov-5',
      date: '2026-12-22',
      score: 100,
      durationMs: 60000,
      tasks: Array.from({ length: 2 }, () => ({
        module: 'mental-math',
        type: 'doubling-chain',
        config: { level: 1, steps: 6 },
        score: 100,
        accuracy: 1,
        completion: 1,
      })),
    });
    const stillBlocked = (await getPostRecommendations({ limit: 10 })).recommendations
      .find((r) => r.drillType === 'doubling-chain');
    expect(stillBlocked).toMatchObject({
      id: 'stalled:doubling-chain',
      kind: 'stalled-progression',
      title: 'Doubling Chain: recovery practice',
    });
    expect(stillBlocked.detail).toContain('Hit 90% accuracy to re-probe 8 steps');
  });

  it('does not treat non-lapsed activityEvidence: false runs as completed daily activity in practicedTodayFromActivity or getPostRecommendations', async () => {
    const todayStr = '2026-12-23';
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${todayStr}T12:00:00.000Z`));
    try {
      const zeroSession = {
        id: 'empty-session-today',
        date: todayStr,
        startedAt: `${todayStr}T09:00:00.000Z`,
        completedAt: `${todayStr}T09:02:00.000Z`,
        durationMs: 120000,
        score: 0,
        activityEvidence: false,
        tasks: [{ module: 'mental-math', type: 'multiplication', score: 0, answeredCount: 0, questions: [] }],
      };
      const zeroTraining = {
        id: 'empty-training-today',
        date: todayStr,
        timestamp: `${todayStr}T10:00:00.000Z`,
        module: 'cognitive',
        drillType: 'stroop',
        totalMs: 60000,
        score: 0,
        activityEvidence: false,
      };

      const practiced = practicedTodayFromActivity([zeroSession], [zeroTraining], todayStr, 'UTC');
      expect(practiced.completedSession).toBe(false);
      expect(practiced.drillTypes.size).toBe(0);
      expect(practiced.memoryItemIds.size).toBe(0);

      const priorWeakSession = {
        id: 'prior-weak-session',
        date: '2026-12-21',
        startedAt: '2026-12-21T09:00:00.000Z',
        completedAt: '2026-12-21T09:02:00.000Z',
        durationMs: 120000,
        score: 50,
        activityEvidence: true,
        tasks: [{
          module: 'mental-math',
          type: 'multiplication',
          score: 50,
          accuracy: 0.5,
          completion: 1,
          answeredCount: 4,
        }],
      };
      state.sessions = [priorWeakSession, zeroSession];
      state.training = [zeroTraining];
      const recResult = await getPostRecommendations({ limit: 5 });
      const mulRec = recResult.recommendations.find((rec) => rec.drillType === 'multiplication');
      expect(mulRec).toBeDefined();
      expect(mulRec.practicedToday).toBe(false);
      expect(recResult.recommendations.every((rec) => rec.practicedToday === false)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
