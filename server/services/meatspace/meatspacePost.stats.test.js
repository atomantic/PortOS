import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readJSONFile, atomicWrite } from '../../lib/fileUtils.js';
import { submitPostSession, getPostSessions, getPostSession, getCognitiveProgress, generateDrill, POST_BENCHMARK_PROTOCOL } from './meatspacePost.js';
import { getPostStats } from './meatspacePostStats.js';
import { getPostRecommendations } from './meatspacePostRecommendations.js';
import { resolveDrillConfig, getAdaptivePreview } from './meatspacePostAdaptive.js';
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
// Re-derived day keys after a timezone CHANGE (issue #4168)
//
// #2681 fixed the steady state: a session is stamped in the zone configured at
// write time. The residual gap is what happens when the user later CHANGES
// settings.timezone — the stored `date` is frozen in the old zone and disagrees
// with the new-zone readers. These tests hold the history fixed (the exact bytes
// a previous zone wrote) and flip only the setting, which is what a user moving
// house actually does.
// =============================================================================

describe('POST readers re-derive day keys after a timezone change (issue #4168)', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => {
    vi.useRealTimers();
    settingsState.current = { timezone: 'UTC' };
  });

  // History written while the user was in Los Angeles: each session's `date` is
  // the LA day, while `startedAt` is the true instant (late local evening, so it
  // already belongs to the NEXT UTC day).
  const laHistory = [
    {
      date: '2026-07-16',
      startedAt: '2026-07-17T05:30:00.000Z',
      completedAt: '2026-07-17T05:45:00.000Z',
      score: 70,
      tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 70 }],
    },
    {
      date: '2026-07-17',
      startedAt: '2026-07-18T05:30:00.000Z',
      completedAt: '2026-07-18T05:45:00.000Z',
      score: 90,
      tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 90 }],
    },
  ];

  function mockHistory(sessions) {
    readJSONFile.mockImplementation((path, defaultValue) => {
      if (String(path).includes('post-sessions')) return Promise.resolve({ sessions });
      return Promise.resolve(defaultValue);
    });
  }

  function freezeAt(utcIso, timezone) {
    settingsState.current = { timezone };
    vi.useFakeTimers();
    vi.setSystemTime(new Date(utcIso));
  }

  it('getPostSessions re-keys stored dates into the CURRENT timezone', async () => {
    freezeAt('2026-07-18T12:00:00Z', 'UTC');
    mockHistory(laHistory);
    const sessions = await getPostSessions();
    expect(sessions.map(s => s.date)).toEqual(['2026-07-17', '2026-07-18']);
    // The stored record is untouched — the derived key is a read-time view.
    expect(laHistory.map(s => s.date)).toEqual(['2026-07-16', '2026-07-17']);
  });

  it('normalizes historical LLM evaluations with explicit legacy provenance on read', async () => {
    const historicalFeedback = 'f'.repeat(2501);
    freezeAt('2026-07-18T12:00:00Z', 'UTC');
    mockHistory([{
      date: '2026-07-17',
      startedAt: '2026-07-17T12:00:00.000Z',
      score: 70,
      tasks: [{
        module: 'llm-drills', type: 'word-association', score: 70,
        evaluation: {
          overallScore: 70,
          scores: [{ score: 70, feedback: historicalFeedback }, { score: 70 }],
          summary: 'Historical response',
        },
      }],
    }]);

    const [session] = await getPostSessions();

    expect(session.tasks[0].evaluation).toMatchObject({
      overallScore: 70,
      scores: [{ score: 70, feedback: historicalFeedback }, { score: 70, feedback: '' }],
      provenance: {
        generator: { schemaVersion: 'legacy', promptVersion: 'legacy', providerId: 'legacy', model: 'legacy' },
        scorer: { kind: 'legacy', rubricVersion: 'legacy', providerId: 'legacy', model: 'legacy' },
      },
    });
  });

  it('getPostStats counts the streak and today against the new zone', async () => {
    // Under UTC the second session lands on 2026-07-18, which IS today there.
    freezeAt('2026-07-18T12:00:00Z', 'UTC');
    mockHistory(laHistory);
    const stats = await getPostStats(30);
    // The frozen LA keys would have read completedToday=false (last stored day 07-17).
    expect(stats.completedToday).toBe(true);
    expect(stats.todayScore).toBe(90);
    expect(stats.currentStreak).toBe(2);
  });

  it('the same history still reads correctly back in the original zone', async () => {
    // Nothing was rewritten, so moving the setting back restores the LA days.
    freezeAt('2026-07-18T05:45:00Z', 'America/Los_Angeles');
    mockHistory(laHistory);
    const stats = await getPostStats(30);
    expect(stats.completedToday).toBe(true);
    expect(stats.todayScore).toBe(90);
    expect(stats.currentStreak).toBe(2);
    expect(stats.lastDate).toBe('2026-07-17');
  });

  it('the from/to range filter matches the re-derived days, not the stored ones', async () => {
    freezeAt('2026-07-18T12:00:00Z', 'UTC');
    mockHistory(laHistory);
    // '2026-07-16' is nobody's day under UTC — both records moved forward one day.
    expect(await getPostSessions('2026-07-16', '2026-07-16')).toHaveLength(0);
    expect(await getPostSessions('2026-07-18', '2026-07-18')).toHaveLength(1);
  });

  it('summary=true matches exact re-derived timezone filtering and omits bulky task fields', async () => {
    freezeAt('2026-07-18T12:00:00Z', 'UTC');
    mockHistory([
      {
        id: 'la-1',
        date: '2026-07-16',
        startedAt: '2026-07-17T05:30:00.000Z',
        completedAt: '2026-07-17T05:35:00.000Z',
        durationMs: 300000,
        modules: ['mental-math'],
        score: 80,
        tasks: [{
          module: 'mental-math',
          type: 'multiplication',
          totalMs: 300000,
          questions: [{ prompt: '6x7', answered: 42, correct: true }],
          drillData: { secret: true },
        }],
      },
      {
        id: 'la-2',
        date: '2026-07-17',
        startedAt: '2026-07-18T05:30:00.000Z',
        completedAt: '2026-07-18T05:34:00.000Z',
        durationMs: 240000,
        modules: ['llm-drills'],
        score: 90,
        tasks: [{
          module: 'llm-drills',
          type: 'word-association',
          totalMs: 240000,
          responses: [{ prompt: 'sky', response: 'blue' }],
          evaluation: { overallScore: 90, scores: [{ score: 90, feedback: 'great' }] },
        }],
      },
    ]);

    expect(await getPostSessions('2026-07-16', '2026-07-16', { summary: true })).toEqual([]);
    const summaries = await getPostSessions('2026-07-18', '2026-07-18', { summary: true });
    expect(summaries).toEqual([{
      id: 'la-2',
      date: '2026-07-18',
      startedAt: '2026-07-18T05:30:00.000Z',
      completedAt: '2026-07-18T05:34:00.000Z',
      durationMs: 240000,
      modules: ['llm-drills'],
      score: 90,
      tasks: [{ type: 'word-association', totalMs: 240000 }],
    }]);
  });

  it('file backend retains extreme 2-day timezone shifts (Kiritimati +14 <-> Pago Pago -11) and midnight-start 24h completions', async () => {
    const sessions = [
      {
        // Written in Pacific/Kiritimati (+14): 2026-07-11 00:30 -> stored date 2026-07-11.
        // Read in Pacific/Pago_Pago (-11): 2026-07-09 23:30 -> derived date 2026-07-09.
        id: 'kiritimati-to-pago',
        date: '2026-07-11',
        startedAt: '2026-07-10T10:30:00.000Z',
        completedAt: '2026-07-10T10:35:00.000Z',
        durationMs: 300000,
        modules: ['mental-math'],
        score: 88,
        tasks: [{ module: 'mental-math', type: 'multiplication', totalMs: 300000, questions: [{ prompt: '6x7' }] }],
      },
      {
        // Reverse: written in Pacific/Pago_Pago (-11) -> stored date 2026-07-09;
        // read in Pacific/Kiritimati (+14) -> derived date 2026-07-11.
        id: 'pago-to-kiritimati',
        date: '2026-07-09',
        startedAt: '2026-07-10T10:30:00.000Z',
        completedAt: '2026-07-10T10:35:00.000Z',
        durationMs: 300000,
        modules: ['mental-math'],
        score: 85,
        tasks: [{ module: 'mental-math', type: 'multiplication', totalMs: 300000 }],
      },
      {
        // Started 2026-07-10T01:00Z, completed 23.5h later in Asia/Tokyo (+9) -> stored date 2026-07-11;
        // read in America/Los_Angeles (-7) -> derived date 2026-07-09.
        id: 'midnight-start-24h',
        date: '2026-07-11',
        startedAt: '2026-07-10T01:00:00.000Z',
        completedAt: '2026-07-11T00:30:00.000Z',
        durationMs: 180000,
        modules: ['llm-drills'],
        score: 92,
        tasks: [{ module: 'llm-drills', type: 'word-association', totalMs: 180000 }],
      },
    ];

    freezeAt('2026-07-12T12:00:00Z', 'Pacific/Pago_Pago');
    mockHistory(sessions);
    const pagoFull = await getPostSessions('2026-07-09', '2026-07-09');
    expect(pagoFull.map((s) => s.id)).toContain('kiritimati-to-pago');
    const pagoSummary = await getPostSessions('2026-07-09', '2026-07-09', { summary: true });
    expect(pagoSummary.find((s) => s.id === 'kiritimati-to-pago')).toEqual({
      id: 'kiritimati-to-pago',
      date: '2026-07-09',
      startedAt: '2026-07-10T10:30:00.000Z',
      completedAt: '2026-07-10T10:35:00.000Z',
      durationMs: 300000,
      modules: ['mental-math'],
      score: 88,
      tasks: [{ type: 'multiplication', totalMs: 300000 }],
    });

    freezeAt('2026-07-12T12:00:00Z', 'Pacific/Kiritimati');
    mockHistory(sessions);
    const kiritimatiFull = await getPostSessions('2026-07-11', '2026-07-11');
    expect(kiritimatiFull.map((s) => s.id)).toContain('pago-to-kiritimati');

    freezeAt('2026-07-12T12:00:00Z', 'America/Los_Angeles');
    mockHistory(sessions);
    const laFull = await getPostSessions('2026-07-09', '2026-07-09');
    expect(laFull.map((s) => s.id)).toEqual(['midnight-start-24h']);
    const laSummary = await getPostSessions('2026-07-09', '2026-07-09', { summary: true });
    expect(laSummary.map((s) => ({ id: s.id, date: s.date }))).toEqual([
      { id: 'midnight-start-24h', date: '2026-07-09' },
    ]);
  });

  it('getPostSession re-keys the single record the same way the list does', async () => {
    freezeAt('2026-07-18T12:00:00Z', 'UTC');
    mockHistory(laHistory.map((s, i) => ({ ...s, id: `s${i}` })));
    const session = await getPostSession('s1');
    expect(session.date).toBe('2026-07-18');
    expect(await getPostSession('missing')).toBeNull();
  });

  it('leaves a legacy record with no instant on its authored day', async () => {
    // Pre-timestamp history carries only a day label — there is nothing to
    // re-derive from, so it must stay put rather than vanish from the stats.
    freezeAt('2026-07-18T12:00:00Z', 'UTC');
    mockHistory([
      { date: '2026-07-18', score: 55, tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 55 }] },
    ]);
    const stats = await getPostStats(30);
    expect(stats.completedToday).toBe(true);
    expect(stats.todayScore).toBe(55);
  });

  it('marks completedToday true with null todayScore on training-only days across timezone boundaries', async () => {
    // Evening training run in Los Angeles (21:00 PDT on 2026-07-17 = 04:00 UTC on 2026-07-18).
    freezeAt('2026-07-18T05:00:00Z', 'America/Los_Angeles');
    const training = [
      { date: '2026-07-18', timestamp: '2026-07-18T04:00:00.000Z', module: 'memory', drillType: 'memory-practice', questionCount: 5, correctCount: 4, totalMs: 30000 },
    ];
    const scoredOnly = [
      { date: '2026-07-17', startedAt: '2026-07-18T04:00:00.000Z', score: 88, tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 88 }] },
    ];

    const trainingStats = await getPostStats(30, { sessions: [], training });
    expect(trainingStats.completedToday).toBe(true);
    expect(trainingStats.todayScore).toBeNull();
    expect(trainingStats.currentStreak).toBe(1);

    const scoredStats = await getPostStats(30, { sessions: scoredOnly, training: [] });
    expect(scoredStats.completedToday).toBe(true);
    expect(scoredStats.todayScore).toBe(88);

    const inactiveStats = await getPostStats(30, { sessions: [], training: [] });
    expect(inactiveStats.completedToday).toBe(false);
    expect(inactiveStats.todayScore).toBeNull();
  });
});

