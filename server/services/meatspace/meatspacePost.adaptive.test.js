import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readJSONFile } from '../../lib/fileUtils.js';
import { submitPostSession, getMultiplicationProgress, getPostSessions, deriveTaskAccuracy, deriveTaskCompletion } from './meatspacePost.js';
import { getPostStats } from './meatspacePostStats.js';
import { loadPostHistory } from './postSessionHistory.js';
import { resolveDrillConfig, getAdaptivePreview, getAdaptiveSignal } from './meatspacePostAdaptive.js';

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
// PROGRESSIVE MULTIPLICATION — resolveDrillConfig / getMultiplicationProgress
// =============================================================================

describe('resolveDrillConfig — progressive multiplication', () => {
  const today = new Date().toISOString().split('T')[0];

  // Build a session with `n` answered multiplication questions at `level`, all
  // correct and fast (so the level clears the mastery bar).
  function masteredSession(level, n = 14, responseMs = 2500, date = today) {
    return {
      date,
      tasks: [{
        module: 'mental-math',
        type: 'multiplication',
        config: { level },
        questions: Array.from({ length: n }, () => ({ answered: 1, correct: true, responseMs })),
      }],
    };
  }

  // A date well outside the mastery window (60 days ago).
  const oldDate = new Date(Date.now() - 60 * 86400000).toISOString().split('T')[0];

  function mockSessions(sessions, configOverride) {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions });
      if (p.includes('post-config')) return Promise.resolve(configOverride ?? defaultValue);
      return Promise.resolve(defaultValue);
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    settingsState.current = { timezone: 'UTC' };
  });

  it('starts a fresh user at level 0 (single×single) and strips maxDigits', async () => {
    mockSessions([]);
    const { config, progression } = await resolveDrillConfig('multiplication', { count: 10, maxDigits: 2 });
    expect(progression).toBeTruthy();
    expect(progression.level).toBe(0);
    expect(config.level).toBe(0);
    expect(config.factors).toEqual([1, 1]);
    expect(config.maxDigits).toBeUndefined();
    expect(config.count).toBe(10);
  });

  it('advances to the next rung once the current one is speed-mastered', async () => {
    mockSessions([masteredSession(0)]);
    const { progression, config } = await resolveDrillConfig('multiplication', { count: 10 });
    expect(progression.level).toBe(1);
    expect(config.factors).toEqual([1, 2]);
  });

  it('does not advance when the level is accurate but too slow', async () => {
    mockSessions([masteredSession(0, 14, 60000)]);
    const { progression } = await resolveDrillConfig('multiplication', { count: 10 });
    expect(progression.level).toBe(0);
  });

  it('passes config through unchanged when progressive is turned off', async () => {
    mockSessions([], { mentalMath: { drillTypes: { multiplication: { progressive: false } } } });
    const { config, progression } = await resolveDrillConfig('multiplication', { count: 10, maxDigits: 2 });
    expect(progression == null).toBe(true);
    expect(config.maxDigits).toBe(2);
    expect(config.factors).toBeUndefined();
  });

  it('does not demote to level 0 when the earned rung aged out of the window', async () => {
    // The user mastered level 2 sixty days ago and hasn't practiced since, so the
    // windowed mastery buckets are empty — but the all-time floor keeps them at 2
    // instead of snapping back to single-digit × single-digit.
    mockSessions([masteredSession(2, 14, 2500, oldDate)]);
    const { progression, config } = await resolveDrillConfig('multiplication', { count: 10 });
    expect(progression.level).toBe(2);
    expect(progression.floorLevel).toBe(2);
    expect(config.factors).toEqual([1, 1, 1]);
  });

  it('includes legacy ISO sessions whose user-local day is at the window edge', async () => {
    settingsState.current = { timezone: 'Asia/Tokyo' };
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-18T00:30:00.000Z'));
    mockSessions([masteredSession(0, 14, 2500, '2026-06-17T15:30:00.000Z')]);

    const progression = await getMultiplicationProgress();
    expect(progression.level).toBe(1);
  });

  it('getMultiplicationProgress exposes the full ladder + thresholds', async () => {
    mockSessions([masteredSession(0)]);
    const progress = await getMultiplicationProgress();
    expect(progress.level).toBe(1);
    expect(Array.isArray(progress.levels)).toBe(true);
    expect(progress.levels[0].mastered).toBe(true);
    expect(progress.thresholds.minSamples).toBeGreaterThan(0);
    expect(progress.windowDays).toBeGreaterThan(0);
  });
});

describe('resolveDrillConfig — progressive Powers mastery attribution', () => {
  const today = new Date().toISOString().split('T')[0];

  function mockPowersQuestions(prompt) {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({
        sessions: [{
          date: today,
          tasks: [{
            module: 'mental-math',
            type: 'powers',
            config: { level: 1 },
            questions: Array.from({ length: 14 }, () => ({
              prompt, answered: 1, correct: true, responseMs: 1000,
            })),
          }],
        }],
      });
      return Promise.resolve(defaultValue);
    });
  }

  beforeEach(() => vi.clearAllMocks());

  it('does not let lower-rung review questions master the current technique', async () => {
    mockPowersQuestions('2^8');
    const { progression } = await resolveDrillConfig('powers', { count: 8 });
    expect(progression.level).toBe(1);
    expect(progression.levels[0].samples).toBe(14);
    expect(progression.levels[1].samples).toBe(0);
  });

  it('advances when questions covered by the current technique clear mastery', async () => {
    mockPowersQuestions('3^4');
    const { progression } = await resolveDrillConfig('powers', { count: 8 });
    expect(progression.level).toBe(2);
    expect(progression.levels[1].samples).toBe(14);
  });
});

// =============================================================================
// ADAPTIVE PREVIEW / resolveDrillConfig PARITY — multiplication (issue #2099, fix #2)
//
// getAdaptivePreview used to always build multiplication's preview off the
// generic maxDigits Adaptive knob, even though resolveDrillConfig hands
// multiplication's difficulty entirely to the progressive ladder whenever
// `progressive !== false` (the default) — so the previewed maxDigits
// adjustment could never actually apply. This locks the two functions'
// multiplication branch in parity for both progressive modes.
// =============================================================================

