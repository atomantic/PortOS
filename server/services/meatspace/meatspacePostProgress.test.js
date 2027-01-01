import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Route file reads by path so getPostProgress sees sessions, the training log,
// and memory items independently (all share the same mocked fileUtils).
const state = {
  sessions: [],
  training: [],
  memoryItems: [],
  morse: null,
  morseError: null,
  postConfig: null,
  postConfigError: null,
  reviewSchedule: null,
  learnDecks: null,
};

vi.mock('../../lib/fileUtils.js', () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  PATHS: { data: '/tmp/test-data', meatspace: '/tmp/test-meatspace' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  unreadableStoreError: (file) => Object.assign(new Error(`Unreadable JSON file: ${file}`), { code: 'UNREADABLE_STORE' }),
  readJSONFile: vi.fn((path, defaultValue) => {
    if (typeof path === 'string') {
      if (path.includes('post-sessions')) return Promise.resolve({ sessions: state.sessions });
      if (path.includes('post-training-log')) return Promise.resolve({ entries: state.training });
      if (path.includes('memory-items')) return Promise.resolve({ items: state.memoryItems });
      if (path.includes('post-config')) {
        if (state.postConfigError) return Promise.reject(state.postConfigError);
        if (state.postConfig !== null) return Promise.resolve(state.postConfig);
      }
      if (path.includes('post-morse-progress')) {
        if (state.morseError) return Promise.reject(state.morseError);
        if (state.morse !== null) return Promise.resolve(state.morse);
      }
      if (path.includes('post-review-schedule') && state.reviewSchedule !== null) {
        return Promise.resolve(state.reviewSchedule);
      }
      if (path.includes('post-learn-decks') && state.learnDecks !== null) {
        return Promise.resolve(state.learnDecks);
      }
    }
    return Promise.resolve(defaultValue);
  }),
}));

// getUserTimezone (via ../lib/timezone.js) reads getSettings() for the local-day
// boundary (issue #2681). Pin it to UTC so "today" is the UTC day regardless of
// the runner's own system timezone — matching these tests' UTC-today assumptions.
const settingsState = vi.hoisted(() => ({ timezone: 'UTC' }));
vi.mock('../settings.js', () => ({
  getSettings: () => Promise.resolve(settingsState),
}));

// Transparent spies on recordDayKey and skillEvidenceSessions preserve real
// behavior across every test while letting regression tests verify that full
// history normalization and day-key derivation run once per request.
const spyHolders = vi.hoisted(() => ({
  recordDayKey: null,
  skillEvidenceSessions: null,
}));
vi.mock('../../lib/post/postStreak.js', async (importOriginal) => {
  const actual = await importOriginal();
  spyHolders.recordDayKey = vi.fn(actual.recordDayKey);
  return { ...actual, recordDayKey: spyHolders.recordDayKey };
});
vi.mock('./postSkillEvidence.js', async (importOriginal) => {
  const actual = await importOriginal();
  spyHolders.skillEvidenceSessions = vi.fn(actual.skillEvidenceSessions);
  return { ...actual, skillEvidenceSessions: spyHolders.skillEvidenceSessions };
});

import { readJSONFile } from '../../lib/fileUtils.js';
import {
  getPostProgress,
  getMasteredSkills,
  getMathLaddersProgress,
  getMathProgress,
  getMultiplicationLevelStats,
  getPowersLevelStats,
  getMathLadderLevelStats,
  getCognitiveLevelStats,
  benchmarkCompatibility,
  isBenchmarkSession,
  POST_BENCHMARK_PROTOCOL,
  scoreDrill,
} from './meatspacePost.js';
import { generateAppliedNumeracyDrill } from '../../lib/post/postAppliedNumeracy.js';
import {
  getAppliedNumeracyProgress,
  getCognitiveProgress,
  getMultiplicationProgress,
  getPowersProgress,
  getSessionSkillContext,
} from './postProgress.js';
import { skillEvidenceSessions, summarizeSkillEvidence, trainingEntryTask } from './postSkillEvidence.js';
import { scoreCognitiveDrill } from './meatspacePostCognitive.js';
import { getPostStats } from './meatspacePostStats.js';
import { getTrainingStats, getAllTrainingEntries, submitTrainingRun } from './meatspacePostTraining.js';
import { getUnifiedActivityStreak } from '../postActivityStreak.js';
import { postProgressQuerySchema } from '../../lib/post/postValidation.js';

const mathTask = (score, questions) => ({ module: 'mental-math', type: 'multiplication', score, questions });
const q = (correct, responseMs = 2000) => ({ prompt: '2 x 3', answered: correct ? 6 : 1, correct, responseMs });

function todayStr() { return new Date().toISOString().split('T')[0]; }
function daysAgo(n) { return new Date(Date.now() - n * 86400000).toISOString().split('T')[0]; }

