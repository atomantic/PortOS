import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readJSONFile, atomicWrite } from '../../lib/fileUtils.js';
import { submitPostSession, updatePostConfig, generateDrill, getSessionSkillContext, getPostReviewReps, deriveTaskCompletion, getPostProgress, benchmarkCompatibility, POST_BENCHMARK_PROTOCOL } from './meatspacePost.js';
import { getPostStats } from './meatspacePostStats.js';
import { createMemoryItem, generateMemoryDrill, submitPractice } from './meatspacePostMemory.js';
import { memoryItemCreateSchema, memoryPracticeSchema, postSessionSubmitSchema } from '../../lib/post/postValidation.js';
import { resolveDrillConfig } from './meatspacePostAdaptive.js';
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

describe('submitPostSession — idempotent upsert by client id (issue #2098)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A shared in-memory sessions store so a re-submit sees the first write.
    let sessionsStore = { sessions: [] };
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve(sessionsStore);
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      if (String(path).includes('post-sessions')) sessionsStore = data;
      return Promise.resolve(undefined);
    });
  });

  const ID = '11111111-1111-4111-8111-111111111111';
  const buildBody = () => ({
    id: ID,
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

  it('re-submitting the same id upserts (no duplicate record)', async () => {
    const first = await submitPostSession(buildBody());
    const second = await submitPostSession(buildBody());
    expect(first.id).toBe(ID);
    expect(second.id).toBe(ID);
    const lastWrite = atomicWrite.mock.calls.filter(([p]) => String(p).includes('post-sessions')).pop();
    const stored = lastWrite[1].sessions.filter(s => s.id === ID);
    expect(stored.length).toBe(1);
  });

  it('preserves the original date/startedAt on an idempotent re-submit (no midnight drift)', async () => {
    const first = await submitPostSession(buildBody());
    const second = await submitPostSession(buildBody());
    // A retry keeps the original day + start timestamp so history ordering and
    // streaks can't be corrupted by a re-submit that arrives later (or next day).
    expect(second.date).toBe(first.date);
    expect(second.startedAt).toBe(first.startedAt);
  });

  it('assigns a server uuid when the client omits an id', async () => {
    const { id, ...noId } = buildBody();
    const session = await submitPostSession(noId);
    expect(session.id).toMatch(/^[0-9a-f-]{36}$/i);
  });
});

describe('submitPostSession — memory post-processing never 500s a saved session (issue #2098)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-memory-items')) {
        // Malformed item (no mastery / schedule) so the mastery merge throws
        // when it dereferences item.mastery.chunks — exercising the isolation.
        return Promise.resolve({ items: [{ id: 'song-1', title: 'Broken' }] });
      }
      if (p.includes('post-sessions')) return Promise.resolve({ sessions: [] });
      return Promise.resolve(defaultValue);
    });
  });

  it('returns the saved session (does not throw) when memory post-processing fails', async () => {
    const session = await submitPostSession({
      cadence: 'daily',
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-sequence',
        memoryItemId: 'song-1',
        questions: [{ prompt: 'x', expected: 'y', answered: 'y', correct: true, responseMs: 500, chunkId: 'verse-1' }],
        score: 100,
        totalMs: 500,
      }],
      tags: {},
    });
    // The session itself persisted (200-equivalent) despite the memory throw.
    expect(session).toBeTruthy();
    const sessionWrite = atomicWrite.mock.calls.find(([p]) => String(p).includes('post-sessions'));
    expect(sessionWrite).toBeTruthy();
    expect(sessionWrite[1].sessions.length).toBe(1);
  });

  it('rescores memory-sequence deterministically with word-level partial credit and hint capping', async () => {
    const session = await submitPostSession({
      cadence: 'daily',
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-sequence',
        memoryItemId: 'elements-song',
        config: { timeLimitSec: 90 },
        questions: [
          {
            prompt: "There's antimony, arsenic, aluminum, selenium,",
            expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
            answered: 'And hydrogen and oxygen and nitrogen and',
            correct: false,
            responseMs: 10000,
            chunkId: 'verse-1',
            elements: ['H', 'O', 'N', 'Re'],
          },
          {
            prompt: 'And hydrogen and oxygen and nitrogen and rhenium,',
            expected: 'And nickel, neodymium, neptunium, germanium,',
            answered: 'And nickel, neodymium, neptunium, germanium,',
            correct: true,
            hintUsed: true,
            responseMs: 10000,
            chunkId: 'verse-1',
            elements: ['Ni', 'Nd', 'Np', 'Ge'],
          },
        ],
        // Client sends stale score; server must recompute deterministically.
        score: 0,
        totalMs: 20000,
      }],
      tags: {},
    });

    const task = session.tasks[0];
    expect(task.scorerProvenance).toBe('server-deterministic');
    expect(task.questions[0].wordCredit).toBeCloseTo(0.875, 4);
    expect(task.questions[0].correct).toBe(false);
    expect(task.questions[1].wordCredit).toBe(0.5);
    expect(task.questions[1].correct).toBe(false);
    expect(task.accuracy).toBeCloseTo(0.6875, 4);
    expect(task.score).toBe(67);
  });

  it('preserves config.selfPaced through postSessionSubmitSchema and rescores true/false/missing modes consistently', async () => {
    const slowQuestions = [
      {
        prompt: "There's antimony, arsenic, aluminum, selenium,",
        expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
        answered: 'And hydrogen and oxygen and nitrogen and',
        correct: false,
        responseMs: 180000,
        chunkId: 'verse-1',
      },
    ];

    const runRoundTrip = async (config) => {
      const parsed = postSessionSubmitSchema.parse({
        cadence: 'daily',
        modules: ['memory'],
        tasks: [{
          module: 'memory',
          type: 'memory-sequence',
          memoryItemId: 'elements-song',
          config,
          questions: slowQuestions,
          score: 0,
          totalMs: 180000,
        }],
      });
      return submitPostSession(parsed);
    };

    const selfPacedSession = await runRoundTrip({ count: 1, timeLimitSec: 90, selfPaced: true });
    expect(selfPacedSession.tasks[0].config.selfPaced).toBe(true);
    expect(selfPacedSession.tasks[0].score).toBe(88);

    const explicitTimedSession = await runRoundTrip({ count: 1, timeLimitSec: 90, selfPaced: false });
    expect(explicitTimedSession.tasks[0].config.selfPaced).toBe(false);
    expect(explicitTimedSession.tasks[0].score).toBe(70);

    const legacyMissingSession = await runRoundTrip({ count: 1, timeLimitSec: 90 });
    expect(legacyMissingSession.tasks[0].config.selfPaced).toBeUndefined();
    expect(legacyMissingSession.tasks[0].score).toBe(70);
  });
});

