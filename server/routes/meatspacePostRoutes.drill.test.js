import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';

// Scoped to the busiest untested handler: POST /post/drill (issue #2102 gap 4).
// Mock every service the route dispatches to so this file exercises ONLY the
// route's own branching (LLM cache-first, memory- prefix-strip dispatch,
// adaptive/progression attachment on math, and the three ServerError throws) —
// the services themselves already have dedicated unit coverage elsewhere.
vi.mock('../services/meatspace/meatspacePostDrillCache.js', () => ({
  // postValidation.js's postDrillCacheFillSchema enum-validates against this.
  getCacheStats: vi.fn(() => ({})),
  requestCacheFill: vi.fn(),
  getCachedDrill: vi.fn(() => null),
  triggerReplenish: vi.fn(),
}));

vi.mock('../services/provider/providers.js', async (importOriginal) => ({
  ...await importOriginal(),
  getActiveProvider: vi.fn(async () => null),
}));

vi.mock('../services/meatspace/meatspacePostLlm.js', () => ({
  generateLlmDrill: vi.fn(),
  scoreLlmDrill: vi.fn(),
}));

vi.mock('../services/meatspace/meatspacePostMemory.js', () => ({
  generateMemoryDrill: vi.fn(),
}));

vi.mock('../services/meatspace/meatspacePostRhetoric.js', () => ({
  evaluateRhetoricAttempt: vi.fn(),
}));

vi.mock('../services/meatspace/meatspacePost.js', () => ({
  generateDrill: vi.fn(),
  getPostReviewReps: vi.fn(),
  // The memory branch reads the saved config to scope generateMemoryDrill's
  // auto-picked item to the user's enabled Practice Plan topics (issue #3252).
  getPostConfig: vi.fn(),
}));

// resolveDrillConfig moved to the adaptive policy module (#5690); the stats and
// recommendations siblings are stubbed because the route imports them too and
// they would otherwise link against the meatspacePost.js mock above.
vi.mock('../services/meatspace/meatspacePostAdaptive.js', () => ({
  resolveDrillConfig: vi.fn(),
  getAdaptivePreview: vi.fn(),
}));
vi.mock('../services/meatspace/meatspacePostStats.js', () => ({ getPostStats: vi.fn() }));
vi.mock('../services/meatspace/meatspacePostRecommendations.js', () => ({ getPostRecommendations: vi.fn() }));

import { getCachedDrill, triggerReplenish } from '../services/meatspace/meatspacePostDrillCache.js';
import { generateLlmDrill, scoreLlmDrill } from '../services/meatspace/meatspacePostLlm.js';
import { generateMemoryDrill } from '../services/meatspace/meatspacePostMemory.js';
import { evaluateRhetoricAttempt } from '../services/meatspace/meatspacePostRhetoric.js';
import { generateDrill, getPostReviewReps, getPostConfig } from '../services/meatspace/meatspacePost.js';
import { resolveDrillConfig } from '../services/meatspace/meatspacePostAdaptive.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import meatspacePostRoutes from './meatspacePostRoutes.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/meatspace', meatspacePostRoutes);
  app.use(errorMiddleware);
  return app;
}