beforeEach(() => {
  state.sessions = [];
  state.training = [];
  state.memoryItems = [];
  state.morse = null;
  state.morseError = null;
  state.postConfig = null;
  state.postConfigError = null;
  state.reviewSchedule = null;
  state.learnDecks = null;
  settingsState.timezone = 'UTC';
  readJSONFile.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('getPostProgress bucketing', () => {
  it('aggregates same-day sessions into one byDay bucket', async () => {
    const d = todayStr();
    state.sessions = [
      { date: d, durationMs: 60000, score: 80, tasks: [mathTask(80, [q(true), q(true), q(false)])] },
      { date: d, durationMs: 120000, score: 60, tasks: [mathTask(60, [q(true), q(false)])] },
    ];
    const p = await getPostProgress({ days: 90 });
    // Two sessions on one day collapse to a single point (no x-axis collision).
    expect(p.series.byDay).toHaveLength(1);
    const bucket = p.series.byDay[0];
    expect(bucket.date).toBe(d);
    expect(bucket.sessions).toBe(2);
    expect(bucket.score).toBe(70); // (80 + 60) / 2
    expect(bucket.minutes).toBe(3); // (1 + 2) minutes
    expect(bucket.accuracy).toBeGreaterThan(0);
  });

  it('respects the window cutoff', async () => {
    state.sessions = [
      { date: daysAgo(100), durationMs: 60000, score: 50, tasks: [mathTask(50, [q(true)])] },
      { date: daysAgo(2), durationMs: 60000, score: 90, tasks: [mathTask(90, [q(true)])] },
    ];
    const p = await getPostProgress({ days: 30 });
    expect(p.series.byDay).toHaveLength(1);
    expect(p.series.byDay[0].date).toBe(daysAgo(2));
    expect(p.totals.sessions).toBe(1);
  });

  it('returns an empty-but-shaped result for an empty window', async () => {
    const p = await getPostProgress({ days: 30 });
    expect(p.series.byDay).toEqual([]);
    expect(p.series.byDomain).toEqual({});
    expect(p.series.byDrill).toEqual({});
    expect(p.totals).toEqual({ minutesTrained: 0, sessions: 0, practiceEntries: 0 });
    expect(p.streak).toEqual({ current: 0, longest: 0, lastActiveDate: null, completedToday: false });
  });

  it('counts practice-only days toward minutes and the unified streak', async () => {
    const d = todayStr();
    state.training = [
      { date: d, module: 'morse', drillType: 'morse-copy', questionCount: 5, correctCount: 4, totalMs: 90000 },
    ];
    const p = await getPostProgress({ days: 30 });
    expect(p.totals.practiceEntries).toBe(1);
    expect(p.totals.minutesTrained).toBe(2); // 90s ≈ 2 min (rounded)
    // A practice-only day (no scored session) still extends the streak.
    expect(p.streak.current).toBe(1);
    const day = p.series.byDay.find(b => b.date === d);
    expect(day.sessions).toBe(0);
    expect(day.score).toBeNull();
    expect(day.minutes).toBe(2);
  });

  it('uses the user-local day for legacy ISO training buckets and inclusive windows', async () => {
    settingsState.timezone = 'Asia/Tokyo';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-18T00:30:00.000Z'));
    state.training = [{
      date: '2026-07-16T15:30:00.000Z',
      module: 'morse',
      drillType: 'morse-copy',
      questionCount: 5,
      correctCount: 4,
      totalMs: 60000,
    }];

    // In Tokyo, 2026-07-18T00:30Z is 2026-07-18 09:30 and 2026-07-16T15:30Z is
    // 2026-07-17 00:30 (raw UTC prefix is July 16).
    // days: 1 covers only today (July 18); days: 2 covers July 17..18.
    const todayOnly = await getPostProgress({ days: 1 });
    expect(todayOnly.totals.practiceEntries).toBe(0);
    expect(todayOnly.series.byDay).toEqual([]);

    const twoDays = await getPostProgress({ days: 2 });
    expect(twoDays.totals.practiceEntries).toBe(1);
    expect(twoDays.series.byDay).toEqual([
      expect.objectContaining({ date: '2026-07-17', minutes: 1, sessions: 0, trainingEntries: 1 }),
    ]);
  });

  it('accepts an explicit now date and enforces an inclusive window ending at today', async () => {
    state.sessions = [
      { date: '2026-07-31', durationMs: 60000, score: 50, tasks: [mathTask(50, [q(true)])] }, // 30 days before 2026-08-30 -> outside 30-day window
      { date: '2026-08-01', durationMs: 60000, score: 75, tasks: [mathTask(75, [q(true)])] }, // 29 days before -> first included day
      { date: '2026-08-30', durationMs: 60000, score: 90, tasks: [mathTask(90, [q(true)])] }, // today -> last included day
      { date: '2026-08-31', durationMs: 60000, score: 99, tasks: [mathTask(99, [q(true)])] }, // future -> excluded
    ];
    state.training = [
      { date: '2026-08-15', module: 'memory', drillType: 'memory-spaced', questionCount: 2, correctCount: 2, totalMs: 10000 },
    ];

    const p = await getPostProgress({ days: 30, now: new Date('2026-08-30T23:59:00.000Z') });
    expect(p.series.byDay.map(d => d.date)).toEqual(['2026-08-01', '2026-08-15', '2026-08-30']);
    expect(p.totals.sessions).toBe(2);
    expect(p.totals.practiceEntries).toBe(1);
    const shortPracticeDay = p.series.byDay.find(d => d.date === '2026-08-15');
    expect(shortPracticeDay).toMatchObject({ date: '2026-08-15', sessions: 0, minutes: 1, trainingEntries: 1 });
  });

  it('floors sub-30-second sessions at 1 minute and falls back to actualDurationMs when durationMs is zero', async () => {
    const asOf = new Date('2026-08-30T12:00:00.000Z');
    state.sessions = [
      { date: '2026-08-26', durationMs: 12000, score: 85, tasks: [mathTask(85, [q(true)])] },
      { date: '2026-08-27', durationMs: 0, actualDurationMs: 15000, score: 90, tasks: [mathTask(90, [q(true)])] },
      { date: '2026-08-28', durationMs: 0, actualDurationMs: 125000, score: 80, tasks: [mathTask(80, [q(true)])] },
      { date: '2026-08-29', durationMs: 90000, actualDurationMs: 300000, score: 95, tasks: [mathTask(95, [q(true)])] },
    ];

    const p = await getPostProgress({ days: 30, now: asOf });
    expect(p.series.byDay.map(d => ({ date: d.date, minutes: d.minutes }))).toEqual([
      { date: '2026-08-26', minutes: 1 },
      { date: '2026-08-27', minutes: 1 },
      { date: '2026-08-28', minutes: 2 },
      { date: '2026-08-29', minutes: 2 },
    ]);
    expect(p.totals.minutesTrained).toBe(6);
  });

  it('keeps untimed zero-duration and invalid-duration records at 0 minutes without inventing time', async () => {
    const asOf = new Date('2026-08-30T12:00:00.000Z');
    state.sessions = [
      { date: '2026-08-26', durationMs: 0, score: 80, tasks: [mathTask(80, [q(true)])] },
      { date: '2026-08-27', durationMs: 0, actualDurationMs: 0, score: 82, tasks: [mathTask(82, [q(true)])] },
      { date: '2026-08-28', durationMs: -5000, actualDurationMs: Number.NaN, score: 84, tasks: [mathTask(84, [q(true)])] },
    ];
    state.training = [
      { date: '2026-08-29', module: 'memory', drillType: 'memory-spaced', questionCount: 1, correctCount: 1, totalMs: 0 },
      { date: '2026-08-30', module: 'memory', drillType: 'memory-spaced', questionCount: 1, correctCount: 1, totalMs: -12000 },
    ];

    const p = await getPostProgress({ days: 30, now: asOf });
    expect(p.series.byDay.map(d => ({ date: d.date, minutes: d.minutes }))).toEqual([
      { date: '2026-08-26', minutes: 0 },
      { date: '2026-08-27', minutes: 0 },
      { date: '2026-08-28', minutes: 0 },
      { date: '2026-08-29', minutes: 0 },
      { date: '2026-08-30', minutes: 0 },
    ]);
    expect(p.totals.minutesTrained).toBe(0);
  });

  it('reconciles totals.minutesTrained with the sum of rounded daily minutes across rounding boundaries', async () => {
    const asOf = new Date('2026-08-30T12:00:00.000Z');
    // Four active days with 40s each (160s total -> Math.round(160/60) = 3 if summed raw,
    // vs 1 + 1 + 1 + 1 = 4 when derived from rounded daily buckets) plus a 20s day.
    state.sessions = [
      { date: '2026-08-25', durationMs: 40000, score: 80, tasks: [mathTask(80, [q(true)])] },
      { date: '2026-08-26', durationMs: 40000, score: 82, tasks: [mathTask(82, [q(true)])] },
      { date: '2026-08-27', durationMs: 40000, score: 84, tasks: [mathTask(84, [q(true)])] },
      { date: '2026-08-28', durationMs: 40000, score: 86, tasks: [mathTask(86, [q(true)])] },
      { date: '2026-08-29', durationMs: 20000, score: 88, tasks: [mathTask(88, [q(true)])] },
    ];

    const p = await getPostProgress({ days: 30, now: asOf });
    const dailySum = p.series.byDay.reduce((sum, day) => sum + day.minutes, 0);
    expect(dailySum).toBe(5);
    expect(p.totals.minutesTrained).toBe(dailySum);
  });

  it('builds per-domain and per-drill series keyed correctly', async () => {
    const d = todayStr();
    state.sessions = [
      { date: d, durationMs: 60000, score: 80, tasks: [mathTask(80, [q(true), q(true)])] },
    ];
    const p = await getPostProgress({ days: 90 });
    expect(p.series.byDomain['mental-math']).toBeDefined();
    expect(p.series.byDrill['multiplication']).toBeDefined();
    expect(p.series.byDrill['multiplication'][0].date).toBe(d);
  });

  it('uses training as skill evidence without contaminating scored history (#4441)', async () => {
    const d = todayStr();
    state.training = [{
      id: 'attempt-1', runId: 'run-1', date: d, timestamp: `${d}T12:00:00.000Z`,
      module: 'mental-math', drillType: 'multiplication', difficulty: { level: 0 },
      questionCount: 2, correctCount: 1, score: 50, completion: 1, totalMs: 4000,
      questions: [q(true), q(false)],
    }];

    const [progress, stats] = await Promise.all([
      getPostProgress({ days: 30 }),
      getPostStats(30),
    ]);
    expect(progress.series.byDomain['mental-math'][0]).toMatchObject({ date: d, score: 50, accuracy: 0.5 });
    expect(progress.series.byDrill.multiplication[0]).toMatchObject({ date: d, score: 50, accuracy: 0.5 });
    expect(progress.series.byDay[0]).toMatchObject({ date: d, score: null, sessions: 0 });
    expect(stats).toMatchObject({
      sessionCount: 0,
      overall: null,
      evidenceByDrillCount: { 'mental-math:multiplication': 1 },
      evidenceByDrillAccuracy: { 'mental-math:multiplication': 0.5 },
    });
  });

  it('preserves irreconstructible legacy training scores as unknown', async () => {
    const d = todayStr();
    state.training = [{
      id: 'legacy-attempt', runId: 'legacy-run', date: d, timestamp: `${d}T12:00:00.000Z`,
      module: 'mental-math', drillType: 'multiplication', legacy: true,
      inputMode: 'unknown', scorerProvenance: 'legacy', totalMs: 1000,
    }];

    const progress = await getPostProgress({ days: 30 });
    expect(progress.series.byDomain['mental-math'][0]).toMatchObject({
      date: d, score: null, accuracy: null,
    });
  });

  it('includes multiplication, cognitive evidence, and memory items in the mastery block', async () => {
    state.memoryItems = [
      { id: 'm1', title: 'Elements', mastery: { overallPct: 42 }, schedule: { nextReview: '2000-01-01T00:00:00.000Z' } },
    ];
    const schulteTask = () => ({
      module: 'cognitive',
      type: 'schulte-table',
      config: { level: 0 },
      score: 90,
      accuracy: 0.95,
      completion: 1,
      avgResponseMs: 2000,
      totalCount: 16,
      questions: [{ prompt: '1', answered: 1, correct: true, responseMs: 2000 }],
    });
    state.sessions = [{ date: todayStr(), durationMs: 60000, score: 90, tasks: [schulteTask(), schulteTask(), schulteTask()] }];
    const p = await getPostProgress({ days: 90 });
    expect(p.mastery.multiplication).toHaveProperty('level');
    expect(p.mastery.multiplication).toHaveProperty('floorLevel');
    expect(p.mastery.cognitive['schulte-table'].level).toBe(1);
    expect(p.mastery.cognitive['schulte-table'].levels[0]).toMatchObject({
      samples: 3,
      timedSamples: 3,
      completion: 1,
      targetMs: 2500,
      mastered: true,
    });
    expect(p.mastery.cognitive['schulte-table'].levels[0].accuracy).toBeCloseTo(0.95);
    // The memory service prepends a built-in item, so find ours by id.
    const mine = p.mastery.memoryItems.find(i => i.id === 'm1');
    expect(mine).toMatchObject({ id: 'm1', title: 'Elements', overallPct: 42 });
    // Past-due nextReview → dueCount 1.
    expect(mine.dueCount).toBe(1);
    expect(p.mastery.powers).toHaveProperty('level');
    expect(p.mastery.powers).toHaveProperty('floorLevel');
    expect(p.mastery.appliedNumeracy).toMatchObject({ level: 0, floorLevel: 0, difficulty: 1 });
    expect(p.mastery.morse).toEqual({ level: 2, maxLevel: 41, levelSet: false });
    expect(p.mastery.delayedRecall90).toEqual({ reviews: 0, recallPct: null });
  });

  it('populates mastery.morse from post-morse-progress.json and degrades only mastery.morse to null when unreadable', async () => {
    state.morse = { kochLevel: 11, settings: { wpm: 20 }, rounds: [] };
    const readable = await getPostProgress({ days: 30 });
    expect(readable.mastery.morse).toEqual({ level: 11, maxLevel: 41, levelSet: true });

    state.morse = null;
    state.morseError = new Error('corrupt post-morse-progress.json');
    const degraded = await getPostProgress({ days: 30 });
    expect(degraded.mastery.morse).toBeNull();
    expect(degraded.mastery.multiplication).toHaveProperty('level');
    expect(degraded.mastery.powers).toHaveProperty('level');
    expect(degraded.mastery.cognitive).toBeTypeOf('object');
  });

  it('derives appliedNumeracy level and floorLevel from mastered difficulty rungs', async () => {
    const numeracyTask = () => ({
      module: 'mental-math',
      type: 'applied-numeracy',
      config: { difficulty: 1 },
      score: 90,
      accuracy: 0.9,
      completion: 1,
    });
    state.sessions = [{
      date: todayStr(),
      durationMs: 60000,
      score: 90,
      tasks: [numeracyTask(), numeracyTask(), numeracyTask()],
    }];
    const p = await getPostProgress({ days: 90 });
    expect(p.mastery.appliedNumeracy).toMatchObject({ level: 1, floorLevel: 1, difficulty: 2 });
    expect(p.mastery.appliedNumeracy.levels.map(r => r.level)).toEqual([0, 1, 2]);
    expect(p.mastery.appliedNumeracy.levels.map(r => r.difficulty)).toEqual([1, 2, 3]);

    const direct = await getAppliedNumeracyProgress();
    expect(direct).toMatchObject({ level: 1, floorLevel: 1, difficulty: 2 });
    expect(direct.levels.map(r => r.level)).toEqual([0, 1, 2]);
    expect(direct.levels.map(r => r.difficulty)).toEqual([1, 2, 3]);
    expect(direct.levels.map(r => r.label)).toEqual(['Level 1', 'Level 2', 'Level 3']);
  });

  it('evaluates Applied Numeracy over a 30-day rolling window and clears an early 50 score after three recent passing runs', async () => {
    const numeracyTask = (difficulty, accuracy, completion = 1) => ({
      module: 'mental-math',
      type: 'applied-numeracy',
      config: { difficulty },
      score: Math.round(accuracy * 100),
      accuracy,
      completion,
    });

    // Early 50% run inside the 30-day window followed by 3 consecutive passing runs (>= 80% accuracy, >= 75% completion).
    state.sessions = [
      { date: daysAgo(10), durationMs: 60000, score: 50, tasks: [numeracyTask(1, 0.5, 1)] },
      { date: daysAgo(3), durationMs: 60000, score: 80, tasks: [numeracyTask(1, 0.8, 0.75)] },
      { date: daysAgo(2), durationMs: 60000, score: 80, tasks: [numeracyTask(1, 0.8, 0.8)] },
      { date: daysAgo(1), durationMs: 60000, score: 85, tasks: [numeracyTask(1, 0.85, 1)] },
    ];
    const recovered = await getPostProgress({ days: 90 });
    expect(recovered.mastery.appliedNumeracy).toMatchObject({ level: 1, floorLevel: 1, difficulty: 2 });
    expect(recovered.mastery.appliedNumeracy.levels[0].mastered).toBe(true);

    // An old 50% score outside the 30-day window is excluded from windowed stats.
    state.sessions = [
      { date: daysAgo(45), durationMs: 60000, score: 50, tasks: [numeracyTask(1, 0.5, 1)] },
      { date: daysAgo(2), durationMs: 60000, score: 80, tasks: [numeracyTask(1, 0.8, 1)] },
      { date: daysAgo(1), durationMs: 60000, score: 80, tasks: [numeracyTask(1, 0.8, 1)] },
      { date: todayStr(), durationMs: 60000, score: 80, tasks: [numeracyTask(1, 0.8, 1)] },
    ];
    const windowed = await getPostProgress({ days: 90 });
    expect(windowed.mastery.appliedNumeracy).toMatchObject({ level: 1, floorLevel: 1, difficulty: 2 });
    expect(windowed.mastery.appliedNumeracy.levels[0].samples).toBe(3);
  });

  it('does not raise Applied Numeracy floorLevel on an unmastered level 1 attempt and preserves floorLevel once mastered', async () => {
    const numeracyTask = (difficulty, accuracy, completion = 1) => ({
      module: 'mental-math',
      type: 'applied-numeracy',
      config: { difficulty },
      score: Math.round(accuracy * 100),
      accuracy,
      completion,
    });

    // Unmastered attempt on level 1 (difficulty 2) must not raise floorLevel above 0.
    state.sessions = [
      { date: todayStr(), durationMs: 60000, score: 70, tasks: [numeracyTask(2, 0.7, 1)] },
    ];
    const unmastered = await getPostProgress({ days: 90 });
    expect(unmastered.mastery.appliedNumeracy).toMatchObject({ level: 0, floorLevel: 0, difficulty: 1 });

    // Mastering difficulty 1 within a genuine 30-day window locks floorLevel at 1
    // even after the 30-day history ages out.
    state.sessions = [
      { date: daysAgo(60), durationMs: 60000, score: 90, tasks: [numeracyTask(1, 0.9, 1)] },
      { date: daysAgo(50), durationMs: 60000, score: 90, tasks: [numeracyTask(1, 0.9, 1)] },
      { date: daysAgo(40), durationMs: 60000, score: 90, tasks: [numeracyTask(1, 0.9, 1)] },
    ];
    const agedFloorOne = await getPostProgress({ days: 90 });
    expect(agedFloorOne.mastery.appliedNumeracy).toMatchObject({ level: 1, floorLevel: 1, difficulty: 2 });

    // Mastering difficulty 1 and difficulty 2 within a genuine 30-day window locks
    // floorLevel at 2 even after the window ages out.
    state.sessions = [
      {
        date: daysAgo(60),
        durationMs: 60000,
        score: 90,
        tasks: [numeracyTask(1, 0.9, 1), numeracyTask(2, 0.9, 1)],
      },
      {
        date: daysAgo(50),
        durationMs: 60000,
        score: 90,
        tasks: [numeracyTask(1, 0.9, 1), numeracyTask(2, 0.9, 1)],
      },
      {
        date: daysAgo(40),
        durationMs: 60000,
        score: 90,
        tasks: [numeracyTask(1, 0.9, 1), numeracyTask(2, 0.9, 1)],
      },
    ];
    const agedFloorTwo = await getPostProgress({ days: 90 });
    expect(agedFloorTwo.mastery.appliedNumeracy).toMatchObject({ level: 2, floorLevel: 2, difficulty: 3 });
  });

  it('does not earn Applied Numeracy floorLevel from widely spaced passing runs or future-dated evidence', async () => {
    const numeracyTask = (difficulty, accuracy, completion = 1) => ({
      module: 'mental-math',
      type: 'applied-numeracy',
      config: { difficulty },
      score: Math.round(accuracy * 100),
      accuracy,
      completion,
    });
    const asOf = new Date('2026-08-30T12:00:00.000Z');

    // Three 80% runs spaced a year apart on difficulty 1 and difficulty 2 never
    // demonstrate 30-day mastery, so floorLevel must remain 0.
    state.sessions = [
      { date: '2024-08-01', durationMs: 60000, score: 80, tasks: [numeracyTask(1, 0.8), numeracyTask(2, 0.8)] },
      { date: '2025-08-01', durationMs: 60000, score: 80, tasks: [numeracyTask(1, 0.8), numeracyTask(2, 0.8)] },
      { date: '2026-08-01', durationMs: 60000, score: 80, tasks: [numeracyTask(1, 0.8), numeracyTask(2, 0.8)] },
    ];
    const widelySpaced = await getPostProgress({ days: 90, now: asOf });
    expect(widelySpaced.mastery.appliedNumeracy).toMatchObject({ level: 0, floorLevel: 0, difficulty: 1 });
    expect(widelySpaced.mastery.appliedNumeracy.levels[0].mastered).toBe(false);
    expect(widelySpaced.mastery.appliedNumeracy.levels[1].mastered).toBe(false);

    // Future-dated tasks relative to `now` must not contribute to historical
    // floorLevel or current windowed stats.
    state.sessions = [
      {
        date: '2026-08-31',
        durationMs: 120000,
        score: 95,
        tasks: [
          numeracyTask(1, 0.95),
          numeracyTask(1, 0.95),
          numeracyTask(1, 0.95),
          numeracyTask(2, 0.95),
          numeracyTask(2, 0.95),
          numeracyTask(2, 0.95),
        ],
      },
    ];
    const futureOnly = await getPostProgress({ days: 90, now: asOf });
    expect(futureOnly.mastery.appliedNumeracy).toMatchObject({ level: 0, floorLevel: 0, difficulty: 1 });
    expect(futureOnly.mastery.appliedNumeracy.levels[0].samples).toBe(0);
    expect(futureOnly.mastery.appliedNumeracy.levels[1].samples).toBe(0);
  });

  it('exposes mathLadders in mastery for doubling-chain, serial-subtraction, and estimation', async () => {
    const mathLadderTask = (type, config, accuracy = 0.95) => ({
      module: 'mental-math',
      type,
      config,
      score: Math.round(accuracy * 100),
      accuracy,
      completion: 1,
      totalCount: 6,
    });
    state.sessions = [{
      date: todayStr(),
      durationMs: 60000,
      score: 95,
      tasks: [
        mathLadderTask('doubling-chain', { level: 0, steps: 6 }),
        mathLadderTask('doubling-chain', { level: 0, steps: 6 }),
        mathLadderTask('doubling-chain', { level: 0, steps: 6 }),
        mathLadderTask('serial-subtraction', { level: 0, steps: 6 }),
        mathLadderTask('estimation', { level: 0, tolerancePct: 15 }),
      ],
    }];
    const p = await getPostProgress({ days: 90 });
    expect(Object.keys(p.mastery.mathLadders)).toEqual(['doubling-chain', 'serial-subtraction', 'estimation']);
    expect(p.mastery.mathLadders['doubling-chain']).toMatchObject({
      type: 'doubling-chain',
      level: 1,
      floorLevel: 0,
      label: expect.any(String),
      thresholds: { minSamples: 3, targetAccuracy: 0.9, minCompletion: 0.75 },
    });
    expect(p.mastery.mathLadders['doubling-chain'].levels[0]).toMatchObject({
      level: 0,
      samples: 3,
      mastered: true,
    });
    expect(p.mastery.mathLadders['serial-subtraction']).toMatchObject({
      type: 'serial-subtraction',
      level: 0,
      floorLevel: 0,
      thresholds: { minSamples: 3, targetAccuracy: 0.9, minCompletion: 0.75 },
    });
    expect(p.mastery.mathLadders.estimation).toMatchObject({
      type: 'estimation',
      level: 0,
      floorLevel: 0,
      thresholds: { minSamples: 3, targetAccuracy: 0.9, minCompletion: 0.75 },
    });
  });

  it('enrolls mastered math-ladder rungs strictly below current level in getMasteredSkills and keeps floorLevel intact on failed review', async () => {
    const task = (type, config, accuracy = 0.95) => ({
      module: 'mental-math',
      type,
      config,
      score: Math.round(accuracy * 100),
      accuracy,
      completion: 1,
      totalCount: 6,
    });
    state.sessions = [
      {
        date: daysAgo(5),
        durationMs: 60000,
        score: 95,
        tasks: [
          task('doubling-chain', { level: 0, steps: 4 }, 1),
          task('doubling-chain', { level: 0, steps: 4 }, 1),
          task('doubling-chain', { level: 0, steps: 4 }, 1),
          task('doubling-chain', { level: 1, steps: 6 }, 0.95),
          task('estimation', { level: 0, tolerancePct: 20 }, 0.95),
          task('estimation', { level: 0, tolerancePct: 20 }, 0.95),
          task('estimation', { level: 0, tolerancePct: 20 }, 0.95),
        ],
      },
    ];
    const skills = await getMasteredSkills();
    expect(skills).toEqual(expect.arrayContaining([
      expect.objectContaining({
        skillId: 'math:doubling-chain:L0',
        kind: 'math-ladder',
        drillType: 'doubling-chain',
        module: 'mental-math',
        level: 0,
        config: { steps: 4 },
      }),
      expect.objectContaining({
        skillId: 'math:estimation:L0',
        kind: 'math-ladder',
        drillType: 'estimation',
        module: 'mental-math',
        level: 0,
        config: { tolerancePct: 20 },
      }),
    ]));
    // Current (unmastered) rung L1 must not be emitted.
    expect(skills.some(s => s.skillId === 'math:doubling-chain:L1')).toBe(false);

    // A failed lower-rung maintenance review must not demote floorLevel or current level.
    state.sessions.push({
      date: todayStr(),
      durationMs: 30000,
      score: 40,
      tasks: [
        task('doubling-chain', { level: 0, steps: 4, review: true, reviewSkillId: 'math:doubling-chain:L0' }, 0.4),
      ],
    });
    const ladders = await getMathLaddersProgress();
    expect(ladders['doubling-chain'].floorLevel).toBe(1);
    expect(ladders['doubling-chain'].level).toBe(1);
  });

  it('getMathProgress returns all six progressive math drills with explicit sampleUnit and normalized applied-numeracy levels', async () => {
    state.sessions = [{
      date: todayStr(),
      durationMs: 60000,
      score: 90,
      tasks: [
        {
          module: 'mental-math',
          type: 'applied-numeracy',
          config: { difficulty: 1 },
          score: 90,
          accuracy: 0.9,
          completion: 1,
          totalCount: 5,
        },
      ],
    }];

    const progress = await getMathProgress();
    expect(Object.keys(progress).sort()).toEqual([
      'applied-numeracy',
      'doubling-chain',
      'estimation',
      'multiplication',
      'powers',
      'serial-subtraction',
    ]);
    expect(progress.multiplication.sampleUnit).toBe('questions');
    expect(progress.powers.sampleUnit).toBe('questions');
    expect(progress['doubling-chain'].sampleUnit).toBe('runs');
    expect(progress['serial-subtraction'].sampleUnit).toBe('runs');
    expect(progress.estimation.sampleUnit).toBe('runs');
    expect(progress['applied-numeracy'].sampleUnit).toBe('runs');

    // Applied numeracy levels are normalized to 0-based indices with labels so ProgressiveBadge matches info.level directly.
    expect(progress['applied-numeracy'].level).toBe(0);
    expect(progress['applied-numeracy'].levels.map(r => r.level)).toEqual([0, 1, 2]);
    expect(progress['applied-numeracy'].levels.map(r => r.difficulty)).toEqual([1, 2, 3]);
    expect(progress['applied-numeracy'].levels.map(r => r.label)).toEqual(['Level 1', 'Level 2', 'Level 3']);
    expect(progress['applied-numeracy'].levels[0].samples).toBe(1);
  });

  it('getPostProgress expands multiplication, powers, appliedNumeracy, and mathLadders with full ladder metadata and sampleUnit', async () => {
    state.sessions = [{
      date: todayStr(),
      durationMs: 60000,
      score: 90,
      tasks: [
        {
          module: 'mental-math',
          type: 'multiplication',
          config: { level: 0, factors: [1, 1] },
          score: 90,
          questions: [q(true, 1800), q(true, 1900)],
        },
        {
          module: 'mental-math',
          type: 'powers',
          config: { level: 0, technique: 'recall-2' },
          score: 83,
          questions: [{ prompt: '2^3', answered: 8, correct: true, responseMs: 1500 }],
        },
        {
          module: 'mental-math',
          type: 'applied-numeracy',
          config: { difficulty: 1 },
          score: 50,
          accuracy: 0.5,
          completion: 1,
          totalCount: 4,
        },
      ],
    }];

    const p = await getPostProgress({ days: 90 });

    expect(p.mastery.multiplication).toMatchObject({
      type: 'multiplication',
      level: 0,
      description: p.mastery.multiplication.label,
      label: expect.any(String),
      floorLevel: 0,
      atHardest: false,
      currentMastered: false,
      sampleUnit: 'questions',
      thresholds: { minSamples: expect.any(Number), targetAccuracy: expect.any(Number) },
      recovery: { active: false, fromLevel: null, thresholdAccuracy: expect.any(Number), reprobe: false },
    });
    expect(Array.isArray(p.mastery.multiplication.levels)).toBe(true);
    expect(p.mastery.multiplication.levels[0].samples).toBe(2);

    expect(p.mastery.powers).toMatchObject({
      type: 'powers',
      level: 0,
      description: p.mastery.powers.label,
      label: expect.any(String),
      floorLevel: 0,
      atHardest: false,
      currentMastered: false,
      sampleUnit: 'questions',
      thresholds: { minSamples: expect.any(Number), targetAccuracy: expect.any(Number) },
      recovery: { active: false, fromLevel: null, thresholdAccuracy: expect.any(Number), reprobe: false },
    });
    expect(Array.isArray(p.mastery.powers.levels)).toBe(true);
    expect(p.mastery.powers.levels[0].samples).toBe(1);

    expect(p.mastery.appliedNumeracy).toMatchObject({
      type: 'applied-numeracy',
      level: 0,
      floorLevel: 0,
      difficulty: 1,
      label: 'Level 1',
      atHardest: false,
      currentMastered: false,
      sampleUnit: 'runs',
      thresholds: { minSamples: expect.any(Number), targetAccuracy: expect.any(Number), minCompletion: expect.any(Number) },
      recovery: { active: false, fromLevel: null, thresholdAccuracy: expect.any(Number), reprobe: false },
    });
    expect(p.mastery.appliedNumeracy.levels.map(r => r.level)).toEqual([0, 1, 2]);
    expect(p.mastery.appliedNumeracy.levels[0].samples).toBe(1);

    expect(p.mastery.mathLadders['doubling-chain'].sampleUnit).toBe('runs');
    expect(p.mastery.mathLadders['serial-subtraction'].sampleUnit).toBe('runs');
    expect(p.mastery.mathLadders.estimation.sampleUnit).toBe('runs');
  });

  it('attributes unstamped legacy math ladder runs to nearest rungs without raising floorLevel, while stamped runs raise floorLevel', async () => {
    const legacyTask = (type, config, accuracy = 0.95) => ({
      module: 'mental-math',
      type,
      config,
      score: Math.round(accuracy * 100),
      accuracy,
      completion: 1,
      totalCount: 6,
    });
    const session = {
      date: todayStr(),
      durationMs: 60000,
      score: 95,
      tasks: [
        legacyTask('doubling-chain', { steps: 8 }),
        legacyTask('serial-subtraction', { steps: 10 }),
        legacyTask('estimation', { tolerancePct: 10 }),
      ],
    };
    state.sessions = [session];

    const [doubling, subtraction, estimation] = await Promise.all([
      getMathLadderLevelStats('doubling-chain'),
      getMathLadderLevelStats('serial-subtraction'),
      getMathLadderLevelStats('estimation'),
    ]);
    expect(doubling.floorLevel).toBe(0);
    expect(doubling.stats[2]).toMatchObject({ samples: 1, accuracy: 0.95 });
    expect(subtraction.floorLevel).toBe(0);
    expect(subtraction.stats[2]).toMatchObject({ samples: 1, accuracy: 0.95 });
    expect(estimation.floorLevel).toBe(0);
    expect(estimation.stats[3]).toMatchObject({ samples: 1, accuracy: 0.95 });

    // getSessionSkillContext attributes legacy default runs as practiced skills.
    const skillCtx = getSessionSkillContext(session);
    expect(skillCtx.practicedSkillIds).toEqual(expect.arrayContaining([
      'math:doubling-chain:L2',
      'math:serial-subtraction:L2',
      'math:estimation:L3',
    ]));

    // Stamped progressive runs still raise floorLevel.
    state.sessions.push({
      date: todayStr(),
      durationMs: 60000,
      score: 95,
      tasks: [legacyTask('doubling-chain', { level: 2, steps: 8 })],
    });
    const stampedDoubling = await getMathLadderLevelStats('doubling-chain');
    expect(stampedDoubling.floorLevel).toBe(2);
    expect(stampedDoubling.stats[2].samples).toBe(2);
  });

  it('gates Applied Numeracy rungs in getMasteredSkills through isRungEligibleForReview', async () => {
    const numeracyTask = (difficulty, accuracy = 0.9) => ({
      module: 'mental-math',
      type: 'applied-numeracy',
      config: { difficulty },
      score: Math.round(accuracy * 100),
      accuracy,
      completion: 1,
    });
    const expectedDescriptor = (difficulty) => ({
      skillId: `applied-numeracy:D${difficulty}`,
      kind: 'applied-numeracy',
      label: `Applied Numeracy level ${difficulty}`,
      drillType: 'applied-numeracy',
      module: 'mental-math',
      config: { difficulty },
    });

    // 1. Un-unlocked higher rungs: difficulty 1 unmastered (only 2 samples) -> level stays 0,
    //    so manual runs mastering difficulty 2 and 3 must NOT enroll prematurely.
    state.sessions = [{
      date: todayStr(),
      durationMs: 60000,
      score: 90,
      tasks: [
        numeracyTask(1, 0.9),
        numeracyTask(1, 0.9),
        numeracyTask(2, 0.9),
        numeracyTask(2, 0.85),
        numeracyTask(2, 0.95),
        numeracyTask(3, 0.85),
        numeracyTask(3, 0.9),
        numeracyTask(3, 0.9),
      ],
    }];
    expect((await getMasteredSkills()).filter(s => s.kind === 'applied-numeracy')).toEqual([]);

    // 2. Unlocked lower rung: difficulty 1 mastered -> level advances to 1 (difficulty 2).
    //    D1 is strictly below current level and enrolls with config.difficulty,
    //    while un-unlocked higher rung D3 remains excluded.
    state.sessions = [{
      date: todayStr(),
      durationMs: 60000,
      score: 90,
      tasks: [
        numeracyTask(1, 0.9),
        numeracyTask(1, 0.85),
        numeracyTask(1, 0.95),
        numeracyTask(2, 0.9),
        numeracyTask(3, 0.85),
        numeracyTask(3, 0.9),
        numeracyTask(3, 0.9),
      ],
    }];
    expect((await getMasteredSkills()).filter(s => s.kind === 'applied-numeracy')).toEqual([
      expectedDescriptor(1),
    ]);

    // 3. Active soft recovery:
    //    (a) floorLevel = 1, sustained low accuracy at difficulty 2 eases level down to 0 ->
    //        D1 is the active recovery rung and must not duplicate into maintenance reviews.
    state.sessions = [{
      date: daysAgo(2),
      durationMs: 60000,
      score: 90,
      tasks: [
        numeracyTask(1, 0.9),
        numeracyTask(1, 0.9),
        numeracyTask(1, 0.9),
      ],
    }, {
      date: todayStr(),
      durationMs: 60000,
      score: 40,
      tasks: [
        numeracyTask(2, 0.4),
        numeracyTask(2, 0.5),
        numeracyTask(2, 0.4),
      ],
    }];
    const recoveryToD1 = await getAppliedNumeracyProgress();
    expect(recoveryToD1.floorLevel).toBe(1);
    expect(recoveryToD1.level).toBe(0);
    expect(recoveryToD1.recovery.active).toBe(true);
    expect((await getMasteredSkills()).filter(s => s.kind === 'applied-numeracy')).toEqual([]);

    //    (b) floorLevel = 2, sustained low accuracy at difficulty 3 eases level down to 1 ->
    //        D1 (strictly below recovery level 1) stays eligible, while D2 (active recovery rung) is excluded.
    state.sessions = [{
      date: daysAgo(2),
      durationMs: 60000,
      score: 90,
      tasks: [
        numeracyTask(1, 0.9),
        numeracyTask(1, 0.9),
        numeracyTask(1, 0.9),
        numeracyTask(2, 0.9),
        numeracyTask(2, 0.85),
        numeracyTask(2, 0.95),
      ],
    }, {
      date: todayStr(),
      durationMs: 60000,
      score: 40,
      tasks: [
        numeracyTask(3, 0.4),
        numeracyTask(3, 0.5),
        numeracyTask(3, 0.4),
      ],
    }];
    const recoveryToD2 = await getAppliedNumeracyProgress();
    expect(recoveryToD2.floorLevel).toBe(2);
    expect(recoveryToD2.level).toBe(1);
    expect(recoveryToD2.recovery.active).toBe(true);
    expect((await getMasteredSkills()).filter(s => s.kind === 'applied-numeracy')).toEqual([
      expectedDescriptor(1),
    ]);

    // 4. Mastered peak rung (difficulty 3): all 3 difficulties mastered ->
    //    atHardest && currentMastered enrolls D3 alongside lower rungs D1 and D2.
    state.sessions = [{
      date: todayStr(),
      durationMs: 60000,
      score: 90,
      tasks: [
        numeracyTask(1, 0.9),
        numeracyTask(1, 0.85),
        numeracyTask(1, 0.95),
        numeracyTask(2, 0.9),
        numeracyTask(2, 0.85),
        numeracyTask(2, 0.95),
        numeracyTask(3, 0.85),
        numeracyTask(3, 0.9),
        numeracyTask(3, 0.9),
      ],
    }];
    const peakProgress = await getAppliedNumeracyProgress();
    expect(peakProgress.level).toBe(2);
    expect(peakProgress.atHardest).toBe(true);
    expect(peakProgress.currentMastered).toBe(true);
    expect((await getMasteredSkills()).filter(s => s.kind === 'applied-numeracy')).toEqual([
      expectedDescriptor(1),
      expectedDescriptor(2),
      expectedDescriptor(3),
    ]);
  });

  it('enrolls mastered peak rungs across multiplication, powers, math-ladder, and cognitive ladders while excluding unmastered rungs and preserving floorLevel on failed peak review', async () => {
    const mulQuestions = Array.from({ length: 12 }, () => ({ prompt: '111 x 222', answered: 24642, correct: true, responseMs: 2000 }));
    const powersQuestions = Array.from({ length: 12 }, () => ({ prompt: '3^6', answered: 729, correct: true, responseMs: 2000 }));
    const mathTask = (type, config, accuracy = 0.95) => ({
      module: 'mental-math',
      type,
      config,
      score: Math.round(accuracy * 100),
      accuracy,
      completion: 1,
      totalCount: 6,
    });
    const cogTask = (type, level, accuracy = 0.95) => ({
      module: 'cognitive',
      type,
      config: { level },
      score: Math.round(accuracy * 100),
      accuracy,
      completion: 1,
      avgResponseMs: 1500,
      totalCount: 16,
      questions: [{ prompt: '1', answered: 1, correct: true, responseMs: 1500 }],
    });

    state.sessions = [{
      date: daysAgo(2),
      durationMs: 120000,
      score: 95,
      tasks: [
        // Multiplication peak rung (L7 = [3, 3]) mastered
        { module: 'mental-math', type: 'multiplication', config: { level: 7, factors: [3, 3] }, score: 95, questions: mulQuestions },
        // Powers peak rung (L4 = split-exponent) mastered
        { module: 'mental-math', type: 'powers', config: { level: 4, technique: 'split-exponent' }, score: 95, questions: powersQuestions },
        // Math-ladder doubling-chain peak rung (L6 = 16 steps) mastered
        mathTask('doubling-chain', { level: 6, steps: 16 }, 0.95),
        mathTask('doubling-chain', { level: 6, steps: 16 }, 0.95),
        mathTask('doubling-chain', { level: 6, steps: 16 }, 0.95),
        // Math-ladder estimation at peak rung (L6 = ±3% tolerance) reached but NOT mastered (only 1 sample)
        mathTask('estimation', { level: 6, tolerancePct: 3 }, 0.95),
        // Cognitive schulte-table peak rung (L2 = 6x6) mastered
        cogTask('schulte-table', 2, 0.95),
        cogTask('schulte-table', 2, 0.95),
        cogTask('schulte-table', 2, 0.95),
        // Cognitive n-back at non-peak rung L1 (unmastered, 1 sample)
        cogTask('n-back', 1, 0.95),
      ],
    }];

    const skills = await getMasteredSkills();
    expect(skills).toEqual(expect.arrayContaining([
      expect.objectContaining({ skillId: 'multiplication:L7', kind: 'multiplication', level: 7, factors: [3, 3] }),
      expect.objectContaining({ skillId: 'powers:L4', kind: 'powers', level: 4, config: { technique: 'split-exponent' } }),
      expect.objectContaining({ skillId: 'math:doubling-chain:L6', kind: 'math-ladder', level: 6, config: { steps: 16 } }),
      expect.objectContaining({ skillId: 'cognitive:schulte-table:L2', kind: 'cognitive', level: 2, config: { size: 6 } }),
    ]));
    // Unmastered peak rung and non-peak unmastered rung must stay excluded.
    expect(skills.some(s => s.skillId === 'math:estimation:L6')).toBe(false);
    expect(skills.some(s => s.skillId === 'cognitive:n-back:L1')).toBe(false);

    // Failed peak-rung maintenance reviews must never demote floorLevel.
    state.sessions.push({
      date: todayStr(),
      durationMs: 60000,
      score: 30,
      tasks: [
        {
          module: 'mental-math',
          type: 'multiplication',
          config: { level: 7, factors: [3, 3], review: true, reviewSkillId: 'multiplication:L7' },
          score: 20,
          questions: Array.from({ length: 5 }, () => ({ prompt: '111 x 222', answered: 1, correct: false, responseMs: 5000 })),
        },
        mathTask('doubling-chain', { level: 6, steps: 16, review: true, reviewSkillId: 'math:doubling-chain:L6' }, 0.2),
        cogTask('schulte-table', 2, 0.2),
      ],
    });
    const p = await getPostProgress({ days: 90 });
    expect(p.mastery.multiplication.floorLevel).toBe(7);
    expect(p.mastery.multiplication.level).toBe(7);
    expect(p.mastery.mathLadders['doubling-chain'].floorLevel).toBe(6);
    expect(p.mastery.mathLadders['doubling-chain'].level).toBe(6);
    expect(p.mastery.cognitive['schulte-table'].floorLevel).toBe(2);
    expect(p.mastery.cognitive['schulte-table'].level).toBe(2);
  });

  it('propagates backdated now and timezone to all four windowed difficulty ladders and caps buckets at todayStr', async () => {
    settingsState.timezone = 'America/Los_Angeles';
    // Wall clock is far in the future so wall-clock windowing would age out 2026-08-20.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'));
    // Explicit `now` is 2026-08-29 23:55 PDT (already 2026-08-30 in UTC).
    const backdatedNow = new Date('2026-08-30T06:55:00.000Z');

    const mulQuestions = Array.from({ length: 12 }, () => q(true, 1500));
    const powersL0Questions = Array.from({ length: 12 }, () => ({ prompt: '2^3', answered: 8, correct: true, responseMs: 1500 }));
    const doublingTask = (level, steps) => ({
      module: 'mental-math',
      type: 'doubling-chain',
      config: { level, steps },
      score: 95,
      accuracy: 0.95,
      completion: 1,
      totalCount: 6,
    });
    const schulteTask = (level) => ({
      module: 'cognitive',
      type: 'schulte-table',
      config: { level },
      score: 95,
      accuracy: 0.95,
      completion: 1,
      avgResponseMs: 1800,
      totalCount: 16,
      questions: [{ prompt: '1', answered: 1, correct: true, responseMs: 1800 }],
    });
    const l0Tasks = [
      { module: 'mental-math', type: 'multiplication', config: { level: 0 }, score: 95, questions: mulQuestions },
      { module: 'mental-math', type: 'powers', config: { level: 0 }, score: 95, questions: powersL0Questions },
      doublingTask(0, 6),
      doublingTask(0, 6),
      doublingTask(0, 6),
      schulteTask(0),
      schulteTask(0),
      schulteTask(0),
    ];

    // In-window relative to 2026-08-29 PDT (would age out under Dec 20 wall clock).
    state.sessions = [
      {
        date: '2026-08-20',
        durationMs: 60000,
        score: 95,
        tasks: l0Tasks,
      },
    ];

    const inWindow = await getPostProgress({ days: 30, now: backdatedNow });

    expect(inWindow.mastery.multiplication).toMatchObject({ level: 1, floorLevel: 0 });
    expect(inWindow.mastery.powers).toMatchObject({ level: 1, floorLevel: 0 });
    expect(inWindow.mastery.mathLadders['doubling-chain']).toMatchObject({ level: 1, floorLevel: 0 });
    expect(inWindow.mastery.mathLadders['doubling-chain'].levels[0].mastered).toBe(true);
    expect(inWindow.mastery.cognitive['schulte-table']).toMatchObject({ level: 1, floorLevel: 0 });
    expect(inWindow.mastery.cognitive['schulte-table'].levels[0].mastered).toBe(true);

    // Future relative to 2026-08-29 PDT: must not enter windowed mastery buckets.
    state.sessions = [
      {
        date: '2026-08-30',
        durationMs: 60000,
        score: 95,
        tasks: l0Tasks,
      },
    ];

    const futureOnly = await getPostProgress({ days: 30, now: backdatedNow });

    expect(futureOnly.mastery.multiplication).toMatchObject({ level: 0, floorLevel: 0 });
    expect(futureOnly.mastery.powers).toMatchObject({ level: 0, floorLevel: 0 });
    expect(futureOnly.mastery.mathLadders['doubling-chain']).toMatchObject({ level: 0, floorLevel: 0 });
    expect(futureOnly.mastery.mathLadders['doubling-chain'].levels[0].samples).toBe(0);
    expect(futureOnly.mastery.cognitive['schulte-table']).toMatchObject({ level: 0, floorLevel: 0 });
    expect(futureOnly.mastery.cognitive['schulte-table'].levels[0].samples).toBe(0);
  });

  it('falls back to wall-clock time on invalid now and preserves all-time floorLevel in ladder stats helpers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-30T12:00:00.000Z'));

    const history = {
      sessions: [
        // Older than 30 days -> outside window, still sets all-time floorLevel = 2.
        {
          date: '2026-05-01',
          durationMs: 60000,
          score: 90,
          tasks: [
            { module: 'mental-math', type: 'multiplication', config: { level: 2 }, score: 90, questions: [q(true, 1500)] },
            { module: 'mental-math', type: 'powers', config: { level: 2 }, score: 90, questions: [{ prompt: '2^11', answered: 2048, correct: true, responseMs: 1500 }] },
            { module: 'mental-math', type: 'doubling-chain', config: { level: 2, steps: 10 }, score: 90, accuracy: 0.9, completion: 1, totalCount: 10 },
            { module: 'cognitive', type: 'schulte-table', config: { level: 2 }, score: 90, accuracy: 0.9, completion: 1, avgResponseMs: 2000, totalCount: 16 },
          ],
        },
        // Inside 30-day window relative to 2026-08-30.
        {
          date: '2026-08-25',
          durationMs: 60000,
          score: 95,
          tasks: [
            { module: 'mental-math', type: 'multiplication', config: { level: 0 }, score: 95, questions: [q(true, 1200)] },
            { module: 'mental-math', type: 'powers', config: { level: 0 }, score: 95, questions: [{ prompt: '2^3', answered: 8, correct: true, responseMs: 1200 }] },
            { module: 'mental-math', type: 'doubling-chain', config: { level: 0, steps: 4 }, score: 95, accuracy: 0.95, completion: 1, totalCount: 4 },
            { module: 'cognitive', type: 'schulte-table', config: { level: 0 }, score: 95, accuracy: 0.95, completion: 1, avgResponseMs: 1800, totalCount: 16 },
          ],
        },
      ],
      training: [],
    };

    const opts = { now: 'not-a-valid-date', timezone: 'UTC' };
    const [mul, powers, math, cog] = await Promise.all([
      getMultiplicationLevelStats(30, history, opts),
      getPowersLevelStats(30, history, opts),
      getMathLadderLevelStats('doubling-chain', 30, history, opts),
      getCognitiveLevelStats('schulte-table', 30, history, opts),
    ]);

    expect(mul.floorLevel).toBe(2);
    expect(mul.stats[0]?.samples).toBe(1);
    expect(mul.stats[2]).toBeUndefined();

    expect(powers.floorLevel).toBe(2);
    expect(powers.stats[0]?.samples).toBe(1);
    expect(powers.stats[2]).toBeUndefined();

    expect(math.floorLevel).toBe(2);
    expect(math.stats[0]?.samples).toBe(1);
    expect(math.stats[2]).toBeUndefined();

    expect(cog.floorLevel).toBe(2);
    expect(cog.stats[0]?.samples).toBe(1);
    expect(cog.stats[2]).toBeUndefined();
  });
});