// =============================================================================
// SKILL RE-VERIFICATION HOOKS (issue #2096)
// =============================================================================

describe('getSessionSkillContext', () => {
  it('extracts a passed review rep from a task carrying reviewSkillId (accuracy >= 0.8)', () => {
    const session = { tasks: [{
      type: 'multiplication',
      config: { level: 1, factors: [1, 2], review: true, reviewSkillId: 'multiplication:L1' },
      questions: [
        { answered: 10, correct: true }, { answered: 20, correct: true },
        { answered: 30, correct: true }, { answered: 40, correct: true },
        { answered: 50, correct: false },
      ],
    }] };
    const { reviewResults, practicedSkillIds } = getSessionSkillContext(session);
    expect(reviewResults).toEqual([{ skillId: 'multiplication:L1', passed: true }]); // 4/5 = 0.8
    expect(practicedSkillIds).toEqual([]); // a review rep is NOT counted as practice
  });

  it('marks a review rep failed when answered accuracy < 0.8', () => {
    const session = { tasks: [{
      type: 'multiplication',
      config: { level: 1, review: true, reviewSkillId: 'multiplication:L1' },
      questions: [
        { answered: 10, correct: true }, { answered: 20, correct: false }, { answered: 30, correct: false },
      ],
    }] };
    expect(getSessionSkillContext(session).reviewResults).toEqual([{ skillId: 'multiplication:L1', passed: false }]);
  });

  it('marks a review rep FAILED when accuracy is high but completion is too low (bailed review)', () => {
    // One correct answer, four skipped: answered-only accuracy is 1.0, but the
    // review was barely completed — it must not bank a pass and advance the
    // interval without re-verifying the skill.
    const session = { tasks: [{
      type: 'multiplication',
      config: { level: 1, review: true, reviewSkillId: 'multiplication:L1' },
      questions: [
        { answered: 10, correct: true },
        { answered: null, correct: false }, { answered: null, correct: false },
        { answered: null, correct: false }, { answered: null, correct: false },
      ],
    }] };
    expect(getSessionSkillContext(session).reviewResults).toEqual([{ skillId: 'multiplication:L1', passed: false }]);
  });

  it('collects practiced skill ids from normal (non-review) progressive, math-ladder, and memory tasks', () => {
    const session = { tasks: [
      { type: 'multiplication', config: { level: 2 }, questions: [{ answered: 1, correct: true }] },
      { type: 'powers', config: { level: 1 }, questions: [{ answered: 81, correct: true }] },
      { type: 'doubling-chain', config: { level: 1, steps: 6 }, accuracy: 0.95, questions: [] },
      { type: 'serial-subtraction', config: { steps: 5 }, accuracy: 0.95, questions: [] },
      { type: 'estimation', config: { level: 2, tolerancePct: 14 }, accuracy: 0.95, questions: [] },
      { type: 'n-back', config: { level: 1 }, accuracy: 0.9, questions: [] },
      { type: 'task-switching', config: { level: 2 }, accuracy: 0.9, questions: [] },
      { type: 'go-no-go', config: { level: 1 }, accuracy: 0.9, questions: [] },
      { type: 'flanker', config: { level: 3 }, accuracy: 0.9, questions: [] },
      { type: 'memory-sequence', memoryItemId: 'song-1', questions: [{ chunkId: 'verse-1', correct: true }, { chunkId: 'verse-2', correct: true }] },
    ] };
    const { practicedSkillIds, reviewResults } = getSessionSkillContext(session);
    expect(reviewResults).toEqual([]);
    expect(practicedSkillIds.sort()).toEqual([
      'cognitive:flanker:L3', 'cognitive:go-no-go:L1', 'cognitive:n-back:L1', 'cognitive:task-switching:L2',
      'math:doubling-chain:L1', 'math:estimation:L2', 'math:serial-subtraction:L0',
      'memory:song-1:verse-1', 'memory:song-1:verse-2', 'multiplication:L2', 'powers:L1',
    ]);
  });

  it('records math-ladder maintenance review results without adding to practicedSkillIds', () => {
    const session = { tasks: [
      {
        type: 'doubling-chain',
        config: { level: 0, steps: 6, review: true, reviewSkillId: 'math:doubling-chain:L0' },
        accuracy: 1,
        completion: 1,
      },
      {
        type: 'estimation',
        config: { level: 1, tolerancePct: 10, review: true, reviewSkillId: 'math:estimation:L1' },
        accuracy: 0.5,
        completion: 1,
      },
    ] };
    const { practicedSkillIds, practiceResults, reviewResults } = getSessionSkillContext(session);
    expect(practicedSkillIds).toEqual([]);
    expect(practiceResults).toEqual([]);
    expect(reviewResults).toEqual([
      { skillId: 'math:doubling-chain:L0', passed: true },
      { skillId: 'math:estimation:L1', passed: false },
    ]);
  });

  it('evaluates non-review practice tasks against accuracy and completion gates', () => {
    const session = { tasks: [
      {
        type: 'multiplication',
        config: { level: 7 },
        questions: [
          { answered: 10, correct: true }, { answered: 20, correct: true },
          { answered: 30, correct: true }, { answered: 40, correct: true },
          { answered: 50, correct: false },
        ],
      },
      {
        type: 'applied-numeracy',
        config: { difficulty: 3 },
        questions: [
          { answered: 10, correct: true }, { answered: 20, correct: false },
          { answered: 30, correct: false }, { answered: 40, correct: false },
        ],
      },
      {
        type: 'powers',
        config: { level: 2 },
        // High answered accuracy (1.0) but low completion (0.2 < 0.75) -> failed.
        questions: [
          { answered: 81, correct: true },
          { answered: null, correct: false }, { answered: null, correct: false },
          { answered: null, correct: false }, { answered: null, correct: false },
        ],
      },
    ] };
    const { practicedSkillIds, practiceResults, reviewResults } = getSessionSkillContext(session);
    expect(reviewResults).toEqual([]);
    expect(practicedSkillIds).toEqual(['multiplication:L7', 'applied-numeracy:D3', 'powers:L2']);
    expect(practiceResults).toEqual([
      { skillId: 'multiplication:L7', passed: true },
      { skillId: 'applied-numeracy:D3', passed: false },
      { skillId: 'powers:L2', passed: false },
    ]);
  });

  it('settles due reviews via gated normal practice during submitPostSession and lets formal review take precedence', async () => {
    let sessionsStore = { sessions: [] };
    let reviewStore = {
      skills: {
        'multiplication:L7': {
          skillId: 'multiplication:L7',
          kind: 'multiplication',
          label: 'Multiplication 3×3-digit',
          drillType: 'multiplication',
          level: 7,
          factors: [3, 3],
          masteredAt: '2026-07-01T00:00:00.000Z',
          lastPracticedAt: '2026-07-01T00:00:00.000Z',
          lastReviewedAt: null,
          reviewStage: 0,
          nextReviewAt: '2026-07-08T00:00:00.000Z',
          status: 'fresh',
          reviewsPassed: 0,
          reviewsTaken: 0,
          verificationPasses: 0,
          reviewHistory: [],
        },
        'applied-numeracy:D2': {
          skillId: 'applied-numeracy:D2',
          kind: 'applied-numeracy',
          label: 'Applied Numeracy level 2',
          drillType: 'applied-numeracy',
          level: null,
          factors: null,
          config: { difficulty: 2 },
          masteredAt: '2026-07-01T00:00:00.000Z',
          lastPracticedAt: '2026-07-01T00:00:00.000Z',
          lastReviewedAt: null,
          reviewStage: 0,
          nextReviewAt: '2026-07-08T00:00:00.000Z',
          status: 'fresh',
          reviewsPassed: 0,
          reviewsTaken: 0,
          verificationPasses: 0,
          reviewHistory: [],
        },
      },
    };
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve(sessionsStore);
      if (p.includes('post-review-schedule')) return Promise.resolve(structuredClone(reviewStore));
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      const p = String(path);
      if (p.includes('post-sessions')) sessionsStore = data;
      if (p.includes('post-review-schedule')) reviewStore = data;
      return Promise.resolve(undefined);
    });

    vi.useFakeTimers();
    try {
      // Pre-due normal drill (day 4) updates lastPracticedAt without pushing nextReviewAt.
      vi.setSystemTime(new Date('2026-07-05T00:00:00.000Z'));
      await submitPostSession({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        cadence: 'daily',
        modules: ['mental-math'],
        tasks: [{
          module: 'mental-math',
          type: 'multiplication',
          config: { level: 7, count: 4 },
          questions: [
            { prompt: '11 x 11', expected: 121, answered: 121, responseMs: 800 },
            { prompt: '12 x 12', expected: 144, answered: 144, responseMs: 800 },
            { prompt: '13 x 13', expected: 169, answered: 169, responseMs: 800 },
            { prompt: '14 x 14', expected: 196, answered: 196, responseMs: 800 },
          ],
          totalMs: 3200,
        }],
      });
      expect(reviewStore.skills['multiplication:L7'].nextReviewAt).toBe('2026-07-08T00:00:00.000Z');
      expect(reviewStore.skills['multiplication:L7'].lastPracticedAt).toBe('2026-07-05T00:00:00.000Z');
      expect(reviewStore.skills['multiplication:L7'].reviewsTaken).toBe(0);

      // Due session with both formal review (pass) and normal task (fail) for multiplication:L7
      // plus a failing normal task for due applied-numeracy:D2.
      vi.setSystemTime(new Date('2026-07-08T12:00:00.000Z'));
      await submitPostSession({
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        cadence: 'daily',
        modules: ['mental-math'],
        tasks: [
          {
            module: 'mental-math',
            type: 'multiplication',
            config: { level: 7, count: 4, review: true, reviewSkillId: 'multiplication:L7' },
            questions: [
              { prompt: '11 x 11', expected: 121, answered: 121, responseMs: 800 },
              { prompt: '12 x 12', expected: 144, answered: 144, responseMs: 800 },
              { prompt: '13 x 13', expected: 169, answered: 169, responseMs: 800 },
              { prompt: '14 x 14', expected: 196, answered: 196, responseMs: 800 },
            ],
            totalMs: 3200,
          },
          {
            module: 'mental-math',
            type: 'multiplication',
            config: { level: 7, count: 4 },
            questions: [
              { prompt: '11 x 11', expected: 121, answered: 0, responseMs: 800 },
              { prompt: '12 x 12', expected: 144, answered: 0, responseMs: 800 },
              { prompt: '13 x 13', expected: 169, answered: 0, responseMs: 800 },
              { prompt: '14 x 14', expected: 196, answered: 0, responseMs: 800 },
            ],
            totalMs: 3200,
          },
          {
            module: 'mental-math',
            type: 'applied-numeracy',
            config: { difficulty: 2, count: 4 },
            questions: [
              { prompt: 'q1', expected: 10, answered: 10, correct: true, responseMs: 800 },
              { prompt: 'q2', expected: 20, answered: null, correct: false, responseMs: 0 },
              { prompt: 'q3', expected: 30, answered: null, correct: false, responseMs: 0 },
              { prompt: 'q4', expected: 40, answered: null, correct: false, responseMs: 0 },
            ],
            totalMs: 800,
          },
        ],
      });

      // multiplication:L7 recorded ONLY the formal passing review (no double-count, not overwritten by normal fail).
      expect(reviewStore.skills['multiplication:L7'].status).toBe('fresh');
      expect(reviewStore.skills['multiplication:L7'].reviewsTaken).toBe(1);
      expect(reviewStore.skills['multiplication:L7'].reviewsPassed).toBe(1);
      expect(reviewStore.skills['multiplication:L7'].reviewStage).toBe(1);
      expect(reviewStore.skills['multiplication:L7'].verificationPasses).toBe(1);

      // applied-numeracy:D2 was due and incomplete (1/4 = 0.25 < 0.75) -> needs-refresh + 3-day retry.
      expect(reviewStore.skills['applied-numeracy:D2'].status).toBe('needs-refresh');
      expect(reviewStore.skills['applied-numeracy:D2'].reviewsTaken).toBe(1);
      expect(reviewStore.skills['applied-numeracy:D2'].reviewsPassed).toBe(0);
      expect(reviewStore.skills['applied-numeracy:D2'].nextReviewAt).toBe('2026-07-11T12:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('evaluates cumulative Powers pools per exact technique rung rather than task-wide aggregates', () => {
    // 4 easier lower-rung recalls correct + 1 exact-L3 (halve-shift) wrong = 80% task-wide,
    // but exact-L3 accuracy is 0% and must NOT pass powers:L3.
    const mixedHighWrong = getSessionSkillContext({
      tasks: [{
        type: 'powers',
        config: { level: 3, technique: 'halve-shift' },
        accuracy: 0.8,
        completion: 1,
        questions: [
          { prompt: '2^3', answered: 8, correct: true },
          { prompt: '2^5', answered: 32, correct: true },
          { prompt: '3^3', answered: 27, correct: true },
          { prompt: '2^12', answered: 4096, correct: true },
          { prompt: '5^6', answered: 15000, correct: false },
        ],
      }],
    });
    expect(mixedHighWrong.practicedSkillIds).toEqual(['powers:L0', 'powers:L1', 'powers:L2', 'powers:L3']);
    expect(mixedHighWrong.practiceResults).toEqual([
      { skillId: 'powers:L0', passed: true },
      { skillId: 'powers:L1', passed: true },
      { skillId: 'powers:L2', passed: true },
      { skillId: 'powers:L3', passed: false },
    ]);

    // All-lower-rung draw in an L3 drill: zero exact-L3 questions -> powers:L3 omitted (left due).
    const allLowerRung = getSessionSkillContext({
      tasks: [{
        type: 'powers',
        config: { level: 3, technique: 'halve-shift' },
        accuracy: 1,
        completion: 1,
        questions: [
          { prompt: '2^3', answered: 8, correct: true },
          { prompt: '2^4', answered: 16, correct: true },
          { prompt: '3^3', answered: 27, correct: true },
          { prompt: '5^3', answered: 125, correct: true },
          { prompt: '2^11', answered: 2048, correct: true },
        ],
      }],
    });
    expect(allLowerRung.practicedSkillIds).toEqual(['powers:L0', 'powers:L1', 'powers:L2']);
    expect(allLowerRung.practiceResults).toEqual([
      { skillId: 'powers:L0', passed: true },
      { skillId: 'powers:L1', passed: true },
      { skillId: 'powers:L2', passed: true },
    ]);

    // Per-rung completion gate: 4 easier correct + 1/2 exact-L3 answered (83% task completion,
    // 100% answered accuracy, but only 50% exact-L3 completion < 75%) -> powers:L3 fails.
    const partialHighRung = getSessionSkillContext({
      tasks: [{
        type: 'powers',
        config: { level: 3, technique: 'halve-shift' },
        accuracy: 1,
        completion: 5 / 6,
        questions: [
          { prompt: '2^3', answered: 8, correct: true },
          { prompt: '2^4', answered: 16, correct: true },
          { prompt: '3^3', answered: 27, correct: true },
          { prompt: '2^11', answered: 2048, correct: true },
          { prompt: '5^5', answered: 3125, correct: true },
          { prompt: '5^6', answered: null, correct: false },
        ],
      }],
    });
    expect(partialHighRung.practiceResults).toEqual([
      { skillId: 'powers:L0', passed: true },
      { skillId: 'powers:L1', passed: true },
      { skillId: 'powers:L2', passed: true },
      { skillId: 'powers:L3', passed: false },
    ]);

    // Empty questions array carries no exact-rung item evidence -> left due.
    const emptyQuestions = getSessionSkillContext({
      tasks: [{
        type: 'powers',
        config: { level: 3, technique: 'halve-shift' },
        accuracy: 1,
        completion: 1,
        questions: [],
      }],
    });
    expect(emptyQuestions.practicedSkillIds).toEqual([]);
    expect(emptyQuestions.practiceResults).toEqual([]);
  });

  it('does not let lower-rung Powers recalls certify or settle a due higher-rung review in submitPostSession', async () => {
    let sessionsStore = { sessions: [] };
    let reviewStore = {
      skills: {
        'powers:L3': {
          skillId: 'powers:L3',
          kind: 'powers',
          label: 'Powers Use 5^n = 10^n / 2^n',
          drillType: 'powers',
          level: 3,
          config: { technique: 'halve-shift' },
          masteredAt: '2026-07-01T00:00:00.000Z',
          lastPracticedAt: '2026-07-01T00:00:00.000Z',
          lastReviewedAt: '2026-07-08T00:00:00.000Z',
          reviewStage: 2,
          nextReviewAt: '2026-10-06T00:00:00.000Z',
          status: 'fresh',
          reviewsPassed: 2,
          reviewsTaken: 2,
          verificationPasses: 2,
          reviewHistory: [],
        },
      },
    };
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve(sessionsStore);
      if (p.includes('post-review-schedule')) return Promise.resolve(structuredClone(reviewStore));
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      const p = String(path);
      if (p.includes('post-sessions')) sessionsStore = data;
      if (p.includes('post-review-schedule')) reviewStore = data;
      return Promise.resolve(undefined);
    });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-10-07T00:00:00.000Z'));

      // 1. All-lower-rung draw at config.level=3 leaves due powers:L3 untouched and still due.
      await submitPostSession({
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        cadence: 'daily',
        modules: ['mental-math'],
        tasks: [{
          module: 'mental-math',
          type: 'powers',
          config: { level: 3, count: 5, technique: 'halve-shift' },
          questions: [
            { prompt: '2^3', expected: 8, answered: 8, responseMs: 700 },
            { prompt: '2^5', expected: 32, answered: 32, responseMs: 700 },
            { prompt: '3^3', expected: 27, answered: 27, responseMs: 800 },
            { prompt: '5^3', expected: 125, answered: 125, responseMs: 800 },
            { prompt: '2^11', expected: 2048, answered: 2048, responseMs: 1200 },
          ],
          totalMs: 4200,
        }],
      });
      expect(reviewStore.skills['powers:L3'].status).toBe('fresh');
      expect(reviewStore.skills['powers:L3'].nextReviewAt).toBe('2026-10-06T00:00:00.000Z');
      expect(reviewStore.skills['powers:L3'].reviewsTaken).toBe(2);
      expect(reviewStore.skills['powers:L3'].verificationPasses).toBe(2);
      expect(reviewStore.skills['powers:L3'].lastPracticedAt).toBe('2026-07-01T00:00:00.000Z');

      // 2. Mixed-pool draw with 4 easier correct + 1 exact-L3 wrong (80% task aggregate)
      // must fail powers:L3 to needs-refresh rather than certifying permanent mastery.
      await submitPostSession({
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
        cadence: 'daily',
        modules: ['mental-math'],
        tasks: [{
          module: 'mental-math',
          type: 'powers',
          config: { level: 3, count: 5, technique: 'halve-shift' },
          questions: [
            { prompt: '2^3', expected: 8, answered: 8, responseMs: 700 },
            { prompt: '2^5', expected: 32, answered: 32, responseMs: 700 },
            { prompt: '3^3', expected: 27, answered: 27, responseMs: 800 },
            { prompt: '2^12', expected: 4096, answered: 4096, responseMs: 1200 },
            { prompt: '5^6', expected: 15625, answered: 15000, responseMs: 2500 },
          ],
          totalMs: 5900,
        }],
      });
      expect(reviewStore.skills['powers:L3'].status).toBe('needs-refresh');
      expect(reviewStore.skills['powers:L3'].reviewsTaken).toBe(3);
      expect(reviewStore.skills['powers:L3'].reviewsPassed).toBe(2);
      expect(reviewStore.skills['powers:L3'].verificationPasses).toBe(0);
      expect(reviewStore.skills['powers:L3'].nextReviewAt).toBe('2026-10-10T00:00:00.000Z');

      // 3. Once the 3-day retry is due, exact-L3 passing questions recover powers:L3.
      vi.setSystemTime(new Date('2026-10-10T00:00:00.000Z'));
      await submitPostSession({
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
        cadence: 'daily',
        modules: ['mental-math'],
        tasks: [{
          module: 'mental-math',
          type: 'powers',
          config: { level: 3, count: 5, technique: 'halve-shift' },
          questions: [
            { prompt: '2^3', expected: 8, answered: 8, responseMs: 700 },
            { prompt: '3^3', expected: 27, answered: 27, responseMs: 800 },
            { prompt: '5^5', expected: 3125, answered: 3125, responseMs: 2000 },
            { prompt: '5^6', expected: 15625, answered: 15625, responseMs: 2200 },
            { prompt: '5^7', expected: 78125, answered: 78125, responseMs: 2400 },
          ],
          totalMs: 8100,
        }],
      });
      expect(reviewStore.skills['powers:L3'].status).toBe('fresh');
      expect(reviewStore.skills['powers:L3'].reviewsTaken).toBe(4);
      expect(reviewStore.skills['powers:L3'].reviewsPassed).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('regenerates a due executive-control review at its mastered ladder rung', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-review-schedule')) return Promise.resolve({
        skills: {
          'cognitive:flanker:L2': {
            skillId: 'cognitive:flanker:L2',
            kind: 'cognitive',
            label: 'Flanker Balanced field',
            drillType: 'flanker',
            level: 2,
            config: { level: 2, congruentPct: 50, flankerDistance: 'near', flankerStrength: 'strong' },
            nextReviewAt: '2020-01-01T00:00:00.000Z',
            status: 'fresh',
          },
        },
      });
      if (p.includes('post-config')) return Promise.resolve({
        cognitive: { drillTypes: { flanker: { enabled: true, progressive: true } } },
      });
      return Promise.resolve(defaultValue);
    });

    const [rep] = await getPostReviewReps(new Date('2026-07-31T00:00:00.000Z'));
    expect(rep).toMatchObject({
      type: 'flanker',
      config: {
        level: 2,
        congruentPct: 50,
        flankerDistance: 'near',
        flankerStrength: 'strong',
        review: true,
        reviewSkillId: 'cognitive:flanker:L2',
      },
    });
    expect(generateDrill(rep.type, rep.config).trials.length).toBeGreaterThan(0);
  });

  it('regenerates a due Powers review from only its mastered technique rung', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      if (String(path).includes('post-review-schedule')) return Promise.resolve({
        skills: {
          'powers:L1': {
            skillId: 'powers:L1',
            kind: 'powers',
            label: 'Powers Small squares & cubes',
            drillType: 'powers',
            level: 1,
            config: { technique: 'recall-small' },
            nextReviewAt: '2020-01-01T00:00:00.000Z',
            status: 'fresh',
          },
        },
      });
      return Promise.resolve(defaultValue);
    });

    const [rep] = await getPostReviewReps(new Date('2026-07-31T00:00:00.000Z'));
    expect(rep).toMatchObject({
      type: 'powers',
      config: { level: 1, technique: 'recall-small', review: true, reviewSkillId: 'powers:L1' },
    });
    const drill = generateDrill(rep.type, rep.config);
    expect(drill.questions).toHaveLength(5);
    expect(drill.questions.every(question => question.techniqueLevel === 1)).toBe(true);
  });

  it('does not return a due Powers review after Powers is disabled', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-review-schedule')) return Promise.resolve({
        skills: {
          'powers:L1': {
            skillId: 'powers:L1', kind: 'powers', label: 'Powers review',
            drillType: 'powers', level: 1,
            nextReviewAt: '2020-01-01T00:00:00.000Z', status: 'fresh',
          },
        },
      });
      if (p.includes('post-config')) return Promise.resolve({
        mentalMath: { drillTypes: { powers: { enabled: false } } },
      });
      return Promise.resolve(defaultValue);
    });

    expect(await getPostReviewReps(new Date('2026-07-31T00:00:00.000Z'))).toEqual([]);
  });

  it('regenerates due math-ladder reviews using entry.config or mathLadderLevelConfig fallback and respects disabled drills', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-review-schedule')) return Promise.resolve({
        skills: {
          'math:doubling-chain:L0': {
            skillId: 'math:doubling-chain:L0',
            kind: 'math-ladder',
            label: 'doubling-chain 4 steps',
            drillType: 'doubling-chain',
            level: 0,
            config: { steps: 4 },
            nextReviewAt: '2020-01-01T00:00:00.000Z',
            status: 'fresh',
          },
          'math:estimation:L1': {
            skillId: 'math:estimation:L1',
            kind: 'math-ladder',
            label: 'estimation ±17% tolerance',
            drillType: 'estimation',
            level: 1,
            // No stored config — should fall back to mathLadderLevelConfig('estimation', 1).
            nextReviewAt: '2020-01-02T00:00:00.000Z',
            status: 'needs-refresh',
          },
        },
      });
      if (p.includes('post-config')) return Promise.resolve({
        mentalMath: { drillTypes: { 'doubling-chain': { enabled: true }, estimation: { enabled: true } } },
      });
      return Promise.resolve(defaultValue);
    });

    const reps = await getPostReviewReps(new Date('2026-07-31T00:00:00.000Z'), 5);
    expect(reps).toHaveLength(2);
    expect(reps[0]).toMatchObject({
      skillId: 'math:doubling-chain:L0',
      module: 'mental-math',
      type: 'doubling-chain',
      state: 'due',
      config: { steps: 4, level: 0, review: true, reviewSkillId: 'math:doubling-chain:L0' },
    });
    expect(reps[1]).toMatchObject({
      skillId: 'math:estimation:L1',
      module: 'mental-math',
      type: 'estimation',
      state: 'needs-refresh',
      config: { tolerancePct: 17, level: 1, review: true, reviewSkillId: 'math:estimation:L1' },
    });
    expect(generateDrill(reps[0].type, reps[0].config).questions).toHaveLength(4);
    expect(generateDrill(reps[1].type, reps[1].config).config.tolerancePct).toBe(17);

    // Disabled drill must be filtered out.
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-review-schedule')) return Promise.resolve({
        skills: {
          'math:doubling-chain:L0': {
            skillId: 'math:doubling-chain:L0',
            kind: 'math-ladder',
            label: 'doubling-chain 6 steps',
            drillType: 'doubling-chain',
            level: 0,
            config: { steps: 6 },
            nextReviewAt: '2020-01-01T00:00:00.000Z',
            status: 'fresh',
          },
        },
      });
      if (p.includes('post-config')) return Promise.resolve({
        mentalMath: { drillTypes: { 'doubling-chain': { enabled: false } } },
      });
      return Promise.resolve(defaultValue);
    });
    expect(await getPostReviewReps(new Date('2026-07-31T00:00:00.000Z'))).toEqual([]);
  });

  it('regenerates due Applied Numeracy reviews at Level 2 and Level 3 for config, legacy difficulty, and skillId-suffix entries and skips unresolvable entries', async () => {
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-review-schedule')) return Promise.resolve({
        skills: {
          'applied-numeracy:bad': {
            skillId: 'applied-numeracy:bad',
            kind: 'applied-numeracy',
            label: 'Applied Numeracy invalid',
            drillType: 'applied-numeracy',
            config: null,
            nextReviewAt: '2020-01-01T00:00:00.000Z',
            status: 'fresh',
          },
          'applied-numeracy:D9': {
            skillId: 'applied-numeracy:D9',
            kind: 'applied-numeracy',
            label: 'Applied Numeracy out of range',
            drillType: 'applied-numeracy',
            config: { difficulty: 9 },
            nextReviewAt: '2020-01-02T00:00:00.000Z',
            status: 'fresh',
          },
          'applied-numeracy:D2': {
            skillId: 'applied-numeracy:D2',
            kind: 'applied-numeracy',
            label: 'Applied Numeracy level 2',
            drillType: 'applied-numeracy',
            config: { difficulty: 2 },
            nextReviewAt: '2020-01-03T00:00:00.000Z',
            status: 'fresh',
          },
          'applied-numeracy:D3': {
            skillId: 'applied-numeracy:D3',
            kind: 'applied-numeracy',
            label: 'Applied Numeracy level 3',
            drillType: 'applied-numeracy',
            // Legacy persisted entry with neither config nor difficulty field — must recover D3 from skillId.
            config: null,
            nextReviewAt: '2020-01-04T00:00:00.000Z',
            status: 'needs-refresh',
          },
          'applied-numeracy:legacy-prop': {
            skillId: 'applied-numeracy:legacy-prop',
            kind: 'applied-numeracy',
            label: 'Applied Numeracy legacy prop',
            drillType: 'applied-numeracy',
            config: null,
            difficulty: 2,
            nextReviewAt: '2020-01-05T00:00:00.000Z',
            status: 'fresh',
          },
        },
      });
      if (p.includes('post-config')) return Promise.resolve({
        mentalMath: { drillTypes: { 'applied-numeracy': { enabled: true } } },
      });
      return Promise.resolve(defaultValue);
    });

    // Limit 3: the 2 invalid entries are skipped without consuming slots, returning the 3 valid reps.
    const reps = await getPostReviewReps(new Date('2026-07-31T00:00:00.000Z'), 3);
    expect(reps).toHaveLength(3);
    expect(reps[0]).toMatchObject({
      skillId: 'applied-numeracy:D2',
      module: 'mental-math',
      type: 'applied-numeracy',
      state: 'due',
      config: { count: 5, difficulty: 2, review: true, reviewSkillId: 'applied-numeracy:D2' },
    });
    expect(reps[1]).toMatchObject({
      skillId: 'applied-numeracy:D3',
      module: 'mental-math',
      type: 'applied-numeracy',
      state: 'needs-refresh',
      config: { count: 5, difficulty: 3, review: true, reviewSkillId: 'applied-numeracy:D3' },
    });
    expect(reps[2]).toMatchObject({
      skillId: 'applied-numeracy:legacy-prop',
      module: 'mental-math',
      type: 'applied-numeracy',
      state: 'due',
      config: { count: 5, difficulty: 2, review: true, reviewSkillId: 'applied-numeracy:legacy-prop' },
    });

    // generateDrill must produce Level 2 and Level 3 questions and never fall back to Level 1.
    const d2Drill = generateDrill(reps[0].type, reps[0].config);
    expect(d2Drill.config.difficulty).toBe(2);
    expect(d2Drill.questions).toHaveLength(5);
    expect(d2Drill.questions.every(q => q.difficulty === 2)).toBe(true);

    const d3Drill = generateDrill(reps[1].type, reps[1].config);
    expect(d3Drill.config.difficulty).toBe(3);
    expect(d3Drill.questions).toHaveLength(5);
    expect(d3Drill.questions.every(q => q.difficulty === 3)).toBe(true);
  });
});

