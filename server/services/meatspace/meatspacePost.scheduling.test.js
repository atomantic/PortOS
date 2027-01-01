import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readJSONFile, atomicWrite } from '../../lib/fileUtils.js';
import { scoreDrill, computePostStreaks, submitPostSession, updatePostConfig, postConfigEvents, getPostConfig } from './meatspacePost.js';
import { llmTaskResult } from './meatspacePost.testFixtures.js';

// Mock file I/O so submitPostSession tests stay pure. Shared by meatspacePost.js
// AND meatspacePostMemory.js (imported transitively for advanceScheduleFromSession) —
// route responses by path substring so both modules' reads/writes are covered
// without depending on call order.
vi.mock('../../lib/fileUtils.js', () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  // `data` is needed too — postValidation.js transitively imports
  // meatspacePostDrillCache.js, which builds a path off PATHS.data at module load.
  PATHS: { data: '/tmp/test-data', meatspace: '/tmp/test-meatspace' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  readJSONFile: vi.fn((path, defaultValue) => Promise.resolve(defaultValue)),
}));

// getUserTimezone (via ../lib/timezone.js) reads getSettings() to derive the
// user's local day (issue #2681). Mock settings so the day-boundary is
// controllable. Default `{ timezone: 'UTC' }` pins the boundary to the UTC day
// regardless of the runner's own system timezone — so every existing UTC-today
// assertion holds deterministically (an unpinned `{}` would fall back to the
// runner's system tz and break these suites off a non-UTC CI runner). tz-specific
// tests set settingsState.current to a real IANA zone.
const settingsState = vi.hoisted(() => ({ current: { timezone: 'UTC' }, onRead: null }));

vi.mock('../settings.js', () => ({
  getSettings: () => {
    const onRead = settingsState.onRead;
    settingsState.onRead = null;
    onRead?.();
    return Promise.resolve(settingsState.current);
  },
}));

// =============================================================================
// SCORING TESTS
// =============================================================================