describe('getAdaptivePreview — multiplication parity with resolveDrillConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve(defaultValue);
    });
  });

  it('previews the progressive ladder rung (not a maxDigits knob) when progressive is on (the default)', async () => {
    const preview = await getAdaptivePreview();
    const resolved = await resolveDrillConfig('multiplication', { count: 10, maxDigits: 2 });

    expect(preview.drills.multiplication.ladder).toBe(true);
    // Same rung resolveDrillConfig would actually generate a drill at.
    expect(preview.drills.multiplication.level).toBe(resolved.progression.level);
    expect(preview.drills.multiplication.factors).toEqual(resolved.progression.factors);
    // The generic Adaptive maxDigits field must NOT be present — showing it
    // would advertise an adjustment resolveDrillConfig will never apply.
    expect(preview.drills.multiplication.field).toBeUndefined();
    expect(preview.drills.multiplication.to).toBeUndefined();
  });

  it('previews the maxDigits Adaptive knob when progressive is turned off', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions: [] });
      if (p.includes('post-config')) {
        return Promise.resolve({ mentalMath: { drillTypes: { multiplication: { progressive: false } } } });
      }
      return Promise.resolve(defaultValue);
    });

    const preview = await getAdaptivePreview();
    const resolved = await resolveDrillConfig('multiplication', { count: 10, maxDigits: 2 });

    // No live adaptation without scored history, but the field/shape must
    // match the maxDigits knob resolveDrillConfig's Adaptive branch would use
    // — not the ladder shape.
    expect(preview.drills.multiplication.ladder).toBeUndefined();
    expect(preview.drills.multiplication.field).toBe('maxDigits');
    expect(resolved.progression == null).toBe(true);
    expect(resolved.config.maxDigits).toBe(2);
  });

  it('doubling-chain previews the progressive ladder by default and generic Adaptive when progressive is off', async () => {
    const defaultPreview = await getAdaptivePreview();
    expect(defaultPreview.drills['doubling-chain'].ladder).toBe(true);
    expect(defaultPreview.drills['doubling-chain'].value).toBe(4);

    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions: [] });
      if (p.includes('post-config')) {
        return Promise.resolve({ mentalMath: { drillTypes: { 'doubling-chain': { progressive: false } } } });
      }
      return Promise.resolve(defaultValue);
    });
    const manualPreview = await getAdaptivePreview();
    expect(manualPreview.drills['doubling-chain'].field).toBe('steps');
    expect(manualPreview.drills['doubling-chain'].ladder).toBeUndefined();
  });
});

// =============================================================================
// PROGRESSIVE APPLIED NUMERACY & NUMERIC MATH LADDERS + SIGNAL/PREVIEW PARITY
// =============================================================================

describe('resolveDrillConfig — progressive applied-numeracy ladder', () => {
  const today = new Date().toISOString().split('T')[0];

  function numeracySessions(difficulties, accuracy = 0.9, completion = 1) {
    return [{
      date: today,
      tasks: difficulties.map((difficulty) => ({
        module: 'mental-math',
        type: 'applied-numeracy',
        config: { difficulty },
        accuracy,
        completion,
        questions: [],
      })),
    }];
  }

  function mockState({ sessions = [], training = [], configOverride } = {}) {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions });
      if (p.includes('post-training-log')) return Promise.resolve({ entries: training });
      if (p.includes('post-config')) return Promise.resolve(configOverride ?? defaultValue);
      return Promise.resolve(defaultValue);
    });
  }

  beforeEach(() => vi.clearAllMocks());

  it('starts at difficulty 1 and advances to 2 and 3 after meeting mastery thresholds', async () => {
    mockState({ sessions: [] });
    const level1 = await resolveDrillConfig('applied-numeracy', { count: 5, difficulty: 3 });
    expect(level1.config.difficulty).toBe(1);
    expect(level1.progression.difficulty).toBe(1);
    expect(level1.progression.atHardest).toBe(false);

    // 3 mastered runs at difficulty 1 → advances to difficulty 2.
    mockState({ sessions: numeracySessions([1, 1, 1]) });
    const level2 = await resolveDrillConfig('applied-numeracy', { count: 5 });
    expect(level2.config.difficulty).toBe(2);
    expect(level2.progression.difficulty).toBe(2);
    expect(level2.progression.levels[0].mastered).toBe(true);

    // 3 mastered runs at difficulty 1 and 3 at difficulty 2 → advances to difficulty 3.
    mockState({ sessions: numeracySessions([1, 1, 1, 2, 2, 2]) });
    const level3 = await resolveDrillConfig('applied-numeracy', { count: 5 });
    expect(level3.config.difficulty).toBe(3);
    expect(level3.progression.difficulty).toBe(3);
    expect(level3.progression.atHardest).toBe(true);

    // Preview matches live resolveDrillConfig.
    const preview = await getAdaptivePreview();
    expect(preview.drills['applied-numeracy'].ladder).toBe(true);
    expect(preview.drills['applied-numeracy'].difficulty).toBe(3);
    expect(preview.drills['applied-numeracy'].levels.map(r => r.level)).toEqual([0, 1, 2]);
    expect(preview.drills['applied-numeracy'].levels.map(r => r.difficulty)).toEqual([1, 2, 3]);
  });

  it('preserves manual difficulty when progressive is turned off', async () => {
    mockState({
      sessions: numeracySessions([1, 1, 1]),
      configOverride: { mentalMath: { drillTypes: { 'applied-numeracy': { progressive: false, difficulty: 3 } } } },
    });
    const resolved = await resolveDrillConfig('applied-numeracy', { count: 5, difficulty: 3 });
    expect(resolved.progression == null).toBe(true);
    expect(resolved.config.difficulty).toBe(3);

    const preview = await getAdaptivePreview();
    expect(preview.drills['applied-numeracy']).toBeNull();
  });
});