describe('resolveDrillConfig — maintenance-review bypass (issue #2096)', () => {
  it('a review request passes its explicit level/factors through untouched (no ladder override)', async () => {
    const requested = { count: 5, level: 0, factors: [1, 1], review: true, reviewSkillId: 'multiplication:L0' };
    const { config, progression } = await resolveDrillConfig('multiplication', requested);
    // Level 0 survives — the progression ladder did NOT re-resolve it to the
    // user's current (higher) rung, which is the whole point of a review rep.
    expect(config).toEqual(requested);
    expect(progression).toBeNull();
  });
});

describe('updatePostConfig — cognitive pair constraints (#9460)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    atomicWrite.mockResolvedValue(undefined);
  });

  it('rejects a one-field patch that inverts a pair with the stored partner, without writing', async () => {
    readJSONFile.mockResolvedValue({ cognitive: { drillTypes: { 'reaction-time': { minDelayMs: 4000, maxDelayMs: 5000 } } } });
    await expect(updatePostConfig({ cognitive: { drillTypes: { 'reaction-time': { maxDelayMs: 300 } } } }))
      .rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('does not block unrelated patches because another drill holds a legacy inverted pair', async () => {
    readJSONFile.mockResolvedValue({ cognitive: { drillTypes: { 'reaction-time': { minDelayMs: 4000, maxDelayMs: 300 } } } });
    await expect(updatePostConfig({ adaptive: { enabled: true } })).resolves.toBeTruthy();
    expect(atomicWrite).toHaveBeenCalledTimes(1);
  });
});

