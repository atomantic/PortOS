import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readJSONFile } from '../../lib/fileUtils.js';
import { MATH_LADDERS } from '../../lib/post/postMathLadder.js';
import { generateDoublingChain, generateSerialSubtraction, generateMultiplication, generatePowers, generateEstimation, generateDrill, computeExpectedFromPrompt, submitPostSession, getPostConfig, getPostBenchmarkProtocol, POST_BENCHMARK_PROTOCOL, benchmarkCompatibility } from './meatspacePost.js';
import { resolveBenchmarkDrillConfig } from './postBenchmark.js';
import { generateCognitiveDrill } from './meatspacePostCognitive.js';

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

describe('Quick POST config', () => {
  it('defaults a new install to the five-minute preset and includes memory in sessionModules', async () => {
    const config = await getPostConfig();
    expect(config.quickDurationMin).toBe(5);
    expect(config.sessionModules).toContain('memory');
  });
});

describe('Fixed POST benchmark protocol', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readJSONFile.mockImplementation((path, defaultValue) => Promise.resolve(defaultValue));
  });

  it('returns the first form when no benchmark has been completed', async () => {
    const protocol = await getPostBenchmarkProtocol();
    expect(protocol).toMatchObject({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
      nextFormId: 'a',
    });
    expect(protocol.forms).toHaveLength(2);
    expect(protocol.forms[0].tasks).toHaveLength(2);
  });

  it('alternates nextFormId strictly (a, b, a, b) across four consecutive benchmark runs', async () => {
    const sessions = [];
    readJSONFile.mockImplementation((path, defaultValue) => {
      if (String(path).includes('post-sessions')) {
        return Promise.resolve({ sessions: [...sessions] });
      }
      return Promise.resolve(defaultValue);
    });

    const observed = [];
    for (let i = 0; i < 4; i++) {
      const protocol = await getPostBenchmarkProtocol();
      observed.push(protocol.nextFormId);
      // Interleave a regular non-benchmark session to ensure rotation ignores it.
      sessions.push(
        {
          id: `bench-${i}`,
          date: `2026-12-0${i + 1}`,
          startedAt: `2026-12-0${i + 1}T10:00:00.000Z`,
          benchmark: {
            protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
            protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
            scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
            formId: protocol.nextFormId,
          },
        },
        {
          id: `regular-${i}`,
          date: `2026-12-0${i + 1}`,
          startedAt: `2026-12-0${i + 1}T12:00:00.000Z`,
        },
      );
    }

    expect(observed).toEqual(['a', 'b', 'a', 'b']);
  });

  it('resolves registered benchmark drill configs and rejects mismatched descriptors with INVALID_BENCHMARK', () => {
    const mathConfig = resolveBenchmarkDrillConfig({
      protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
      protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
      formId: 'a',
      taskIndex: 0,
    }, 'doubling-chain');
    expect(mathConfig).toEqual({ startValue: 5, steps: 8 });

    const cogConfig = resolveBenchmarkDrillConfig({
      protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
      protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
      formId: 'b',
      taskIndex: 1,
    }, 'task-switching');
    expect(cogConfig).toEqual({
      seed: 'post-foundation-b',
      count: 12,
      ruleCount: 2,
      switchRatePct: 50,
      cueStimulusIntervalMs: 700,
      incongruentPct: 50,
      responseDeadlineMs: 2200,
    });

    expect(() => resolveBenchmarkDrillConfig({
      protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
      protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
      formId: 'missing',
      taskIndex: 0,
    }, 'doubling-chain')).toThrow(expect.objectContaining({ code: 'INVALID_BENCHMARK', status: 400 }));

    expect(() => resolveBenchmarkDrillConfig({
      protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
      protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
      formId: 'a',
      taskIndex: 2,
    }, 'doubling-chain')).toThrow(expect.objectContaining({ code: 'INVALID_BENCHMARK', status: 400 }));

    expect(() => resolveBenchmarkDrillConfig({
      protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
      protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
      formId: 'a',
      taskIndex: 0,
    }, 'task-switching')).toThrow(expect.objectContaining({ code: 'INVALID_BENCHMARK', status: 400 }));
  });

  it('generates and submits a compatible benchmark session under default progressive settings without leaking marker keys', async () => {
    const defaultConfig = await getPostConfig();
    expect(defaultConfig.mentalMath.drillTypes['doubling-chain'].progressive).not.toBe(false);
    expect(defaultConfig.cognitive.drillTypes['task-switching'].enabled).toBe(false);
    expect(defaultConfig.cognitive.drillTypes['task-switching'].progressive).toBe(true);

    const mathDrill = generateDrill('doubling-chain', resolveBenchmarkDrillConfig({
      protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
      protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
      formId: 'a',
      taskIndex: 0,
    }, 'doubling-chain'));
    const cognitiveDrill = generateDrill('task-switching', resolveBenchmarkDrillConfig({
      protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
      protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
      formId: 'a',
      taskIndex: 1,
    }, 'task-switching'));

    expect(mathDrill.config).toEqual({ startValue: 5, steps: 8 });
    expect(cognitiveDrill.config).toEqual({
      seed: 'post-foundation-a',
      count: 12,
      ruleCount: 2,
      switchRatePct: 50,
      cueStimulusIntervalMs: 700,
      incongruentPct: 50,
      responseDeadlineMs: 2200,
    });

    const session = await submitPostSession({
      modules: ['mental-math', 'cognitive'],
      tasks: [
        {
          module: 'mental-math',
          type: 'doubling-chain',
          config: mathDrill.config,
          questions: mathDrill.questions.map((q) => ({
            prompt: q.prompt,
            expected: q.expected,
            answered: q.expected,
            responseMs: 250,
          })),
          totalMs: 2000,
        },
        {
          module: 'cognitive',
          type: 'task-switching',
          config: cognitiveDrill.config,
          drillData: cognitiveDrill,
          questions: [],
          totalMs: 1000,
        },
      ],
      benchmark: {
        protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
        protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
        scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
        formId: 'a',
      },
    });

    expect(benchmarkCompatibility(session)).toBe('compatible');
    expect(session.tasks[0].config).toEqual({ startValue: 5, steps: 8 });
    expect(session.tasks[1].config).toEqual({
      seed: 'post-foundation-a',
      count: 12,
      ruleCount: 2,
      switchRatePct: 50,
      cueStimulusIntervalMs: 700,
      incongruentPct: 50,
      responseDeadlineMs: 2200,
    });
  });

  it('rejects a benchmark submission whose task config was changed', async () => {
    await expect(submitPostSession({
      modules: ['mental-math'],
      tasks: [{
        module: 'mental-math',
        type: 'doubling-chain',
        config: { startValue: 999, steps: 1 },
        questions: [{ prompt: '999 x 2', expected: 1998, answered: 1998, responseMs: 500 }],
        totalMs: 500,
      }],
      benchmark: {
        protocolId: 'post-foundation-battery',
        protocolVersion: 1,
        scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
        formId: 'a',
      },
    })).rejects.toMatchObject({ code: 'INVALID_BENCHMARK', status: 400 });
  });
});