describe('scoreDrill', () => {
  it('returns 0 for empty questions', () => {
    expect(scoreDrill('multiplication', [], 60000).score).toBe(0);
    expect(scoreDrill('multiplication', null, 60000).score).toBe(0);
  });

  it('100% accuracy with fast responses gives high score', () => {
    const questions = [
      { prompt: '5 x 3', expected: 15, answered: 15, responseMs: 1000 },
      { prompt: '7 x 4', expected: 28, answered: 28, responseMs: 1500 },
      { prompt: '6 x 8', expected: 48, answered: 48, responseMs: 2000 }
    ];
    const { score, accuracy, completion, avgResponseMs, answeredCount, totalCount } = scoreDrill('multiplication', questions, 120000);
    expect(score).toBeGreaterThanOrEqual(90);
    expect(score).toBeLessThanOrEqual(100);
    // Fully-answered task: separated metrics all report cleanly.
    expect(accuracy).toBe(1);
    expect(completion).toBe(1);
    expect(answeredCount).toBe(3);
    expect(totalCount).toBe(3);
    expect(avgResponseMs).toBe(1500);
  });

  it('separates answered-only accuracy from completion; unanswered ≠ wrong', () => {
    const questions = [
      { prompt: '5 x 3', expected: 15, answered: 15, responseMs: 1000 }, // correct
      { prompt: '7 x 4', expected: 28, answered: 99, responseMs: 1200 }, // wrong
      { prompt: '6 x 8', expected: 48, answered: null, responseMs: 0 },  // unreached
      { prompt: '2 x 9', expected: 18, answered: null, responseMs: 0 }   // unreached
    ];
    const { accuracy, completion, answeredCount, totalCount, avgResponseMs } = scoreDrill('multiplication', questions, 60000);
    // 1 correct of 2 ANSWERED → 0.5 accuracy (the 2 unanswered do not count as wrong).
    expect(accuracy).toBe(0.5);
    // 2 answered of 4 → 0.5 completion.
    expect(completion).toBe(0.5);
    expect(answeredCount).toBe(2);
    expect(totalCount).toBe(4);
    expect(avgResponseMs).toBe(1100);
  });

  it('accuracy and avgResponseMs are null (never NaN) when nothing was answered', () => {
    const questions = [
      { prompt: '5 x 3', expected: 15, answered: null, responseMs: 0 },
      { prompt: '7 x 4', expected: 28, answered: null, responseMs: 0 }
    ];
    const { score, accuracy, completion, avgResponseMs, answeredCount } = scoreDrill('multiplication', questions, 60000);
    expect(accuracy).toBe(null);
    expect(avgResponseMs).toBe(null);
    expect(completion).toBe(0);
    expect(answeredCount).toBe(0);
    expect(score).toBe(0);
  });

  it('0% accuracy gives low score', () => {
    const questions = [
      { prompt: '5 x 3', expected: 15, answered: 10, responseMs: 1000 },
      { prompt: '7 x 4', expected: 28, answered: 30, responseMs: 1500 }
    ];
    const { score } = scoreDrill('multiplication', questions, 60000);
    // 0 accuracy * 0.8 = 0, plus small speed bonus
    expect(score).toBeLessThanOrEqual(20);
  });

  it('blended score still folds completion in (back-compat): 1 correct of 2 total', () => {
    const questions = [
      { prompt: '5 x 3', expected: 15, answered: 15, responseMs: 1000 },
      { prompt: '7 x 4', expected: 28, answered: null, responseMs: 0 }
    ];
    const { score, accuracy, completion } = scoreDrill('multiplication', questions, 60000);
    // The headline `score` stays correct-over-TOTAL (== accuracy × completion) so
    // existing history is unchanged: 1/2 → 40 base + speed bonus.
    expect(score).toBeGreaterThanOrEqual(40);
    expect(score).toBeLessThanOrEqual(60);
    // …but the separated metrics report the answered-only accuracy (100%) and the
    // completion (50%) independently.
    expect(accuracy).toBe(1);
    expect(completion).toBe(0.5);
  });

  it('slow responses reduce speed bonus', () => {
    const fast = [
      { prompt: '5 x 3', expected: 15, answered: 15, responseMs: 1000 }
    ];
    const slow = [
      { prompt: '5 x 3', expected: 15, answered: 15, responseMs: 55000 }
    ];
    const { score: fastScore } = scoreDrill('multiplication', fast, 60000);
    const { score: slowScore } = scoreDrill('multiplication', slow, 60000);
    expect(fastScore).toBeGreaterThan(slowScore);
  });

  it('score is clamped between 0 and 100', () => {
    const questions = [
      { prompt: '1 x 1', expected: 1, answered: 1, responseMs: 100 }
    ];
    const { score } = scoreDrill('multiplication', questions, 120000);
    expect(score).toBeLessThanOrEqual(100);
    expect(score).toBeGreaterThanOrEqual(0);
  });

  it('recomputes correct flags server-side, ignoring client values', () => {
    const questions = [
      { prompt: '5 x 3', expected: 15, answered: 15, correct: false, responseMs: 1000 },
      { prompt: '7 x 4', expected: 28, answered: 99, correct: true, responseMs: 1000 }
    ];
    const { questions: recomputed } = scoreDrill('multiplication', questions, 60000);
    expect(recomputed[0].correct).toBe(true);   // client said false, server recomputes true
    expect(recomputed[1].correct).toBe(false);   // client said true, server recomputes false
  });

  it('recomputes expected from prompt, ignoring tampered client values', () => {
    const questions = [
      { prompt: '5 x 3', expected: 999, answered: 999, responseMs: 1000 }
    ];
    const { questions: recomputed } = scoreDrill('multiplication', questions, 60000);
    // Server derives expected=15 from "5 x 3", overriding the client's 999
    expect(recomputed[0].expected).toBe(15);
    expect(recomputed[0].correct).toBe(false); // 999 !== 15
  });

  it('estimation drill uses tolerancePct from config', () => {
    const questions = [
      { prompt: '500 + 300', expected: 800, answered: 850, responseMs: 1000 }
    ];
    // 850 is within 10% of 800 (80 tolerance), so correct
    const { questions: q10 } = scoreDrill('estimation', questions, 60000, { tolerancePct: 10 });
    expect(q10[0].correct).toBe(true);
    // 850 is NOT within 5% of 800 (40 tolerance), so incorrect
    const { questions: q5 } = scoreDrill('estimation', questions, 60000, { tolerancePct: 5 });
    expect(q5[0].correct).toBe(false);
  });

  it('grades an absent tolerance at the default band, and an explicit 0 as exact match', () => {
    // `resolveEstimationTolerancePct` distinguishes the two: 0 is a real band
    // (exact), so it cannot be read as "unset" — and null/undefined cannot be
    // coerced through `Number()` into 0, which would grade exact-match on a
    // drill the UI told the user was a 10% band.
    const near = [{ prompt: '500 + 300', answered: 850, responseMs: 1000 }];
    const exact = [{ prompt: '500 + 300', answered: 800, responseMs: 1000 }];
    for (const config of [{}, { tolerancePct: null }, { tolerancePct: undefined }]) {
      expect(scoreDrill('estimation', near, 60000, config).questions[0].correct).toBe(true);
    }
    expect(scoreDrill('estimation', near, 60000, { tolerancePct: 0 }).questions[0].correct).toBe(false);
    expect(scoreDrill('estimation', exact, 60000, { tolerancePct: 0 }).questions[0].correct).toBe(true);
  });

  it('coerces string answered values to numbers', () => {
    const questions = [
      { prompt: '5 x 3', answered: '15', responseMs: 1000 },
      { prompt: '7 x 4', answered: '28', responseMs: 1500 }
    ];
    const { questions: recomputed, score } = scoreDrill('multiplication', questions, 60000);
    expect(recomputed[0].correct).toBe(true);
    expect(recomputed[0].answered).toBe(15);
    expect(recomputed[1].correct).toBe(true);
    expect(recomputed[1].answered).toBe(28);
    expect(score).toBeGreaterThanOrEqual(80);
  });

  it('treats non-numeric string answered as unanswered', () => {
    const questions = [
      { prompt: '5 x 3', answered: 'abc', responseMs: 1000 },
      { prompt: '7 x 4', answered: 'xyz', responseMs: 1500 }
    ];
    const { questions: recomputed } = scoreDrill('multiplication', questions, 60000);
    expect(recomputed[0].correct).toBe(false);
    expect(recomputed[0].answered).toBe(null);
    expect(recomputed[1].correct).toBe(false);
    expect(recomputed[1].answered).toBe(null);
  });

  it('treats empty and whitespace string answered as unanswered', () => {
    const questions = [
      { prompt: '5 x 3', answered: '', responseMs: 1000 },
      { prompt: '7 x 4', answered: '  ', responseMs: 1500 }
    ];
    const { questions: recomputed } = scoreDrill('multiplication', questions, 60000);
    expect(recomputed[0].answered).toBe(null);
    expect(recomputed[0].correct).toBe(false);
    expect(recomputed[1].answered).toBe(null);
    expect(recomputed[1].correct).toBe(false);
  });

  it('scores pure accuracy when selfPaced is enabled without altering timed speed-blended scoring', () => {
    const slowCorrect = [
      { prompt: '5 x 3', answered: 15, responseMs: 60000 },
      { prompt: '7 x 4', answered: 28, responseMs: 60000 },
    ];
    const fastWrong = [
      { prompt: '5 x 3', answered: 99, responseMs: 100 },
      { prompt: '7 x 4', answered: 99, responseMs: 100 },
    ];

    expect(scoreDrill('multiplication', slowCorrect, 60000, {}, { selfPaced: true }).score).toBe(100);
    expect(scoreDrill('multiplication', fastWrong, 60000, {}, { selfPaced: true }).score).toBe(0);
    expect(scoreDrill('multiplication', slowCorrect, 60000).score).toBe(80);
    expect(scoreDrill('multiplication', fastWrong, 60000).score).toBeGreaterThan(0);
  });

  it('preserves unclamped nonnegative finite avgResponseMs for selfPaced while keeping timed avgResponseMs clamped', () => {
    const aboveCap = [{ prompt: '5 x 3', answered: 15, responseMs: 300000 }];
    const selfPacedResult = scoreDrill('multiplication', aboveCap, 120000, {}, { selfPaced: true });
    expect(selfPacedResult.score).toBe(100);
    expect(selfPacedResult.questions[0].responseMs).toBe(300000);
    expect(selfPacedResult.avgResponseMs).toBe(300000);

    const timedResult = scoreDrill('multiplication', aboveCap, 120000);
    expect(timedResult.score).toBe(80);
    expect(timedResult.avgResponseMs).toBe(120000);

    const nonFiniteAndNegative = [
      { prompt: '5 x 3', answered: 15, responseMs: 300000 },
      { prompt: '7 x 4', answered: 28, responseMs: -500 },
      { prompt: '6 x 8', answered: 48, responseMs: Number.POSITIVE_INFINITY },
      { prompt: '2 x 9', answered: 18, responseMs: Number.NaN },
    ];
    expect(scoreDrill('multiplication', nonFiniteAndNegative, 120000, {}, { selfPaced: true }).avgResponseMs).toBe(75000);
  });
});