describe('cognitive generators honor the shared pair contract (#9460)', () => {
  it('a valid manual pair runs exactly as saved', () => {
    expect(generateCognitiveDrill('go-no-go', { stimulusMs: 700, responseDeadlineMs: 900 }).config)
      .toMatchObject({ stimulusMs: 700, responseDeadlineMs: 900 });
    expect(generateCognitiveDrill('digit-span', { startLength: 4, maxLength: 6 }).config)
      .toMatchObject({ startLength: 4, maxLength: 6 });
    expect(generateCognitiveDrill('reaction-time', { minDelayMs: 500, maxDelayMs: 900 }).config)
      .toMatchObject({ minDelayMs: 500, maxDelayMs: 900 });
  });
});

describe('submitPostSession — partial early-finished drill completion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    let sessionsStore = { sessions: [] };
    readJSONFile.mockImplementation((path, defaultValue) => {
      if (String(path).includes('post-sessions')) return Promise.resolve(sessionsStore);
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      if (String(path).includes('post-sessions')) sessionsStore = data;
      return Promise.resolve(undefined);
    });
  });

  it('persists 1/8 completion (0.125) rather than 100% when an early-finished drill pads unanswered placeholders', async () => {
    const saved = await submitPostSession({
      id: '22222222-2222-4222-8222-222222222222',
      cadence: 'daily',
      modules: ['mental-math'],
      tasks: [{
        module: 'mental-math',
        type: 'multiplication',
        config: { count: 8 },
        totalMs: 4000,
        questions: [
          { prompt: '6 x 7', expected: 42, answered: 42, correct: true, responseMs: 1200 },
          { prompt: '8 x 9', expected: 72, answered: null, correct: false, responseMs: 0 },
          { prompt: '5 x 5', expected: 25, answered: null, correct: false, responseMs: 0 },
          { prompt: '4 x 8', expected: 32, answered: null, correct: false, responseMs: 0 },
          { prompt: '7 x 7', expected: 49, answered: null, correct: false, responseMs: 0 },
          { prompt: '9 x 6', expected: 54, answered: null, correct: false, responseMs: 0 },
          { prompt: '3 x 9', expected: 27, answered: null, correct: false, responseMs: 0 },
          { prompt: '8 x 8', expected: 64, answered: null, correct: false, responseMs: 0 },
        ],
      }],
    });

    const [task] = saved.tasks;
    expect(task.answeredCount).toBe(1);
    expect(task.totalCount).toBe(8);
    expect(task.accuracy).toBe(1);
    expect(task.completion).toBeCloseTo(1 / 8, 5);
    expect(deriveTaskCompletion(task)).toBeCloseTo(1 / 8, 5);
  });
});