// Protocol-scoped benchmark trend (issue #4442): getPostProgress's `benchmark`
// series only counts sessions run under the CURRENTLY registered protocol —
// separate from `byDay`'s blended score, which every session above already
// exercises.
describe('benchmarkCompatibility', () => {
  const currentBenchmark = () => ({
    protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
    protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
    scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
    formId: 'a',
  });

  it('returns null for a session with no benchmark field', () => {
    expect(benchmarkCompatibility({ score: 80 })).toBeNull();
  });

  it('returns "compatible" when protocol/version/scorer match the current registration', () => {
    expect(benchmarkCompatibility({ benchmark: currentBenchmark() })).toBe('compatible');
  });

  it('returns "legacy" when the protocol version has moved on', () => {
    expect(benchmarkCompatibility({ benchmark: { ...currentBenchmark(), protocolVersion: 0 } })).toBe('legacy');
  });

  it('returns "legacy" when the scorer version has moved on', () => {
    expect(benchmarkCompatibility({ benchmark: { ...currentBenchmark(), scorerVersion: 'retired-scorer' } })).toBe('legacy');
  });

  it('returns "legacy" for an unrecognized protocolId', () => {
    expect(benchmarkCompatibility({ benchmark: { ...currentBenchmark(), protocolId: 'some-other-battery' } })).toBe('legacy');
  });

  it('isBenchmarkSession returns true for compatible, legacy, and lapsed benchmarks and false otherwise', () => {
    expect(isBenchmarkSession(null)).toBe(false);
    expect(isBenchmarkSession({ score: 80 })).toBe(false);
    expect(isBenchmarkSession({ benchmark: currentBenchmark() })).toBe(true);
    expect(isBenchmarkSession({ benchmark: { ...currentBenchmark(), scorerVersion: 'post-deterministic-v1' } })).toBe(true);
    expect(isBenchmarkSession({ status: 'lapsed', benchmark: currentBenchmark() })).toBe(true);
  });
});

describe('benchmark session isolation in skill evidence and progress', () => {
  const currentBenchmark = (formId = 'a') => ({
    protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
    protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
    scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
    formId,
  });

  const legacyBenchmark = (formId = 'b') => ({
    ...currentBenchmark(formId),
    scorerVersion: 'post-deterministic-v1',
  });

  const foundationBenchmarkSession = (date, benchmark, overrides = {}) => ({
    id: `bench-${date}-${benchmark.formId}`,
    date,
    startedAt: `${date}T10:00:00.000Z`,
    completedAt: `${date}T10:04:00.000Z`,
    durationMs: 240000,
    score: 35,
    benchmark,
    tasks: [
      {
        module: 'mental-math',
        type: 'doubling-chain',
        config: { startValue: 5, steps: 8 },
        score: 30,
        accuracy: 0.3,
        completion: 1,
        avgResponseMs: 3200,
        totalCount: 8,
        questions: Array.from({ length: 8 }, (_, i) => ({ answered: i, correct: i < 2, responseMs: 3200 })),
      },
      {
        module: 'cognitive',
        type: 'task-switching',
        config: { seed: 'post-foundation-a', count: 12, ruleCount: 2, switchRatePct: 50, cueStimulusIntervalMs: 700, incongruentPct: 50, responseDeadlineMs: 2200 },
        score: 40,
        accuracy: 0.4,
        completion: 1,
        avgResponseMs: 1400,
        totalCount: 12,
        questions: Array.from({ length: 12 }, (_, i) => ({ answered: 'a', correct: i < 5, responseMs: 1400 })),
      },
    ],
    ...overrides,
  });

  it('leaves getMathLadderLevelStats(doubling-chain) and getCognitiveLevelStats(task-switching) unchanged after compatible and legacy benchmarks', async () => {
    const day1 = daysAgo(3);
    const day2 = daysAgo(2);
    const day3 = daysAgo(1);
    const baselineSessions = [
      {
        id: 'train-l2-1',
        date: day1,
        startedAt: `${day1}T09:00:00.000Z`,
        completedAt: `${day1}T09:05:00.000Z`,
        durationMs: 60000,
        score: 95,
        tasks: [
          {
            module: 'mental-math',
            type: 'doubling-chain',
            config: { level: 2, steps: 8 },
            score: 95,
            accuracy: 1,
            completion: 1,
            totalCount: 8,
          },
          {
            module: 'cognitive',
            type: 'task-switching',
            config: { level: 1 },
            score: 92,
            accuracy: 0.92,
            completion: 1,
            avgResponseMs: 900,
            totalCount: 12,
          },
        ],
      },
      // Legacy non-benchmark training run without config.level still maps via fallback.
      {
        id: 'legacy-non-bench',
        date: day2,
        startedAt: `${day2}T09:00:00.000Z`,
        completedAt: `${day2}T09:05:00.000Z`,
        durationMs: 60000,
        score: 90,
        tasks: [
          {
            module: 'mental-math',
            type: 'doubling-chain',
            config: { steps: 8 },
            score: 90,
            accuracy: 0.9,
            completion: 1,
            totalCount: 8,
          },
        ],
      },
    ];

    const baselineHistory = { sessions: baselineSessions, training: [] };
    const beforeMath = await getMathLadderLevelStats('doubling-chain', 30, baselineHistory);
    const beforeCog = await getCognitiveLevelStats('task-switching', 30, baselineHistory);

    const withBenchmarksHistory = {
      sessions: [
        ...baselineSessions,
        foundationBenchmarkSession(day3, currentBenchmark('a')),
        foundationBenchmarkSession(day3, legacyBenchmark('b')),
      ],
      training: [],
    };
    const afterMath = await getMathLadderLevelStats('doubling-chain', 30, withBenchmarksHistory);
    const afterCog = await getCognitiveLevelStats('task-switching', 30, withBenchmarksHistory);

    expect(afterMath).toEqual(beforeMath);
    expect(afterMath.stats[2].samples).toBe(2);
    expect(afterCog).toEqual(beforeCog);
    expect(afterCog.stats[1].samples).toBe(1);
  });

  it('excludes compatible and legacy benchmark sessions from skillEvidenceSessions and summarizeSkillEvidence', () => {
    const d = todayStr();
    const trainingSession = {
      id: 'normal-1',
      date: d,
      score: 90,
      tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 90, accuracy: 0.95, completion: 1 }],
    };
    const sessions = [
      trainingSession,
      foundationBenchmarkSession(d, currentBenchmark('a')),
      foundationBenchmarkSession(d, legacyBenchmark('b')),
    ];

    expect(skillEvidenceSessions(sessions, [])).toEqual([trainingSession]);
    const summary = summarizeSkillEvidence(sessions, []);
    expect(summary.evidenceByDrillCount).toEqual({ 'mental-math:doubling-chain': 1 });
    expect(summary.evidenceByDrillAccuracy).toEqual({ 'mental-math:doubling-chain': 0.95 });
    expect(summary.evidenceByDrillCompletion).toEqual({ 'mental-math:doubling-chain': 1 });
  });

  it('excludes benchmark sessions from series.byDomain and series.byDrill while preserving byDay activity, streak, and series.benchmark', async () => {
    const d = todayStr();
    state.sessions = [
      foundationBenchmarkSession(d, currentBenchmark('a')),
    ];

    const p = await getPostProgress({ days: 30 });
    expect(p.series.byDomain).toEqual({});
    expect(p.series.byDrill).toEqual({});
    expect(p.series.byDay).toHaveLength(1);
    expect(p.series.byDay[0]).toMatchObject({ date: d, sessions: 1, minutes: 4 });
    expect(p.totals.sessions).toBe(1);
    expect(p.totals.minutesTrained).toBe(4);
    expect(p.streak).toMatchObject({ completedToday: true, current: 1, longest: 1, lastActiveDate: d });
    expect(p.series.benchmark.byDay).toEqual([{ date: d, score: 35, sessions: 1 }]);
  });
});