describe('resolveDrillConfig — progressive doubling-chain, serial-subtraction, and estimation ladders', () => {
  const today = new Date().toISOString().split('T')[0];

  function mockState({ sessions = [], training = [], configOverride } = {}) {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions });
      if (p.includes('post-training-log')) return Promise.resolve({ entries: training });
      if (p.includes('post-config')) return Promise.resolve(configOverride ?? defaultValue);
      return Promise.resolve(defaultValue);
    });
  }

  beforeEach(() => vi.clearAllMocks());

  it('advances doubling-chain across consecutive mastered rungs up to steps=16', async () => {
    const sessions = [];
    const expectedSteps = [4, 6, 8, 10, 12, 14, 16];
    for (let level = 0; level < expectedSteps.length; level++) {
      mockState({ sessions });
      const { config, progression } = await resolveDrillConfig('doubling-chain', { steps: 8 });
      expect(config.steps).toBe(expectedSteps[level]);
      expect(config.level).toBe(level);
      expect(progression.level).toBe(level);

      const preview = await getAdaptivePreview();
      expect(preview.drills['doubling-chain'].ladder).toBe(true);
      expect(preview.drills['doubling-chain'].value).toBe(expectedSteps[level]);

      // Master this rung with 3 qualifying runs.
      sessions.push({
        date: today,
        tasks: Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'doubling-chain',
          config: { level, steps: expectedSteps[level] },
          accuracy: 0.95,
          completion: 1,
          questions: [],
        })),
      });
    }
    mockState({ sessions });
    const atTop = await resolveDrillConfig('doubling-chain', { steps: 8 });
    expect(atTop.config.steps).toBe(16);
    expect(atTop.progression.atHardest).toBe(true);
    expect(atTop.progression.currentMastered).toBe(true);
  });

  it('advances serial-subtraction across consecutive mastered composite rungs up to steps=20', async () => {
    const sessions = [];
    const expectedSteps = [5, 7, 9, 11, 13, 15, 17, 19, 20];
    const seenSubtrahends = new Set();
    for (let level = 0; level < expectedSteps.length; level++) {
      mockState({ sessions });
      const { config, progression } = await resolveDrillConfig('serial-subtraction', { steps: 10, subtrahend: 7, startRange: [100, 200] });
      expect(config.steps).toBe(expectedSteps[level]);
      expect(config.subtrahend).toBe(progression.config.subtrahend);
      expect(config.startRange).toEqual(progression.config.startRange);
      expect(config.startRange[0]).toBeGreaterThanOrEqual(config.steps * config.subtrahend);
      expect(progression.level).toBe(level);
      seenSubtrahends.add(config.subtrahend);

      sessions.push({
        date: today,
        tasks: Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'serial-subtraction',
          config: { level, steps: config.steps, subtrahend: config.subtrahend },
          accuracy: 1,
          completion: 1,
          questions: [],
        })),
      });
    }
    expect(seenSubtrahends.size).toBeGreaterThanOrEqual(4);
    mockState({ sessions });
    const atTop = await resolveDrillConfig('serial-subtraction', { steps: 10, subtrahend: 7, startRange: [100, 200] });
    expect(atTop.config.steps).toBe(20);
    expect(atTop.progression.atHardest).toBe(true);
    expect(atTop.progression.currentMastered).toBe(true);
  });

  it('preserves manual steps, subtrahend, and startRange for serial-subtraction when progressive is off', async () => {
    mockState({
      sessions: [],
      configOverride: {
        mentalMath: {
          drillTypes: {
            'serial-subtraction': { enabled: true, progressive: false, steps: 12, subtrahend: 7, startRange: [100, 200] },
          },
        },
      },
    });
    const manual = { steps: 12, subtrahend: 7, startRange: [100, 200] };
    const resolved = await resolveDrillConfig('serial-subtraction', manual);
    expect(resolved.progression).toBeUndefined();
    expect(resolved.config).toEqual(manual);
  });

  it('advances estimation across consecutive mastered rungs down to tolerancePct=3', async () => {
    const sessions = [];
    const expectedTolerances = [20, 17, 14, 11, 8, 5, 3];
    for (let level = 0; level < expectedTolerances.length; level++) {
      mockState({ sessions });
      const { config, progression } = await resolveDrillConfig('estimation', { count: 5, tolerancePct: 10 });
      expect(config.tolerancePct).toBe(expectedTolerances[level]);
      expect(progression.level).toBe(level);

      sessions.push({
        date: today,
        tasks: Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'estimation',
          config: { level, tolerancePct: expectedTolerances[level] },
          accuracy: 0.95,
          completion: 1,
          questions: [],
        })),
      });
    }
    mockState({ sessions });
    const atTop = await resolveDrillConfig('estimation', { count: 5, tolerancePct: 10 });
    expect(atTop.config.tolerancePct).toBe(3);
    expect(atTop.progression.atHardest).toBe(true);
    expect(atTop.progression.currentMastered).toBe(true);
  });

  it('honors manual steps and tolerancePct when progressive is turned off for numeric math ladders', async () => {
    mockState({
      sessions: [],
      configOverride: {
        mentalMath: {
          drillTypes: {
            'doubling-chain': { progressive: false, steps: 12 },
            'serial-subtraction': { progressive: false, steps: 15 },
            'estimation': { progressive: false, tolerancePct: 7 },
          },
        },
      },
    });

    const doubling = await resolveDrillConfig('doubling-chain', { steps: 12 });
    expect(doubling.progression == null).toBe(true);
    expect(doubling.config.steps).toBe(12);

    const subtraction = await resolveDrillConfig('serial-subtraction', { steps: 15 });
    expect(subtraction.progression == null).toBe(true);
    expect(subtraction.config.steps).toBe(15);

    const estimation = await resolveDrillConfig('estimation', { count: 5, tolerancePct: 7 });
    expect(estimation.progression == null).toBe(true);
    expect(estimation.config.tolerancePct).toBe(7);
  });

  it('getAdaptivePreview and getAdaptiveSignal return identical accuracy, sample count, and completion when training entries exist', async () => {
    mockState({
      sessions: [{
        date: today,
        score: 70,
        tasks: [{
          module: 'mental-math',
          type: 'doubling-chain',
          score: 70,
          accuracy: 0.8,
          completion: 0.5,
          questions: [],
        }],
      }],
      training: [
        {
          id: 'tr-1',
          date: today,
          timestamp: `${today}T10:00:00.000Z`,
          module: 'mental-math',
          drillType: 'doubling-chain',
          questionCount: 8,
          correctCount: 8,
          accuracy: 1,
          completion: 1,
          totalMs: 12000,
        },
        {
          id: 'tr-2',
          date: today,
          timestamp: `${today}T11:00:00.000Z`,
          module: 'mental-math',
          drillType: 'doubling-chain',
          questionCount: 8,
          correctCount: 8,
          accuracy: 1,
          completion: 1,
          totalMs: 11000,
        },
      ],
      configOverride: {
        adaptive: { enabled: true },
        mentalMath: { drillTypes: { 'doubling-chain': { steps: 8, progressive: false } } },
      },
    });

    const [signal, preview, live] = await Promise.all([
      getAdaptiveSignal('doubling-chain'),
      getAdaptivePreview(),
      resolveDrillConfig('doubling-chain', { steps: 8 }),
    ]);

    expect(signal.samples).toBe(3);
    expect(signal.score).toBe(93);
    expect(signal.completion).toBeCloseTo(2.5 / 3, 5);

    expect(preview.drills['doubling-chain'].samples).toBe(signal.samples);
    expect(preview.drills['doubling-chain'].score).toBe(signal.score);
    expect(preview.drills['doubling-chain'].completion).toBeCloseTo(signal.completion, 5);
    expect(preview.drills['doubling-chain'].to).toBe(live.adaptive.to);
    expect(preview.drills['doubling-chain'].reason).toBe(live.adaptive.reason);
  });

  it('getAdaptivePreview matches resolveDrillConfig for progressive math ladders in normal and soft recovery states', async () => {
    // Normal state at rung 2 (stamped floorLevel 2, accuracy above recovery bar).
    mockState({
      sessions: [{
        date: today,
        tasks: Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'doubling-chain',
          config: { level: 2, steps: 8 },
          accuracy: 0.75,
          completion: 1,
          questions: [],
        })),
      }],
    });
    const [normalPreview, normalLive] = await Promise.all([
      getAdaptivePreview(),
      resolveDrillConfig('doubling-chain', { steps: 8 }),
    ]);
    expect(normalLive.progression.level).toBe(2);
    expect(normalLive.progression.floorLevel).toBe(2);
    expect(normalLive.progression.recovery).toEqual({ active: false, fromLevel: null, thresholdAccuracy: 0.5, reprobe: false });
    expect(normalPreview.drills['doubling-chain'].level).toBe(normalLive.progression.level);
    expect(normalPreview.drills['doubling-chain'].value).toBe(normalLive.config.steps);
    expect(normalPreview.drills['doubling-chain'].recovery).toEqual(normalLive.progression.recovery);

    // Recovery state at rung 2 (3 runs at <= 50% accuracy -> steps down to rung 1 / 6 steps, floorLevel remains 2).
    mockState({
      sessions: [{
        date: today,
        tasks: Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'doubling-chain',
          config: { level: 2, steps: 8 },
          accuracy: 0.4,
          completion: 1,
          questions: [],
        })),
      }],
    });
    const [recoveryPreview, recoveryLive] = await Promise.all([
      getAdaptivePreview(),
      resolveDrillConfig('doubling-chain', { steps: 8 }),
    ]);
    expect(recoveryLive.progression.level).toBe(1);
    expect(recoveryLive.progression.floorLevel).toBe(2);
    expect(recoveryLive.config.steps).toBe(6);
    expect(recoveryLive.progression.recovery).toEqual({
      active: true,
      fromLevel: 2,
      thresholdAccuracy: 0.5,
      reprobe: false,
      progress: {
        completedSamples: 0,
        requiredSamples: 3,
        remainingSamples: 3,
        accuracy: null,
        exitAccuracy: 0.9,
        failedReprobes: 0,
      },
    });
    expect(recoveryPreview.drills['doubling-chain'].level).toBe(recoveryLive.progression.level);
    expect(recoveryPreview.drills['doubling-chain'].floorLevel).toBe(recoveryLive.progression.floorLevel);
    expect(recoveryPreview.drills['doubling-chain'].value).toBe(recoveryLive.config.steps);
    expect(recoveryPreview.drills['doubling-chain'].recovery).toEqual(recoveryLive.progression.recovery);
  });

  it('exercises full soft-recovery loop via generated drills: failure at earned rung -> generated easier drills -> successes -> earned-rung re-probe (pass & fail backoff)', async () => {
    const makeTask = (config, accuracy) => ({
      module: 'mental-math',
      type: 'doubling-chain',
      config: { ...config },
      accuracy,
      completion: 1,
      questions: [],
    });

    // Learner previously mastered rung 1, then failed 3 runs at earned rung 2.
    const baseSessions = [
      {
        date: today,
        tasks: Array.from({ length: 3 }, () => makeTask({ level: 1, steps: 6 }, 0.95)),
      },
      {
        date: today,
        tasks: Array.from({ length: 3 }, () => makeTask({ level: 2, steps: 8 }, 0.3)),
      },
    ];
    mockState({ sessions: baseSessions });

    // Step 1: generator enters recovery and serves rung 1 (6 steps) while preserving floorLevel 2.
    const r1 = await resolveDrillConfig('doubling-chain', {});
    expect(r1.config).toEqual({ level: 1, steps: 6 });
    expect(r1.progression.floorLevel).toBe(2);
    expect(r1.progression.recovery).toEqual({
      active: true,
      fromLevel: 2,
      thresholdAccuracy: 0.5,
      reprobe: false,
      progress: {
        completedSamples: 0,
        requiredSamples: 3,
        remainingSamples: 3,
        accuracy: null,
        exitAccuracy: 0.9,
        failedReprobes: 0,
      },
    });

    // Step 2: complete 2 generated rung-1 drills successfully -> still serves rung 1 (no premature ping-pong).
    const afterTwoSuccesses = [
      ...baseSessions,
      { date: today, tasks: [makeTask(r1.config, 0.95)] },
      { date: today, tasks: [makeTask(r1.config, 0.95)] },
    ];
    mockState({ sessions: afterTwoSuccesses });
    const r2 = await resolveDrillConfig('doubling-chain', {});
    expect(r2.config).toEqual({ level: 1, steps: 6 });
    expect(r2.progression.floorLevel).toBe(2);
    expect(r2.progression.recovery.active).toBe(true);
    expect(r2.progression.recovery.progress).toEqual({
      completedSamples: 2,
      requiredSamples: 3,
      remainingSamples: 1,
      accuracy: 0.95,
      exitAccuracy: 0.9,
      failedReprobes: 0,
    });

    // Step 3: complete 3rd generated rung-1 drill successfully -> generator serves earned rung-2 re-probe!
    const afterThreeSuccesses = [
      ...afterTwoSuccesses,
      { date: today, tasks: [makeTask(r2.config, 0.95)] },
    ];
    mockState({ sessions: afterThreeSuccesses });
    const [probePreview, probeLive] = await Promise.all([
      getAdaptivePreview(),
      resolveDrillConfig('doubling-chain', {}),
    ]);
    expect(probeLive.config).toEqual({ level: 2, steps: 8 });
    expect(probeLive.progression.floorLevel).toBe(2);
    expect(probeLive.progression.recovery).toEqual({ active: false, fromLevel: null, thresholdAccuracy: 0.5, reprobe: true });
    expect(probePreview.drills['doubling-chain'].level).toBe(2);
    expect(probePreview.drills['doubling-chain'].recovery).toEqual(probeLive.progression.recovery);

    // Step 4A (probe succeeds at 80%): stays on rung 2 even though cumulative 30-day accuracy is still 42.5% (<= 50%).
    mockState({
      sessions: [
        ...afterThreeSuccesses,
        { date: today, tasks: [makeTask(probeLive.config, 0.8)] },
      ],
    });
    const afterProbePass = await resolveDrillConfig('doubling-chain', {});
    expect(afterProbePass.config).toEqual({ level: 2, steps: 8 });
    expect(afterProbePass.progression.floorLevel).toBe(2);
    expect(afterProbePass.progression.recovery).toEqual({ active: false, fromLevel: null, thresholdAccuracy: 0.5, reprobe: false });

    // Step 4B (probe fails at 40%): returns to rung 1 and backs off required recovery successes to 6 (preventing rapid oscillation).
    const afterProbeFailSessions = [
      ...afterThreeSuccesses,
      { date: today, tasks: [makeTask(probeLive.config, 0.4)] },
    ];
    mockState({ sessions: afterProbeFailSessions });
    const backToRecovery = await resolveDrillConfig('doubling-chain', {});
    expect(backToRecovery.config).toEqual({ level: 1, steps: 6 });
    expect(backToRecovery.progression.floorLevel).toBe(2);
    expect(backToRecovery.progression.recovery.active).toBe(true);
    expect(backToRecovery.progression.recovery.progress).toEqual({
      completedSamples: 0,
      requiredSamples: 6,
      remainingSamples: 6,
      accuracy: null,
      exitAccuracy: 0.9,
      failedReprobes: 1,
    });

    // 3 more rung-1 successes after the failed probe still hold at rung 1 (backoff requires 6).
    const afterThreeMore = [
      ...afterProbeFailSessions,
      { date: today, tasks: Array.from({ length: 3 }, () => makeTask(backToRecovery.config, 0.95)) },
    ];
    mockState({ sessions: afterThreeMore });
    const stillBackedOff = await resolveDrillConfig('doubling-chain', {});
    expect(stillBackedOff.config).toEqual({ level: 1, steps: 6 });
    expect(stillBackedOff.progression.floorLevel).toBe(2);
    expect(stillBackedOff.progression.recovery.active).toBe(true);
    expect(stillBackedOff.progression.recovery.progress).toEqual({
      completedSamples: 3,
      requiredSamples: 6,
      remainingSamples: 3,
      accuracy: expect.closeTo(0.95, 6),
      exitAccuracy: 0.9,
      failedReprobes: 1,
    });

    // 6 total rung-1 successes after the failed probe unlock the next earned rung-2 re-probe.
    mockState({
      sessions: [
        ...afterThreeMore,
        { date: today, tasks: Array.from({ length: 3 }, () => makeTask(stillBackedOff.config, 0.95)) },
      ],
    });
    const nextProbe = await resolveDrillConfig('doubling-chain', {});
    expect(nextProbe.config).toEqual({ level: 2, steps: 8 });
    expect(nextProbe.progression.floorLevel).toBe(2);
    expect(nextProbe.progression.recovery).toEqual({ active: false, fromLevel: null, thresholdAccuracy: 0.5, reprobe: true });
  });
});