// =============================================================================
// resolveDrillConfig / getAdaptivePreview — adaptive integration across ALL
// math drill types (issue #2102 gap 3). The pure `adaptDrillConfig` policy is
// already exhaustively covered in postAdaptive.test.js; these tests exercise
// the INTEGRATION — real scored session history flowing through getPostStats
// -> getAdaptiveSignal -> resolveDrillConfig/getAdaptivePreview — for the
// three types that previously only had multiplication/doubling-chain covered.
// =============================================================================

describe('resolveDrillConfig — adaptive integration for serial-subtraction/powers/estimation', () => {
  const today = new Date().toISOString().split('T')[0];
  beforeEach(() => { vi.clearAllMocks(); });

  function mockAdaptiveSessions(type, accuracy, count = 3) {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) {
        return Promise.resolve({
          sessions: [{
            date: today,
            score: 55,
            tasks: Array.from({ length: count }, () => ({
              module: 'mental-math', type, score: 55, accuracy, completion: 1, questions: [],
            })),
          }],
        });
      }
      if (p.includes('post-config')) return Promise.resolve({
        adaptive: { enabled: true },
        mentalMath: {
          drillTypes: {
            powers: { progressive: false },
            'serial-subtraction': { progressive: false },
            estimation: { progressive: false },
          },
        },
      });
      return Promise.resolve(defaultValue);
    });
  }

  it('serial-subtraction: sustained high accuracy nudges MORE steps (harder)', async () => {
    mockAdaptiveSessions('serial-subtraction', 1);
    const { adaptive, config } = await resolveDrillConfig('serial-subtraction', { steps: 10 });
    expect(adaptive.reason).toBe('harder');
    expect(config.steps).toBeGreaterThan(10);
  });

  it('serial-subtraction: sustained low accuracy nudges FEWER steps (easier)', async () => {
    mockAdaptiveSessions('serial-subtraction', 0);
    const { adaptive, config } = await resolveDrillConfig('serial-subtraction', { steps: 10 });
    expect(adaptive.reason).toBe('easier');
    expect(config.steps).toBeLessThan(10);
  });

  it('powers: sustained high accuracy nudges a HIGHER max exponent (harder)', async () => {
    mockAdaptiveSessions('powers', 1);
    const { adaptive, config } = await resolveDrillConfig('powers', { maxExponent: 10 });
    expect(adaptive.reason).toBe('harder');
    expect(config.maxExponent).toBeGreaterThan(10);
  });

  it('powers: sustained low accuracy nudges a LOWER max exponent (easier)', async () => {
    mockAdaptiveSessions('powers', 0);
    const { adaptive, config } = await resolveDrillConfig('powers', { maxExponent: 10 });
    expect(adaptive.reason).toBe('easier');
    expect(config.maxExponent).toBeLessThan(10);
  });

  it('estimation: sustained high accuracy TIGHTENS tolerance (lower % = harder)', async () => {
    mockAdaptiveSessions('estimation', 1);
    const { adaptive, config } = await resolveDrillConfig('estimation', { tolerancePct: 10 });
    expect(adaptive.reason).toBe('harder');
    expect(config.tolerancePct).toBeLessThan(10);
  });

  it('estimation: sustained low accuracy WIDENS tolerance (higher % = easier)', async () => {
    mockAdaptiveSessions('estimation', 0);
    const { adaptive, config } = await resolveDrillConfig('estimation', { tolerancePct: 10 });
    expect(adaptive.reason).toBe('easier');
    expect(config.tolerancePct).toBeGreaterThan(10);
  });

  it('holds under the sample gate even with a perfect accuracy signal', async () => {
    mockAdaptiveSessions('serial-subtraction', 1, 2); // 2 samples, gate is minSamples=3
    const { adaptive, config } = await resolveDrillConfig('serial-subtraction', { steps: 10 });
    expect(adaptive.reason).toBe('insufficient-samples');
    expect(adaptive.applied).toBe(false);
    expect(config.steps).toBe(10);
  });
});