describe('getPostProgress — protocol-scoped benchmark series', () => {
  const currentBenchmark = () => ({
    protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
    protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
    scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
    formId: 'a',
  });

  it('names the current protocol and returns an empty byDay/excludedCount with no sessions', async () => {
    const p = await getPostProgress({ days: 90 });
    expect(p.series.benchmark).toMatchObject({
      protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
      protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
      scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
      byDay: [],
      excludedCount: 0,
    });
  });

  it('includes a session run under the current protocol in byDay', async () => {
    const d = todayStr();
    state.sessions = [
      { date: d, durationMs: 60000, score: 85, tasks: [mathTask(85, [q(true)])], benchmark: currentBenchmark() },
    ];
    const p = await getPostProgress({ days: 90 });
    expect(p.series.benchmark.byDay).toEqual([{ date: d, score: 85, sessions: 1 }]);
    expect(p.series.benchmark.excludedCount).toBe(0);
  });

  it('excludes a benchmark session run under a retired protocol version and counts it', async () => {
    const d = todayStr();
    state.sessions = [
      {
        date: d, durationMs: 60000, score: 40, tasks: [mathTask(40, [q(false)])],
        benchmark: { ...currentBenchmark(), protocolVersion: 0 },
      },
    ];
    const p = await getPostProgress({ days: 90 });
    expect(p.series.benchmark.byDay).toEqual([]);
    expect(p.series.benchmark.excludedCount).toBe(1);
  });

  it('excludes an ordinary (non-benchmark) session without counting it as excluded', async () => {
    const d = todayStr();
    state.sessions = [
      { date: d, durationMs: 60000, score: 70, tasks: [mathTask(70, [q(true)])] },
    ];
    const p = await getPostProgress({ days: 90 });
    expect(p.series.benchmark.byDay).toEqual([]);
    // Not a benchmark run at all — nothing to exclude, unlike a stale-version one.
    expect(p.series.benchmark.excludedCount).toBe(0);
  });

  it('averages multiple same-day compatible benchmark sessions, mirroring byDay', async () => {
    const d = todayStr();
    state.sessions = [
      { date: d, durationMs: 60000, score: 80, tasks: [mathTask(80, [q(true)])], benchmark: currentBenchmark() },
      { date: d, durationMs: 60000, score: 60, tasks: [mathTask(60, [q(false)])], benchmark: currentBenchmark() },
    ];
    const p = await getPostProgress({ days: 90 });
    expect(p.series.benchmark.byDay).toEqual([{ date: d, score: 70, sessions: 2 }]);
  });

  it('retains compatible benchmark baselines and legacy exclusions older than the 30-day window and splits by protocol domain', async () => {
    const baselineDay = daysAgo(45);
    const retestDay = daysAgo(1);
    const legacyDay = daysAgo(60);
    const doublingTask = (score) => ({
      module: 'mental-math',
      type: 'doubling-chain',
      score,
      accuracy: score / 100,
      avgResponseMs: 1200,
    });
    const switchingTask = (score) => ({
      module: 'cognitive',
      type: 'task-switching',
      score,
      accuracy: score / 100,
      avgResponseMs: 900,
    });
    const nonProtocolTask = {
      module: 'private-custom-domain',
      type: 'custom-secret',
      score: 99,
    };

    state.sessions = [
      {
        date: legacyDay,
        durationMs: 60000,
        score: 50,
        tasks: [doublingTask(50), switchingTask(50)],
        benchmark: { ...currentBenchmark(), scorerVersion: 'post-deterministic-v1' },
      },
      {
        date: baselineDay,
        durationMs: 60000,
        score: 70,
        tasks: [doublingTask(68), switchingTask(72), nonProtocolTask],
        benchmark: currentBenchmark(),
      },
      {
        date: retestDay,
        durationMs: 60000,
        score: 86,
        tasks: [doublingTask(84), switchingTask(88)],
        benchmark: currentBenchmark(),
      },
    ];

    const p = await getPostProgress({ days: 30 });
    // Windowed series still clips to 30 days.
    expect(p.series.byDay).toHaveLength(1);
    expect(p.series.byDay[0].date).toBe(retestDay);

    // Benchmark series preserves all-time history across the 45-day span.
    expect(p.series.benchmark.byDay).toEqual([
      { date: baselineDay, score: 70, sessions: 1 },
      { date: retestDay, score: 86, sessions: 1 },
    ]);
    expect(p.series.benchmark.excludedCount).toBe(1);
    expect(p.series.benchmark.byDomain['mental-math']).toEqual([
      { date: baselineDay, score: 68, accuracy: 0.68, avgResponseMs: 1200, sessions: 1 },
      { date: retestDay, score: 84, accuracy: 0.84, avgResponseMs: 1200, sessions: 1 },
    ]);
    expect(p.series.benchmark.byDomain.cognitive).toEqual([
      { date: baselineDay, score: 72, accuracy: 0.72, avgResponseMs: 900, sessions: 1 },
      { date: retestDay, score: 88, accuracy: 0.88, avgResponseMs: 900, sessions: 1 },
    ]);
    expect(p.series.benchmark.byDomain['private-custom-domain']).toBeUndefined();
    // Benchmark-only history: zero non-benchmark training exposure over the interval.
    expect(p.series.benchmark.trainingExposure).toEqual({
      fromDate: baselineDay,
      toDate: retestDay,
      byDomain: {},
    });
  });

  it('aggregates multiple same-domain tasks within a single compatible benchmark session as one session', async () => {
    const d = daysAgo(2);
    state.sessions = [
      {
        date: d,
        durationMs: 90000,
        score: 76,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 60, accuracy: 0.6, avgResponseMs: 1400 },
          { module: 'mental-math', type: 'estimation', score: 80, accuracy: 0.8, avgResponseMs: 1000 },
          { module: 'cognitive', type: 'task-switching', score: 88, accuracy: 0.88, avgResponseMs: 900 },
        ],
        benchmark: currentBenchmark(),
      },
    ];

    const p = await getPostProgress({ days: 30 });
    expect(p.series.benchmark.byDay).toEqual([{ date: d, score: 76, sessions: 1 }]);
    expect(p.series.benchmark.byDomain['mental-math']).toEqual([
      { date: d, score: 70, accuracy: 0.7, avgResponseMs: 1200, sessions: 1 },
    ]);
    expect(p.series.benchmark.byDomain.cognitive).toEqual([
      { date: d, score: 88, accuracy: 0.88, avgResponseMs: 900, sessions: 1 },
    ]);
    // Fewer than two comparable benchmark days -> training exposure interval cannot be established.
    expect(p.series.benchmark.trainingExposure).toBeNull();
  });

  it('derives non-benchmark training exposure over the baseline-to-retest interval without conflating benchmarks or clipping to days', async () => {
    const beforeBaseline = daysAgo(50);
    const baselineDay = daysAgo(45);
    const oldPracticeDay = daysAgo(40);
    const oldTrainingDay = daysAgo(35);
    const legacyBenchmarkDay = daysAgo(20);
    const retestDay = daysAgo(2);
    const afterRetest = daysAgo(1);

    state.sessions = [
      // Pre-baseline cognitive training (outside [baselineDay, retestDay] -> excluded).
      {
        date: beforeBaseline,
        durationMs: 60000,
        score: 75,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 75 }],
      },
      // Compatible baseline benchmark (both domains -> must NOT count as training).
      {
        date: baselineDay,
        durationMs: 60000,
        score: 70,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 68 },
          { module: 'cognitive', type: 'task-switching', score: 72 },
        ],
        benchmark: currentBenchmark(),
      },
      // Non-benchmark mental-math practice >30 days ago, inside interval -> counted.
      {
        date: oldPracticeDay,
        durationMs: 60000,
        score: 82,
        tasks: [
          { module: 'mental-math', type: 'multiplication', score: 80 },
          { module: 'mental-math', type: 'powers', score: 84 },
        ],
      },
      // Legacy benchmark inside interval -> must NOT count as training.
      {
        date: legacyBenchmarkDay,
        durationMs: 60000,
        score: 74,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 74 },
          { module: 'cognitive', type: 'task-switching', score: 74 },
        ],
        benchmark: { ...currentBenchmark(), scorerVersion: 'post-deterministic-v1' },
      },
      // Compatible retest benchmark (both domains -> must NOT count as training).
      {
        date: retestDay,
        durationMs: 60000,
        score: 86,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 84 },
          { module: 'cognitive', type: 'task-switching', score: 88 },
        ],
        benchmark: currentBenchmark(),
      },
      // Post-retest cognitive training (outside [baselineDay, retestDay] -> excluded).
      {
        date: afterRetest,
        durationMs: 60000,
        score: 90,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 90 }],
      },
    ];
    state.training = [
      // Training-log entry >30 days ago, inside interval -> counted.
      {
        id: 'morse-1',
        date: oldTrainingDay,
        module: 'morse',
        drillType: 'morse-rx',
        totalMs: 30000,
        score: 85,
      },
    ];

    const p = await getPostProgress({ days: 30 });
    // Even though the 30-day series.byDomain includes cognitive (from the retest and post-retest),
    // actual non-benchmark training exposure between baseline and retest only saw mental-math and morse.
    expect(p.series.byDomain.cognitive).toBeDefined();
    expect(p.series.benchmark.trainingExposure).toEqual({
      fromDate: baselineDay,
      toDate: retestDay,
      byDomain: { 'mental-math': 1, morse: 1 },
    });
  });

  it('enforces exact benchmark timestamp bounds on same-day sessions and training entries', async () => {
    const baselineDay = '2026-08-01';
    const retestDay = '2026-08-20';
    const asOf = new Date('2026-08-25T12:00:00.000Z');

    state.sessions = [
      // Same-day pre-baseline and exact-boundary cognitive sessions -> excluded.
      {
        date: baselineDay,
        startedAt: `${baselineDay}T08:50:00.000Z`,
        completedAt: `${baselineDay}T09:00:00.000Z`,
        durationMs: 60000,
        score: 75,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 75 }],
      },
      {
        date: baselineDay,
        startedAt: `${baselineDay}T09:50:00.000Z`,
        completedAt: `${baselineDay}T10:00:00.000Z`,
        durationMs: 60000,
        score: 76,
        tasks: [{ module: 'cognitive', type: 'stroop', score: 76 }],
      },
      // Compatible baseline benchmark at 10:00Z.
      {
        date: baselineDay,
        startedAt: `${baselineDay}T09:55:00.000Z`,
        completedAt: `${baselineDay}T10:00:00.000Z`,
        durationMs: 60000,
        score: 70,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 68 },
          { module: 'cognitive', type: 'task-switching', score: 72 },
        ],
        benchmark: currentBenchmark(),
      },
      // Same-day post-baseline mental-math session -> included.
      {
        date: baselineDay,
        startedAt: `${baselineDay}T10:55:00.000Z`,
        completedAt: `${baselineDay}T11:00:00.000Z`,
        durationMs: 60000,
        score: 80,
        tasks: [{ module: 'mental-math', type: 'multiplication', score: 80 }],
      },
      // Same-day pre-retest mental-math session -> included.
      {
        date: retestDay,
        startedAt: `${retestDay}T11:55:00.000Z`,
        completedAt: `${retestDay}T12:00:00.000Z`,
        durationMs: 60000,
        score: 84,
        tasks: [{ module: 'mental-math', type: 'powers', score: 84 }],
      },
      // Compatible retest benchmark at 14:00Z.
      {
        date: retestDay,
        startedAt: `${retestDay}T13:55:00.000Z`,
        completedAt: `${retestDay}T14:00:00.000Z`,
        durationMs: 60000,
        score: 86,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 84 },
          { module: 'cognitive', type: 'task-switching', score: 88 },
        ],
        benchmark: currentBenchmark(),
      },
      // Same-day exact-boundary and post-retest cognitive sessions -> excluded.
      {
        date: retestDay,
        startedAt: `${retestDay}T13:55:00.000Z`,
        completedAt: `${retestDay}T14:00:00.000Z`,
        durationMs: 60000,
        score: 85,
        tasks: [{ module: 'cognitive', type: 'flanker', score: 85 }],
      },
      {
        date: retestDay,
        startedAt: `${retestDay}T14:55:00.000Z`,
        completedAt: `${retestDay}T15:00:00.000Z`,
        durationMs: 60000,
        score: 90,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 90 }],
      },
    ];
    state.training = [
      // Pre-baseline training -> excluded.
      {
        id: 'pre-baseline-memory',
        date: baselineDay,
        timestamp: `${baselineDay}T08:30:00.000Z`,
        module: 'memory',
        drillType: 'memory-spaced',
        totalMs: 30000,
        score: 80,
      },
      // Post-baseline training -> included.
      {
        id: 'post-baseline-morse',
        date: baselineDay,
        timestamp: `${baselineDay}T11:30:00.000Z`,
        module: 'morse',
        drillType: 'morse-rx',
        totalMs: 30000,
        score: 82,
      },
      // Pre-retest training -> included.
      {
        id: 'pre-retest-morse',
        date: retestDay,
        timestamp: `${retestDay}T13:00:00.000Z`,
        module: 'morse',
        drillType: 'morse-rx',
        totalMs: 30000,
        score: 86,
      },
      // Post-retest training -> excluded.
      {
        id: 'post-retest-memory',
        date: retestDay,
        timestamp: `${retestDay}T16:00:00.000Z`,
        module: 'memory',
        drillType: 'memory-spaced',
        totalMs: 30000,
        score: 88,
      },
    ];

    const p = await getPostProgress({ days: 30, now: asOf });
    expect(p.series.benchmark.trainingExposure).toEqual({
      fromDate: baselineDay,
      toDate: retestDay,
      byDomain: { 'mental-math': 2, morse: 2 },
    });
  });

  it('uses earliest baseline and latest retest timestamps across multiple same-day compatible benchmarks', async () => {
    const baselineDay = '2026-08-01';
    const retestDay = '2026-08-20';
    const asOf = new Date('2026-08-25T12:00:00.000Z');

    state.sessions = [
      // Unscored compatible benchmark earlier on baselineDay must not shift fromTs.
      {
        date: baselineDay,
        completedAt: `${baselineDay}T07:00:00.000Z`,
        durationMs: 60000,
        score: null,
        tasks: [{ module: 'mental-math', type: 'doubling-chain', score: null }],
        benchmark: currentBenchmark(),
      },
      // Pre-earliest-scored drill -> excluded.
      {
        date: baselineDay,
        completedAt: `${baselineDay}T08:00:00.000Z`,
        durationMs: 60000,
        score: 70,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 70 }],
      },
      // Earliest scored baseline benchmark at 09:00Z.
      {
        date: baselineDay,
        completedAt: `${baselineDay}T09:00:00.000Z`,
        durationMs: 60000,
        score: 70,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 70 },
          { module: 'cognitive', type: 'task-switching', score: 70 },
        ],
        benchmark: currentBenchmark(),
      },
      // Drill between the two baseline benchmarks -> included.
      {
        date: baselineDay,
        completedAt: `${baselineDay}T11:00:00.000Z`,
        durationMs: 60000,
        score: 80,
        tasks: [{ module: 'mental-math', type: 'multiplication', score: 80 }],
      },
      // Second scored baseline benchmark at 13:00Z.
      {
        date: baselineDay,
        completedAt: `${baselineDay}T13:00:00.000Z`,
        durationMs: 60000,
        score: 72,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 72 },
          { module: 'cognitive', type: 'task-switching', score: 72 },
        ],
        benchmark: currentBenchmark(),
      },
      // First scored retest benchmark at 10:00Z.
      {
        date: retestDay,
        completedAt: `${retestDay}T10:00:00.000Z`,
        durationMs: 60000,
        score: 84,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 84 },
          { module: 'cognitive', type: 'task-switching', score: 84 },
        ],
        benchmark: currentBenchmark(),
      },
      // Drill between the two retest benchmarks -> included.
      {
        date: retestDay,
        completedAt: `${retestDay}T12:00:00.000Z`,
        durationMs: 60000,
        score: 85,
        tasks: [{ module: 'mental-math', type: 'powers', score: 85 }],
      },
      // Latest scored retest benchmark at 16:00Z.
      {
        date: retestDay,
        completedAt: `${retestDay}T16:00:00.000Z`,
        durationMs: 60000,
        score: 86,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 86 },
          { module: 'cognitive', type: 'task-switching', score: 86 },
        ],
        benchmark: currentBenchmark(),
      },
      // Post-latest-scored drill -> excluded.
      {
        date: retestDay,
        completedAt: `${retestDay}T18:00:00.000Z`,
        durationMs: 60000,
        score: 90,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 90 }],
      },
      // Unscored compatible benchmark later on retestDay must not shift toTs.
      {
        date: retestDay,
        completedAt: `${retestDay}T20:00:00.000Z`,
        durationMs: 60000,
        score: null,
        tasks: [{ module: 'mental-math', type: 'doubling-chain', score: null }],
        benchmark: currentBenchmark(),
      },
    ];

    const p = await getPostProgress({ days: 30, now: asOf });
    expect(p.series.benchmark.trainingExposure).toEqual({
      fromDate: baselineDay,
      toDate: retestDay,
      byDomain: { 'mental-math': 2 },
    });
  });

  it('falls back to inclusive calendar-day bounds when benchmark or exposure timestamps are missing or invalid', async () => {
    const baselineDay = '2026-08-01';
    const retestDay = '2026-08-20';
    const asOf = new Date('2026-08-25T12:00:00.000Z');

    // Case 1: Legacy date-only benchmarks (no timestamps) still include same-day timestamped records.
    state.sessions = [
      {
        date: baselineDay,
        completedAt: `${baselineDay}T08:00:00.000Z`,
        durationMs: 60000,
        score: 75,
        tasks: [{ module: 'mental-math', type: 'multiplication', score: 75 }],
      },
      {
        date: baselineDay,
        durationMs: 60000,
        score: 70,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 70 },
          { module: 'cognitive', type: 'task-switching', score: 70 },
        ],
        benchmark: currentBenchmark(),
      },
      {
        date: retestDay,
        durationMs: 60000,
        score: 84,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 84 },
          { module: 'cognitive', type: 'task-switching', score: 84 },
        ],
        benchmark: currentBenchmark(),
      },
      {
        date: retestDay,
        completedAt: `${retestDay}T22:00:00.000Z`,
        durationMs: 60000,
        score: 88,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 88 }],
      },
    ];
    state.training = [
      {
        id: 'legacy-bench-morse',
        date: retestDay,
        timestamp: `${retestDay}T23:00:00.000Z`,
        module: 'morse',
        drillType: 'morse-rx',
        totalMs: 30000,
        score: 85,
      },
    ];

    const legacyBenchmarks = await getPostProgress({ days: 30, now: asOf });
    expect(legacyBenchmarks.series.benchmark.trainingExposure).toEqual({
      fromDate: baselineDay,
      toDate: retestDay,
      byDomain: { 'mental-math': 1, cognitive: 1, morse: 1 },
    });

    // Case 2: Timestamped benchmarks still include legacy date-only or invalid-timestamp exposure records.
    state.sessions = [
      {
        date: baselineDay,
        completedAt: `${baselineDay}T10:00:00.000Z`,
        durationMs: 60000,
        score: 70,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 70 },
          { module: 'cognitive', type: 'task-switching', score: 70 },
        ],
        benchmark: currentBenchmark(),
      },
      {
        date: baselineDay,
        durationMs: 60000,
        score: 78,
        tasks: [{ module: 'mental-math', type: 'multiplication', score: 78 }],
      },
      {
        date: retestDay,
        completedAt: `${retestDay}T14:00:00.000Z`,
        durationMs: 60000,
        score: 84,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 84 },
          { module: 'cognitive', type: 'task-switching', score: 84 },
        ],
        benchmark: currentBenchmark(),
      },
      {
        date: retestDay,
        completedAt: 'not-a-valid-timestamp',
        durationMs: 60000,
        score: 82,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 82 }],
      },
    ];
    state.training = [
      {
        id: 'date-only-training',
        date: baselineDay,
        module: 'morse',
        drillType: 'morse-rx',
        totalMs: 30000,
        score: 80,
      },
      {
        id: 'invalid-ts-training',
        date: retestDay,
        timestamp: 'invalid-date',
        module: 'memory',
        drillType: 'memory-spaced',
        totalMs: 30000,
        score: 85,
      },
    ];

    const legacyRecords = await getPostProgress({ days: 30, now: asOf });
    expect(legacyRecords.series.benchmark.trainingExposure).toEqual({
      fromDate: baselineDay,
      toDate: retestDay,
      byDomain: { 'mental-math': 1, cognitive: 1, morse: 1, memory: 1 },
    });
  });

  it('preserves per-side inclusive date fallback when a boundary day mixes date-only and timestamped scored benchmarks', async () => {
    const baselineDay = '2026-08-01';
    const retestDay = '2026-08-20';
    const asOf = new Date('2026-08-25T12:00:00.000Z');

    // Case 1: Mixed baseline day (date-only + 10:00Z known) falls back to inclusive
    // date on the baseline side (09:00Z drill included), while the fully-timestamped
    // retest day (14:00Z known) still excludes a 15:00Z post-retest drill.
    state.sessions = [
      {
        date: baselineDay,
        startedAt: `${baselineDay}T09:00:00.000Z`,
        completedAt: `${baselineDay}T09:05:00.000Z`,
        durationMs: 60000,
        score: 76,
        tasks: [{ module: 'mental-math', type: 'multiplication', score: 76 }],
      },
      // Unknown-time compatible scored benchmark on baselineDay.
      {
        date: baselineDay,
        durationMs: 60000,
        score: 70,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 70 },
          { module: 'cognitive', type: 'task-switching', score: 70 },
        ],
        benchmark: currentBenchmark(),
      },
      // Known-time compatible scored benchmark at 10:00Z on baselineDay.
      {
        date: baselineDay,
        startedAt: `${baselineDay}T10:00:00.000Z`,
        completedAt: `${baselineDay}T10:05:00.000Z`,
        durationMs: 60000,
        score: 72,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 72 },
          { module: 'cognitive', type: 'task-switching', score: 72 },
        ],
        benchmark: currentBenchmark(),
      },
      // Known-time compatible scored benchmark at 14:00Z on retestDay.
      {
        date: retestDay,
        startedAt: `${retestDay}T14:00:00.000Z`,
        completedAt: `${retestDay}T14:05:00.000Z`,
        durationMs: 60000,
        score: 84,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 84 },
          { module: 'cognitive', type: 'task-switching', score: 84 },
        ],
        benchmark: currentBenchmark(),
      },
      // Unscored timestamp-less compatible benchmark on retestDay must NOT trigger fallback.
      {
        date: retestDay,
        durationMs: 60000,
        score: null,
        tasks: [{ module: 'mental-math', type: 'doubling-chain', score: null }],
        benchmark: currentBenchmark(),
      },
      // 15:00Z post-retest drill on retestDay -> still excluded.
      {
        date: retestDay,
        startedAt: `${retestDay}T15:00:00.000Z`,
        completedAt: `${retestDay}T15:05:00.000Z`,
        durationMs: 60000,
        score: 88,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 88 }],
      },
    ];
    state.training = [];

    const mixedBaseline = await getPostProgress({ days: 30, now: asOf });
    expect(mixedBaseline.series.benchmark.trainingExposure).toEqual({
      fromDate: baselineDay,
      toDate: retestDay,
      byDomain: { 'mental-math': 1 },
    });

    // Case 2: Mixed retest day (date-only + 14:00Z known) falls back to inclusive
    // date on the retest side (15:00Z drill included), while the fully-timestamped
    // baseline day (10:00Z known) still excludes a 09:00Z pre-baseline drill.
    state.sessions = [
      {
        date: baselineDay,
        startedAt: `${baselineDay}T09:00:00.000Z`,
        completedAt: `${baselineDay}T09:05:00.000Z`,
        durationMs: 60000,
        score: 76,
        tasks: [{ module: 'mental-math', type: 'multiplication', score: 76 }],
      },
      // Unscored timestamp-less compatible benchmark on baselineDay must NOT trigger fallback.
      {
        date: baselineDay,
        durationMs: 60000,
        score: null,
        tasks: [{ module: 'mental-math', type: 'doubling-chain', score: null }],
        benchmark: currentBenchmark(),
      },
      {
        date: baselineDay,
        startedAt: `${baselineDay}T10:00:00.000Z`,
        completedAt: `${baselineDay}T10:05:00.000Z`,
        durationMs: 60000,
        score: 70,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 70 },
          { module: 'cognitive', type: 'task-switching', score: 70 },
        ],
        benchmark: currentBenchmark(),
      },
      {
        date: retestDay,
        startedAt: `${retestDay}T14:00:00.000Z`,
        completedAt: `${retestDay}T14:05:00.000Z`,
        durationMs: 60000,
        score: 84,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 84 },
          { module: 'cognitive', type: 'task-switching', score: 84 },
        ],
        benchmark: currentBenchmark(),
      },
      // Unknown-time compatible scored benchmark on retestDay.
      {
        date: retestDay,
        durationMs: 60000,
        score: 86,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 86 },
          { module: 'cognitive', type: 'task-switching', score: 86 },
        ],
        benchmark: currentBenchmark(),
      },
      {
        date: retestDay,
        startedAt: `${retestDay}T15:00:00.000Z`,
        completedAt: `${retestDay}T15:05:00.000Z`,
        durationMs: 60000,
        score: 88,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 88 }],
      },
    ];
    state.training = [
      {
        id: 'mixed-retest-morse',
        date: retestDay,
        timestamp: `${retestDay}T16:00:00.000Z`,
        module: 'morse',
        drillType: 'morse-rx',
        totalMs: 30000,
        score: 85,
      },
    ];

    const mixedRetest = await getPostProgress({ days: 30, now: asOf });
    expect(mixedRetest.series.benchmark.trainingExposure).toEqual({
      fromDate: baselineDay,
      toDate: retestDay,
      byDomain: { cognitive: 1, morse: 1 },
    });
  });

  it('anchors exposure bounds to startedAt before completedAt across resubmits and cross-midnight sessions', async () => {
    const baselineDay = '2026-08-01';
    const retestDay = '2026-08-20';
    const asOf = new Date('2026-08-25T12:00:00.000Z');

    // Case 1: Same-day resubmits shift completedAt later, but startedAt keeps bounds stable.
    state.sessions = [
      // Pre-baseline drill at 08:00Z -> excluded.
      {
        date: baselineDay,
        startedAt: `${baselineDay}T08:00:00.000Z`,
        completedAt: `${baselineDay}T15:00:00.000Z`, // resubmitted after baseline
        durationMs: 60000,
        score: 70,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 70 }],
      },
      // Baseline started at 10:00Z, resubmitted at 14:00Z -> fromTs stays 10:00Z.
      {
        date: baselineDay,
        startedAt: `${baselineDay}T10:00:00.000Z`,
        completedAt: `${baselineDay}T14:00:00.000Z`,
        durationMs: 60000,
        score: 72,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 72 },
          { module: 'cognitive', type: 'task-switching', score: 72 },
        ],
        benchmark: currentBenchmark(),
      },
      // Post-baseline drill at 12:00Z -> included (must not be excluded by 14:00Z resubmit).
      {
        date: baselineDay,
        startedAt: `${baselineDay}T12:00:00.000Z`,
        completedAt: `${baselineDay}T12:05:00.000Z`,
        durationMs: 60000,
        score: 78,
        tasks: [{ module: 'mental-math', type: 'multiplication', score: 78 }],
      },
      // Pre-retest drill at 12:00Z -> included.
      {
        date: retestDay,
        startedAt: `${retestDay}T12:00:00.000Z`,
        completedAt: `${retestDay}T12:05:00.000Z`,
        durationMs: 60000,
        score: 82,
        tasks: [{ module: 'mental-math', type: 'powers', score: 82 }],
      },
      // Retest started at 14:00Z, resubmitted at 18:00Z -> toTs stays 14:00Z.
      {
        date: retestDay,
        startedAt: `${retestDay}T14:00:00.000Z`,
        completedAt: `${retestDay}T18:00:00.000Z`,
        durationMs: 60000,
        score: 86,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 86 },
          { module: 'cognitive', type: 'task-switching', score: 86 },
        ],
        benchmark: currentBenchmark(),
      },
      // Post-retest drill at 16:00Z -> excluded (must not be included by 18:00Z resubmit).
      {
        date: retestDay,
        startedAt: `${retestDay}T16:00:00.000Z`,
        completedAt: `${retestDay}T16:05:00.000Z`,
        durationMs: 60000,
        score: 90,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 90 }],
      },
    ];
    state.training = [
      {
        id: 'post-retest-resubmit-morse',
        date: retestDay,
        timestamp: `${retestDay}T16:30:00.000Z`,
        module: 'morse',
        drillType: 'morse-rx',
        totalMs: 30000,
        score: 88,
      },
    ];

    const resubmitted = await getPostProgress({ days: 30, now: asOf });
    expect(resubmitted.series.benchmark.trainingExposure).toEqual({
      fromDate: baselineDay,
      toDate: retestDay,
      byDomain: { 'mental-math': 2 },
    });

    // Case 2: Cross-midnight sessions/resubmits anchor to startedAt on its day,
    // and invalid startedAt falls back cleanly to completedAt.
    state.sessions = [
      // Pre-baseline drill at 23:40Z -> excluded.
      {
        date: baselineDay,
        startedAt: `${baselineDay}T23:40:00.000Z`,
        completedAt: `${baselineDay}T23:45:00.000Z`,
        durationMs: 60000,
        score: 70,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 70 }],
      },
      // Baseline started at 23:50Z, completed/resubmitted after midnight on 2026-08-02T00:05Z.
      {
        date: baselineDay,
        startedAt: `${baselineDay}T23:50:00.000Z`,
        completedAt: '2026-08-02T00:05:00.000Z',
        durationMs: 60000,
        score: 72,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 72 },
          { module: 'cognitive', type: 'task-switching', score: 72 },
        ],
        benchmark: currentBenchmark(),
      },
      // Post-baseline drill at 23:55Z on baselineDay -> included (> 23:50Z).
      {
        date: baselineDay,
        startedAt: 'not-a-valid-timestamp',
        completedAt: `${baselineDay}T23:55:00.000Z`,
        durationMs: 60000,
        score: 79,
        tasks: [{ module: 'mental-math', type: 'multiplication', score: 79 }],
      },
      // Pre-retest drill at 23:40Z on retestDay -> included (< 23:50Z).
      {
        date: retestDay,
        startedAt: `${retestDay}T23:40:00.000Z`,
        completedAt: `${retestDay}T23:45:00.000Z`,
        durationMs: 60000,
        score: 83,
        tasks: [{ module: 'mental-math', type: 'powers', score: 83 }],
      },
      // Retest started at 23:50Z, resubmitted after midnight on 2026-08-21T00:15Z.
      {
        date: retestDay,
        startedAt: `${retestDay}T23:50:00.000Z`,
        completedAt: '2026-08-21T00:15:00.000Z',
        durationMs: 60000,
        score: 88,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 88 },
          { module: 'cognitive', type: 'task-switching', score: 88 },
        ],
        benchmark: currentBenchmark(),
      },
      // Post-retest drill at 23:55Z on retestDay -> excluded (>= 23:50Z).
      {
        date: retestDay,
        startedAt: `${retestDay}T23:55:00.000Z`,
        completedAt: `${retestDay}T23:58:00.000Z`,
        durationMs: 60000,
        score: 91,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 91 }],
      },
    ];
    state.training = [];

    const crossMidnight = await getPostProgress({ days: 30, now: asOf });
    expect(crossMidnight.series.benchmark.trainingExposure).toEqual({
      fromDate: baselineDay,
      toDate: retestDay,
      byDomain: { 'mental-math': 2 },
    });
  });
});