describe('submitPostSession — explicit lapsed status and server evidence semantics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    let sessionsStore = { sessions: [] };
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions.json')) return Promise.resolve(sessionsStore);
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, payload) => {
      if (String(path).includes('post-sessions.json')) sessionsStore = payload;
      return Promise.resolve(undefined);
    });
  });

  it('persists status: lapsed, skips review-schedule mutations, and excludes lapsed runs from stats, progress, and benchmark compatibility', async () => {
    const saved = await submitPostSession({
      id: '44444444-4444-4444-8444-444444444444',
      status: 'lapsed',
      modules: ['mental-math'],
      tasks: [{
        module: 'mental-math',
        type: 'multiplication',
        config: { level: 1, review: true, reviewSkillId: 'multiplication:L1' },
        totalMs: 5000,
        questions: [
          { prompt: '6 x 7', expected: 42, answered: 42, correct: true, responseMs: 1200 },
          { prompt: '8 x 9', expected: 72, answered: null, correct: false, responseMs: 0 },
        ],
      }],
    });

    expect(saved.status).toBe('lapsed');
    expect(getSessionSkillContext(saved)).toEqual({ practicedSkillIds: [], practiceResults: [], reviewResults: [] });

    // Review schedule file must not be written for a lapsed session.
    const reviewWrites = atomicWrite.mock.calls.filter(([path]) => String(path).includes('post-review-schedule.json'));
    expect(reviewWrites).toHaveLength(0);

    const history = { sessions: [saved], training: [] };
    const stats = await getPostStats(30, history);
    expect(stats.sessionCount).toBe(0);
    expect(stats.overall).toBeNull();
    expect(stats.currentStreak).toBe(0);
    expect(stats.evidenceByDrillCount).toEqual({});

    const progress = await getPostProgress({ days: 30, history });
    expect(progress.series.byDay).toEqual([]);
    expect(progress.streak.current).toBe(0);

    expect(benchmarkCompatibility({
      ...saved,
      benchmark: {
        protocolId: 'post-foundation-battery',
        protocolVersion: 1,
        scorerVersion: 'post-deterministic-v2',
        formId: 'a',
      },
    })).toBe('lapsed');
  });
});