// =============================================================================
// STREAK TESTS
// =============================================================================

describe('computePostStreaks', () => {
  const s = (date, score = 80) => ({ date, score });

  it('returns a zeroed result when there are no sessions', () => {
    expect(computePostStreaks([], '2026-06-28')).toEqual({
      completedToday: false,
      currentStreak: 0,
      longestStreak: 0,
      lastDate: null,
      todayScore: null,
    });
  });

  it('counts a single-day streak when only today is practiced', () => {
    const r = computePostStreaks([s('2026-06-28')], '2026-06-28');
    expect(r.completedToday).toBe(true);
    expect(r.currentStreak).toBe(1);
    expect(r.longestStreak).toBe(1);
    expect(r.lastDate).toBe('2026-06-28');
  });

  it('counts consecutive days back from today', () => {
    const sessions = [s('2026-06-26'), s('2026-06-27'), s('2026-06-28')];
    const r = computePostStreaks(sessions, '2026-06-28');
    expect(r.currentStreak).toBe(3);
    expect(r.longestStreak).toBe(3);
  });

  it('keeps the streak alive on a not-yet-done today when yesterday is done', () => {
    const r = computePostStreaks([s('2026-06-26'), s('2026-06-27')], '2026-06-28');
    expect(r.completedToday).toBe(false);
    expect(r.currentStreak).toBe(2);
  });

  it('breaks the current streak after a two-day gap', () => {
    const r = computePostStreaks([s('2026-06-20'), s('2026-06-21')], '2026-06-28');
    expect(r.currentStreak).toBe(0);
    expect(r.longestStreak).toBe(2);
    expect(r.lastDate).toBe('2026-06-21');
  });

  it('reports the longest historical run independent of the current streak', () => {
    const sessions = [
      s('2026-06-01'), s('2026-06-02'), s('2026-06-03'), s('2026-06-04'), // run of 4
      s('2026-06-27'), s('2026-06-28'), // current run of 2
    ];
    const r = computePostStreaks(sessions, '2026-06-28');
    expect(r.currentStreak).toBe(2);
    expect(r.longestStreak).toBe(4);
  });

  it('dedups multiple same-day sessions and reports the best score for today', () => {
    const sessions = [s('2026-06-28', 70), s('2026-06-28', 91), s('2026-06-27', 60)];
    const r = computePostStreaks(sessions, '2026-06-28');
    expect(r.currentStreak).toBe(2);
    expect(r.todayScore).toBe(91);
  });

  it('spans a month boundary without an off-by-one (UTC day math)', () => {
    const r = computePostStreaks([s('2026-05-31'), s('2026-06-01')], '2026-06-01');
    expect(r.currentStreak).toBe(2);
  });
});