describe('practice of a memorized text', () => {
  // As `submitPractice` has always stored it: a count, a total and a mode.
  const practice = (mode, extra) => ({
    id: `practice-${mode}`, runId: `memory-practice:${mode}`, memoryItemId: 'example-text', mode, chunkId: null, totalMs: 30000,
    date: todayStr(), timestamp: `${todayStr()}T00:00:01.000Z`, inputMode: 'unknown', scorerProvenance: 'memory-practice', ...extra,
  });

  it('counts its right answers in the training statistics, the drill evidence and the progress page', async () => {
    state.training = [practice('fill-blank', { correct: 8, total: 10 }), practice('spaced', { correct: 1, total: 4 }), practice('learn')];
    const [training, stats, progress] = await Promise.all([getTrainingStats(30), getPostStats(30), getPostProgress({ days: 30 })]);
    expect(training.byDrill['memory:memory-fill-blank']).toMatchObject({ practiceCount: 1, accuracy: 80 });
    expect(training.byDrill['memory:memory-spaced']).toMatchObject({ practiceCount: 1, accuracy: 25 });
    expect(training.totalEntries).toBe(3);
    expect(stats.evidenceByDrillAccuracy['memory:memory-fill-blank']).toBe(0.8);
    expect(progress.series.byDrill['memory-fill-blank'][0].accuracy).toBe(0.8);
    expect(progress.series.byDomain.memory).toHaveLength(1);
  });
});

describe('unified streak agrees across every POST surface', () => {
  it('getPostStats, getTrainingStats, and getPostProgress report the SAME streak', async () => {
    // Interleave scored sessions and practice on distinct days: neither source
    // alone is a full streak, but together they form a consecutive run ending
    // today — every surface must see the same unified number.
    state.sessions = [
      { date: daysAgo(2), durationMs: 60000, score: 80, tasks: [mathTask(80, [q(true)])] },
      { date: todayStr(), durationMs: 60000, score: 90, tasks: [mathTask(90, [q(true)])] },
    ];
    state.training = [
      { date: daysAgo(1), module: 'morse', drillType: 'morse-copy', questionCount: 5, correctCount: 5, totalMs: 1000 },
    ];

    const [stats, training, progress, unified] = await Promise.all([
      getPostStats(30),
      getTrainingStats(30),
      getPostProgress({ days: 30 }),
      getAllTrainingEntries().then((entries) => getUnifiedActivityStreak(entries)),
    ]);

    // 3 consecutive active days (session, practice, session) → streak 3.
    expect(unified.current).toBe(3);
    expect(stats.currentStreak).toBe(3);
    expect(training.currentStreak).toBe(3);
    expect(progress.streak.current).toBe(3);
    // Longest agrees too.
    expect(stats.longestStreak).toBe(training.longestStreak);
    expect(stats.longestStreak).toBe(progress.streak.longest);
  });

  it('a practice-only day extends the launcher (getPostStats) streak and marks completedToday without inventing todayScore', async () => {
    // No scored sessions at all — the launcher/dashboard streak (getPostStats)
    // must count Morse practice and mark today done while leaving todayScore null.
    state.training = [
      { date: daysAgo(1), module: 'morse', drillType: 'morse-copy', questionCount: 5, correctCount: 5, totalMs: 1000 },
      { date: todayStr(), module: 'morse', drillType: 'morse-copy', questionCount: 5, correctCount: 5, totalMs: 1000 },
    ];
    const stats = await getPostStats(30);
    expect(stats.currentStreak).toBe(2);
    expect(stats.completedToday).toBe(true);
    expect(stats.todayScore).toBeNull();
  });
});

describe('postProgressQuerySchema clamping', () => {
  it('defaults days to 90 when missing or NaN', () => {
    expect(postProgressQuerySchema.parse({}).days).toBe(90);
    expect(postProgressQuerySchema.parse({ days: 'abc' }).days).toBe(90);
    expect(postProgressQuerySchema.parse({ days: '' }).days).toBe(90);
  });

  it('clamps days above 365', () => {
    expect(postProgressQuerySchema.parse({ days: '1000' }).days).toBe(365);
  });

  it('treats <=0 as all-time (0)', () => {
    expect(postProgressQuerySchema.parse({ days: '0' }).days).toBe(0);
    expect(postProgressQuerySchema.parse({ days: '-5' }).days).toBe(0);
  });

  it('passes through a valid in-range value and defaults bucket to day', () => {
    const parsed = postProgressQuerySchema.parse({ days: '30' });
    expect(parsed.days).toBe(30);
    expect(parsed.bucket).toBe('day');
  });
});

describe('request-scoped history index and single-pass pre-sort', () => {
  function buildMultiLadderHistory() {
    const sessions = [
      {
        id: 's-1',
        date: '2026-08-01',
        startedAt: '2026-08-01T10:00:00.000Z',
        completedAt: '2026-08-01T10:05:00.000Z',
        durationMs: 60000,
        score: 85,
        benchmark: {
          protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
          protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
          scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
        },
        tasks: [
          {
            module: 'mental-math',
            type: 'multiplication',
            score: 90,
            config: { level: 0 },
            questions: [q(true, 1000), q(true, 1200)],
          },
          {
            module: 'cognitive',
            type: 'n-back',
            score: 80,
            accuracy: 0.9,
            completion: 1,
            avgResponseMs: 800,
            totalCount: 10,
            config: { level: 0 },
            questions: [],
          },
        ],
      },
      {
        id: 's-2',
        date: '2026-08-10',
        startedAt: '2026-08-10T14:00:00.000Z',
        completedAt: '2026-08-10T14:06:00.000Z',
        durationMs: 60000,
        score: 92,
        tasks: [
          {
            module: 'mental-math',
            type: 'powers',
            score: 95,
            config: { level: 0 },
            questions: [{ prompt: '2^3', answered: 8, correct: true, responseMs: 1100 }],
          },
          {
            module: 'mental-math',
            type: 'doubling-chain',
            score: 88,
            accuracy: 0.88,
            completion: 1,
            totalCount: 5,
            config: { level: 0 },
            questions: [],
          },
          {
            module: 'mental-math',
            type: 'applied-numeracy',
            score: 90,
            accuracy: 0.9,
            completion: 1,
            config: { difficulty: 1 },
            questions: [],
          },
        ],
      },
      {
        id: 's-3',
        date: '2026-08-20',
        startedAt: '2026-08-20T10:00:00.000Z',
        completedAt: '2026-08-20T10:05:00.000Z',
        durationMs: 60000,
        score: 94,
        benchmark: {
          protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
          protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
          scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
        },
        tasks: [
          {
            module: 'cognitive',
            type: 'digit-span',
            score: 94,
            accuracy: 0.94,
            completion: 1,
            totalCount: 6,
            config: { level: 0 },
            questions: [],
          },
        ],
      },
    ];
    const training = [
      {
        id: 't-1',
        runId: 'run-1',
        date: '2026-08-05',
        timestamp: '2026-08-05T12:00:00.000Z',
        module: 'mental-math',
        drillType: 'multiplication',
        difficulty: { level: 0 },
        questionCount: 2,
        correctCount: 2,
        accuracy: 1,
        completion: 1,
        totalMs: 4000,
        questions: [q(true, 1000), q(true, 1000)],
      },
      {
        id: 't-2',
        runId: 'run-2',
        date: '2026-08-15',
        timestamp: '2026-08-15T12:00:00.000Z',
        module: 'cognitive',
        drillType: 'stroop',
        difficulty: { level: 0 },
        questionCount: 8,
        correctCount: 7,
        accuracy: 0.875,
        completion: 1,
        totalMs: 12000,
        questions: [],
      },
    ];
    return { sessions, training };
  }

  it('runs skillEvidenceSessions, recordDayKey, and chronological timestamp parsing once per request in getMasteredSkills', async () => {
    const history = buildMultiLadderHistory();
    const totalRecords = history.sessions.length + history.training.length;
    const evidenceRecords = history.sessions.filter(s => !s.benchmark).length + history.training.length;
    const dateParseSpy = vi.spyOn(Date, 'parse');
    spyHolders.skillEvidenceSessions.mockClear();
    spyHolders.recordDayKey.mockClear();

    try {
      await getMasteredSkills(history);

      expect(spyHolders.skillEvidenceSessions).toHaveBeenCalledTimes(1);
      expect(spyHolders.recordDayKey).toHaveBeenCalledTimes(totalRecords);
      expect(dateParseSpy).toHaveBeenCalledTimes(evidenceRecords);
    } finally {
      dateParseSpy.mockRestore();
    }
  });

  it('runs skillEvidenceSessions, recordDayKey, and chronological timestamp parsing once per request in getPostProgress', async () => {
    const history = buildMultiLadderHistory();
    const totalRecords = history.sessions.length + history.training.length;
    const evidenceRecords = history.sessions.filter(s => !s.benchmark).length + history.training.length;
    const dateParseSpy = vi.spyOn(Date, 'parse');
    spyHolders.skillEvidenceSessions.mockClear();
    spyHolders.recordDayKey.mockClear();

    const recordTimestamps = new Set([
      ...history.sessions.map(s => s.completedAt || s.startedAt),
      ...history.training.map(t => t.timestamp),
    ]);
    const countHistoryParses = () => dateParseSpy.mock.calls.filter(([arg]) => recordTimestamps.has(arg)).length;

    try {
      const progress = await getPostProgress({
        days: 90,
        history,
        now: new Date('2026-08-25T12:00:00.000Z'),
      });

      expect(progress.totals.sessions).toBe(3);
      expect(progress.totals.practiceEntries).toBe(2);
      expect(progress.series.benchmark.byDay).toHaveLength(2);
      expect(progress.series.benchmark.trainingExposure).toEqual({
        fromDate: '2026-08-01',
        toDate: '2026-08-20',
        byDomain: { 'mental-math': 2, cognitive: 1 },
      });
      expect(spyHolders.skillEvidenceSessions).toHaveBeenCalledTimes(1);
      expect(spyHolders.recordDayKey).toHaveBeenCalledTimes(totalRecords);
      expect(countHistoryParses()).toBe(evidenceRecords);

      // Reusing the same ephemeral history object in getMasteredSkills reuses the
      // WeakMap-memoized index with zero additional sorts or day-key passes.
      await getMasteredSkills(history);
      expect(spyHolders.skillEvidenceSessions).toHaveBeenCalledTimes(1);
      expect(spyHolders.recordDayKey).toHaveBeenCalledTimes(totalRecords);
      expect(countHistoryParses()).toBe(evidenceRecords);
    } finally {
      dateParseSpy.mockRestore();
    }
  });

  it('re-keys immediately when timezone changes without leaking cross-request cache state', async () => {
    // 2026-07-17T22:30:00Z is 2026-07-17 in UTC and 2026-07-18 in Asia/Tokyo.
    const sharedHistory = {
      sessions: [{
        id: 'tz-session',
        date: '2026-07-17',
        startedAt: '2026-07-17T22:30:00.000Z',
        completedAt: '2026-07-17T22:35:00.000Z',
        durationMs: 60000,
        score: 90,
        tasks: [{
          module: 'mental-math',
          type: 'multiplication',
          score: 90,
          config: { level: 0 },
          questions: [q(true, 1000)],
        }],
      }],
      training: [],
    };
    const now = new Date('2026-07-18T00:30:00.000Z');

    settingsState.timezone = 'UTC';
    const utcProgress = await getPostProgress({ days: 1, history: sharedHistory, now });
    expect(utcProgress.totals.sessions).toBe(0);
    expect(utcProgress.series.byDay).toEqual([]);

    // Same history object under a new timezone must build a separate timezone entry.
    settingsState.timezone = 'Asia/Tokyo';
    const tokyoProgress = await getPostProgress({ days: 1, history: sharedHistory, now });
    expect(tokyoProgress.totals.sessions).toBe(1);
    expect(tokyoProgress.series.byDay).toEqual([
      expect.objectContaining({ date: '2026-07-18', sessions: 1, score: 90 }),
    ]);

    // And a fresh request reading from store (no shared history) reflects timezone changes too.
    state.sessions = sharedHistory.sessions;
    settingsState.timezone = 'UTC';
    const freshUtc = await getPostProgress({ days: 1, now });
    expect(freshUtc.totals.sessions).toBe(0);
  });

  it('preserves chronological tie-breaking (day, timestamp, original index) across sessions and training', async () => {
    // Three same-day runs: two with out-of-order timestamps, one without a timestamp.
    const history = {
      sessions: [
        {
          id: 'late',
          date: '2026-08-10',
          startedAt: '2026-08-10T18:00:00.000Z',
          completedAt: '2026-08-10T18:00:00.000Z',
          tasks: [{ module: 'mental-math', type: 'multiplication', config: { level: 0 }, questions: [q(true), q(false)] }],
        },
        {
          id: 'early',
          date: '2026-08-10',
          startedAt: '2026-08-10T08:00:00.000Z',
          completedAt: '2026-08-10T08:00:00.000Z',
          tasks: [{ module: 'mental-math', type: 'multiplication', config: { level: 0 }, questions: [q(true), q(true)] }],
        },
      ],
      training: [
        {
          id: 'mid',
          date: '2026-08-10',
          timestamp: '2026-08-10T12:00:00.000Z',
          module: 'mental-math',
          drillType: 'multiplication',
          difficulty: { level: 0 },
          questionCount: 4,
          correctCount: 3,
          questions: [q(true), q(true), q(true), q(false)],
        },
      ],
    };

    const { stats, floorLevel } = await getMultiplicationLevelStats(30, history, {
      now: new Date('2026-08-15T12:00:00.000Z'),
      timezone: 'UTC',
    });
    expect(floorLevel).toBe(0);
    expect(stats[0].runs).toEqual([
      { order: 0, samples: 2, accuracy: 1 },
      { order: 1, samples: 4, accuracy: 0.75 },
      { order: 2, samples: 2, accuracy: 0.5 },
    ]);
  });
});