// =============================================================================
// SCORING MODEL: accuracy vs speed separation, adaptive signal, legacy fallback
// (issue #2094)
// =============================================================================

describe('deriveTaskAccuracy / deriveTaskCompletion — legacy-session fallback', () => {
  it('prefers the persisted fields when present', () => {
    const task = { accuracy: 0.75, completion: 0.5, questions: [{ answered: 1, correct: true }] };
    expect(deriveTaskAccuracy(task)).toBe(0.75);
    expect(deriveTaskCompletion(task)).toBe(0.5);
  });

  it('derives answered-only accuracy from questions[] for legacy tasks', () => {
    // 1 correct of 2 ANSWERED (a 3rd is unanswered) → 0.5 accuracy, 2/3 completion.
    const task = {
      questions: [
        { answered: 5, correct: true },
        { answered: 9, correct: false },
        { answered: null, correct: false },
      ],
    };
    expect(deriveTaskAccuracy(task)).toBe(0.5);
    expect(deriveTaskCompletion(task)).toBeCloseTo(2 / 3, 5);
  });

  it('derives multi-blank accuracy and completion from indexed blank attempts', () => {
    const task = {
      type: 'memory-fill-blank',
      questions: [{
        answered: [
          { index: 1, value: 'quick', expected: 'quick', correct: true },
          { index: 2, value: null, expected: 'fox', correct: false },
        ],
        correct: false,
      }],
    };
    expect(deriveTaskAccuracy(task)).toBe(0.5);
    expect(deriveTaskCompletion(task)).toBe(0.5);
  });

  it('returns null (never NaN) when there is nothing to derive from', () => {
    expect(deriveTaskAccuracy({ questions: [] })).toBe(null);
    expect(deriveTaskAccuracy({ questions: [{ answered: null }] })).toBe(null);
    expect(deriveTaskCompletion({ questions: [] })).toBe(null);
    expect(deriveTaskCompletion({})).toBe(null);
  });

  it('legacy n-back: balanced SDT derivation, not raw correct-flag averaging', () => {
    // 10-trial legacy n-back run: 2 presses (1 hit, 1 false alarm) and 8 withheld
    // trials whose stored correct:true flags mark them correct rejections. Raw
    // correct-flag averaging would report 0.9; balanced SDT tallies hit 1
    // (pressed+correct), false alarm 1 (pressed+incorrect), correct rejections 8
    // (withheld+correct) → hitRate 1, crRate 8/9 → (1 + 8/9)/2 ≈ 0.944.
    const task = {
      type: 'n-back',
      questions: [
        { answered: 'match', correct: true },   // hit (target)
        { answered: 'match', correct: false },  // false alarm (non-target)
        ...Array.from({ length: 8 }, () => ({ answered: null, correct: true })), // correct rejections
      ],
    };
    expect(deriveTaskAccuracy(task)).toBeCloseTo((1 + 8 / 9) / 2, 5);
    expect(deriveTaskCompletion(task)).toBe(1);
    expect(deriveTaskCompletion({ type: 'n-back', questions: [] })).toBe(null);
  });

  it('legacy n-back never-press run derives ~50 (not the stored raw ~70)', () => {
    // Old scorer marked withheld non-targets correct:true and missed targets
    // correct:false. 7 non-targets + 3 missed targets, no presses → raw average
    // would read 70%; balanced SDT reads (hitRate 0 + crRate 1)/2 = 0.5.
    const task = {
      type: 'n-back',
      questions: [
        ...Array.from({ length: 7 }, () => ({ answered: null, correct: true })),  // correct rejections
        ...Array.from({ length: 3 }, () => ({ answered: null, correct: false })), // misses
      ],
    };
    expect(deriveTaskAccuracy(task)).toBe(0.5);
  });
});