// =============================================================================
// SUBMIT SESSION — MEMORY DRILL SCHEDULE ADVANCE + MASTERY MERGE (#2010, #2016)
// =============================================================================

describe('submitPostSession — memory drill schedule advance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Route each readJSONFile call by path so both meatspacePost.js's own
    // reads (config/sessions) and meatspacePostMemory.js's read (memory items,
    // called internally by advanceScheduleFromSession) resolve sensibly
    // regardless of call order.
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-memory-items')) {
        return Promise.resolve({
          items: [{
            id: 'song-1',
            title: 'Test Song',
            builtin: false,
            schedule: { ease: 2.5, intervalDays: 0, nextReview: '2026-06-01T00:00:00.000Z', lastReviewed: null },
            mastery: { overallPct: 0, chunks: {}, elements: {} },
            content: { lines: [{ text: 'a line' }], chunks: [] },
          }],
        });
      }
      if (p.includes('post-sessions')) {
        return Promise.resolve({ sessions: [] });
      }
      // post-config.json — fall through to the default (baseDefaults clone)
      return Promise.resolve(defaultValue);
    });
  });

  it('advances the schedule of the memory item a POST-supported memory task references', async () => {
    const session = await submitPostSession({
      cadence: 'daily',
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-sequence',
        memoryItemId: 'song-1',
        questions: [
          { prompt: 'line one', expected: 'line two', answered: 'line two', correct: true, responseMs: 500 },
          { prompt: 'line two', expected: 'line three', answered: 'line three', correct: true, responseMs: 500 },
        ],
        score: 90,
        totalMs: 2000,
      }],
      tags: {},
    });

    expect(session).toBeTruthy();
    const memoryWrite = atomicWrite.mock.calls.find(([path]) => String(path).includes('post-memory-items'));
    expect(memoryWrite).toBeTruthy();
    const updatedItem = memoryWrite[1].items.find(i => i.id === 'song-1');
    expect(updatedItem.schedule.intervalDays).toBeGreaterThan(0);
    expect(updatedItem.schedule.lastReviewed).toBeTruthy();
  });

  it('merges chunk/element mastery from per-question attribution alongside the schedule advance (issue #2016)', async () => {
    await submitPostSession({
      cadence: 'daily',
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-sequence',
        memoryItemId: 'song-1',
        questions: [
          { prompt: 'line one', expected: 'line two', answered: 'line two', correct: true, responseMs: 500, chunkId: 'verse-1' },
          { prompt: 'line two', expected: 'line three', answered: null, correct: false, responseMs: 500, chunkId: 'verse-1' },
        ],
        score: 50,
        totalMs: 2000,
      }],
      tags: {},
    });

    const memoryWrites = atomicWrite.mock.calls.filter(([path]) => String(path).includes('post-memory-items'));
    // Consolidated single read-modify-write (issue #2098): the one write
    // carries BOTH the schedule advance and the mastery merge.
    expect(memoryWrites.length).toBe(1);
    const masteryWrite = memoryWrites[memoryWrites.length - 1];
    const updatedItem = masteryWrite[1].items.find(i => i.id === 'song-1');
    expect(updatedItem.mastery.chunks['verse-1']).toEqual({ correct: 1, attempts: 2, lastPracticed: expect.any(String), recent: [1, 0] });
  });

  it('buckets memory-element-flash answers into element mastery via the element attribution', async () => {
    await submitPostSession({
      cadence: 'daily',
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-element-flash',
        memoryItemId: 'song-1',
        questions: [
          { prompt: 'Hydrogen', expected: 'H', answered: 'H', correct: true, responseMs: 400, element: 'H' },
        ],
        score: 100,
        totalMs: 400,
      }],
      tags: {},
    });

    const memoryWrites = atomicWrite.mock.calls.filter(([path]) => String(path).includes('post-memory-items'));
    const masteryWrite = memoryWrites[memoryWrites.length - 1];
    const updatedItem = masteryWrite[1].items.find(i => i.id === 'song-1');
    expect(updatedItem.mastery.elements.H).toEqual({ correct: 1, attempts: 1, lastPracticed: expect.any(String), recent: [1] });
  });

  it('does not touch memory items for a session with no memory tasks', async () => {
    await submitPostSession({
      cadence: 'daily',
      modules: ['mental-math'],
      tasks: [{
        module: 'mental-math',
        type: 'doubling-chain',
        config: { startValue: 2, steps: 1 },
        questions: [{ prompt: '2 x 2', expected: 4, answered: 4, responseMs: 500 }],
        totalMs: 500,
      }],
      tags: {},
    });

    const memoryWrite = atomicWrite.mock.calls.find(([path]) => String(path).includes('post-memory-items'));
    expect(memoryWrite).toBeUndefined();
  });

  it('does not advance a schedule for a supported memory task with no memoryItemId', async () => {
    await submitPostSession({
      cadence: 'daily',
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-fill-blank',
        // No memoryItemId — the schedule/mastery advance loop gates on it
        // regardless of whether the type is in POST_SUPPORTED_MEMORY_TYPES.
        questions: [{ prompt: 'a ____ line', expected: 'test', answered: 'test', correct: true, responseMs: 500 }],
        totalMs: 500,
      }],
      tags: {},
    });

    const memoryWrite = atomicWrite.mock.calls.find(([path]) => String(path).includes('post-memory-items'));
    expect(memoryWrite).toBeUndefined();
  });

  // Regression (issue #2099, fix #1) + server-deterministic scoring:
  // memory-fill-blank is in POST_SUPPORTED_MEMORY_TYPES, recomputes score and
  // separated metrics deterministically on the server (ignoring tampered client
  // score/correct flags), stamps scorerProvenance: 'server-deterministic', and
  // advances the drilled item's schedule + mastery.
  it('recomputes score deterministically and advances schedule/mastery for a memory-fill-blank task (issue #2099/#2116)', async () => {
    const session = await submitPostSession({
      cadence: 'daily',
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-fill-blank',
        memoryItemId: 'song-1',
        questions: [
          { prompt: 'a ____ line', expected: 'test', answered: 'test', correct: false, responseMs: 500, chunkId: 'verse-1' },
        ],
        score: 12,
        totalMs: 500,
      }],
      tags: {},
    });

    // Server recomputes score and correctness from raw answers instead of trusting client score=12.
    expect(session.tasks[0]).toMatchObject({
      score: 100,
      accuracy: 1,
      completion: 1,
      avgResponseMs: 500,
      answeredCount: 1,
      totalCount: 1,
      scorerProvenance: 'server-deterministic',
    });
    expect(session.tasks[0].questions[0].correct).toBe(true);

    const memoryWrites = atomicWrite.mock.calls.filter(([path]) => String(path).includes('post-memory-items'));
    expect(memoryWrites.length).toBe(1); // consolidated write: schedule advance + mastery merge (issue #2098)
    const scheduleWrite = memoryWrites[0];
    const updatedItem = scheduleWrite[1].items.find(i => i.id === 'song-1');
    expect(updatedItem.schedule.intervalDays).toBeGreaterThan(0);
    const masteryWrite = memoryWrites[memoryWrites.length - 1];
    const updatedMastery = masteryWrite[1].items.find(i => i.id === 'song-1');
    expect(updatedMastery.mastery.chunks['verse-1']).toEqual({ correct: 1, attempts: 1, lastPracticed: expect.any(String), recent: [1] });
  });

  it('overrides tampered client score and correct flags on memory-element-flash with server-deterministic scoring', async () => {
    const session = await submitPostSession({
      cadence: 'daily',
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-element-flash',
        memoryItemId: 'song-1',
        questions: [
          { prompt: 'Hydrogen', expected: 'H', answered: 'h', correct: false, responseMs: 800, element: 'H' },
          { prompt: 'Helium', expected: 'He', answered: 'Li', correct: true, responseMs: 1200, element: 'He' },
        ],
        score: 100,
        totalMs: 2000,
      }],
      tags: {},
    });

    expect(session.tasks[0]).toMatchObject({
      score: 50,
      accuracy: 0.5,
      completion: 1,
      avgResponseMs: 1000,
      answeredCount: 2,
      totalCount: 2,
      scorerProvenance: 'server-deterministic',
    });
    expect(session.tasks[0].questions.map((q) => q.correct)).toEqual([true, false]);
  });

  it('scores each generated fill-blank independently and never promotes from one partial match', async () => {
    const session = await submitPostSession({
      cadence: 'daily',
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-fill-blank',
        memoryItemId: 'song-1',
        questions: [{
          prompt: 'The ____ ____',
          expected: 'quick',
          answered: [
            { index: 1, value: 'quick', expected: 'quick', correct: true },
            { index: 2, value: 'slow', expected: 'fox', correct: false },
            { index: 3, value: 'late', expected: 'runner', correct: false },
          ],
          correct: true,
          responseMs: 500,
          chunkId: 'verse-1',
        }],
        score: 50,
        totalMs: 500,
      }],
      tags: {},
    });

    expect(session.tasks[0].questions[0].correct).toBe(false);
    const memoryWrite = atomicWrite.mock.calls.find(([path]) => String(path).includes('post-memory-items'));
    const updatedItem = memoryWrite[1].items.find(i => i.id === 'song-1');
    expect(updatedItem.mastery.chunks['verse-1']).toEqual({
      correct: 1,
      attempts: 3,
      lastPracticed: expect.any(String),
      recent: [1, 0, 0],
    });
    expect(updatedItem.schedule.intervalDays).toBe(0);
  });
});