describe('getAdaptivePreview', () => {
  const today = new Date().toISOString().split('T')[0];
  beforeEach(() => { vi.clearAllMocks(); });

  it('reports enabled:false and leaves every drill unapplied when the Adaptive toggle is off', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions: [] });
      if (p.includes('post-config')) return Promise.resolve({ adaptive: { enabled: false } });
      return Promise.resolve(defaultValue);
    });
    const preview = await getAdaptivePreview();
    expect(preview.enabled).toBe(false);
    expect(preview.windowDays).toBeGreaterThan(0);
    expect(preview.thresholds.minSamples).toBeGreaterThan(0);
    expect(Object.keys(preview.drills)).toEqual(
      expect.arrayContaining(['doubling-chain', 'serial-subtraction', 'multiplication', 'powers', 'estimation'])
    );
  });

  it('previews the effective per-type nudge from recent scored performance when enabled', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) {
        return Promise.resolve({
          sessions: [{
            date: today,
            score: 55,
            tasks: Array.from({ length: 3 }, () => ({
              module: 'mental-math', type: 'multiplication', score: 55, accuracy: 1, completion: 1, questions: [],
            })),
          }],
        });
      }
      if (p.includes('post-config')) {
        return Promise.resolve({
          adaptive: { enabled: true },
          // progressive:false exercises the generic Adaptive nudge path — with the
          // ladder on (default), the preview shows the ladder rung instead (see the
          // parity describe below, issue #2099).
          mentalMath: {
            drillTypes: {
              multiplication: { maxDigits: 2, progressive: false },
              'doubling-chain': { progressive: false },
            },
          },
        });
      }
      return Promise.resolve(defaultValue);
    });
    const preview = await getAdaptivePreview();
    expect(preview.enabled).toBe(true);
    expect(preview.drills.multiplication.reason).toBe('harder');
    expect(preview.drills.multiplication.config.maxDigits).toBe(3);
    // A type with no recent samples falls back to "not enough signal yet".
    expect(preview.drills['doubling-chain'].reason).toBe('insufficient-samples');
  });
});