describe('getPostStats — accuracy/completion aggregation', () => {
  const today = new Date().toISOString().split('T')[0];
  beforeEach(() => { vi.clearAllMocks(); });

  function mockSessions(sessions) {
    readJSONFile.mockImplementation((path, defaultValue) => {
      if (String(path).includes('post-sessions')) return Promise.resolve({ sessions });
      return Promise.resolve(defaultValue);
    });
  }

  it('aggregates answered-only accuracy and completion per drill, mixing new + legacy tasks', async () => {
    mockSessions([
      {
        date: today,
        score: 50,
        tasks: [
          // New-shape task: explicit metrics.
          { module: 'mental-math', type: 'doubling-chain', score: 60, accuracy: 1, completion: 0.5, questions: [] },
          // Legacy task (no metrics): derived from questions → accuracy 0.5, completion 1.
          { module: 'mental-math', type: 'doubling-chain', score: 40, questions: [
            { answered: 1, correct: true }, { answered: 2, correct: false },
          ] },
        ],
      },
    ]);
    const stats = await getPostStats(30);
    const key = 'mental-math:doubling-chain';
    // accuracy mean of 1.0 and 0.5 = 0.75; completion mean of 0.5 and 1.0 = 0.75.
    expect(stats.byDrillAccuracy[key]).toBeCloseTo(0.75, 5);
    expect(stats.byDrillCompletion[key]).toBeCloseTo(0.75, 5);
    // Blended byDrill is unchanged (mean of the two scores).
    expect(stats.byDrill[key]).toBe(50);
    expect(stats.byDrillCount[key]).toBe(2);
  });
});