// =============================================================================
// WEIGHTED SESSION SCORE — scoring.weights (issue #2099, fix #3)
//
// DEFAULT_CONFIG.scoring.weights + the postConfigUpdateSchema.scoring.weights
// slice existed but were never read anywhere — computeSessionScore was a
// plain unweighted mean. Wired here: uniform (default) weights must reproduce
// the exact old unweighted-mean score; skewed weights must shift the blend
// toward the higher-weighted module's score. LLM and client-scored memory
// tasks (e.g. memory-fill-blank) trust the client-supplied `score` verbatim
// (no server-side rescoring), which makes them the simplest fixture for
// asserting exact blended-score math.
// =============================================================================

describe('submitPostSession — weighted scoring (issue #2099)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const llmTask = (score) => llmTaskResult(score);
  const memoryTask = (score) => {
    // Build a deterministic self-paced fill-blank task that scores `score` (0 or 80).
    const questions = score === 80
      ? [
        { prompt: 'q1', expected: 'a', answered: 'a', responseMs: 100 },
        { prompt: 'q2', expected: 'b', answered: 'b', responseMs: 100 },
        { prompt: 'q3', expected: 'c', answered: 'c', responseMs: 100 },
        { prompt: 'q4', expected: 'd', answered: 'd', responseMs: 100 },
        { prompt: 'q5', expected: 'e', answered: 'wrong', responseMs: 100 },
      ]
      : [{ prompt: 'q1', expected: 'a', answered: 'wrong', responseMs: 100 }];
    return {
      module: 'memory',
      type: 'memory-fill-blank',
      config: { selfPaced: true },
      questions,
      score,
      totalMs: 500,
    };
  };

  it('uniform default weights reproduce the plain unweighted mean', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve(defaultValue); // post-config → baseDefaults (all weights 1.0)
    });

    const session = await submitPostSession({
      cadence: 'daily',
      modules: ['llm-drills', 'memory'],
      tasks: [llmTask(100), memoryTask(0)],
      tags: {},
    });

    expect(session.score).toBe(50); // (100 + 0) / 2
  });

  it('a configured module weight skews the blended score toward the higher-weighted module', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions: [] });
      if (p.includes('post-config')) {
        // De-emphasize memory (0.5) — mirrors the real 0-1 range
        // postConfigUpdateSchema.scoring.weights accepts. llm-drills is
        // absent from this patch and must fall back to the default weight
        // (1.0), not drop out.
        return Promise.resolve({ scoring: { weights: { memory: 0.5 } } });
      }
      return Promise.resolve(defaultValue);
    });

    const session = await submitPostSession({
      cadence: 'daily',
      modules: ['llm-drills', 'memory'],
      tasks: [llmTask(100), memoryTask(80)],
      tags: {},
    });

    // (100*1 + 80*0.5) / (1+0.5) = 140/1.5 = 93.33 → 93
    expect(session.score).toBe(93);
  });

  it('a zero weight excludes that module\'s task from the blend entirely', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions: [] });
      if (p.includes('post-config')) {
        return Promise.resolve({ scoring: { weights: { memory: 0 } } });
      }
      return Promise.resolve(defaultValue);
    });

    const session = await submitPostSession({
      cadence: 'daily',
      modules: ['llm-drills', 'memory'],
      tasks: [llmTask(80), memoryTask(0)],
      tags: {},
    });

    // memory weight 0 drops out entirely → score is just the llm-drills task's own score
    expect(session.score).toBe(80);
  });
});