// A benchmark's score must be comparable across runs regardless of the
// user's live scoring.weights / drill-timeLimit config — otherwise two
// "compatible" (same protocol/version/scorer) runs could land on different
// scales and the benchmark trend (getPostProgress's series.benchmark) would
// silently compare apples to oranges (issue #4442 codex review).
describe('submitPostSession — benchmark scoring is fixed by the protocol', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  const FORM_A = POST_BENCHMARK_PROTOCOL.forms.find(f => f.formId === 'a');
  const MATH_TASK_CONFIG = FORM_A.tasks.find(t => t.type === 'doubling-chain').config;
  const MATH_TASK_TIME_LIMIT_SEC = FORM_A.tasks.find(t => t.type === 'doubling-chain').timeLimitSec;
  const COGNITIVE_TASK_CONFIG = FORM_A.tasks.find(t => t.type === 'task-switching').config;

  function benchmarkFormATasks({ mathResponseMs = 100 } = {}) {
    const cognitiveDrill = generateCognitiveDrill('task-switching', COGNITIVE_TASK_CONFIG);
    return [
      {
        module: 'mental-math',
        type: 'doubling-chain',
        config: MATH_TASK_CONFIG,
        // All 8 answered correctly and fast — deterministically scores ~100
        // (default responseMs), or a caller-tuned response time for probing
        // the speed-bonus / time-limit behavior.
        questions: Array.from({ length: 8 }, () => ({ prompt: '2 x 2', expected: 4, answered: 4, responseMs: mathResponseMs })),
        totalMs: mathResponseMs * 8,
      },
      {
        module: 'cognitive',
        type: 'task-switching',
        config: COGNITIVE_TASK_CONFIG,
        drillData: cognitiveDrill,
        // Zero trials attempted — deterministically scores 0 (0% completion).
        questions: [],
        totalMs: 1000,
      },
    ];
  }

  function benchmarkSubmission(taskOpts) {
    return {
      modules: ['mental-math', 'cognitive'],
      tasks: benchmarkFormATasks(taskOpts),
      benchmark: {
        protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
        protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
        scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
        formId: 'a',
      },
    };
  }

  it('scores a plain unweighted mean of the two task scores (100 and 0 → 50)', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => Promise.resolve(defaultValue));
    const session = await submitPostSession(benchmarkSubmission());
    expect(session.score).toBe(50);
  });

  it('ignores a configured scoring.weights skew that would otherwise shift the score', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-config')) {
        // Heavily favor cognitive (score 0) over mental-math (score ~100) —
        // if this leaked through, the blended score would collapse toward 0.
        return Promise.resolve({ scoring: { weights: { 'mental-math': 0.1, cognitive: 5 } } });
      }
      return Promise.resolve(defaultValue);
    });
    const session = await submitPostSession(benchmarkSubmission());
    // Same 50 as the uniform-weights case above — the skewed config never applied.
    expect(session.score).toBe(50);
  });

  it('a non-benchmark session with the SAME tasks still honors configured weights', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-config')) {
        return Promise.resolve({ scoring: { weights: { 'mental-math': 0.1, cognitive: 5 } } });
      }
      return Promise.resolve(defaultValue);
    });
    const { benchmark: _benchmark, ...plainSubmission } = benchmarkSubmission();
    const session = await submitPostSession(plainSubmission);
    // (100*0.1 + 0*5) / (0.1+5) ≈ 1.96 → rounds to 2 — confirms the fixed-weights
    // behavior above is benchmark-specific, not a global scoring regression.
    expect(session.score).toBe(2);
  });

  it("ignores the user's configured mentalMath timeLimitSec, using the registered form's instead", async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-config')) {
        // A user-configured 1s time limit — if this leaked into a benchmark
        // rescore, a 900ms response would blow almost the whole window and
        // tank the speed bonus. The form's real limit is 60s (MATH_TASK_TIME_LIMIT_SEC).
        return Promise.resolve({ mentalMath: { drillTypes: { 'doubling-chain': { timeLimitSec: 1 } } } });
      }
      return Promise.resolve(defaultValue);
    });
    const session = await submitPostSession(benchmarkSubmission({ mathResponseMs: 900 }));
    const mathTask = session.tasks.find(t => t.type === 'doubling-chain');
    // speedBonus = 1 - 900/(MATH_TASK_TIME_LIMIT_SEC*1000) ≈ 0.985 (form limit),
    // not 1 - 900/1000 = 0.1 (the buggy user-configured 1s limit) — the two
    // round to very different task scores (100 vs 82).
    expect(MATH_TASK_TIME_LIMIT_SEC).toBe(60);
    expect(mathTask.score).toBe(100);
  });

  it("a non-benchmark session with the SAME task honors the user's configured timeLimitSec", async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-config')) {
        return Promise.resolve({ mentalMath: { drillTypes: { 'doubling-chain': { timeLimitSec: 1 } } } });
      }
      return Promise.resolve(defaultValue);
    });
    const { benchmark: _benchmark, ...plainSubmission } = benchmarkSubmission({ mathResponseMs: 900 });
    const session = await submitPostSession(plainSubmission);
    const mathTask = session.tasks.find(t => t.type === 'doubling-chain');
    // Confirms the fixed-time-limit behavior above is benchmark-specific.
    expect(mathTask.score).toBe(82);
  });

  it('accepts an in-flight run tagged with a RETIRED scorer version instead of losing it (issue #4442 codex review round 3)', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => Promise.resolve(defaultValue));
    const submission = benchmarkSubmission();
    submission.benchmark.scorerVersion = 'post-deterministic-v1'; // client fetched the protocol before the server upgraded
    const session = await submitPostSession(submission);
    // Not rejected, still scored under the CURRENT (fixed-weights) rules.
    expect(session.score).toBe(50);
    // The retired tag is preserved as submitted, not silently upgraded —
    // benchmarkCompatibility() still correctly excludes it from the v2 trend.
    expect(session.benchmark.scorerVersion).toBe('post-deterministic-v1');
    expect(benchmarkCompatibility(session)).toBe('legacy');
  });

  it('still rejects a benchmark submission tagged with an unrecognized scorer version', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => Promise.resolve(defaultValue));
    const submission = benchmarkSubmission();
    submission.benchmark.scorerVersion = 'some-made-up-version';
    await expect(submitPostSession(submission)).rejects.toMatchObject({ code: 'INVALID_BENCHMARK', status: 400 });
  });
});