describe('adaptive signal is accuracy-driven — fast-sloppy vs slow-accurate diverge (issue #2094)', () => {
  const today = new Date().toISOString().split('T')[0];
  beforeEach(() => { vi.clearAllMocks(); });

  function mockSessions(sessions) {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions });
      if (p.includes('post-config')) return Promise.resolve({
        adaptive: { enabled: true },
        mentalMath: { drillTypes: { powers: { progressive: false }, 'doubling-chain': { progressive: false } } },
      });
      return Promise.resolve(defaultValue);
    });
  }

  // Three doubling-chain tasks (meets minSamples=3), fully completed, at a given
  // answered-only accuracy — the blended score is deliberately identical across
  // the two scenarios to prove the OLD blended-score signal could not tell them apart.
  function accSessions(accuracy) {
    return [{
      date: today,
      score: 55,
      tasks: Array.from({ length: 3 }, () => ({
        module: 'mental-math', type: 'doubling-chain', score: 55,
        accuracy, completion: 1, questions: [],
      })),
    }];
  }

  it('slow-but-accurate (accuracy 1.0) adapts HARDER', async () => {
    mockSessions(accSessions(1));
    const { adaptive } = await resolveDrillConfig('doubling-chain', { steps: 8 });
    expect(adaptive.reason).toBe('harder');
    expect(adaptive.direction).toBe(1);
  });

  it('fast-but-sloppy (accuracy 0.0) adapts EASIER — same blended score, opposite direction', async () => {
    mockSessions(accSessions(0));
    const { adaptive } = await resolveDrillConfig('doubling-chain', { steps: 8 });
    expect(adaptive.reason).toBe('easier');
    expect(adaptive.direction).toBe(-1);
  });

  it('low completion holds difficulty even at high accuracy', async () => {
    const sessions = [{
      date: today, score: 55,
      tasks: Array.from({ length: 3 }, () => ({
        module: 'mental-math', type: 'doubling-chain', score: 55,
        accuracy: 1, completion: 0.2, questions: [],
      })),
    }];
    mockSessions(sessions);
    const { adaptive } = await resolveDrillConfig('doubling-chain', { steps: 8 });
    expect(adaptive.reason).toBe('insufficient-completion');
    expect(adaptive.applied).toBe(false);
  });
});

// =============================================================================
// getPostStats — byModule averaging, days-window cutoff, empty-window shape,
// streak passthrough (issue #2102 gap 1)
// =============================================================================

describe('getPostStats — byModule averaging, days window cutoff, empty-window shape', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { settingsState.current = { timezone: 'UTC' }; });

  function mockSessions(sessions) {
    readJSONFile.mockImplementation((path, defaultValue) => {
      if (String(path).includes('post-sessions')) return Promise.resolve({ sessions });
      return Promise.resolve(defaultValue);
    });
  }

  it('averages and rounds byModule scores across multiple tasks in a session', async () => {
    const today = new Date().toISOString().split('T')[0];
    // The session-level `score` is deliberately a different number from the
    // task-mean so this can't pass by mistakenly reading the session score
    // instead of averaging byModule's own per-task scores.
    mockSessions([
      {
        date: today, score: 40,
        tasks: [
          { module: 'mental-math', type: 'doubling-chain', score: 60 },
          { module: 'mental-math', type: 'multiplication', score: 75 },
        ],
      },
    ]);
    const stats = await getPostStats(30);
    // (60 + 75) / 2 = 67.5 — JS Math.round rounds .5 up to 68.
    expect(stats.byModule['mental-math']).toBe(68);
  });

  it('includes a session dated exactly at the cutoff boundary (s.date >= cutoff), excludes the day before', async () => {
    const days = 5;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const cutoffStr = cutoff.toISOString().split('T')[0];
    const [y, m, d] = cutoffStr.split('-').map(Number);
    const dayBeforeStr = new Date(Date.UTC(y, m - 1, d) - 86400000).toISOString().split('T')[0];

    mockSessions([
      { date: cutoffStr, score: 100, tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 100 }] },
      { date: dayBeforeStr, score: 0, tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 0 }] },
    ]);
    const stats = await getPostStats(days);
    expect(stats.sessionCount).toBe(1);
    expect(stats.overall).toBe(100);
  });

  it('filters legacy ISO session history by the configured local day', async () => {
    settingsState.current = { timezone: 'America/Los_Angeles' };
    mockSessions([
      { date: '2026-07-18T00:30:00.000Z', score: 100, tasks: [] },
    ]);

    const sessions = await getPostSessions('2026-07-17', '2026-07-17');
    expect(sessions).toHaveLength(1);
  });

  it('returns the zeroed empty-window shape when nothing falls inside the window, but streaks still pass through from all-time history', async () => {
    const oldDate = new Date(Date.now() - 90 * 86400000).toISOString().split('T')[0];
    mockSessions([
      { date: oldDate, score: 50, tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 50 }] },
    ]);
    const stats = await getPostStats(5);
    expect(stats.sessionCount).toBe(0);
    expect(stats.overall).toBeNull();
    expect(stats.byModule).toEqual({});
    expect(stats.byDrill).toEqual({});
    expect(stats.byDrillCount).toEqual({});
    expect(stats.byDrillAccuracy).toEqual({});
    expect(stats.byDrillCompletion).toEqual({});
    // Streaks are computed over ALL history, independent of the stats window —
    // the empty-window branch must still spread them onto the result.
    expect(stats.lastDate).toBe(oldDate);
    expect(stats.completedToday).toBe(false);
  });

  it('passes streak fields through unchanged alongside a non-empty window', async () => {
    const today = new Date().toISOString().split('T')[0];
    mockSessions([
      { date: today, score: 80, tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 80 }] },
    ]);
    const stats = await getPostStats(30);
    expect(stats.completedToday).toBe(true);
    expect(stats.currentStreak).toBe(1);
    expect(stats.todayScore).toBe(80);
  });
});