// =============================================================================
// submitPostSession — non-memory task types recomputed server-side, session
// score rollup, and persistence (issue #2102 gap 7). The memory-drill branch
// is already covered above; this covers math/cognitive/LLM.
// =============================================================================

describe('submitPostSession — non-memory task types', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions: [] });
      if (p.includes('post-memory-items')) return Promise.resolve({ items: [] });
      return Promise.resolve(defaultValue); // post-config.json -> baseDefaults clone
    });
  });

  it('rescores a math task server-side, ignoring client-tampered expected/correct', async () => {
    const session = await submitPostSession({
      cadence: 'daily',
      modules: ['mental-math'],
      tasks: [{
        module: 'mental-math',
        type: 'doubling-chain',
        config: { startValue: 4, steps: 2 },
        questions: [
          { prompt: '4 x 2', expected: 999, answered: 8, correct: false, responseMs: 500 },
          { prompt: '8 x 2', expected: 999, answered: 16, correct: false, responseMs: 500 },
        ],
        totalMs: 1000,
      }],
      tags: {},
    });

    const task = session.tasks[0];
    expect(task.questions[0].expected).toBe(8);
    expect(task.questions[0].correct).toBe(true);
    expect(task.accuracy).toBe(1);
    expect(task.score).toBeGreaterThan(0);
  });

  it('rescores a cognitive task server-side via scoreCognitiveDrill, ignoring client score', async () => {
    const drillData = {
      type: 'digit-span',
      config: { direction: 'forward', maxLength: 5 },
      sequences: [{ digits: [1, 2, 3], length: 3 }],
    };
    const session = await submitPostSession({
      cadence: 'daily',
      modules: ['cognitive'],
      tasks: [{
        module: 'cognitive',
        type: 'digit-span',
        drillData,
        questions: [{ index: 0, answered: '123', responseMs: 1000 }],
        score: 0, // client-sent score must be ignored — server recomputes via the answer key
        totalMs: 1000,
      }],
      tags: {},
    });

    const task = session.tasks[0];
    expect(task.questions[0].correct).toBe(true);
    expect(task.score).toBeGreaterThan(0);
  });

  it('trusts the client-computed score for LLM drill tasks (never re-scored server-side)', async () => {
    const session = await submitPostSession({
      cadence: 'daily',
      modules: ['llm-drills'],
      tasks: [llmTaskResult(87, {
        responses: [{ questionIndex: 0, response: 'church', responseMs: 3000, llmScore: 90 }],
        totalMs: 3000,
      })],
      tags: {},
    });
    expect(session.tasks[0].score).toBe(87);
  });

  it('rolls up the session score as the mean of all task scores', async () => {
    const session = await submitPostSession({
      cadence: 'daily',
      modules: ['mental-math', 'llm-drills'],
      tasks: [
        {
          module: 'mental-math', type: 'doubling-chain',
          config: { startValue: 4, steps: 1 },
          questions: [{ prompt: '4 x 2', answered: 8, responseMs: 500 }],
          totalMs: 500,
        },
        llmTaskResult(50),
      ],
      tags: {},
    });
    const expectedMean = Math.round((session.tasks[0].score + 50) / 2);
    expect(session.score).toBe(expectedMean);
  });

  it('persists the computed session via atomicWrite with the durationMs/tags rollup', async () => {
    await submitPostSession({
      cadence: 'daily',
      modules: ['mental-math'],
      tasks: [{
        module: 'mental-math', type: 'doubling-chain',
        config: { startValue: 4, steps: 1 },
        questions: [{ prompt: '4 x 2', answered: 8, responseMs: 500 }],
        totalMs: 1234,
      }],
      tags: { mood: 'focused' },
    });

    const sessionWrite = atomicWrite.mock.calls.find(([path]) => String(path).includes('post-sessions'));
    expect(sessionWrite).toBeTruthy();
    const persisted = sessionWrite[1].sessions[0];
    expect(persisted.durationMs).toBe(1234);
    expect(persisted.tags).toEqual({ mood: 'focused' });
    expect(persisted.id).toBeTruthy();
    expect(persisted.date).toBeTruthy();
  });

  it('persists the Quick plan and wall-clock actual duration separately from task duration', async () => {
    const startedAt = new Date(Date.now() - 5000).toISOString();
    const plan = {
      targetDurationSec: 300,
      estimatedDurationSec: 270,
      toleranceSec: 30,
      omittedDomains: ['imagination'],
      selectedTypes: ['doubling-chain'],
    };
    const session = await submitPostSession({
      modules: ['mental-math'],
      tasks: [{
        module: 'mental-math', type: 'doubling-chain',
        config: { startValue: 4, steps: 1 },
        questions: [{ prompt: '4 x 2', answered: 8, responseMs: 500 }],
        totalMs: 1234,
      }],
      startedAt,
      plan,
      tags: {},
    });

    expect(session.plan).toEqual(plan);
    expect(session.startedAt).toBe(startedAt);
    expect(session.actualDurationMs).toBeGreaterThanOrEqual(5000);
    expect(session.durationMs).toBe(1234);
  });
});