// Structured session conditions (issue #4442) — sleepQuality/caffeine/stress
// enums plus an optional note, persisted independently of the legacy
// free-text `tags` map.
describe('submitPostSession — structured conditions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readJSONFile.mockImplementation((path, defaultValue) => Promise.resolve(defaultValue));
  });

  const baseSession = (overrides = {}) => ({
    modules: ['mental-math'],
    tasks: [{
      module: 'mental-math',
      type: 'doubling-chain',
      questions: [{ prompt: '2 x 2', expected: 4, answered: 4, responseMs: 100 }],
      totalMs: 100,
    }],
    ...overrides,
  });

  it('persists a filled-in conditions object', async () => {
    const session = await submitPostSession(baseSession({
      conditions: { sleepQuality: 'good', caffeine: 'low', stress: 'moderate', note: 'felt sharp' },
    }));
    expect(session.conditions).toEqual({ sleepQuality: 'good', caffeine: 'low', stress: 'moderate', note: 'felt sharp' });
  });

  it('omits the conditions field entirely when nothing was set', async () => {
    const session = await submitPostSession(baseSession({ conditions: {} }));
    expect(session.conditions).toBeUndefined();
  });

  it('omits conditions when the field is absent altogether', async () => {
    const session = await submitPostSession(baseSession());
    expect(session.conditions).toBeUndefined();
  });

  it('keeps legacy tags and structured conditions independent when both are present', async () => {
    const session = await submitPostSession(baseSession({
      tags: { sleep: 'hand-typed legacy value' },
      conditions: { sleepQuality: 'fair' },
    }));
    expect(session.tags).toEqual({ sleep: 'hand-typed legacy value' });
    expect(session.conditions).toEqual({ sleepQuality: 'fair' });
  });
});