describe('memory-sequence end-to-end generated long-line submission', () => {
  it('validates and scores a generated 201-word (>2,000-char) sequence drill through session and practice submit', async () => {
    vi.clearAllMocks();
    let sessionsStore = { sessions: [] };
    let memoryStore = { items: [] };
    let trainingStore = { entries: [] };
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve(sessionsStore);
      if (p.includes('post-memory-items')) return Promise.resolve(memoryStore);
      if (p.includes('post-training-log')) return Promise.resolve(trainingStore);
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      const p = String(path);
      if (p.includes('post-sessions')) sessionsStore = data;
      if (p.includes('post-memory-items')) memoryStore = data;
      if (p.includes('post-training-log')) trainingStore = data;
      return Promise.resolve(undefined);
    });

    const longPassage = Array.from({ length: 201 }, (_, i) => `passageword${i}`).join(' ');
    expect(longPassage.length).toBeGreaterThan(2000);

    const createPayload = memoryItemCreateSchema.parse({
      title: 'Long Passage Memory Item',
      type: 'speech',
      lines: ['Opening prompt line before the long passage', longPassage],
    });
    const item = await createMemoryItem(createPayload);

    const drill = await generateMemoryDrill({ mode: 'sequence', count: 1, memoryItemId: item.id });
    expect(drill).toBeTruthy();
    expect(drill.questions).toHaveLength(1);
    expect(drill.questions[0].expected).toBe(longPassage);

    const exactSessionPayload = postSessionSubmitSchema.parse({
      id: '44444444-4444-4444-8444-444444444444',
      cadence: 'daily',
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-sequence',
        memoryItemId: item.id,
        config: { count: 1, timeLimitSec: 120 },
        questions: [{
          prompt: drill.questions[0].prompt,
          expected: drill.questions[0].expected,
          answered: drill.questions[0].expected,
          chunkId: drill.questions[0].chunkId,
          responseMs: 0,
        }],
        totalMs: 5000,
      }],
    });
    const savedExact = await submitPostSession(exactSessionPayload);
    expect(savedExact.tasks[0]).toMatchObject({
      score: 100,
      accuracy: 1,
      completion: 1,
      scorerProvenance: 'server-deterministic',
    });
    expect(savedExact.tasks[0].questions[0]).toMatchObject({
      correct: true,
      wordCredit: 1,
    });

    // Partial recall over >200 words exercises the nonquadratic greedy alignment fallback.
    const partialAnswer = Array.from({ length: 100 }, (_, i) => `passageword${i}`).join(' ');
    const partialSessionPayload = postSessionSubmitSchema.parse({
      id: '55555555-5555-4555-8555-555555555555',
      cadence: 'daily',
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-sequence',
        memoryItemId: item.id,
        config: { count: 1, timeLimitSec: 120 },
        questions: [{
          prompt: drill.questions[0].prompt,
          expected: drill.questions[0].expected,
          answered: partialAnswer,
          chunkId: drill.questions[0].chunkId,
          responseMs: 10000,
        }],
        totalMs: 10000,
      }],
    });
    const savedPartial = await submitPostSession(partialSessionPayload);
    expect(savedPartial.tasks[0].questions[0].correct).toBe(false);
    expect(savedPartial.tasks[0].questions[0].wordCredit).toBeCloseTo(100 / 201, 4);
    expect(savedPartial.tasks[0].accuracy).toBeCloseTo(100 / 201, 4);

    // Practice endpoint also accepts the generated long line.
    const practicePayload = memoryPracticeSchema.parse({
      mode: 'sequence',
      chunkId: drill.questions[0].chunkId,
      results: [{
        correct: true,
        chunkId: drill.questions[0].chunkId,
        expected: drill.questions[0].expected,
        answered: drill.questions[0].expected,
      }],
      totalMs: 5000,
    });
    const practiced = await submitPractice(item.id, practicePayload);
    expect(practiced).toBeTruthy();
  });
});