describe('progressive cognitive drills', () => {
  const today = new Date().toISOString().split('T')[0];
  const oldDate = new Date(Date.now() - 60 * 86400000).toISOString().split('T')[0];

  // A completed cognitive drill at `level` with a given task-level accuracy —
  // the shape getCognitiveLevelStats buckets by (accuracy-only mastery).
  function cognitiveSession(type, level, accuracy, date = today, count = 20) {
    return {
      date,
      tasks: [{
        module: 'cognitive',
        type,
        config: { level },
        accuracy,
        totalCount: count,
        questions: Array.from({ length: count }, () => ({ answered: 'x' })),
      }],
    };
  }

  function mockSessions(sessions, configOverride, training = []) {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions });
      if (p.includes('post-training-log')) return Promise.resolve({ entries: training });
      if (p.includes('post-config')) return Promise.resolve(configOverride ?? defaultValue);
      return Promise.resolve(defaultValue);
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('starts a fresh user at n-back level 0 (1-back) and stamps the rung knobs', async () => {
    mockSessions([]);
    const { config, progression } = await resolveDrillConfig('n-back', { length: 20 });
    expect(progression.level).toBe(0);
    expect(config.level).toBe(0);
    expect(config.n).toBe(1);
    expect(config.stimulusMs).toBe(2500);
  });

  it('advances a cognitive rung on sustained balanced accuracy', async () => {
    // 3 clean 1-back runs at 90% balanced accuracy → clears level 0.
    mockSessions([
      cognitiveSession('n-back', 0, 0.9),
      cognitiveSession('n-back', 0, 0.92),
      cognitiveSession('n-back', 0, 0.95),
    ]);
    const { config, progression } = await resolveDrillConfig('n-back', {});
    expect(progression.level).toBe(1);
    expect(config.n).toBe(2);
  });

  it('does not advance on high-accuracy but low-completion runs (skipped hard trials)', async () => {
    // Answered only the easy sequence (100% accuracy) but left the rest blank —
    // low completion must not bank a mastery sample (issue #2095 review).
    const lowCompletion = (level, date = today) => ({
      date,
      tasks: [{ module: 'cognitive', type: 'digit-span', config: { level }, accuracy: 1, completion: 0.25, totalCount: 4, questions: [{ answered: '1' }] }],
    });
    mockSessions([lowCompletion(0), lowCompletion(0), lowCompletion(0)]);
    const { progression } = await resolveDrillConfig('digit-span', {});
    expect(progression.level).toBe(0);
    expect(progression.levels[0]).toMatchObject({ attempts: 3, samples: 0, incompleteSamples: 3, completion: 0.25 });
  });

  it('excludes fully unanswered timed-out runs as zero-evidence attempts', async () => {
    const timedOut = {
      date: today,
      tasks: [{
        module: 'cognitive',
        type: 'stroop',
        config: { level: 0 },
        accuracy: null,
        completion: 0,
        totalCount: 10,
        questions: Array.from({ length: 10 }, (_, index) => ({ index, answered: null, responseMs: 0 })),
      }],
    };
    mockSessions([timedOut, timedOut, timedOut]);

    const { progression } = await resolveDrillConfig('stroop', {});
    expect(progression.level).toBe(0);
    expect(progression.levels[0]).toMatchObject({ attempts: 0, samples: 0, incompleteSamples: 0, completion: 0 });
  });

  it('speed-gated cognitive rungs require enough fast exact-rung runs', async () => {
    const timedSession = (avgResponseMs) => ({
      date: today,
      tasks: [{
        module: 'cognitive',
        type: 'stroop',
        config: { level: 0 },
        accuracy: 0.95,
        completion: 1,
        avgResponseMs,
        totalCount: 10,
        questions: Array.from({ length: 10 }, (_, index) => ({ index, answered: 'blue', responseMs: avgResponseMs })),
      }],
    });

    mockSessions([timedSession(1700), timedSession(1700), timedSession(1700)]);
    const slow = await resolveDrillConfig('stroop', {});
    expect(slow.progression.level).toBe(0);
    expect(slow.progression.decision).toMatchObject({ action: 'hold', reasons: ['speed'] });

    mockSessions([timedSession(1000), timedSession(1100), timedSession(1200)]);
    const fast = await resolveDrillConfig('stroop', {});
    expect(fast.progression.level).toBe(1);
    expect(fast.config).toMatchObject({ incongruentPct: 65, count: 12 });
  });

  it('does not advance when accuracy is below the mastery bar', async () => {
    mockSessions([
      cognitiveSession('n-back', 0, 0.6),
      cognitiveSession('n-back', 0, 0.7),
      cognitiveSession('n-back', 0, 0.5),
    ]);
    const { progression } = await resolveDrillConfig('n-back', {});
    expect(progression.level).toBe(0);
  });

  it('never demotes below the earned floor when the window aged out', async () => {
    mockSessions([
      cognitiveSession('digit-span', 3, 0.9, oldDate),
      cognitiveSession('digit-span', 3, 0.95, oldDate),
      cognitiveSession('digit-span', 3, 0.9, oldDate),
    ]);
    const { progression, config } = await resolveDrillConfig('digit-span', {});
    expect(progression.level).toBe(3);
    expect(progression.floorLevel).toBe(3);
    expect(config.direction).toBe('backward');
  });

  it('passes config through unchanged when the drill Progressive toggle is off', async () => {
    mockSessions([], { cognitive: { drillTypes: { 'n-back': { progressive: false } } } });
    const { config, progression } = await resolveDrillConfig('n-back', { n: 3, stimulusMs: 1200 });
    expect(progression == null).toBe(true);
    expect(config).toEqual({ n: 3, stimulusMs: 1200 });
  });

  it('reaction-time has no ladder — always passes config through', async () => {
    mockSessions([]);
    const { config, progression } = await resolveDrillConfig('reaction-time', { mode: 'choice' });
    expect(progression == null).toBe(true);
    expect(config).toEqual({ mode: 'choice' });
  });

  it('mental-rotation progression stamps transformation and visual-complexity knobs', async () => {
    mockSessions([]);
    const { config, progression } = await resolveDrillConfig('mental-rotation', {});
    expect(progression.label).toContain('90°');
    expect(config).toMatchObject({ level: 0, rotationComplexity: 1, optionCount: 2 });
  });

  it('generateDrill stamps the resolved level into the generated cognitive config', async () => {
    mockSessions([]);
    const { config } = await resolveDrillConfig('n-back', { length: 12 });
    const drill = generateDrill('n-back', config);
    expect(drill.config.level).toBe(0);
    expect(drill.config.n).toBe(1);
  });

  it('getCognitiveProgress separates per-level history (n=2 vs n=3 recoverable)', async () => {
    mockSessions([
      cognitiveSession('n-back', 1, 0.9),
      cognitiveSession('n-back', 1, 0.95),
      cognitiveSession('n-back', 1, 0.92),
    ]);
    const progress = await getCognitiveProgress();
    expect(progress['n-back'].level).toBe(2); // level-1 mastered → sits on level 2
    expect(progress['n-back'].levels[1].mastered).toBe(true);
    expect(progress['n-back'].levels[2].mastered).toBe(false);
    // Every laddered type reports; reaction-time is absent.
    expect(Object.keys(progress).sort()).toEqual(['digit-span', 'flanker', 'go-no-go', 'mental-rotation', 'n-back', 'schulte-table', 'stroop', 'task-switching']);
  });

  it('uses authoritative training accuracy and latency instead of raw totals', async () => {
    const training = Array.from({ length: 3 }, (_, index) => ({
      id: `go-no-go-${index}`,
      runId: `run-${index}`,
      date: today,
      timestamp: `${today}T12:00:00.000Z`,
      module: 'cognitive',
      drillType: 'go-no-go',
      difficulty: { level: 0 },
      questionCount: 20,
      correctCount: 16,
      accuracy: 0.5,
      completion: 1,
      avgResponseMs: 300,
      totalMs: 30000,
    }));
    mockSessions([], undefined, training);

    const progress = await getCognitiveProgress();
    expect(progress['go-no-go'].level).toBe(0);
    expect(progress['go-no-go'].levels[0]).toMatchObject({ accuracy: 0.5, avgResponseMs: 300, mastered: false });
  });

  it('difficulty stamp survives submitPostSession (stored task carries config.level)', async () => {
    mockSessions([]);
    const { config } = await resolveDrillConfig('schulte-table', {});
    const drill = generateDrill('schulte-table', config);
    // Client submits the served drill's config (with level) + drillData.
    const questions = drill.cells.map((_, i) => ({ index: i, answered: i + 1, responseMs: 500 }));
    const session = await submitPostSession({
      modules: ['cognitive'],
      tasks: [{ module: 'cognitive', type: 'schulte-table', config: drill.config, drillData: drill, questions, totalMs: 5000 }],
    });
    const stored = session.tasks[0];
    expect(stored.config.level).toBe(0);
    expect(Number.isFinite(stored.accuracy)).toBe(true);
  });
});