describe('getPostProgress memory filtering and atDate due calculation', () => {
  it('excludes disabled memory items from memoryItems, dueCount, delayedRecall, and delayedRecall90 while preserving stored count', async () => {
    const atDate = new Date('2026-08-30T12:00:00.000Z');
    state.memoryItems = [
      {
        id: 'elements-song',
        title: 'Elements Song',
        builtin: true,
        mastery: {
          overallPct: 90,
          recallChecks: [
            { at: '2026-08-25T12:00:00.000Z', correct: 9, total: 10 },
            { at: '2026-07-01T12:00:00.000Z', correct: 8, total: 10 },
          ],
        },
        schedule: { nextReview: '2026-08-29T00:00:00.000Z' },
      },
      {
        id: 'disabled-poem',
        title: 'Disabled Poem',
        mastery: {
          overallPct: 10,
          recallChecks: [
            { at: '2026-08-28T12:00:00.000Z', correct: 0, total: 10 },
            { at: '2026-07-10T12:00:00.000Z', correct: 0, total: 10 },
          ],
        },
        schedule: { nextReview: '2026-08-01T00:00:00.000Z' },
      },
    ];
    const postConfig = {
      memory: {
        enabled: true,
        items: {
          'disabled-poem': { enabled: false },
        },
      },
    };

    const p = await getPostProgress({ days: 30, now: atDate, postConfig });
    expect(p.mastery.memoryStoredCount).toBe(2);
    expect(p.mastery.memoryItems).toEqual([
      { id: 'elements-song', title: 'The Elements (Tom Lehrer)', overallPct: 90, dueCount: 1 },
    ]);
    expect(p.mastery.delayedRecall).toEqual({ reviews: 1, recallPct: 90 });
    expect(p.mastery.delayedRecall90).toEqual({ reviews: 2, recallPct: 85 });

    // When every stored item is disabled, memoryItems is empty while memoryStoredCount records stored items.
    const allDisabled = await getPostProgress({
      days: 30,
      now: atDate,
      postConfig: {
        memory: {
          enabled: true,
          items: {
            'elements-song': { enabled: false },
            'disabled-poem': { enabled: false },
          },
        },
      },
    });
    expect(allDisabled.mastery.memoryStoredCount).toBe(2);
    expect(allDisabled.mastery.memoryItems).toEqual([]);
    expect(allDisabled.mastery.delayedRecall).toEqual({ reviews: 0, recallPct: null });
    expect(allDisabled.mastery.delayedRecall90).toEqual({ reviews: 0, recallPct: null });
  });

  it('computes due state from atDate rather than wall-clock time and reads the memory store only once', async () => {
    vi.useFakeTimers();
    // Wall clock is far in the future, when the item would appear due.
    vi.setSystemTime(new Date('2026-12-27T12:00:00.000Z'));
    const atDate = new Date('2026-08-30T12:00:00.000Z');
    state.memoryItems = [
      {
        id: 'elements-song',
        title: 'Elements Song',
        builtin: true,
        mastery: { overallPct: 50 },
        schedule: { nextReview: '2026-09-05T00:00:00.000Z' },
      },
      {
        id: 'overdue-poem',
        title: 'Overdue Poem',
        mastery: { overallPct: 30 },
        schedule: { nextReview: '2026-08-29T00:00:00.000Z' },
      },
    ];
    readJSONFile.mockClear();

    const p = await getPostProgress({ days: 30, now: atDate });
    const memoryStoreReads = readJSONFile.mock.calls.filter(
      ([filePath]) => typeof filePath === 'string' && filePath.includes('memory-items'),
    );
    expect(memoryStoreReads).toHaveLength(1);
    expect(p.mastery.memoryItems).toEqual([
      { id: 'elements-song', title: 'The Elements (Tom Lehrer)', overallPct: 50, dueCount: 0 },
      { id: 'overdue-poem', title: 'Overdue Poem', overallPct: 30, dueCount: 1 },
    ]);
  });

  it('degrades memory and review mastery fields to null when postConfig is unreadable', async () => {
    state.memoryItems = [
      { id: 'elements-song', title: 'Elements Song', builtin: true, mastery: { overallPct: 50 }, schedule: { nextReview: '2026-08-01T00:00:00.000Z' } },
    ];
    state.reviewSchedule = {
      skills: {
        'mul:L1': {
          skillId: 'mul:L1',
          kind: 'multiplication',
          label: 'Level 1',
          drillType: 'multiplication',
          masteredAt: '2026-08-01T12:00:00.000Z',
          lastPracticedAt: '2026-08-25T12:00:00.000Z',
          lastReviewedAt: '2026-08-25T12:00:00.000Z',
          reviewStage: 1,
          nextReviewAt: '2026-09-24T12:00:00.000Z',
          status: 'fresh',
          reviewsPassed: 1,
          reviewsTaken: 1,
          verificationPasses: 1,
          reviewHistory: [
            { date: '2026-08-25T12:00:00.000Z', passed: true, stage: 0, intervalDays: 7 },
          ],
        },
        'cog:flanker': {
          skillId: 'cog:flanker',
          kind: 'cognitive',
          label: 'Flanker',
          drillType: 'flanker',
          masteredAt: '2026-08-01T12:00:00.000Z',
          lastPracticedAt: '2026-08-25T12:00:00.000Z',
          lastReviewedAt: null,
          reviewStage: 0,
          nextReviewAt: '2026-08-20T12:00:00.000Z',
          status: 'due',
          reviewsPassed: 0,
          reviewsTaken: 0,
          verificationPasses: 0,
          reviewHistory: [],
        },
      },
    };
    state.postConfigError = new Error('corrupt post-config.json');

    const fromReadError = await getPostProgress({ days: 30, now: new Date('2026-08-30T12:00:00.000Z') });
    expect(fromReadError.mastery.memoryItems).toBeNull();
    expect(fromReadError.mastery.delayedRecall).toBeNull();
    expect(fromReadError.mastery.delayedRecall90).toBeNull();
    expect(fromReadError.mastery.reviews).toBeNull();

    const fromSentinel = await getPostProgress({
      days: 30,
      now: new Date('2026-08-30T12:00:00.000Z'),
      postConfig: { status: 'unavailable', reason: 'post-config-read-failed' },
    });
    expect(fromSentinel.mastery.memoryItems).toBeNull();
    expect(fromSentinel.mastery.delayedRecall).toBeNull();
    expect(fromSentinel.mastery.delayedRecall90).toBeNull();
    expect(fromSentinel.mastery.reviews).toBeNull();

    const fromNullConfig = await getPostProgress({
      days: 30,
      now: new Date('2026-08-30T12:00:00.000Z'),
      postConfig: null,
    });
    expect(fromNullConfig.mastery.memoryItems).toBeNull();
    expect(fromNullConfig.mastery.delayedRecall).toBeNull();
    expect(fromNullConfig.mastery.delayedRecall90).toBeNull();
    expect(fromNullConfig.mastery.reviews).toBeNull();
  });
});

describe('causal date bounds on backdated POST progress and ladder stats', () => {
  const currentBenchmark = () => ({
    protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
    protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
    scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
    formId: 'a',
  });

  it('excludes future sessions, training, benchmarks, and exposure even when days is 0', async () => {
    const atDate = new Date('2026-08-20T12:00:00.000Z');
    state.sessions = [
      {
        date: '2026-08-01',
        durationMs: 60000,
        score: 70,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 68, accuracy: 0.68, avgResponseMs: 1200 },
          { module: 'cognitive', type: 'task-switching', score: 72, accuracy: 0.72, avgResponseMs: 900 },
        ],
        benchmark: currentBenchmark(),
      },
      {
        date: '2026-08-10',
        durationMs: 60000,
        score: 80,
        tasks: [mathTask(80, [q(true)])],
      },
      {
        date: '2026-08-18',
        durationMs: 60000,
        score: 84,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 82, accuracy: 0.82, avgResponseMs: 1100 },
          { module: 'cognitive', type: 'task-switching', score: 86, accuracy: 0.86, avgResponseMs: 850 },
        ],
        benchmark: currentBenchmark(),
      },
      // Future sessions strictly after 2026-08-20 must never leak into any series or totals.
      {
        date: '2026-08-25',
        durationMs: 120000,
        score: 95,
        tasks: [{ module: 'cognitive', type: 'n-back', score: 95 }],
      },
      {
        date: '2026-08-26',
        durationMs: 60000,
        score: 96,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 96, accuracy: 0.96, avgResponseMs: 800 },
          { module: 'cognitive', type: 'task-switching', score: 96, accuracy: 0.96, avgResponseMs: 700 },
        ],
        benchmark: currentBenchmark(),
      },
      {
        date: '2026-08-27',
        durationMs: 60000,
        score: 50,
        tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 50 }],
        benchmark: { ...currentBenchmark(), protocolVersion: 0 },
      },
    ];
    state.training = [
      {
        id: 'past-training',
        date: '2026-08-12',
        module: 'morse',
        drillType: 'morse-rx',
        totalMs: 60000,
        score: 85,
      },
      {
        id: 'future-training',
        date: '2026-08-25',
        module: 'memory',
        drillType: 'memory-spaced',
        totalMs: 180000,
        score: 99,
      },
    ];

    const unbounded = await getPostProgress({ days: 0, now: atDate });
    expect(unbounded.days).toBe(0);
    expect(unbounded.series.byDay.map((row) => row.date)).toEqual([
      '2026-08-01',
      '2026-08-10',
      '2026-08-12',
      '2026-08-18',
    ]);
    expect(unbounded.totals).toEqual({ minutesTrained: 4, sessions: 3, practiceEntries: 1 });
    expect(unbounded.series.benchmark.byDay).toEqual([
      { date: '2026-08-01', score: 70, sessions: 1 },
      { date: '2026-08-18', score: 84, sessions: 1 },
    ]);
    expect(unbounded.series.benchmark.byDomain['mental-math'].map((row) => row.date)).toEqual([
      '2026-08-01',
      '2026-08-18',
    ]);
    expect(unbounded.series.benchmark.excludedCount).toBe(0);
    expect(unbounded.series.benchmark.trainingExposure).toEqual({
      fromDate: '2026-08-01',
      toDate: '2026-08-18',
      byDomain: { 'mental-math': 1, morse: 1 },
    });
    expect(unbounded.streak).toEqual({
      current: 0,
      longest: 1,
      lastActiveDate: '2026-08-18',
      completedToday: false,
    });
  });

  it('never raises floorLevel or adds byLevel stats from future tasks across all four ladder calculators, including windowDays: 0', async () => {
    const atDate = new Date('2026-08-20T12:00:00.000Z');
    const history = {
      sessions: [
        {
          date: '2026-08-15',
          tasks: [
            {
              module: 'mental-math',
              type: 'multiplication',
              config: { level: 1 },
              questions: [q(true, 1000)],
            },
            {
              module: 'mental-math',
              type: 'powers',
              config: { level: 1 },
              questions: [{ prompt: '11^2', answered: 121, correct: true, responseMs: 1000 }],
            },
            {
              module: 'mental-math',
              type: 'doubling-chain',
              config: { level: 1, steps: 6, startMax: 50 },
              accuracy: 0.9,
              completion: 1,
              totalCount: 6,
            },
            {
              module: 'cognitive',
              type: 'n-back',
              config: { level: 1 },
              accuracy: 0.9,
              completion: 1,
              totalCount: 10,
              avgResponseMs: 800,
            },
          ],
        },
        {
          date: '2026-08-25',
          tasks: [
            {
              module: 'mental-math',
              type: 'multiplication',
              config: { level: 4 },
              questions: [q(true, 900), q(true, 900)],
            },
            {
              module: 'mental-math',
              type: 'powers',
              config: { level: 4 },
              questions: [{ prompt: '2^10', answered: 1024, correct: true, responseMs: 900 }],
            },
            {
              module: 'mental-math',
              type: 'doubling-chain',
              config: { level: 3, steps: 8, startMax: 100 },
              accuracy: 1,
              completion: 1,
              totalCount: 8,
            },
            {
              module: 'cognitive',
              type: 'n-back',
              config: { level: 4 },
              accuracy: 1,
              completion: 1,
              totalCount: 12,
              avgResponseMs: 700,
            },
          ],
        },
      ],
      training: [],
    };

    for (const windowDays of [30, 0]) {
      const mul = await getMultiplicationLevelStats(windowDays, history, { now: atDate, timezone: 'UTC' });
      expect(mul.floorLevel).toBe(1);
      expect(Object.keys(mul.stats)).toEqual(['1']);

      const powers = await getPowersLevelStats(windowDays, history, { now: atDate, timezone: 'UTC' });
      expect(powers.floorLevel).toBe(1);
      expect(powers.stats[4]).toBeUndefined();

      const mathLadder = await getMathLadderLevelStats('doubling-chain', windowDays, history, { now: atDate, timezone: 'UTC' });
      expect(mathLadder.floorLevel).toBe(1);
      expect(Object.keys(mathLadder.stats)).toEqual(['1']);

      const cognitive = await getCognitiveLevelStats('n-back', windowDays, history, { now: atDate, timezone: 'UTC' });
      expect(cognitive.floorLevel).toBe(1);
      expect(Object.keys(cognitive.stats)).toEqual(['1']);
    }
  });

  it('forwards atDate to Morse, skill retention, and Learn loaders with zero future-state leakage', async () => {
    state.morse = {
      kochLevel: 2,
      kochLevelHistoryComplete: true,
      kochLevelHistory: [
        { timestamp: '2026-08-01T12:00:00.000Z', kochLevel: 6, action: 'set' },
        { timestamp: '2026-08-25T12:00:00.000Z', kochLevel: 2, action: 'reset' },
      ],
      settings: null,
      rounds: [
        { id: 'r1', timestamp: '2026-08-05T12:00:00.000Z', kochLevel: 3, items: [] },
      ],
    };
    state.reviewSchedule = {
      skills: {
        'mul:L1': {
          skillId: 'mul:L1',
          kind: 'multiplication',
          label: 'Level 1',
          drillType: 'multiplication',
          masteredAt: '2026-08-01T12:00:00.000Z',
          lastPracticedAt: '2026-08-25T12:00:00.000Z',
          lastReviewedAt: '2026-08-25T12:00:00.000Z',
          reviewStage: 1,
          nextReviewAt: '2026-09-24T12:00:00.000Z',
          status: 'fresh',
          reviewsPassed: 1,
          reviewsTaken: 1,
          verificationPasses: 1,
          reviewHistory: [
            { date: '2026-08-25T12:00:00.000Z', passed: true, stage: 0, intervalDays: 7 },
          ],
        },
        'mul:L2': {
          skillId: 'mul:L2',
          kind: 'multiplication',
          label: 'Level 2',
          drillType: 'multiplication',
          masteredAt: '2026-08-25T12:00:00.000Z',
          lastPracticedAt: '2026-08-25T12:00:00.000Z',
          lastReviewedAt: null,
          reviewStage: 0,
          nextReviewAt: '2026-09-01T12:00:00.000Z',
          status: 'fresh',
          reviewsPassed: 0,
          reviewsTaken: 0,
          verificationPasses: 0,
          reviewHistory: [],
        },
      },
    };
    state.learnDecks = {
      decks: [
        {
          id: 'deck-past',
          title: 'Past Deck',
          createdAt: '2026-08-01T12:00:00.000Z',
          cards: [
            {
              id: 'card-past',
              prompt: 'Q1',
              answer: 'A1',
              addedAt: '2026-08-01T12:00:00.000Z',
              firstPracticedAt: '2026-08-25T12:00:00.000Z',
              weekCheck: null,
              review: {
                reviewStage: 0,
                status: 'fresh',
                nextReviewAt: '2026-08-26T12:00:00.000Z',
                verificationPasses: 1,
                reviewHistory: [],
              },
            },
            {
              id: 'card-future',
              prompt: 'Q2',
              answer: 'A2',
              addedAt: '2026-08-25T12:00:00.000Z',
              firstPracticedAt: null,
              weekCheck: null,
              review: {
                reviewStage: -1,
                status: 'fresh',
                nextReviewAt: '2026-08-25T12:00:00.000Z',
                verificationPasses: 0,
                reviewHistory: [],
              },
            },
          ],
        },
        {
          id: 'deck-future',
          title: 'Future Deck',
          createdAt: '2026-08-25T12:00:00.000Z',
          cards: [],
        },
      ],
    };

    // Backdated before any mastery, deck, or Morse round: zero leaked items or future levels.
    const beforeAll = await getPostProgress({ days: 30, now: new Date('2026-07-31T12:00:00.000Z') });
    expect(beforeAll.mastery.morse).toEqual({ level: 2, maxLevel: 41, levelSet: false });
    expect(beforeAll.mastery.reviews.trackedCount).toBe(0);
    expect(beforeAll.mastery.newMaterial).toMatchObject({ deckCount: 0, totalCards: 0, dueCount: 0 });

    // Backdated on 2026-08-10: Morse unlocked level is 6 (not practiced 3 or post-cutoff reset 2),
    // mul:L1 is due at stage 0 (mul:L2 excluded), deck-past has 1 new card (card-future and deck-future excluded).
    const midWindow = await getPostProgress({ days: 30, now: new Date('2026-08-10T12:00:00.000Z') });
    expect(midWindow.mastery.morse).toEqual({ level: 6, maxLevel: 41, levelSet: true });
    expect(midWindow.mastery.reviews).toMatchObject({
      trackedCount: 1,
      dueCount: 1,
      states: { fresh: 0, due: 1, 'needs-refresh': 0, permanent: 0 },
    });
    expect(midWindow.mastery.newMaterial).toMatchObject({
      deckCount: 1,
      totalCards: 1,
      dueCount: 0,
      states: { new: 1, due: 0, scheduled: 0, learned: 0 },
    });
    expect(midWindow.mastery.newMaterial.intervals.map(b => b.cards)).toEqual([0, 0, 0, 0, 0]);

    // Legacy Morse store without kochLevelHistory: explicit `now` reports unavailable,
    // while `useLiveMorseLevel: true` returns live level while still using `now` as the clock.
    state.morse = {
      kochLevel: 2,
      settings: null,
      rounds: [
        { id: 'r1', timestamp: '2026-08-05T10:00:00.000Z', kochLevel: 3, items: [] },
      ],
    };
    const legacyHistorical = await getPostProgress({ days: 30, now: new Date('2026-08-10T12:00:00.000Z') });
    expect(legacyHistorical.mastery.morse).toEqual({
      status: 'unavailable',
      reason: 'untracked-koch-level-history',
      level: null,
      maxLevel: 41,
      levelSet: null,
      lastPracticedLevel: 3,
    });
    const legacyLiveWithSharedClock = await getPostProgress({
      days: 30,
      now: new Date('2026-08-10T12:00:00.000Z'),
      useLiveMorseLevel: true,
    });
    expect(legacyLiveWithSharedClock.mastery.morse).toEqual({
      level: 2,
      maxLevel: 41,
      levelSet: true,
    });
    // Shared clock `now` is still enforced for non-Morse stores when `useLiveMorseLevel: true`.
    expect(legacyLiveWithSharedClock.mastery.reviews).toMatchObject({
      trackedCount: 1,
      dueCount: 1,
    });
  });

  it('getCognitiveLevelStats counts aborted N-Back runs below 75% completion as incompleteSamples and excludes them from mastery samples', async () => {
    const atDate = new Date('2026-04-12T12:00:00Z');
    const sequence = [
      'A', 'B', 'A', 'C', 'A', 'D', 'E', 'F', 'G', 'H', 'I',
      'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T',
    ];
    const drillData = { type: 'n-back', config: { n: 2, level: 2, stimulusMs: 2500 }, sequence };

    const abortedScored = scoreCognitiveDrill('n-back', drillData, [
      { index: 2, answered: 'match', responseMs: 400 },
      { index: 3, answered: null, responseMs: 0 },
      { index: 4, answered: 'match', responseMs: 400 },
    ]);
    expect(abortedScored.completion).toBeCloseTo(0.15, 6);

    const fullQuestions = sequence.slice(2).map((letter, idx) => {
      const i = idx + 2;
      const isTarget = letter === sequence[i - 2];
      return { index: i, answered: isTarget ? 'match' : null, responseMs: isTarget ? 450 : 0 };
    });
    const fullScored = scoreCognitiveDrill('n-back', drillData, fullQuestions);
    expect(fullScored.completion).toBe(1);

    const history = {
      sessions: [
        {
          id: 'aborted-nback',
          date: '2026-04-12',
          completedAt: '2026-04-12T09:00:00Z',
          tasks: [{ module: 'cognitive', type: 'n-back', config: drillData.config, ...abortedScored }],
        },
        {
          id: 'full-nback',
          date: '2026-04-12',
          completedAt: '2026-04-12T10:00:00Z',
          tasks: [{ module: 'cognitive', type: 'n-back', config: drillData.config, ...fullScored }],
        },
      ],
      training: [],
    };

    const { stats } = await getCognitiveLevelStats('n-back', 30, history, { now: atDate, timezone: 'UTC' });
    expect(stats[2]).toMatchObject({
      attempts: 2,
      samples: 1,
      incompleteSamples: 1,
      accuracy: 1,
    });
    expect(stats[2].completion).toBeCloseTo((0.15 + 1) / 2, 6);
  });
});