// =============================================================================
// getPostStats / submitPostSession — timezone-correct day boundary (issue #2681)
//
// The server process runs TZ=UTC, so a bare `new Date().toISOString()` day
// derivation misfiles POSTs around the local/UTC midnight boundary. These tests
// pin `now` to an instant where the UTC day and the user's LOCAL day DIFFER, and
// prove `completedToday`/`todayScore`/the session `date` stamp all key off the
// user's configured timezone — not the server's UTC day. Each case would fail
// under the old UTC-day logic (asserted by contrasting the UTC-day session).
// =============================================================================

describe('getPostStats / submitPostSession — timezone-correct day boundary (issue #2681)', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => {
    vi.useRealTimers();
    settingsState.current = { timezone: 'UTC' };
    settingsState.onRead = null;
  });

  function mockSessions(sessions) {
    readJSONFile.mockImplementation((path, defaultValue) => {
      if (String(path).includes('post-sessions')) return Promise.resolve({ sessions });
      return Promise.resolve(defaultValue);
    });
  }

  // Freeze the clock at a UTC instant and set the user's timezone.
  function freezeAt(utcIso, timezone) {
    settingsState.current = { timezone };
    vi.useFakeTimers();
    vi.setSystemTime(new Date(utcIso));
  }

  it('completedToday reads TRUE for a session on the local day even when UTC has already rolled to the next day (America/Los_Angeles)', async () => {
    // 2026-07-16T05:00Z = 2026-07-15 22:00 PDT — UTC day July 16, LA day July 15.
    freezeAt('2026-07-16T05:00:00Z', 'America/Los_Angeles');
    mockSessions([
      { date: '2026-07-15', score: 88, tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 88 }] },
    ]);
    const stats = await getPostStats(30);
    // Old UTC logic derived today='2026-07-16' → would have read completedToday=false.
    expect(stats.completedToday).toBe(true);
    expect(stats.todayScore).toBe(88);
    expect(stats.currentStreak).toBe(1);
  });

  it('completedToday reads FALSE for a session stamped on the UTC day but belonging to the PREVIOUS local evening (America/Los_Angeles)', async () => {
    // Same instant: UTC day July 16, LA day July 15. A session dated '2026-07-16'
    // (the UTC day) is NOT the user's local today, so it must not read as done.
    freezeAt('2026-07-16T05:00:00Z', 'America/Los_Angeles');
    mockSessions([
      { date: '2026-07-16', score: 88, tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 88 }] },
    ]);
    const stats = await getPostStats(30);
    // Old UTC logic derived today='2026-07-16' → would have wrongly read TRUE.
    expect(stats.completedToday).toBe(false);
    expect(stats.todayScore).toBeNull();
  });

  it('completedToday reads TRUE for a session on the local day when the local day is AHEAD of UTC (Asia/Tokyo)', async () => {
    // 2026-07-15T20:00Z = 2026-07-16 05:00 JST — UTC day July 15, Tokyo day July 16.
    freezeAt('2026-07-15T20:00:00Z', 'Asia/Tokyo');
    mockSessions([
      { date: '2026-07-16', score: 72, tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 72 }] },
    ]);
    const stats = await getPostStats(30);
    // Old UTC logic derived today='2026-07-15' → would have read completedToday=false.
    expect(stats.completedToday).toBe(true);
    expect(stats.todayScore).toBe(72);
  });

  it('uses the user-local day for legacy ISO sessions in the stats window (Asia/Tokyo)', async () => {
    // The instant is July 17 in Tokyo but its UTC prefix is July 16. A one-day
    // local window ending July 18 must still include it.
    freezeAt('2026-07-18T00:30:00Z', 'Asia/Tokyo');
    mockSessions([
      { date: '2026-07-16T15:30:00.000Z', score: 84, tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 84 }] },
    ]);
    const stats = await getPostStats(1);
    expect(stats.sessionCount).toBe(1);
    expect(stats.overall).toBe(84);
  });

  it('anchors the read-side day to the request-start instant when settings resolve after midnight', async () => {
    // The settings read crosses LA midnight. The loaded session still belongs to
    // the request-start local day; todayInTimezone must use that captured instant
    // rather than the clock after the awaited settings read.
    freezeAt('2026-07-18T06:59:59.000Z', 'America/Los_Angeles');
    settingsState.onRead = () => vi.setSystemTime(new Date('2026-07-18T07:00:01.000Z'));
    mockSessions([
      { date: '2026-07-17', score: 91, tasks: [{ module: 'mental-math', type: 'doubling-chain', score: 91 }] },
    ]);

    const stats = await getPostStats(30);
    expect(stats.completedToday).toBe(true);
    expect(stats.todayScore).toBe(91);
  });

  it('submitPostSession stamps a new session date in the user local timezone, not the server UTC day', async () => {
    // UTC day July 16 / LA day July 15 — a freshly submitted session must be
    // dated by the user's local day so completedToday later agrees with it.
    freezeAt('2026-07-16T05:00:00Z', 'America/Los_Angeles');
    mockSessions([]);
    const session = await submitPostSession({
      modules: ['mental-math'],
      tasks: [{ module: 'mental-math', type: 'doubling-chain', questions: [] }],
    });
    expect(session.date).toBe('2026-07-15');
  });
});