describe('benchmark session isolation in getPostStats and getPostRecommendations', () => {
  const benchmarkMeta = (overrides = {}) => ({
    protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
    protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
    scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
    formId: 'a',
    ...overrides,
  });

  const lowBenchmarkSession = (date, meta = benchmarkMeta()) => ({
    id: `bench-${date}-${meta.scorerVersion}`,
    date,
    startedAt: `${date}T10:00:00.000Z`,
    completedAt: `${date}T10:04:00.000Z`,
    durationMs: 240000,
    score: 25,
    benchmark: meta,
    tasks: [
      {
        module: 'mental-math',
        type: 'doubling-chain',
        config: { startValue: 5, steps: 8 },
        score: 20,
        accuracy: 0.2,
        completion: 1,
        totalCount: 8,
      },
      {
        module: 'cognitive',
        type: 'task-switching',
        config: { seed: 'post-foundation-a', count: 12, ruleCount: 2, switchRatePct: 50, cueStimulusIntervalMs: 700, incongruentPct: 50, responseDeadlineMs: 2200 },
        score: 30,
        accuracy: 0.3,
        completion: 1,
        totalCount: 12,
      },
    ],
  });

  beforeEach(() => {
    vi.clearAllMocks();
    settingsState.current = { timezone: 'UTC' };
  });

  afterEach(() => {
    vi.useRealTimers();
    settingsState.current = { timezone: 'UTC' };
  });

  it('credits streak and completedToday on a benchmark-only day while excluding benchmark tasks from drill/module stats', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T15:00:00.000Z'));
    const benchmark = lowBenchmarkSession('2026-12-31');

    const stats = await getPostStats(30, { sessions: [benchmark], training: [] });
    expect(stats.completedToday).toBe(true);
    expect(stats.currentStreak).toBe(1);
    expect(stats.longestStreak).toBe(1);
    expect(stats.lastDate).toBe('2026-12-31');
    expect(stats.sessionCount).toBe(1);
    expect(stats.overall).toBeNull();
    expect(stats.byModule).toEqual({});
    expect(stats.byDrill).toEqual({});
    expect(stats.byDrillCount).toEqual({});
    expect(stats.byDrillAccuracy).toEqual({});
    expect(stats.byDrillCompletion).toEqual({});
    expect(stats.evidenceByDrillCount).toEqual({});
    expect(stats.evidenceByDrillAccuracy).toEqual({});
    expect(stats.evidenceByDrillCompletion).toEqual({});
  });

  it('computes getPostStats accuracy and module scores from non-benchmark sessions only when mixed with compatible and legacy benchmarks', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T15:00:00.000Z'));
    const trainingSession = {
      id: 'train-1',
      date: '2026-12-30',
      startedAt: '2026-12-30T10:00:00.000Z',
      completedAt: '2026-12-30T10:05:00.000Z',
      durationMs: 300000,
      score: 92,
      tasks: [
        {
          module: 'mental-math',
          type: 'doubling-chain',
          config: { level: 3, steps: 10 },
          score: 92,
          accuracy: 0.92,
          completion: 1,
          totalCount: 10,
        },
      ],
    };

    const stats = await getPostStats(30, {
      sessions: [
        trainingSession,
        lowBenchmarkSession('2026-12-31', benchmarkMeta()),
        lowBenchmarkSession('2026-12-31', benchmarkMeta({ scorerVersion: 'post-deterministic-v1' })),
      ],
      training: [],
    });

    expect(stats.completedToday).toBe(true);
    expect(stats.currentStreak).toBe(2);
    expect(stats.sessionCount).toBe(3);
    expect(stats.overall).toBe(92);
    expect(stats.byModule).toEqual({ 'mental-math': 92 });
    expect(stats.byDrill).toEqual({ 'mental-math:doubling-chain': 92 });
    expect(stats.byDrillCount).toEqual({ 'mental-math:doubling-chain': 1 });
    expect(stats.byDrillAccuracy).toEqual({ 'mental-math:doubling-chain': 0.92 });
    expect(stats.evidenceByDrillCount).toEqual({ 'mental-math:doubling-chain': 1 });
    expect(stats.evidenceByDrillAccuracy).toEqual({ 'mental-math:doubling-chain': 0.92 });
  });

  it('does not push doubling-chain or task-switching into weakest-skill recommendations from a low-scoring benchmark', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T15:00:00.000Z'));
    readJSONFile.mockImplementation((path, defaultValue) => {
      if (String(path).includes('post-config')) {
        return Promise.resolve({
          mentalMath: { enabled: true, drillTypes: { 'doubling-chain': { enabled: true }, estimation: { enabled: true } } },
          cognitive: { enabled: true, drillTypes: { 'task-switching': { enabled: true } } },
        });
      }
      return Promise.resolve(defaultValue);
    });

    const history = {
      sessions: [
        {
          id: 'train-est',
          date: '2026-12-30',
          startedAt: '2026-12-30T10:00:00.000Z',
          completedAt: '2026-12-30T10:05:00.000Z',
          durationMs: 300000,
          score: 65,
          tasks: [
            {
              module: 'mental-math',
              type: 'estimation',
              config: { level: 0, tolerancePct: 20 },
              score: 65,
              accuracy: 0.65,
              completion: 1,
              totalCount: 5,
            },
          ],
        },
        lowBenchmarkSession('2026-12-31'),
      ],
      training: [],
    };

    const { recommendations } = await getPostRecommendations({ history });
    const weakRec = recommendations.find((rec) => rec.kind === 'weak-skill');
    expect(weakRec?.drillType).not.toBe('doubling-chain');
    expect(weakRec?.drillType).not.toBe('task-switching');
    expect(
      recommendations.some((rec) => rec.kind === 'weak-skill' && ['doubling-chain', 'task-switching'].includes(rec.drillType)),
    ).toBe(false);
  });
});