describe('trainingEntryTask — answered-only accuracy derivation vs legacy summary fallback', () => {
  it('derives answered-only accuracy, completion, and avgResponseMs when questions[] is non-empty and accuracy is omitted', async () => {
    const d = todayStr();
    const questions = [
      ...Array.from({ length: 7 }, () => ({ prompt: '8 x 9', answered: 72, correct: true, responseMs: 1500 })),
      { prompt: '8 x 7', answered: 54, correct: false, responseMs: 2300 },
      { prompt: '8 x 6', answered: null, correct: false, responseMs: 0 },
      { prompt: '8 x 5', answered: null, correct: false, responseMs: 0 },
    ];
    const entry = {
      id: 'train-partial-1',
      runId: 'run-partial-1',
      date: d,
      timestamp: `${d}T12:00:00.000Z`,
      module: 'mental-math',
      drillType: 'multiplication',
      difficulty: { level: 3 },
      questionCount: 10,
      correctCount: 7,
      totalMs: 12800,
      questions,
    };

    const normalized = trainingEntryTask(entry);
    expect(normalized.accuracy).toBe(0.875);
    expect(normalized.completion).toBe(0.8);
    expect(normalized.avgResponseMs).toBe(1600);
    expect(normalized.totalCount).toBe(10);

    const evidence = summarizeSkillEvidence([], [entry]);
    expect(evidence.evidenceByDrillAccuracy['mental-math:multiplication']).toBe(0.875);
    expect(evidence.evidenceByDrillCompletion['mental-math:multiplication']).toBe(0.8);

    state.training = [entry];
    const progress = await getPostProgress({ days: 30 });
    expect(progress.series.byDrill.multiplication[0].accuracy).toBe(0.875);
  });

  it('returns null accuracy and 0 completion when questions[] has zero answered items', () => {
    const normalized = trainingEntryTask({
      id: 'train-unanswered',
      module: 'mental-math',
      drillType: 'multiplication',
      questionCount: 2,
      correctCount: 0,
      totalMs: 5000,
      questions: [
        { prompt: '8 x 6', answered: null, correct: false, responseMs: 0 },
        { prompt: '8 x 5', answered: null, correct: false, responseMs: 0 },
      ],
    });
    expect(normalized.accuracy).toBeNull();
    expect(normalized.completion).toBe(0);
    expect(normalized.avgResponseMs).toBeNull();
  });

  it('falls back to correctCount / questionCount for legacy summary-only entries without questions[]', () => {
    const morseEntry = {
      id: 'legacy-morse-1',
      module: 'morse',
      drillType: 'morse-copy',
      questionCount: 5,
      correctCount: 4,
      totalMs: 60000,
    };
    const normalized = trainingEntryTask(morseEntry);
    expect(normalized.accuracy).toBe(0.8);
    expect(normalized.completion).toBe(1);
    expect(normalized.avgResponseMs).toBe(12000);

    const emptyQuestionsEntry = { ...morseEntry, id: 'legacy-morse-2', questions: [] };
    expect(trainingEntryTask(emptyQuestionsEntry).accuracy).toBe(0.8);

    const evidence = summarizeSkillEvidence([], [morseEntry]);
    expect(evidence.evidenceByDrillAccuracy['morse:morse-copy']).toBe(0.8);
    expect(evidence.evidenceByDrillCompletion['morse:morse-copy']).toBe(1);
  });

  it('preserves compact summary accuracy for response-only wordplay and rhetoric entries without explicit accuracy', async () => {
    const d = todayStr();
    const wordplayEntry = {
      id: 'wordplay-response-only',
      runId: 'run-wordplay-1',
      date: d,
      timestamp: `${d}T12:00:00.000Z`,
      module: 'llm-drills',
      drillType: 'compound-chain',
      questionCount: 5,
      correctCount: 4,
      totalMs: 60000,
      questions: [
        { prompt: 'sun -> ?', response: 'sunflower', responseMs: 12000, score: 85, correct: true },
        { prompt: 'moon -> ?', response: 'moonlight', responseMs: 11000, score: 90, correct: true },
        { prompt: 'star -> ?', response: 'starfish', responseMs: 13000, score: 80, correct: true },
        { prompt: 'rain -> ?', response: 'rainbow', responseMs: 10000, score: 95, correct: true },
        { prompt: 'fire -> ?', response: 'fire', responseMs: 14000, score: 40, correct: false },
      ],
    };
    const rhetoricEntry = {
      id: 'rhetoric-response-only',
      runId: 'run-rhetoric-1',
      date: d,
      timestamp: `${d}T13:00:00.000Z`,
      module: 'rhetoric',
      drillType: 'rhetoric-meter',
      questionCount: 4,
      correctCount: 3,
      totalMs: 48000,
      questions: [
        { id: 'r1', prompt: 'Iambic line', response: 'Shall I compare...', responseMs: 12000, selfRating: 5, correct: true },
        { id: 'r2', prompt: 'Trochaic line', response: 'Tell me not...', responseMs: 11000, selfRating: 4, correct: true },
        { id: 'r3', prompt: 'Anapestic line', response: 'Twas the night...', responseMs: 13000, selfRating: 4, correct: true },
        { id: 'r4', prompt: 'Dactylic line', response: 'Half a league...', responseMs: 12000, selfRating: 2, correct: false },
      ],
    };

    const wpTask = trainingEntryTask(wordplayEntry);
    expect(wpTask.accuracy).toBe(0.8);
    expect(wpTask.completion).toBe(1);
    expect(wpTask.avgResponseMs).toBe(12000);
    expect(wpTask.totalCount).toBe(5);

    const rhTask = trainingEntryTask(rhetoricEntry);
    expect(rhTask.accuracy).toBe(0.75);
    expect(rhTask.completion).toBe(1);
    expect(rhTask.avgResponseMs).toBe(12000);
    expect(rhTask.totalCount).toBe(4);

    const evidence = summarizeSkillEvidence([], [wordplayEntry, rhetoricEntry]);
    expect(evidence.evidenceByDrillAccuracy['llm-drills:compound-chain']).toBe(0.8);
    expect(evidence.evidenceByDrillCompletion['llm-drills:compound-chain']).toBe(1);
    expect(evidence.evidenceByDrillAccuracy['rhetoric:rhetoric-meter']).toBe(0.75);
    expect(evidence.evidenceByDrillCompletion['rhetoric:rhetoric-meter']).toBe(1);

    state.training = [wordplayEntry];
    const progress = await getPostProgress({ days: 30 });
    expect(progress.series.byDrill['compound-chain'][0].accuracy).toBe(0.8);
  });

  it('reconciles declared questionCount when it exceeds retained questions[] so completion is not inflated to 100%', () => {
    const partialRetainedEntry = {
      id: 'train-retained-mismatch',
      module: 'mental-math',
      drillType: 'multiplication',
      questionCount: 10,
      correctCount: 5,
      totalMs: 9000,
      questions: Array.from({ length: 5 }, () => ({
        prompt: '8 x 9',
        answered: 72,
        correct: true,
        responseMs: 1800,
      })),
    };

    const normalized = trainingEntryTask(partialRetainedEntry);
    expect(normalized.accuracy).toBe(1);
    expect(normalized.completion).toBe(0.5);
    expect(normalized.totalCount).toBe(10);
    expect(normalized.avgResponseMs).toBe(1800);

    const evidence = summarizeSkillEvidence([], [partialRetainedEntry]);
    expect(evidence.evidenceByDrillAccuracy['mental-math:multiplication']).toBe(1);
    expect(evidence.evidenceByDrillCompletion['mental-math:multiplication']).toBe(0.5);
  });

  it('normalizes legacy post-client mental-math training scores to verified accuracy in progress series', async () => {
    const daySlowPerfect = daysAgo(2);
    const dayFastWrong = daysAgo(1);
    const dayServerScored = todayStr();

    state.training = [
      {
        id: 'legacy-slow-100',
        date: daySlowPerfect,
        module: 'mental-math',
        drillType: 'applied-numeracy',
        questionCount: 5,
        correctCount: 5,
        totalMs: 600000,
        score: 80,
        scorerProvenance: 'post-client',
        questions: Array.from({ length: 5 }, (_, index) => ({
          prompt: `Q${index + 1}`,
          answered: '10',
          correct: true,
          responseMs: 120000,
        })),
      },
      {
        id: 'legacy-fast-0',
        date: dayFastWrong,
        module: 'mental-math',
        drillType: 'applied-numeracy',
        questionCount: 5,
        correctCount: 0,
        totalMs: 500,
        score: 20,
        scorerProvenance: 'client-deterministic',
        questions: Array.from({ length: 5 }, (_, index) => ({
          prompt: `Q${index + 1}`,
          answered: '999',
          correct: false,
          responseMs: 100,
        })),
      },
      {
        id: 'server-rescored-80',
        date: dayServerScored,
        module: 'mental-math',
        drillType: 'applied-numeracy',
        questionCount: 5,
        correctCount: 4,
        totalMs: 300000,
        score: 80,
        scorerProvenance: 'server-deterministic',
      },
    ];

    const progress = await getPostProgress({ days: 30 });
    expect(progress.series.byDomain['mental-math']).toEqual([
      expect.objectContaining({ date: daySlowPerfect, score: 100, accuracy: 1 }),
      expect.objectContaining({ date: dayFastWrong, score: 0, accuracy: 0 }),
      expect.objectContaining({ date: dayServerScored, score: 80, accuracy: 0.8 }),
    ]);
    expect(progress.series.byDrill['applied-numeracy']).toEqual([
      expect.objectContaining({ date: daySlowPerfect, score: 100, accuracy: 1 }),
      expect.objectContaining({ date: dayFastWrong, score: 0, accuracy: 0 }),
      expect.objectContaining({ date: dayServerScored, score: 80, accuracy: 0.8 }),
    ]);
  });

  it('surfaces unclamped above-cap avgResponseMs in progress charts for saved Train math runs while keeping timed sessions clamped', async () => {
    const trainDay = daysAgo(1);
    const timedDay = todayStr();
    const numeracyDrill = generateAppliedNumeracyDrill({ seed: 4445, difficulty: 1, family: 'percentage', count: 1 });

    const savedRun = await submitTrainingRun({
      id: '99999999-9999-4999-8999-999999999991',
      startedAt: `${trainDay}T12:00:00.000Z`,
      completedAt: `${trainDay}T12:10:00.000Z`,
      attempts: [
        {
          id: 'train-mult-above-cap',
          module: 'mental-math',
          drillType: 'multiplication',
          difficulty: { count: 1, maxDigits: 2, timeLimitSec: 120 },
          questionCount: 1,
          correctCount: 1,
          latencyMs: 300000,
          questions: [{ prompt: '12 x 4', answered: 48, responseMs: 300000 }],
        },
        {
          id: 'train-numeracy-above-cap',
          module: 'mental-math',
          drillType: 'applied-numeracy',
          difficulty: { ...numeracyDrill.config, timeLimitSec: 120 },
          questionCount: 1,
          correctCount: 1,
          latencyMs: 300000,
          questions: [{ answered: String(numeracyDrill.questions[0].expected), responseMs: 300000 }],
        },
      ],
    });

    const timedScored = scoreDrill('multiplication', [{ prompt: '12 x 4', answered: 48, responseMs: 300000 }], 120000);
    state.training = savedRun.attempts;
    state.sessions = [
      {
        id: 'timed-above-cap-session',
        date: timedDay,
        startedAt: `${timedDay}T12:00:00.000Z`,
        completedAt: `${timedDay}T12:05:00.000Z`,
        durationMs: 300000,
        score: timedScored.score,
        tasks: [
          {
            module: 'mental-math',
            type: 'multiplication',
            ...timedScored,
          },
        ],
      },
    ];

    const progress = await getPostProgress({ days: 30 });
    expect(progress.series.byDrill.multiplication).toEqual([
      expect.objectContaining({ date: trainDay, score: 100, accuracy: 1, avgResponseMs: 300000 }),
      expect.objectContaining({ date: timedDay, score: 80, accuracy: 1, avgResponseMs: 120000 }),
    ]);
    expect(progress.series.byDrill['applied-numeracy']).toEqual([
      expect.objectContaining({ date: trainDay, score: 100, accuracy: 1, avgResponseMs: 300000 }),
    ]);
    expect(progress.series.byDomain['mental-math']).toEqual([
      expect.objectContaining({ date: trainDay, score: 100, accuracy: 1, avgResponseMs: 300000 }),
      expect.objectContaining({ date: timedDay, score: 80, accuracy: 1, avgResponseMs: 120000 }),
    ]);
  });
});

describe('causal memory cutoff and historical degradation in getPostProgress', () => {
  const atDate = new Date('2026-08-30T12:00:00.000Z');

  it('excludes custom memory items created after atDate from stored counts, enabled items, and delayed recall', async () => {
    state.memoryItems = [
      {
        id: 'elements-song',
        title: 'The Elements (Tom Lehrer)',
        builtin: true,
        mastery: {
          overallPct: 40,
          recallChecks: [{ at: '2026-08-25T12:00:00.000Z', correct: 4, total: 5 }],
        },
        schedule: { nextReview: '2026-08-29T00:00:00.000Z', lastReviewed: '2026-08-25T12:00:00.000Z' },
        updatedAt: '2026-08-25T12:00:00.000Z',
      },
      {
        id: 'future-poem',
        title: 'Future Poem',
        builtin: false,
        createdAt: '2026-09-02T00:00:00.000Z',
        updatedAt: '2026-09-02T00:00:00.000Z',
        mastery: {
          overallPct: 100,
          recallChecks: [{ at: '2026-08-28T12:00:00.000Z', correct: 1, total: 1 }],
        },
        schedule: { nextReview: '2026-09-10T00:00:00.000Z', lastReviewed: '2026-09-02T00:00:00.000Z' },
      },
    ];

    const p = await getPostProgress({ days: 30, now: atDate });
    expect(p.mastery.memoryStoredCount).toBe(1);
    expect(p.mastery.memoryItems).toEqual([
      { id: 'elements-song', title: 'The Elements (Tom Lehrer)', overallPct: 40, dueCount: 1 },
    ]);
    expect(p.mastery.memoryStatus).toBeUndefined();
    expect(p.mastery.delayedRecall).toEqual({ reviews: 1, recallPct: 80 });
  });

  it('degrades memoryStatus to unavailable when all enabled causal items were mutated after atDate and partial when a subset were mutated', async () => {
    const mutatedBuiltIn = {
      id: 'elements-song',
      title: 'The Elements (Tom Lehrer)',
      builtin: true,
      updatedAt: '2026-09-03T12:00:00.000Z',
      mastery: {
        overallPct: 95,
        recallChecks: [
          { at: '2026-08-20T12:00:00.000Z', correct: 3, total: 4 },
          { at: '2026-09-03T12:00:00.000Z', correct: 4, total: 4 },
        ],
      },
      schedule: { nextReview: '2026-09-10T00:00:00.000Z', lastReviewed: '2026-09-03T12:00:00.000Z' },
    };
    state.memoryItems = [mutatedBuiltIn];

    const allMutated = await getPostProgress({ days: 30, now: atDate });
    expect(allMutated.mastery.memoryStoredCount).toBe(1);
    expect(allMutated.mastery.memoryItems).toEqual([]);
    expect(allMutated.mastery.memoryStatus).toEqual({
      status: 'unavailable',
      reason: 'post-cutoff-mutation',
      unreconstructableCount: 1,
    });
    expect(allMutated.mastery.delayedRecall).toEqual({ reviews: 1, recallPct: 75 });

    // Adding an unmutated causal custom item makes the backdated snapshot partial.
    const cleanPoem = {
      id: 'clean-poem',
      title: 'Clean Poem',
      builtin: false,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-22T00:00:00.000Z',
      mastery: { overallPct: 60 },
      schedule: { nextReview: '2026-08-29T00:00:00.000Z', lastReviewed: '2026-08-22T00:00:00.000Z' },
    };
    state.memoryItems = [mutatedBuiltIn, cleanPoem];

    const partial = await getPostProgress({ days: 30, now: atDate });
    expect(partial.mastery.memoryStoredCount).toBe(2);
    expect(partial.mastery.memoryItems).toEqual([
      { id: 'clean-poem', title: 'Clean Poem', overallPct: 60, dueCount: 1 },
    ]);
    expect(partial.mastery.memoryStatus).toEqual({
      status: 'partial',
      reason: 'post-cutoff-mutation',
      unreconstructableCount: 1,
    });

    // Disabling the mutated item leaves only the clean enabled item -> no degradation.
    const mutatedDisabled = await getPostProgress({
      days: 30,
      now: atDate,
      postConfig: { memory: { enabled: true, items: { 'elements-song': { enabled: false } } } },
    });
    expect(mutatedDisabled.mastery.memoryStatus).toBeUndefined();
    expect(mutatedDisabled.mastery.memoryItems).toEqual([
      { id: 'clean-poem', title: 'Clean Poem', overallPct: 60, dueCount: 1 },
    ]);

    // Live snapshot (after latest mutation) reports both items cleanly with no memoryStatus.
    const live = await getPostProgress({ days: 30, now: new Date('2026-09-05T12:00:00.000Z') });
    expect(live.mastery.memoryStatus).toBeUndefined();
    expect(live.mastery.memoryItems).toHaveLength(2);
  });
});