describe('getAdaptivePreview — shared history single-load regression', () => {
  const today = new Date().toISOString().split('T')[0];

  function sampleHistoryState(configOverride = { adaptive: { enabled: true } }) {
    const sessions = [{
      id: 'sess-1',
      date: today,
      startedAt: `${today}T10:00:00.000Z`,
      score: 88,
      tasks: [
        {
          module: 'mental-math',
          type: 'multiplication',
          score: 92,
          accuracy: 0.95,
          completion: 1,
          config: { level: 0 },
          questions: Array.from({ length: 14 }, () => ({ answered: 1, correct: true, responseMs: 2200 })),
        },
        {
          module: 'mental-math',
          type: 'powers',
          score: 90,
          accuracy: 0.95,
          completion: 1,
          config: { level: 1 },
          questions: Array.from({ length: 14 }, () => ({ prompt: '3^4', answered: 81, correct: true, responseMs: 1200 })),
        },
        ...Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'doubling-chain',
          score: 90,
          accuracy: 0.95,
          completion: 1,
          config: { level: 0, steps: 4 },
          questions: [],
        })),
        ...Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'serial-subtraction',
          score: 88,
          accuracy: 0.95,
          completion: 1,
          config: { level: 0, steps: 5 },
          questions: [],
        })),
        ...Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'estimation',
          score: 85,
          accuracy: 0.95,
          completion: 1,
          config: { level: 0, tolerancePct: 20 },
          questions: [],
        })),
        ...Array.from({ length: 3 }, () => ({
          module: 'mental-math',
          type: 'applied-numeracy',
          score: 86,
          accuracy: 0.9,
          completion: 1,
          config: { difficulty: 1 },
          questions: [],
        })),
      ],
    }];
    const training = [{
      id: 'tr-1',
      date: today,
      timestamp: `${today}T11:00:00.000Z`,
      module: 'mental-math',
      drillType: 'doubling-chain',
      questionCount: 8,
      correctCount: 8,
      accuracy: 1,
      completion: 1,
      totalMs: 10000,
    }];

    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions });
      if (p.includes('post-training-log')) return Promise.resolve({ entries: training });
      if (p.includes('post-config')) return Promise.resolve(configOverride);
      return Promise.resolve(defaultValue);
    });
  }

  function countStoreReads() {
    const paths = readJSONFile.mock.calls.map(([path]) => String(path));
    return {
      sessionsReads: paths.filter((p) => p.includes('post-sessions')).length,
      trainingReads: paths.filter((p) => p.includes('post-training-log')).length,
    };
  }

  beforeEach(() => vi.clearAllMocks());

  it('scans sessions and training once when called with no arguments across all 6 progressive math drills', async () => {
    sampleHistoryState({ adaptive: { enabled: true } });

    const preview = await getAdaptivePreview();
    const { sessionsReads, trainingReads } = countStoreReads();

    expect(sessionsReads).toBe(1);
    expect(trainingReads).toBe(1);
    expect(Object.keys(preview.drills)).toEqual([
      'doubling-chain',
      'serial-subtraction',
      'multiplication',
      'powers',
      'estimation',
      'applied-numeracy',
    ]);
    expect(preview.drills.multiplication.ladder).toBe(true);
    expect(preview.drills.multiplication.level).toBe(1);
    expect(preview.drills.powers.ladder).toBe(true);
    expect(preview.drills.powers.level).toBe(2);
    expect(preview.drills['applied-numeracy'].ladder).toBe(true);
    expect(preview.drills['applied-numeracy'].difficulty).toBe(2);
    expect(preview.drills['doubling-chain'].ladder).toBe(true);
    expect(preview.drills['doubling-chain'].level).toBe(1);
    expect(preview.drills['serial-subtraction'].ladder).toBe(true);
    expect(preview.drills['serial-subtraction'].level).toBe(1);
    expect(preview.drills.estimation.ladder).toBe(true);
    expect(preview.drills.estimation.level).toBe(1);
  });

  it('reuses a caller-supplied history snapshot with zero extra store scans and exact output parity', async () => {
    const manualConfig = {
      adaptive: { enabled: true },
      mentalMath: {
        drillTypes: {
          multiplication: { progressive: false, maxDigits: 2 },
          'doubling-chain': { progressive: false, steps: 8 },
          'applied-numeracy': { progressive: false, difficulty: 2 },
        },
      },
    };

    for (const cfg of [{ adaptive: { enabled: true } }, manualConfig]) {
      vi.clearAllMocks();
      sampleHistoryState(cfg);
      const unsharedPreview = await getAdaptivePreview();

      vi.clearAllMocks();
      sampleHistoryState(cfg);
      const history = await loadPostHistory();
      expect(countStoreReads()).toEqual({ sessionsReads: 1, trainingReads: 1 });

      const sharedPreview = await getAdaptivePreview(history);
      expect(countStoreReads()).toEqual({ sessionsReads: 1, trainingReads: 1 });
      expect(sharedPreview).toEqual(unsharedPreview);
    }
  });
});

describe('resolveDrillConfig — progressive executive-control trial counts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions: [] });
      if (p.includes('post-training-log')) return Promise.resolve({ entries: [] });
      if (p.includes('post-config')) return Promise.resolve(defaultValue);
      return Promise.resolve(defaultValue);
    });
  });

  it.each([
    ['task-switching', 16],
    ['go-no-go', 20],
    ['flanker', 16],
  ])('enforces %s rung count (%i >= 16) when a progressive run requests count: 10', async (type, expectedCount) => {
    const resolved = await resolveDrillConfig(type, { count: 10 });
    expect(resolved.progression).toBeTruthy();
    expect(resolved.progression.level).toBe(0);
    expect(resolved.config.count).toBe(expectedCount);
    expect(resolved.config.count).toBeGreaterThanOrEqual(16);
  });

  it('preserves manual count when progressive is explicitly disabled for an executive-control drill', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve({ sessions: [] });
      if (p.includes('post-training-log')) return Promise.resolve({ entries: [] });
      if (p.includes('post-config')) {
        return Promise.resolve({
          cognitive: { drillTypes: { 'task-switching': { enabled: true, progressive: false, count: 12 } } },
        });
      }
      return Promise.resolve(defaultValue);
    });

    const resolved = await resolveDrillConfig('task-switching', { count: 12 });
    expect(resolved.progression).toBeUndefined();
    expect(resolved.config.count).toBe(12);
  });
});