// =============================================================================
// UPDATE CONFIG — postConfigEvents (issue #2015)
//
// updatePostConfig() emits `post-config:updated` on its own EventEmitter
// (postConfigEvents) after every successful write, carrying both the merged
// config and the raw `updates` patch. meatspacePostReminder.js subscribes to
// this to reschedule the daily reminder — this is what centralizes
// reschedule-on-save so ANY caller of updatePostConfig gets it for free,
// instead of each route handler having to remember to bolt one on.
// =============================================================================

describe('updatePostConfig — postConfigEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readJSONFile.mockImplementation((path, defaultValue) => Promise.resolve(defaultValue));
    atomicWrite.mockResolvedValue(undefined);
  });

  it('emits post-config:updated with the merged config and the raw updates patch', async () => {
    const handler = vi.fn();
    postConfigEvents.once('post-config:updated', handler);

    const merged = await updatePostConfig({ reminder: { enabled: true, time: '09:00' } });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toEqual({
      config: merged,
      updates: { reminder: { enabled: true, time: '09:00' } },
    });
    expect(merged.reminder).toMatchObject({ enabled: true, time: '09:00' });
  });

  // Regression (codex review finding on #2015): the missed-slot catch-up in
  // meatspacePostReminder.js needs to know WHEN the reminder's settings last
  // changed, so it can tell "a slot that happened under the current config"
  // apart from "a slot that happened before the user even set this up."
  it('stamps reminder.updatedAt whenever the reminder slice is part of the patch', async () => {
    const before = Date.now();
    const merged = await updatePostConfig({ reminder: { enabled: true, time: '09:00' } });
    const after = Date.now();

    expect(merged.reminder.updatedAt).toBeDefined();
    const stampedMs = new Date(merged.reminder.updatedAt).getTime();
    expect(stampedMs).toBeGreaterThanOrEqual(before);
    expect(stampedMs).toBeLessThanOrEqual(after);
  });

  it('does not stamp reminder.updatedAt for a patch that does not touch the reminder slice', async () => {
    const merged = await updatePostConfig({ adaptive: { enabled: true } });

    expect(merged.reminder.updatedAt).toBeUndefined();
  });

  it('still emits for updates unrelated to the reminder — subscribers decide what to react to', async () => {
    const handler = vi.fn();
    postConfigEvents.once('post-config:updated', handler);

    await updatePostConfig({ adaptive: { enabled: true } });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].updates).toEqual({ adaptive: { enabled: true } });
  });

  it('only emits after the config write has persisted, not before', async () => {
    let writeResolved = false;
    atomicWrite.mockImplementationOnce(async () => { writeResolved = true; });
    const handler = vi.fn(() => {
      expect(writeResolved).toBe(true);
    });
    postConfigEvents.once('post-config:updated', handler);

    await updatePostConfig({ adaptive: { enabled: true } });

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('retains independent patches submitted together and returns the committed configuration', async () => {
    let persisted = { quickDurationMin: 5, llmDrills: { providerId: null, model: null } };
    readJSONFile.mockImplementation(async () => structuredClone(persisted));
    atomicWrite.mockImplementation(async (_path, config) => { persisted = structuredClone(config); });

    const [, saved] = await Promise.all([
      updatePostConfig({ llmDrills: { providerId: 'example-provider', model: 'example-model' } }),
      updatePostConfig({ quickDurationMin: 10 }),
    ]);

    const expected = {
      quickDurationMin: 10,
      llmDrills: { providerId: 'example-provider', model: 'example-model' },
    };
    expect(persisted).toMatchObject(expected);
    expect(saved).toMatchObject(expected);
    expect(await getPostConfig()).toMatchObject(expected);
  });

  it('does not publish a failed save and lets the next queued patch use the last committed configuration', async () => {
    let persisted = { quickDurationMin: 5, adaptive: { enabled: false } };
    readJSONFile.mockImplementation(async () => structuredClone(persisted));
    atomicWrite.mockRejectedValueOnce(new Error('Example write failure'))
      .mockImplementation(async (_path, config) => { persisted = structuredClone(config); });
    const handler = vi.fn();
    postConfigEvents.on('post-config:updated', handler);

    try {
      const results = await Promise.allSettled([
        updatePostConfig({ quickDurationMin: 10 }),
        updatePostConfig({ adaptive: { enabled: true } }),
      ]);

      expect(results[0]).toMatchObject({ status: 'rejected', reason: { message: 'Example write failure' } });
      expect(results[1]).toMatchObject({ status: 'fulfilled' });
      expect(persisted).toMatchObject({ quickDurationMin: 5, adaptive: { enabled: true } });
      expect(handler).toHaveBeenCalledExactlyOnceWith({
        config: persisted,
        updates: { adaptive: { enabled: true } },
      });
    } finally {
      postConfigEvents.off('post-config:updated', handler);
    }
  });
});