// =============================================================================
// DOUBLING CHAIN TESTS
// =============================================================================

describe('generateDoublingChain', () => {
  it('generates correct number of steps', () => {
    const result = generateDoublingChain(5, 6);
    expect(result.questions).toHaveLength(6);
    expect(result.type).toBe('doubling-chain');
  });

  it('each value doubles from the previous', () => {
    const result = generateDoublingChain(7, 4);
    expect(result.questions[0].expected).toBe(14);
    expect(result.questions[1].expected).toBe(28);
    expect(result.questions[2].expected).toBe(56);
    expect(result.questions[3].expected).toBe(112);
  });

  it('uses random start 3-9 when not provided', () => {
    const result = generateDoublingChain(undefined, 3);
    const start = result.config.startValue;
    expect(start).toBeGreaterThanOrEqual(3);
    expect(start).toBeLessThanOrEqual(9);
  });

  it('stores config with start value and steps', () => {
    const result = generateDoublingChain(4, 5);
    expect(result.config).toEqual({ startValue: 4, steps: 5 });
  });
});

// =============================================================================
// SERIAL SUBTRACTION TESTS
// =============================================================================

describe('generateSerialSubtraction', () => {
  it('generates correct number of steps', () => {
    const result = generateSerialSubtraction(100, 7, 5);
    expect(result.questions).toHaveLength(5);
    expect(result.type).toBe('serial-subtraction');
  });

  it('each value decreases by subtrahend', () => {
    const result = generateSerialSubtraction(100, 7, 4);
    expect(result.questions[0].expected).toBe(93);
    expect(result.questions[1].expected).toBe(86);
    expect(result.questions[2].expected).toBe(79);
    expect(result.questions[3].expected).toBe(72);
  });

  it('uses random start 100-200 when not provided', () => {
    const result = generateSerialSubtraction(undefined, 7, 3);
    const start = result.config.startValue;
    expect(start).toBeGreaterThanOrEqual(100);
    expect(start).toBeLessThanOrEqual(200);
  });

  it('samples start value from startRange when startValue is not provided', () => {
    const result = generateSerialSubtraction(undefined, 7, 3, [50, 60]);
    const start = result.config.startValue;
    expect(start).toBeGreaterThanOrEqual(50);
    expect(start).toBeLessThanOrEqual(60);
  });

  it('prefers explicit startValue over startRange', () => {
    const result = generateSerialSubtraction(150, 7, 3, [50, 60]);
    expect(result.config.startValue).toBe(150);
  });

  it('produces strictly non-negative expected values across all 9 progressive rungs', () => {
    const rungs = MATH_LADDERS['serial-subtraction'].levels;
    expect(rungs).toHaveLength(9);
    for (let level = 0; level < rungs.length; level++) {
      const { steps, subtrahend, startRange } = rungs[level];
      for (let trial = 0; trial < 20; trial++) {
        const result = generateSerialSubtraction(undefined, subtrahend, steps, startRange, level);
        expect(result.questions).toHaveLength(steps);
        expect(result.config.level).toBe(level);
        expect(result.config.subtrahend).toBe(subtrahend);
        expect(result.config.startValue).toBeGreaterThanOrEqual(steps * subtrahend);
        for (const q of result.questions) {
          expect(q.expected).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  it('enforces startRange[0] >= steps * subtrahend when an unsafe range is supplied', () => {
    for (let trial = 0; trial < 25; trial++) {
      const result = generateSerialSubtraction(undefined, 7, 20, [100, 200]);
      expect(result.config.startValue).toBeGreaterThanOrEqual(140);
      expect(result.config.startValue).toBeLessThanOrEqual(200);
      for (const q of result.questions) {
        expect(q.expected).toBeGreaterThanOrEqual(0);
      }
    }
  });
});

// =============================================================================
// MULTIPLICATION TESTS
// =============================================================================

describe('generateMultiplication', () => {
  it('generates requested number of questions', () => {
    const result = generateMultiplication(5, 2);
    expect(result.questions).toHaveLength(5);
    expect(result.type).toBe('multiplication');
  });

  it('operands are within digit limits for 2-digit', () => {
    const result = generateMultiplication(20, 2);
    for (const q of result.questions) {
      // Parse operands from prompt "A x B"
      const [a, b] = q.prompt.split(' x ').map(Number);
      expect(a).toBeGreaterThanOrEqual(10);
      expect(a).toBeLessThanOrEqual(99);
      expect(b).toBeGreaterThanOrEqual(10);
      expect(b).toBeLessThanOrEqual(99);
      expect(q.expected).toBe(a * b);
    }
  });

  it('1-digit mode produces single digit operands', () => {
    const result = generateMultiplication(10, 1);
    for (const q of result.questions) {
      const [a, b] = q.prompt.split(' x ').map(Number);
      expect(a).toBeGreaterThanOrEqual(1);
      expect(a).toBeLessThanOrEqual(9);
      expect(b).toBeGreaterThanOrEqual(1);
      expect(b).toBeLessThanOrEqual(9);
    }
  });
});

// =============================================================================
// PROGRESSIVE MULTIPLICATION LADDER
// =============================================================================

describe('generateMultiplication — progressive factors', () => {
  it('honors an asymmetric factors array (1×2-digit)', () => {
    const result = generateMultiplication(20, 2, [1, 2], 1);
    expect(result.config.factors).toEqual([1, 2]);
    expect(result.config.level).toBe(1);
    expect(result.config.maxDigits).toBeUndefined();
    for (const q of result.questions) {
      const [a, b] = q.prompt.split(' x ').map(Number);
      expect(a).toBeGreaterThanOrEqual(1);
      expect(a).toBeLessThanOrEqual(9);
      expect(b).toBeGreaterThanOrEqual(10);
      expect(b).toBeLessThanOrEqual(99);
      expect(q.expected).toBe(a * b);
    }
  });

  it('supports three single-digit factors (1×1×1)', () => {
    const result = generateMultiplication(15, 2, [1, 1, 1], 2);
    for (const q of result.questions) {
      const nums = q.prompt.split(' x ').map(Number);
      expect(nums).toHaveLength(3);
      for (const n of nums) {
        expect(n).toBeGreaterThanOrEqual(1);
        expect(n).toBeLessThanOrEqual(9);
      }
      expect(q.expected).toBe(nums.reduce((p, n) => p * n, 1));
    }
  });

  it('falls back to symmetric maxDigits when no factors given', () => {
    const result = generateMultiplication(5, 3);
    expect(result.config.maxDigits).toBe(3);
    expect(result.config.factors).toBeUndefined();
  });
});

// =============================================================================
// POWERS TESTS
// =============================================================================

describe('generatePowers', () => {
  it('uses only technique-covered pairs and orders progressive questions easiest first', () => {
    const result = generatePowers([99], 20, 30, 4);
    expect(result.config).toMatchObject({ level: 4, technique: 'split-exponent' });
    expect(result.questions.map(question => question.techniqueLevel)).toEqual(
      [...result.questions.map(question => question.techniqueLevel)].sort((a, b) => a - b)
    );
    for (const question of result.questions) {
      expect(question.technique).toBeTruthy();
      expect(question.prompt).not.toMatch(/^99\^/);
    }
  });

  it('reserves 5 active-rung and 3 lower-rung questions in 8-question progressive drills at L1-L4', () => {
    for (let level = 1; level <= 4; level += 1) {
      for (let run = 0; run < 20; run += 1) {
        const result = generatePowers([2, 3, 5], 10, 8, level);
        const active = result.questions.filter(q => q.techniqueLevel === level);
        const lower = result.questions.filter(q => q.techniqueLevel < level);
        expect(result.questions).toHaveLength(8);
        expect(active).toHaveLength(5);
        expect(lower).toHaveLength(3);
        expect(result.questions.map(q => q.techniqueLevel)).toEqual(
          [...result.questions.map(q => q.techniqueLevel)].sort((a, b) => a - b)
        );
        // Lower-rung warm-up stratum samples without replacement within a cycle.
        expect(new Set(lower.map(q => q.prompt)).size).toBe(3);
      }
    }
  });

  it('reserves 3 active-rung and 2 lower-rung questions in 5-question Quick progressive drills at L1-L4', () => {
    for (let level = 1; level <= 4; level += 1) {
      for (let run = 0; run < 20; run += 1) {
        const result = generatePowers([2, 3, 5], 10, 5, level);
        const active = result.questions.filter(q => q.techniqueLevel === level);
        const lower = result.questions.filter(q => q.techniqueLevel < level);
        expect(result.questions).toHaveLength(5);
        expect(active).toHaveLength(3);
        expect(lower).toHaveLength(2);
        expect(result.questions.map(q => q.techniqueLevel)).toEqual(
          [...result.questions.map(q => q.techniqueLevel)].sort((a, b) => a - b)
        );
        expect(new Set(lower.map(q => q.prompt)).size).toBe(2);
      }
    }
  });

  it('covers all three L3 pairs (5^5, 5^6, 5^7) in every L3 drill with at least 3 active-rung slots', () => {
    const expectedL3Pairs = ['5^5', '5^6', '5^7'];
    for (const count of [5, 8]) {
      for (let run = 0; run < 30; run += 1) {
        const result = generatePowers([2, 3, 5], 10, count, 3);
        const activePrompts = result.questions
          .filter(q => q.techniqueLevel === 3)
          .map(q => q.prompt);
        for (const pair of expectedL3Pairs) {
          expect(activePrompts).toContain(pair);
        }
        // In a 5-question drill (3 active slots), each L3 pair appears once;
        // in an 8-question drill (5 active slots), no pair appears more than twice.
        const maxFreq = Math.max(
          ...expectedL3Pairs.map(pair => activePrompts.filter(p => p === pair).length)
        );
        expect(maxFreq).toBe(count === 5 ? 1 : 2);
      }
    }
  });

  it('draws 100% target-rung questions at L0 and in explicit review mode', () => {
    for (const count of [5, 8]) {
      const l0 = generatePowers([2, 3, 5], 10, count, 0);
      expect(l0.questions).toHaveLength(count);
      expect(l0.questions.every(q => q.techniqueLevel === 0)).toBe(true);
      expect(new Set(l0.questions.map(q => q.prompt)).size).toBe(count);

      for (let level = 0; level <= 4; level += 1) {
        const review = generatePowers([2, 3, 5], 10, count, level, true);
        expect(review.questions).toHaveLength(count);
        expect(review.questions.every(q => q.techniqueLevel === level)).toBe(true);
      }
    }
  });

  it('generates requested number of questions', () => {
    const result = generatePowers([2, 3], 8, 6);
    expect(result.questions).toHaveLength(6);
    expect(result.type).toBe('powers');
  });

  it('uses only specified bases', () => {
    const result = generatePowers([2, 5], 10, 20);
    for (const q of result.questions) {
      const base = parseInt(q.prompt.split('^')[0]);
      expect([2, 5]).toContain(base);
    }
  });

  it('expected values are correct', () => {
    const result = generatePowers([2], 5, 10);
    for (const q of result.questions) {
      const [base, exp] = q.prompt.split('^').map(Number);
      expect(q.expected).toBe(Math.pow(base, exp));
    }
  });

  it('exponents are at least 2', () => {
    const result = generatePowers([2, 3, 5], 10, 30);
    for (const q of result.questions) {
      const exp = parseInt(q.prompt.split('^')[1]);
      expect(exp).toBeGreaterThanOrEqual(2);
    }
  });
});

// =============================================================================
// ESTIMATION TESTS
// =============================================================================

describe('generateEstimation', () => {
  it('generates requested number of questions', () => {
    const result = generateEstimation(3);
    expect(result.questions).toHaveLength(3);
    expect(result.type).toBe('estimation');
  });

  it('expected values match the operation', () => {
    const result = generateEstimation(20);
    for (const q of result.questions) {
      if (q.prompt.includes(' + ')) {
        const [a, b] = q.prompt.split(' + ').map(Number);
        expect(q.expected).toBe(a + b);
      } else if (q.prompt.includes(' - ')) {
        const [a, b] = q.prompt.split(' - ').map(Number);
        expect(q.expected).toBe(a - b);
      } else {
        const [a, b] = q.prompt.split(' x ').map(Number);
        expect(q.expected).toBe(a * b);
      }
    }
  });

  it('operands are 3-digit numbers (100-999)', () => {
    const result = generateEstimation(20);
    for (const q of result.questions) {
      const nums = q.prompt.match(/\d+/g).map(Number);
      for (const n of nums) {
        expect(n).toBeGreaterThanOrEqual(100);
        expect(n).toBeLessThanOrEqual(999);
      }
    }
  });

  it('keeps subtraction answerable BY ESTIMATING — larger first, at least 100 apart', () => {
    // A percentage tolerance of a tiny difference is a sub-unit band: two
    // independently-drawn 3-digit numbers land within 100 of each other about a
    // fifth of the time, and `509 - 499` then grades to ±1 at the default 10% —
    // exact arithmetic wearing an estimation label. Keeping the answer 3-digit
    // is what rules that out; a tightened adaptive rung is knowingly harder
    // than that, and the drill UI states the precision it demands. Ordering the
    // pair also settles whether `309 - 925` wants 616 or -616.
    const subtractions = generateEstimation(60).questions.filter(q => q.prompt.includes(' - '));
    expect(subtractions.length).toBeGreaterThan(0);
    for (const q of subtractions) {
      const [a, b] = q.prompt.split(' - ').map(Number);
      expect(a).toBeGreaterThanOrEqual(b + 100);
    }
  });

  it('preserves tolerancePct in config when provided', () => {
    const result = generateEstimation(3, 25);
    expect(result.config.tolerancePct).toBe(25);
  });

  it('omits tolerancePct from config when not provided', () => {
    const result = generateEstimation(3);
    expect(result.config).not.toHaveProperty('tolerancePct');
  });
});

// =============================================================================
// computeExpectedFromPrompt TESTS
// =============================================================================

describe('computeExpectedFromPrompt', () => {
  it('parses addition', () => {
    expect(computeExpectedFromPrompt('500 + 300')).toBe(800);
  });

  it('parses subtraction', () => {
    expect(computeExpectedFromPrompt('100 - 7')).toBe(93);
  });

  it('parses multiplication', () => {
    expect(computeExpectedFromPrompt('15 x 23')).toBe(345);
  });

  it('parses chained multiplication (3+ factors)', () => {
    expect(computeExpectedFromPrompt('6 x 7 x 8')).toBe(336);
    expect(computeExpectedFromPrompt('2 x 3 x 4 x 5')).toBe(120);
  });

  it('parses powers', () => {
    expect(computeExpectedFromPrompt('2^8')).toBe(256);
  });

  it('returns null for unparseable prompts', () => {
    expect(computeExpectedFromPrompt('hello')).toBeNull();
    expect(computeExpectedFromPrompt(null)).toBeNull();
    expect(computeExpectedFromPrompt(undefined)).toBeNull();
  });
});