describe('POST /api/meatspace/post/drill', () => {
  let app;
  beforeEach(() => {
    app = makeApp();
    vi.clearAllMocks();
  });

  // ===========================================================================
  // LLM drill types — cache-first branch
  // ===========================================================================

  describe('LLM drill types', () => {
    it('serves from cache when a pre-generated drill is available, and triggers a replenish', async () => {
      const cached = { type: 'word-association', config: { count: 5 }, questions: [{ prompt: 'cathedral' }] };
      getCachedDrill.mockReturnValue(cached);

      const r = await request(app).post('/api/meatspace/post/drill')
        .send({ type: 'word-association', config: {}, providerId: 'prov-1', model: 'model-1' });

      expect(r.status).toBe(200);
      expect(r.body).toEqual(cached);
      expect(getCachedDrill).toHaveBeenCalledWith('word-association');
      expect(triggerReplenish).toHaveBeenCalledWith('word-association', 'prov-1', 'model-1');
      expect(generateLlmDrill).not.toHaveBeenCalled();
    });

    it('falls through to live generation on a cold cache, and still triggers a replenish', async () => {
      getCachedDrill.mockReturnValue(null);
      const generated = { type: 'word-association', config: { count: 5 }, questions: [{ prompt: 'river' }] };
      generateLlmDrill.mockResolvedValue(generated);

      const r = await request(app).post('/api/meatspace/post/drill')
        .send({ type: 'word-association', config: { count: 5 } });

      expect(r.status).toBe(200);
      expect(r.body).toEqual(generated);
      expect(generateLlmDrill).toHaveBeenCalledWith('word-association', { count: 5 }, undefined, undefined);
      expect(triggerReplenish).toHaveBeenCalledWith('word-association', undefined, undefined);
    });

    it('throws LLM_DRILL_FAILED when generation returns nothing', async () => {
      getCachedDrill.mockReturnValue(null);
      generateLlmDrill.mockResolvedValue(null);

      const r = await request(app).post('/api/meatspace/post/drill').send({ type: 'word-association', config: {} });

      expect(r.status).toBe(500);
      expect(r.body.code).toBe('LLM_DRILL_FAILED');
      expect(triggerReplenish).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // Memory drill types — `memory-` prefix-strip dispatch
  // ===========================================================================

  describe('Memory drill types', () => {
    it('strips the memory- prefix into `mode` and forwards count/memoryItemId', async () => {
      const drill = { type: 'memory-sequence', memoryItemId: 'song-1', questions: [] };
      const savedConfig = { memory: { items: { 'elements-song': { enabled: false } } } };
      generateMemoryDrill.mockResolvedValue(drill);
      getPostConfig.mockResolvedValue(savedConfig);

      const r = await request(app).post('/api/meatspace/post/drill')
        .send({ type: 'memory-sequence', config: { count: 3, memoryItemId: 'song-1' } });

      expect(r.status).toBe(200);
      expect(r.body).toEqual(drill);
      // The saved config rides along so the generator can scope its
      // lowest-mastery candidate pool to enabled items (issue #3252).
      expect(generateMemoryDrill).toHaveBeenCalledWith(
        { mode: 'sequence', count: 3, memoryItemId: 'song-1' },
        savedConfig,
      );
    });

    it('forwards dueOnly for composed sessions and returns 409 MEMORY_NO_DUE_ITEMS when none are due', async () => {
      const drill = { type: 'memory-sequence', memoryItemId: 'song-1', questions: [] };
      const savedConfig = { sessionModules: ['mental-math', 'memory'], memory: { enabled: true } };
      generateMemoryDrill.mockResolvedValueOnce(drill).mockResolvedValueOnce(null);
      getPostConfig.mockResolvedValue(savedConfig);

      const ok = await request(app).post('/api/meatspace/post/drill')
        .send({ type: 'memory-sequence', config: { count: 3, memoryItemId: 'song-1', dueOnly: true } });

      expect(ok.status).toBe(200);
      expect(generateMemoryDrill).toHaveBeenNthCalledWith(
        1,
        { mode: 'sequence', count: 3, memoryItemId: 'song-1', dueOnly: true },
        savedConfig,
      );

      const stale = await request(app).post('/api/meatspace/post/drill')
        .send({ type: 'memory-sequence', config: { count: 3, memoryItemId: 'song-1', dueOnly: true } });

      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('MEMORY_NO_DUE_ITEMS');
    });

    it('throws MEMORY_DRILL_FAILED when no drill can be generated', async () => {
      generateMemoryDrill.mockResolvedValue(null);
      getPostConfig.mockResolvedValue({});

      const r = await request(app).post('/api/meatspace/post/drill')
        .send({ type: 'memory-element-flash', config: {} });

      expect(r.status).toBe(500);
      expect(r.body.code).toBe('MEMORY_DRILL_FAILED');
    });
  });

  // ===========================================================================
  // Math / cognitive drill types — adaptive + progressive-ladder attachment
  // ===========================================================================

  describe('Math/cognitive drill types', () => {
    it('generates via the resolved effective config and attaches an adaptive explainer when present', async () => {
      resolveDrillConfig.mockResolvedValue({
        config: { steps: 10 },
        adaptive: { applied: true, reason: 'harder', field: 'steps' },
        progression: null,
      });
      generateDrill.mockReturnValue({ type: 'doubling-chain', config: { steps: 10 }, questions: [{ prompt: '4 x 2', expected: 8 }] });

      const r = await request(app).post('/api/meatspace/post/drill')
        .send({ type: 'doubling-chain', config: { steps: 8 } });

      expect(r.status).toBe(200);
      expect(resolveDrillConfig).toHaveBeenCalledWith('doubling-chain', { steps: 8 });
      expect(generateDrill).toHaveBeenCalledWith('doubling-chain', { steps: 10 });
      expect(r.body.adaptive).toEqual({ applied: true, reason: 'harder', field: 'steps' });
      expect(r.body.progression).toBeUndefined();
    });

    it('attaches a progression explainer for the progressive multiplication ladder', async () => {
      resolveDrillConfig.mockResolvedValue({
        config: { count: 10, level: 1, factors: [1, 2] },
        adaptive: null,
        progression: { level: 1, floorLevel: 1 },
      });
      generateDrill.mockReturnValue({ type: 'multiplication', config: { level: 1 }, questions: [] });

      const r = await request(app).post('/api/meatspace/post/drill')
        .send({ type: 'multiplication', config: { count: 10 } });

      expect(r.status).toBe(200);
      expect(r.body.progression).toEqual({ level: 1, floorLevel: 1 });
      expect(r.body.adaptive).toBeUndefined();
    });

    it('omits both explainers when neither adaptive nor progression ran', async () => {
      resolveDrillConfig.mockResolvedValue({ config: { steps: 8 }, adaptive: null });
      generateDrill.mockReturnValue({ type: 'doubling-chain', config: { steps: 8 }, questions: [] });

      const r = await request(app).post('/api/meatspace/post/drill')
        .send({ type: 'doubling-chain', config: {} });

      expect(r.status).toBe(200);
      expect(r.body.adaptive).toBeUndefined();
      expect(r.body.progression).toBeUndefined();
    });

    it('throws INVALID_DRILL_TYPE when the generator returns nothing for a recognized-but-unhandled type', async () => {
      resolveDrillConfig.mockResolvedValue({ config: {}, adaptive: null });
      generateDrill.mockReturnValue(null);

      const r = await request(app).post('/api/meatspace/post/drill')
        .send({ type: 'n-back', config: {} });

      expect(r.status).toBe(400);
      expect(r.body.code).toBe('INVALID_DRILL_TYPE');
    });
  });

  // ===========================================================================
  // Request validation
  // ===========================================================================

  it('rejects an unknown drill type at the validation layer', async () => {
    const r = await request(app).post('/api/meatspace/post/drill').send({ type: 'not-a-real-type', config: {} });
    expect(r.status).toBe(400);
    expect(resolveDrillConfig).not.toHaveBeenCalled();
  });

  // ===========================================================================
  // Benchmark protocol resolution — bypasses resolveDrillConfig
  // ===========================================================================

  describe('Benchmark protocol resolution', () => {
    it('resolves form task configs server-side, bypasses resolveDrillConfig, and ignores client overrides', async () => {
      generateDrill.mockReturnValueOnce({
        type: 'doubling-chain',
        config: { startValue: 5, steps: 8 },
        questions: [],
      });

      const first = await request(app).post('/api/meatspace/post/drill').send({
        type: 'doubling-chain',
        config: { startValue: 99, steps: 4, review: true, reviewSkillId: 'doubling-chain:L0' },
        benchmark: {
          protocolId: 'post-foundation-battery',
          protocolVersion: 1,
          formId: 'a',
          taskIndex: 0,
        },
      });

      expect(first.status).toBe(200);
      expect(resolveDrillConfig).not.toHaveBeenCalled();
      expect(generateDrill).toHaveBeenCalledWith('doubling-chain', { startValue: 5, steps: 8 });
      expect(first.body.adaptive).toBeUndefined();
      expect(first.body.progression).toBeUndefined();
      expect(first.body.isReview).toBeUndefined();
      expect(first.body.config).toEqual({ startValue: 5, steps: 8 });

      generateDrill.mockReturnValueOnce({
        type: 'task-switching',
        config: {
          seed: 'post-foundation-a',
          count: 12,
          ruleCount: 2,
          switchRatePct: 50,
          cueStimulusIntervalMs: 700,
          incongruentPct: 50,
          responseDeadlineMs: 2200,
        },
        trials: [],
      });

      const second = await request(app).post('/api/meatspace/post/drill').send({
        type: 'task-switching',
        config: { switchRatePct: 25, cueStimulusIntervalMs: 900, incongruentPct: 30, responseDeadlineMs: 2500 },
        benchmark: {
          protocolId: 'post-foundation-battery',
          protocolVersion: 1,
          formId: 'a',
          taskIndex: 1,
        },
      });

      expect(second.status).toBe(200);
      expect(resolveDrillConfig).not.toHaveBeenCalled();
      expect(generateDrill).toHaveBeenLastCalledWith('task-switching', {
        seed: 'post-foundation-a',
        count: 12,
        ruleCount: 2,
        switchRatePct: 50,
        cueStimulusIntervalMs: 700,
        incongruentPct: 50,
        responseDeadlineMs: 2200,
      });
    });

    it.each([
      ['unknown formId', { type: 'doubling-chain', benchmark: { protocolId: 'post-foundation-battery', protocolVersion: 1, formId: 'z', taskIndex: 0 } }],
      ['out-of-range taskIndex', { type: 'doubling-chain', benchmark: { protocolId: 'post-foundation-battery', protocolVersion: 1, formId: 'a', taskIndex: 2 } }],
      ['mismatched drill type', { type: 'task-switching', benchmark: { protocolId: 'post-foundation-battery', protocolVersion: 1, formId: 'a', taskIndex: 0 } }],
      ['mismatched LLM drill type', { type: 'word-association', benchmark: { protocolId: 'post-foundation-battery', protocolVersion: 1, formId: 'a', taskIndex: 0 } }],
      ['unknown protocolId', { type: 'doubling-chain', benchmark: { protocolId: 'other-protocol', protocolVersion: 1, formId: 'a', taskIndex: 0 } }],
      ['mismatched protocolVersion', { type: 'doubling-chain', benchmark: { protocolId: 'post-foundation-battery', protocolVersion: 2, formId: 'a', taskIndex: 0 } }],
    ])('rejects %s with HTTP 400 INVALID_BENCHMARK', async (_label, payload) => {
      const r = await request(app).post('/api/meatspace/post/drill').send(payload);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('INVALID_BENCHMARK');
      expect(resolveDrillConfig).not.toHaveBeenCalled();
      expect(generateDrill).not.toHaveBeenCalled();
    });
  });
});

// =============================================================================
// Maintenance-review reps (issue #2096)
// =============================================================================

describe('POST /api/meatspace/post/drill — review re-stamp', () => {
  let app;
  beforeEach(() => {
    app = makeApp();
    vi.clearAllMocks();
  });

  it('re-stamps review markers from the resolved config onto the generated drill', async () => {
    // The generators rebuild their own config and drop review/reviewSkillId, so
    // the route must re-attach them for the session-submit tie-back.
    resolveDrillConfig.mockResolvedValue({
      config: { count: 5, level: 0, factors: [1, 1], review: true, reviewSkillId: 'multiplication:L0' },
      adaptive: null,
      progression: null,
    });
    generateDrill.mockReturnValue({ type: 'multiplication', config: { count: 5, factors: [1, 1], level: 0 }, questions: [] });

    const r = await request(app).post('/api/meatspace/post/drill').send({
      type: 'multiplication',
      config: { review: true, reviewSkillId: 'multiplication:L0', level: 0, factors: [1, 1] },
    });
    expect(r.status).toBe(200);
    expect(r.body.config.review).toBe(true);
    expect(r.body.config.reviewSkillId).toBe('multiplication:L0');
    expect(r.body.isReview).toBe(true);
  });
});

describe('GET /api/meatspace/post/review/reps', () => {
  let app;
  beforeEach(() => {
    app = makeApp();
    vi.clearAllMocks();
  });

  it('returns the due maintenance reps under a { reps } envelope', async () => {
    getPostReviewReps.mockResolvedValue([{ skillId: 'multiplication:L0', label: 'Multiplication 1×1-digit', type: 'multiplication', config: {} }]);
    const r = await request(app).get('/api/meatspace/post/review/reps');
    expect(r.status).toBe(200);
    expect(r.body.reps).toHaveLength(1);
    expect(getPostReviewReps).toHaveBeenCalledWith(expect.any(Date), 2);
  });

  it('400s on a repeated limit key and never reads reps', async () => {
    const r = await request(app).get('/api/meatspace/post/review/reps?limit=1&limit=2');
    expect(r.status).toBe(400);
    expect(getPostReviewReps).not.toHaveBeenCalled();
  });

  it('clamps the limit query param to 0..5', async () => {
    getPostReviewReps.mockResolvedValue([]);
    await request(app).get('/api/meatspace/post/review/reps?limit=99');
    expect(getPostReviewReps).toHaveBeenCalledWith(expect.any(Date), 5);
  });
});

describe('POST /api/meatspace/post/rhetoric/evaluate', () => {
  let app;
  beforeEach(() => {
    app = makeApp();
    vi.clearAllMocks();
  });

  const payload = {
    attemptId: 'attempt-1',
    mode: 'meter',
    prompt: 'State the claim clearly.',
    response: 'The claim is clear.',
  };

  it('rejects evaluation while the saved evaluator consent is disabled', async () => {
    getPostConfig.mockResolvedValue({ rhetoricEvaluator: { enabled: false } });

    const r = await request(app).post('/api/meatspace/post/rhetoric/evaluate').send(payload);

    expect(r.status).toBe(409);
    expect(r.body.code).toBe('POST_RHETORIC_EVALUATOR_DISABLED');
    expect(evaluateRhetoricAttempt).not.toHaveBeenCalled();
  });

  it('evaluates only after the saved evaluator consent is enabled', async () => {
    const result = { score: 0.9, feedback: 'Strong.' };
    getPostConfig.mockResolvedValue({ rhetoricEvaluator: { enabled: true } });
    evaluateRhetoricAttempt.mockResolvedValue(result);

    const r = await request(app).post('/api/meatspace/post/rhetoric/evaluate').send(payload);

    expect(r.status).toBe(200);
    expect(r.body).toEqual(result);
    expect(evaluateRhetoricAttempt).toHaveBeenCalledWith(payload);
  });
});

describe('POST LLM drill request errors', () => {
  it.each([
    ['bridge-word', null, 0],
    ['bridge-word', { puzzles: [{ answer: 'key' }] }, 1],
    ['story-recall', { exercises: [{ questions: [null] }] }, 0],
    ['compound-chain', { challenges: [{ rootWord: 'fire', position: 'prefix', minExpected: 2, examples: {} }] }, 0],
    ['verbal-fluency', { categories: [{ category: 'Animals', examples: [] }] }, 0],
    ['story-prompt', { prompts: [{ words: 'bird' }] }, 0],
  ])('refuses malformed %s drill data before scoring', async (type, drillData, questionIndex) => {
    scoreLlmDrill.mockClear();
    const response = await request(makeApp()).post('/api/meatspace/post/score-llm').send({
      type, drillData, responses: [{ response: 'example', questionIndex }], timeLimitMs: 1000,
    });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(scoreLlmDrill).not.toHaveBeenCalled();
  });

  it('scores a cached bridge-word drill using its indexed answer key', async () => {
    const actual = await vi.importActual('../services/meatspace/meatspacePostLlm.js');
    scoreLlmDrill.mockImplementationOnce(actual.scoreLlmDrill);

    const response = await request(makeApp()).post('/api/meatspace/post/score-llm').send({
      type: 'bridge-word',
      drillData: { puzzles: [{ answer: 'day' }, { answer: 'night' }] },
      responses: [{ response: 'night', questionIndex: 1 }],
      timeLimitMs: 1000,
    });

    expect(response.status).toBe(200);
    expect(response.body.evaluation.overallScore).toBe(100);
  });

  it('reports a missing provider on the cold drill path', async () => {
    const actual = await vi.importActual('../services/meatspace/meatspacePostLlm.js');
    getCachedDrill.mockReturnValueOnce(null);
    generateLlmDrill.mockImplementationOnce(actual.generateLlmDrill);

    const response = await request(makeApp()).post('/api/meatspace/post/drill').send({ type: 'word-association' });

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('NO_PROVIDER_AVAILABLE');
  });
});