describe('benchmark session review-schedule isolation', () => {
  const formA = POST_BENCHMARK_PROTOCOL.forms.find((f) => f.formId === 'a');

  it('getSessionSkillContext returns empty results for compatible and legacy benchmark sessions', () => {
    const baseTasks = [
      {
        module: 'mental-math',
        type: 'doubling-chain',
        config: { startValue: 5, steps: 8 },
        accuracy: 1,
        completion: 1,
        questions: [{ answered: 10, correct: true }],
      },
      {
        module: 'cognitive',
        type: 'task-switching',
        config: { level: 1, reviewSkillId: 'cognitive:task-switching:L1' },
        accuracy: 0.4,
        completion: 1,
        questions: [{ answered: 'a', correct: false }],
      },
    ];

    const compatible = {
      benchmark: {
        protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
        protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
        scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
        formId: 'a',
      },
      tasks: baseTasks,
    };
    const legacy = {
      benchmark: {
        ...compatible.benchmark,
        scorerVersion: 'post-deterministic-v1',
      },
      tasks: baseTasks,
    };

    expect(getSessionSkillContext(compatible)).toEqual({ practicedSkillIds: [], practiceResults: [], reviewResults: [] });
    expect(getSessionSkillContext(legacy)).toEqual({ practicedSkillIds: [], practiceResults: [], reviewResults: [] });
  });

  it('submitting a Foundation Benchmark leaves a due math:doubling-chain:L2 review untouched', async () => {
    vi.clearAllMocks();
    const dueReviewBefore = {
      skillId: 'math:doubling-chain:L2',
      kind: 'math-ladder',
      label: 'doubling-chain 8 steps',
      drillType: 'doubling-chain',
      module: 'mental-math',
      level: 2,
      config: { steps: 8 },
      masteredAt: '2026-12-01T10:00:00.000Z',
      lastPracticedAt: '2026-12-10T10:00:00.000Z',
      lastReviewedAt: null,
      reviewStage: 0,
      nextReviewAt: '2026-12-20T10:00:00.000Z',
      status: 'fresh',
      reviewsPassed: 0,
      reviewsTaken: 0,
      verificationPasses: 0,
      reviewHistory: [],
    };
    let sessionsStore = { sessions: [] };
    let reviewStore = {
      skills: {
        'math:doubling-chain:L2': structuredClone(dueReviewBefore),
      },
    };
    readJSONFile.mockImplementation((path, defaultValue) => {
      const p = String(path);
      if (p.includes('post-sessions')) return Promise.resolve(sessionsStore);
      if (p.includes('post-review-schedule')) return Promise.resolve(reviewStore);
      return Promise.resolve(defaultValue);
    });
    atomicWrite.mockImplementation((path, data) => {
      const p = String(path);
      if (p.includes('post-sessions')) sessionsStore = data;
      if (p.includes('post-review-schedule')) reviewStore = data;
      return Promise.resolve(undefined);
    });

    const mathTaskSpec = formA.tasks[0];
    const cogTaskSpec = formA.tasks[1];
    const mathDrill = generateDrill(mathTaskSpec.type, mathTaskSpec.config);
    const cogDrill = generateDrill(cogTaskSpec.type, cogTaskSpec.config);

    const saved = await submitPostSession({
      modules: ['mental-math', 'cognitive'],
      benchmark: {
        protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
        protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
        scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
        formId: 'a',
      },
      tasks: [
        {
          module: 'mental-math',
          type: mathTaskSpec.type,
          config: mathTaskSpec.config,
          questions: mathDrill.questions.map((q) => ({ ...q, answered: q.expected, responseMs: 1200 })),
          totalMs: 9600,
        },
        {
          module: 'cognitive',
          type: cogTaskSpec.type,
          config: cogTaskSpec.config,
          drillData: cogDrill,
          questions: (cogDrill.trials || []).map((_, idx) => ({ index: idx, answered: 'left', responseMs: 700 })),
          totalMs: 8400,
        },
      ],
    });

    expect(saved.benchmark?.formId).toBe('a');
    expect(reviewStore.skills['math:doubling-chain:L2']).toEqual(dueReviewBefore);
  });
});