describe('untimed Train response time isolation via timedSamples', () => {
  const fixedNow = new Date('2026-08-30T12:00:00.000Z');
  const day = '2026-08-30';
  const opts = { now: fixedNow, timezone: 'UTC' };

  const makeMulQuestions = (count, responseMs, correct = true) => Array.from({ length: count }, () => ({
    prompt: '7 x 8',
    answered: correct ? 56 : 54,
    correct,
    responseMs,
  }));

  const makePowersQuestions = (count, responseMs, prompt = '2^4', correct = true) => Array.from({ length: count }, () => ({
    prompt,
    answered: correct ? 16 : 12,
    correct,
    responseMs,
  }));

  it('multiplication: slow untimed Train answers do not inflate avgResponseMs or block speed mastery', async () => {
    const history = {
      sessions: [{
        date: day,
        startedAt: `${day}T11:00:00.000Z`,
        completedAt: `${day}T11:02:00.000Z`,
        durationMs: 36000,
        score: 100,
        tasks: [{
          module: 'mental-math',
          type: 'multiplication',
          config: { level: 0 },
          questions: makeMulQuestions(12, 3000, true),
        }],
      }],
      training: [{
        id: 'train-mul-slow',
        runId: 'run-train-mul-slow',
        date: day,
        timestamp: `${day}T10:00:00.000Z`,
        module: 'mental-math',
        drillType: 'multiplication',
        difficulty: { level: 0 },
        questionCount: 12,
        correctCount: 12,
        totalMs: 12 * 45000,
        questions: makeMulQuestions(12, 45000, true),
      }],
    };

    const { stats } = await getMultiplicationLevelStats(30, history, opts);
    expect(stats[0]).toMatchObject({
      samples: 24,
      timedSamples: 12,
      accuracy: 1,
      avgResponseMs: 3000,
    });
    expect(stats[0].runs).toHaveLength(2);

    const progress = await getMultiplicationProgress(history, opts);
    expect(progress.level).toBe(1);
    expect(progress.levels[0]).toMatchObject({
      samples: 24,
      timedSamples: 12,
      accuracy: 1,
      avgResponseMs: 3000,
      mastered: true,
    });
  });

  it('multiplication: untimed-only Train runs count toward samples/accuracy but never unlock speed mastery', async () => {
    const history = {
      sessions: [],
      training: [{
        id: 'train-mul-only',
        runId: 'run-train-mul-only',
        date: day,
        timestamp: `${day}T10:00:00.000Z`,
        module: 'mental-math',
        drillType: 'multiplication',
        difficulty: { level: 0 },
        questionCount: 20,
        correctCount: 20,
        totalMs: 20 * 2000,
        questions: makeMulQuestions(20, 2000, true),
      }],
    };

    const { stats } = await getMultiplicationLevelStats(30, history, opts);
    expect(stats[0]).toMatchObject({
      samples: 20,
      timedSamples: 0,
      accuracy: 1,
      avgResponseMs: 0,
    });

    const progress = await getMultiplicationProgress(history, opts);
    expect(progress.level).toBe(0);
    expect(progress.levels[0]).toMatchObject({
      samples: 20,
      timedSamples: 0,
      accuracy: 1,
      avgResponseMs: 0,
      mastered: false,
    });
  });

  it('powers: isolates untimed Train response times in mixed runs and blocks speed mastery on untimed-only runs', async () => {
    const mixedHistory = {
      sessions: [{
        date: day,
        startedAt: `${day}T11:00:00.000Z`,
        completedAt: `${day}T11:02:00.000Z`,
        durationMs: 30000,
        score: 100,
        tasks: [{
          module: 'mental-math',
          type: 'powers',
          config: { level: 0 },
          questions: makePowersQuestions(12, 2500, '2^4', true),
        }],
      }],
      training: [{
        id: 'train-powers-slow',
        runId: 'run-train-powers-slow',
        date: day,
        timestamp: `${day}T10:00:00.000Z`,
        module: 'mental-math',
        drillType: 'powers',
        difficulty: { level: 0 },
        questionCount: 12,
        correctCount: 12,
        totalMs: 12 * 45000,
        questions: makePowersQuestions(12, 45000, '2^3', true),
      }],
    };

    const { stats: mixedStats } = await getPowersLevelStats(30, mixedHistory, opts);
    expect(mixedStats[0]).toMatchObject({
      samples: 24,
      timedSamples: 12,
      accuracy: 1,
      avgResponseMs: 2500,
    });

    const mixedProgress = await getPowersProgress(mixedHistory, opts);
    expect(mixedProgress.level).toBe(1);
    expect(mixedProgress.levels[0]).toMatchObject({
      samples: 24,
      timedSamples: 12,
      accuracy: 1,
      avgResponseMs: 2500,
      mastered: true,
    });

    const trainOnlyHistory = {
      sessions: [],
      training: [{
        id: 'train-powers-only',
        runId: 'run-train-powers-only',
        date: day,
        timestamp: `${day}T10:00:00.000Z`,
        module: 'mental-math',
        drillType: 'powers',
        difficulty: { level: 0 },
        questionCount: 20,
        correctCount: 20,
        totalMs: 20 * 2000,
        questions: makePowersQuestions(20, 2000, '2^4', true),
      }],
    };

    const { stats: trainOnlyStats } = await getPowersLevelStats(30, trainOnlyHistory, opts);
    expect(trainOnlyStats[0]).toMatchObject({
      samples: 20,
      timedSamples: 0,
      accuracy: 1,
      avgResponseMs: 0,
    });

    const trainOnlyProgress = await getPowersProgress(trainOnlyHistory, opts);
    expect(trainOnlyProgress.level).toBe(0);
    expect(trainOnlyProgress.levels[0]).toMatchObject({
      samples: 20,
      timedSamples: 0,
      avgResponseMs: 0,
      mastered: false,
    });
  });

  it('reclassifies existing historical training entries on read via getPostProgress without schema changes', async () => {
    state.training = [
      {
        id: 'hist-train-mul',
        runId: 'hist-run-mul',
        date: day,
        timestamp: `${day}T09:00:00.000Z`,
        module: 'mental-math',
        drillType: 'multiplication',
        difficulty: { level: 0 },
        questionCount: 12,
        correctCount: 12,
        totalMs: 12 * 45000,
        questions: makeMulQuestions(12, 45000, true),
      },
      {
        id: 'hist-train-powers',
        runId: 'hist-run-powers',
        date: day,
        timestamp: `${day}T09:30:00.000Z`,
        module: 'mental-math',
        drillType: 'powers',
        difficulty: { level: 0 },
        questionCount: 12,
        correctCount: 12,
        totalMs: 12 * 45000,
        questions: makePowersQuestions(12, 45000, '2^5', true),
      },
    ];
    state.sessions = [{
      date: day,
      startedAt: `${day}T11:00:00.000Z`,
      completedAt: `${day}T11:05:00.000Z`,
      durationMs: 60000,
      score: 100,
      tasks: [
        {
          module: 'mental-math',
          type: 'multiplication',
          config: { level: 0 },
          questions: makeMulQuestions(12, 3200, true),
        },
        {
          module: 'mental-math',
          type: 'powers',
          config: { level: 0 },
          questions: makePowersQuestions(12, 2800, '2^6', true),
        },
      ],
    }];

    const progress = await getPostProgress({ days: 30, now: fixedNow });
    expect(progress.mastery.multiplication.level).toBe(1);
    expect(progress.mastery.multiplication.levels[0]).toMatchObject({
      samples: 24,
      timedSamples: 12,
      avgResponseMs: 3200,
      mastered: true,
    });
    expect(progress.mastery.powers.level).toBe(1);
    expect(progress.mastery.powers.levels[0]).toMatchObject({
      samples: 24,
      timedSamples: 12,
      avgResponseMs: 2800,
      mastered: true,
    });
  });

  it('speed-gated cognitive ladders exclude untimed Train response times from timedSamples and avgResponseMs', async () => {
    const speedGatedDrills = [
      { type: 'schulte-table', fastMs: 1500 },
      { type: 'stroop', fastMs: 1200 },
      { type: 'task-switching', fastMs: 1200 },
      { type: 'flanker', fastMs: 800 },
    ];

    for (const { type, fastMs } of speedGatedDrills) {
      const makeTrainEntry = (idx, responseMs) => ({
        id: `train-${type}-${idx}`,
        runId: `run-train-${type}-${idx}`,
        date: day,
        timestamp: `${day}T09:0${idx}:00.000Z`,
        module: 'cognitive',
        drillType: type,
        difficulty: { level: 0 },
        questionCount: 4,
        correctCount: 4,
        completion: 1,
        avgResponseMs: responseMs,
        totalMs: 4 * responseMs,
        questions: Array.from({ length: 4 }, (_, qIdx) => ({
          prompt: `trial-${qIdx}`,
          answered: 'ok',
          correct: true,
          responseMs,
        })),
      });

      const makeScoredTask = (responseMs) => ({
        module: 'cognitive',
        type,
        config: { level: 0 },
        score: 100,
        accuracy: 1,
        completion: 1,
        avgResponseMs: responseMs,
        totalCount: 4,
        questions: Array.from({ length: 4 }, (_, qIdx) => ({
          prompt: `trial-${qIdx}`,
          answered: 'ok',
          correct: true,
          responseMs,
        })),
      });

      // Untimed-only Train runs count samples/accuracy but leave timedSamples=0 and avgResponseMs=0.
      const trainOnlyHistory = {
        sessions: [],
        training: [makeTrainEntry(1, fastMs), makeTrainEntry(2, fastMs), makeTrainEntry(3, fastMs)],
      };
      const { stats: trainOnlyStats } = await getCognitiveLevelStats(type, 30, trainOnlyHistory, opts);
      expect(trainOnlyStats[0]).toMatchObject({
        samples: 3,
        accuracy: 1,
        timedSamples: 0,
        avgResponseMs: 0,
      });
      const trainOnlyProgress = await getCognitiveProgress(trainOnlyHistory, opts);
      expect(trainOnlyProgress[type].level).toBe(0);
      expect(trainOnlyProgress[type].levels[0]).toMatchObject({
        samples: 3,
        timedSamples: 0,
        avgResponseMs: 0,
        mastered: false,
      });
      expect(trainOnlyProgress[type].decision.reasons).toContain('timed_samples');
      expect(trainOnlyProgress[type].decision.reasons).not.toContain('speed');

      // Mixed slow untimed Train runs + 3 fast timed scored runs unlock mastery cleanly.
      const mixedHistory = {
        sessions: [{
          date: day,
          startedAt: `${day}T11:00:00.000Z`,
          completedAt: `${day}T11:05:00.000Z`,
          durationMs: 60000,
          score: 100,
          tasks: [makeScoredTask(fastMs), makeScoredTask(fastMs), makeScoredTask(fastMs)],
        }],
        training: [makeTrainEntry(1, 30000), makeTrainEntry(2, 30000), makeTrainEntry(3, 30000)],
      };
      const { stats: mixedStats } = await getCognitiveLevelStats(type, 30, mixedHistory, opts);
      expect(mixedStats[0]).toMatchObject({
        samples: 6,
        accuracy: 1,
        timedSamples: 3,
        avgResponseMs: fastMs,
      });
      const mixedProgress = await getCognitiveProgress(mixedHistory, opts);
      expect(mixedProgress[type].level).toBe(1);
      expect(mixedProgress[type].levels[0]).toMatchObject({
        samples: 6,
        timedSamples: 3,
        avgResponseMs: fastMs,
        mastered: true,
      });
    }
  });

  it('excludes timed-mode math answers with missing or zero responseMs from timedSamples and avgResponseMs', async () => {
    const missingTimingMulQuestions = Array.from({ length: 12 }, () => ({
      prompt: '6 x 7',
      answered: 42,
      correct: true,
    }));
    const missingTimingPowersQuestions = Array.from({ length: 12 }, () => ({
      prompt: '2^3',
      answered: 8,
      correct: true,
      responseMs: 0,
    }));
    const history = {
      sessions: [{
        date: day,
        startedAt: `${day}T10:00:00.000Z`,
        completedAt: `${day}T10:05:00.000Z`,
        durationMs: 60000,
        score: 100,
        tasks: [
          {
            module: 'mental-math',
            type: 'multiplication',
            config: { level: 0 },
            score: 100,
            questions: missingTimingMulQuestions,
          },
          {
            module: 'mental-math',
            type: 'powers',
            config: { level: 0 },
            score: 100,
            questions: missingTimingPowersQuestions,
          },
        ],
      }],
      training: [],
    };

    const { stats: mulStats } = await getMultiplicationLevelStats(30, history, opts);
    expect(mulStats[0]).toMatchObject({
      samples: 12,
      timedSamples: 0,
      accuracy: 1,
      avgResponseMs: 0,
    });
    const mulProg = await getMultiplicationProgress(history, opts);
    expect(mulProg.level).toBe(0);
    expect(mulProg.levels[0]).toMatchObject({
      samples: 12,
      timedSamples: 0,
      avgResponseMs: 0,
      mastered: false,
    });

    const { stats: powersStats } = await getPowersLevelStats(30, history, opts);
    expect(powersStats[0]).toMatchObject({
      samples: 12,
      timedSamples: 0,
      accuracy: 1,
      avgResponseMs: 0,
    });
    const powersProg = await getPowersProgress(history, opts);
    expect(powersProg.level).toBe(0);
    expect(powersProg.levels[0]).toMatchObject({
      samples: 12,
      timedSamples: 0,
      avgResponseMs: 0,
      mastered: false,
    });
  });

  it('excludes non-lapsed activityEvidence: false sessions, benchmarks, and training entries from getPostProgress while preserving compact legacy records', async () => {
    const benchmarkMeta = {
      protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
      protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
      scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
      formId: 'a',
    };
    const zeroOnlyHistory = {
      sessions: [
        {
          id: 'empty-bench-1',
          date: '2026-08-20',
          startedAt: '2026-08-20T09:00:00.000Z',
          completedAt: '2026-08-20T09:05:00.000Z',
          durationMs: 300000,
          score: 0,
          activityEvidence: false,
          benchmark: benchmarkMeta,
          tasks: [
            { module: 'mental-math', type: 'multiplication', score: 0, answeredCount: 0, questions: [] },
            { module: 'cognitive', type: 'stroop', score: 0, answeredCount: 0, questions: [] },
          ],
        },
        {
          id: 'empty-bench-2',
          date: day,
          startedAt: `${day}T09:00:00.000Z`,
          completedAt: `${day}T09:05:00.000Z`,
          durationMs: 300000,
          score: 0,
          activityEvidence: false,
          benchmark: benchmarkMeta,
          tasks: [
            { module: 'mental-math', type: 'multiplication', score: 0, answeredCount: 0, questions: [] },
            { module: 'cognitive', type: 'stroop', score: 0, answeredCount: 0, questions: [] },
          ],
        },
      ],
      training: [
        {
          id: 'empty-train-1',
          date: '2026-08-25',
          timestamp: '2026-08-25T10:00:00.000Z',
          module: 'mental-math',
          drillType: 'multiplication',
          totalMs: 180000,
          score: 0,
          activityEvidence: false,
        },
      ],
    };

    const emptyProgress = await getPostProgress({
      days: 30,
      now: `${day}T12:00:00.000Z`,
      timezone: 'UTC',
      history: zeroOnlyHistory,
    });
    expect(emptyProgress.totals).toEqual({ minutesTrained: 0, sessions: 0, practiceEntries: 0 });
    expect(emptyProgress.streak).toEqual({ current: 0, longest: 0, lastActiveDate: null, completedToday: false });
    expect(emptyProgress.series.byDay).toEqual([]);
    expect(emptyProgress.series.byDomain).toEqual({});
    expect(emptyProgress.series.byDrill).toEqual({});
    expect(emptyProgress.series.benchmark.byDay).toEqual([]);
    expect(emptyProgress.series.benchmark.byDomain).toEqual({});
    expect(emptyProgress.series.benchmark.trainingExposure).toBeNull();

    // Compact legacy records without activityEvidence remain included.
    const legacyProgress = await getPostProgress({
      days: 30,
      now: `${day}T12:00:00.000Z`,
      timezone: 'UTC',
      history: {
        sessions: [{ id: 'legacy-1', date: day, durationMs: 120000, score: 82 }],
        training: [{ id: 'legacy-t1', date: '2026-08-29', module: 'morse', drillType: 'morse-copy', totalMs: 60000, score: 75 }],
      },
    });
    expect(legacyProgress.totals).toEqual({ minutesTrained: 3, sessions: 1, practiceEntries: 1 });
    expect(legacyProgress.streak).toEqual({ current: 2, longest: 2, lastActiveDate: day, completedToday: true });
    expect(legacyProgress.series.byDay.map((row) => row.date)).toEqual(['2026-08-29', day]);
  });

  it('promotes math and cognitive ladders via recentRunRecovery while preserving minCompletion and speed gates', async () => {
    const day = '2026-08-30';
    const opts = { now: `${day}T12:00:00.000Z`, timezone: 'UTC' };
    const makeTask = (module, type, accuracy, { responseMs = 900, completion = 1 } = {}) => {
      const totalCount = 10;
      const answeredCount = Math.round(totalCount * completion);
      const correctCount = Math.round(answeredCount * accuracy);
      return {
        module,
        type,
        config: { level: 0 },
        score: Math.round(accuracy * 100),
        accuracy,
        totalCount,
        answeredCount,
        questions: Array.from({ length: totalCount }, (_, idx) => ({
          prompt: `q-${idx}`,
          answered: idx < answeredCount ? 'ok' : null,
          correct: idx < correctCount,
          ...(idx < answeredCount ? { responseMs } : {}),
        })),
      };
    };
    const buildHistory = (runsByType) => ({
      sessions: Object.entries(runsByType).flatMap(([key, entries]) => {
        const [module, type] = key.split(':');
        return entries.map((entry, idx) => ({
          date: day,
          startedAt: `${day}T09:${String(idx).padStart(2, '0')}:00.000Z`,
          completedAt: `${day}T09:${String(idx).padStart(2, '0')}:30.000Z`,
          durationMs: 30000,
          score: Math.round(entry.accuracy * 100),
          tasks: [makeTask(module, type, entry.accuracy, entry)],
        }));
      }),
      training: [],
    });

    const recoveryRuns = [0.2, 0.3, 1.0, 1.0, 1.0].map(accuracy => ({ accuracy }));
    const fastRecoveryRuns = [0.2, 0.3, 1.0, 1.0, 1.0].map(accuracy => ({ accuracy, responseMs: 900 }));
    const slowRecoveryRuns = [0.2, 0.3, 1.0, 1.0, 1.0].map(accuracy => ({ accuracy, responseMs: 4000 }));
    const incompleteStreakRuns = [
      { accuracy: 0.2 },
      { accuracy: 0.3 },
      { accuracy: 1.0 },
      { accuracy: 1.0 },
      { accuracy: 1.0, completion: 0.5 },
    ];
    const brokenStreakRuns = [1.0, 1.0, 0.2, 1.0].map(accuracy => ({ accuracy }));

    // Passing streak promotes math ladders, accuracy-only cognitive ladders, and fast speed-gated cognitive ladders.
    const promotedHistory = buildHistory({
      'mental-math:doubling-chain': recoveryRuns,
      'mental-math:serial-subtraction': recoveryRuns,
      'mental-math:estimation': recoveryRuns,
      'cognitive:mental-rotation': recoveryRuns,
      'cognitive:n-back': recoveryRuns,
      'cognitive:stroop': fastRecoveryRuns,
      'cognitive:schulte-table': fastRecoveryRuns,
      'cognitive:task-switching': fastRecoveryRuns,
      'cognitive:flanker': fastRecoveryRuns,
    });
    const mathPromoted = await getMathLaddersProgress(promotedHistory, opts);
    expect(mathPromoted['doubling-chain'].level).toBe(1);
    expect(mathPromoted['serial-subtraction'].level).toBe(1);
    expect(mathPromoted.estimation.level).toBe(1);

    const cogPromoted = await getCognitiveProgress(promotedHistory, opts);
    expect(cogPromoted['mental-rotation'].level).toBe(1);
    expect(cogPromoted['n-back'].level).toBe(1);
    expect(cogPromoted.stroop.level).toBe(1);
    expect(cogPromoted['schulte-table'].level).toBe(1);
    expect(cogPromoted['task-switching'].level).toBe(1);
    expect(cogPromoted.flanker.level).toBe(1);

    // Slow speed-gated ladder clears accuracy via streak recovery but holds on speed alone.
    const slowHistory = buildHistory({
      'cognitive:stroop': slowRecoveryRuns,
    });
    const cogSlow = await getCognitiveProgress(slowHistory, opts);
    expect(cogSlow.stroop.level).toBe(0);
    expect(cogSlow.stroop.levels[0].mastered).toBe(false);
    expect(cogSlow.stroop.levels[0].criteria.accuracy.met).toBe(true);
    expect(cogSlow.stroop.levels[0].criteria.speed.met).toBe(false);
    expect(cogSlow.stroop.decision).toEqual({ action: 'hold', reasons: ['speed'] });

    // Incomplete runs below minCompletion never enter bucket.runs or complete a streak, and broken streaks hold.
    const blockedHistory = buildHistory({
      'mental-math:estimation': incompleteStreakRuns,
      'mental-math:doubling-chain': brokenStreakRuns,
      'cognitive:mental-rotation': incompleteStreakRuns,
      'cognitive:n-back': brokenStreakRuns,
    });
    const mathBlocked = await getMathLaddersProgress(blockedHistory, opts);
    expect(mathBlocked.estimation.level).toBe(0);
    expect(mathBlocked.estimation.levels[0].incompleteSamples).toBe(1);
    expect(mathBlocked['doubling-chain'].level).toBe(0);

    const cogBlocked = await getCognitiveProgress(blockedHistory, opts);
    expect(cogBlocked['mental-rotation'].level).toBe(0);
    expect(cogBlocked['mental-rotation'].levels[0].incompleteSamples).toBe(1);
    expect(cogBlocked['mental-rotation'].levels[0].criteria.accuracy.met).toBe(false);
    expect(cogBlocked['n-back'].level).toBe(0);
    expect(cogBlocked['n-back'].decision).toEqual({ action: 'hold', reasons: ['accuracy'] });
  });
});
