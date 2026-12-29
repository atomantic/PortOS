import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';

// The three POST analytics/policy endpoints now call the module that DECLARES
// each entry point instead of a convenience re-export off meatspacePost.js
// (#5690). Mocking the declaring modules proves the route is wired to them —
// with the meatspacePost.js mock stubbing only what the router itself still
// touches, so a re-added re-export would not silently satisfy these.
vi.mock('../services/meatspace/meatspacePostStats.js', () => ({ getPostStats: vi.fn() }));
vi.mock('../services/meatspace/meatspacePostRecommendations.js', () => ({ getPostRecommendations: vi.fn() }));
vi.mock('../services/meatspace/meatspacePostAdaptive.js', () => ({
  resolveDrillConfig: vi.fn(),
  getAdaptivePreview: vi.fn(),
}));
vi.mock('../services/meatspace/meatspacePost.js', () => ({
  getPostConfig: vi.fn(),
  updatePostConfig: vi.fn(),
  generateDrill: vi.fn(),
  getPostSessions: vi.fn(),
  getPostReviewReps: vi.fn(),
  getPostProgress: vi.fn(),
  getMultiplicationProgress: vi.fn(),
  getMathProgress: vi.fn(),
  getCognitiveProgress: vi.fn(),
}));
vi.mock('../services/meatspace/meatspacePostTraining.js', () => ({ getTrainingStats: vi.fn() }));
vi.mock('../services/meatspace/meatspacePostDrillCache.js', () => ({
  getCacheStats: vi.fn(() => ({})),
  requestCacheFill: vi.fn(),
  getCachedDrill: vi.fn(() => null),
  triggerReplenish: vi.fn(),
}));
const historyState = vi.hoisted(() => ({ sessions: [], training: [], queries: [] }));
const historyDb = vi.hoisted(() => ({
  query: vi.fn(async (sql) => {
    historyState.queries.push(sql);
    if (sql.includes('FROM post_runs')) return { rows: historyState.sessions.map((data) => ({ data })) };
    if (sql.includes('FROM post_attempts')) return { rows: historyState.training.map((data) => ({ data })) };
    throw new Error('Unexpected SQL in POST history route test');
  }),
}));
vi.mock('../lib/runtimeEnv.js', async (importOriginal) => ({ ...(await importOriginal()), isTestRunner: () => false }));
vi.mock('../lib/pgFileFacade.js', async (importOriginal) => ({
  ...(await importOriginal()), resolvePgBackend: async ({ makePg }) => makePg(historyDb),
}));
vi.mock('../services/userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));

import { getPostStats } from '../services/meatspace/meatspacePostStats.js';
import { getPostRecommendations } from '../services/meatspace/meatspacePostRecommendations.js';
import { getAdaptivePreview } from '../services/meatspace/meatspacePostAdaptive.js';
import * as postService from '../services/meatspace/meatspacePost.js';
import * as trainingService from '../services/meatspace/meatspacePostTraining.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import meatspacePostRoutes from './meatspacePostRoutes.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/meatspace', meatspacePostRoutes);
  app.use(errorMiddleware);
  return app;
}

describe('GET /api/meatspace/post/stats', () => {
  let app;
  beforeEach(() => {
    app = makeApp();
    vi.clearAllMocks();
    historyState.queries = [];
    historyState.sessions = [];
    historyState.training = [];
    getPostStats.mockImplementation(async (_days, history) => ({ sessionCount: history.sessions.length }));
    postService.getPostProgress.mockResolvedValue({ ready: true });
    postService.getMultiplicationProgress.mockResolvedValue({ ready: true });
    postService.getCognitiveProgress.mockResolvedValue({ ready: true });
    trainingService.getTrainingStats.mockResolvedValue({ ready: true });
  });

  it('reads the aggregates from meatspacePostStats and defaults the window to 30 days', async () => {
    historyState.sessions = [{
      id: 'example-run-1', date: '2026-12-02', startedAt: '2026-12-02T12:00:00.000Z',
      score: 75, tasks: [],
    }];
    const res = await request(app).get('/api/meatspace/post/stats');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sessionCount: 1 });
    expect(getPostStats).toHaveBeenCalledWith(30, expect.objectContaining({ sessions: expect.any(Array), training: expect.any(Array) }));
    expect(historyState.queries.filter((sql) => sql.includes('FROM post_runs'))).toHaveLength(1);
    expect(historyState.queries.filter((sql) => sql.includes('FROM post_attempts'))).toHaveLength(1);

    historyState.sessions.push({
      id: 'example-run-2', date: '2026-12-02', startedAt: '2026-12-02T13:00:00.000Z',
      score: 80, tasks: [],
    });
    historyState.queries = [];
    const next = await request(app).get('/api/meatspace/post/stats');
    expect(next.body).toEqual({ sessionCount: 2 });
    expect(historyState.queries.filter((sql) => sql.includes('FROM post_runs'))).toHaveLength(1);
    expect(historyState.queries.filter((sql) => sql.includes('FROM post_attempts'))).toHaveLength(1);
  });

  it('clamps an over-long window to a year and a non-positive one to all-time', async () => {
    await request(app).get('/api/meatspace/post/stats?days=4000');
    expect(getPostStats).toHaveBeenCalledWith(365, expect.any(Object));
    await request(app).get('/api/meatspace/post/stats?days=0');
    expect(getPostStats).toHaveBeenCalledWith(0, expect.any(Object));
    await request(app).get('/api/meatspace/post/stats?days=-7');
    expect(getPostStats).toHaveBeenCalledWith(0, expect.any(Object));
  });

  it('falls back to the 30-day default when days is not a number', async () => {
    await request(app).get('/api/meatspace/post/stats?days=abc');
    expect(getPostStats).toHaveBeenCalledWith(30, expect.any(Object));
  });
});

describe('POST history route query budget', () => {
  let app;
  beforeEach(() => {
    app = makeApp();
    vi.clearAllMocks();
    historyState.queries = [];
    historyState.sessions = [];
    historyState.training = [];
    postService.getPostProgress.mockResolvedValue({ ready: true });
    postService.getMultiplicationProgress.mockResolvedValue({ ready: true });
    postService.getMathProgress.mockResolvedValue({ ready: true });
    postService.getCognitiveProgress.mockResolvedValue({ ready: true });
    trainingService.getTrainingStats.mockResolvedValue({ ready: true });
    getPostRecommendations.mockResolvedValue({ recommendations: [] });
    getAdaptivePreview.mockResolvedValue({ enabled: true, drills: {} });
  });

  const expectOneSnapshot = () => {
    expect(historyState.queries.filter((sql) => sql.includes('FROM post_runs'))).toHaveLength(1);
    expect(historyState.queries.filter((sql) => sql.includes('FROM post_attempts'))).toHaveLength(1);
  };

  it.each([
    ['/progress', () => postService.getPostProgress],
    ['/multiplication-progress', () => postService.getMultiplicationProgress],
    ['/math-progress', () => postService.getMathProgress],
    ['/cognitive-progress', () => postService.getCognitiveProgress],
    ['/training/stats', () => trainingService.getTrainingStats],
    ['/recommendations', () => getPostRecommendations],
    ['/adaptive-preview', () => getAdaptivePreview],
  ])('loads one scored/training snapshot for GET %s', async (path, service) => {
    const res = await request(app).get(`/api/meatspace/post${path}`);
    expect(res.status).toBe(200);
    expect(service()).toHaveBeenCalled();
    expect(service().mock.calls[0].some((arg) => (
      arg?.history?.sessions && arg?.history?.training
    ) || (
      Array.isArray(arg?.sessions) && Array.isArray(arg?.training)
    ))).toBe(true);
    expectOneSnapshot();
  });
});

describe('meatspace post query validation (repeated keys are refused)', () => {
  it('GET /post/stats 400s on a repeated days key and never reads stats', async () => {
    vi.clearAllMocks();
    const res = await request(makeApp()).get('/api/meatspace/post/stats?days=7&days=30');
    expect(res.status).toBe(400);
    expect(getPostStats).not.toHaveBeenCalled();
  });

  it('GET /post/recommendations 400s on a repeated limit key and never computes', async () => {
    vi.clearAllMocks();
    const res = await request(makeApp()).get('/api/meatspace/post/recommendations?limit=1&limit=2');
    expect(res.status).toBe(400);
    expect(getPostRecommendations).not.toHaveBeenCalled();
  });

  it('GET /post/sessions 400s on a repeated from key', async () => {
    const res = await request(makeApp()).get('/api/meatspace/post/sessions?from=2026-01-01&from=2026-02-01');
    expect(res.status).toBe(400);
  });

  it('GET /post/sessions 400s on a repeated summary key', async () => {
    const res = await request(makeApp()).get('/api/meatspace/post/sessions?summary=true&summary=false');
    expect(res.status).toBe(400);
  });

  it('GET /post/sessions forwards summary=true opt-in and defaults to full payload when omitted', async () => {
    vi.clearAllMocks();
    postService.getPostSessions.mockResolvedValue([]);

    const summaryRes = await request(makeApp()).get('/api/meatspace/post/sessions?from=2026-07-01&to=2026-07-31&summary=true');
    expect(summaryRes.status).toBe(200);
    expect(postService.getPostSessions).toHaveBeenLastCalledWith('2026-07-01', '2026-07-31', { summary: true });

    const fullRes = await request(makeApp()).get('/api/meatspace/post/sessions?from=2026-07-01');
    expect(fullRes.status).toBe(200);
    expect(postService.getPostSessions).toHaveBeenLastCalledWith('2026-07-01', undefined, undefined);
  });
});

describe('GET /api/meatspace/post/recommendations', () => {
  let app;
  beforeEach(() => {
    app = makeApp();
    vi.clearAllMocks();
    historyState.queries = [];
    historyState.sessions = [];
    historyState.training = [];
    getPostRecommendations.mockImplementation(async ({ history }) => ({ recommendations: [], seen: history.sessions.length }));
  });

  it('delegates to meatspacePostRecommendations with no limit by default', async () => {
    const res = await request(app).get('/api/meatspace/post/recommendations');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ recommendations: [], seen: 0 });
    expect(getPostRecommendations).toHaveBeenCalledWith({ history: expect.any(Object) });
    expect(historyState.queries.filter((sql) => sql.includes('FROM post_runs'))).toHaveLength(1);
    expect(historyState.queries.filter((sql) => sql.includes('FROM post_attempts'))).toHaveLength(1);
  });

  it('clamps the requested limit into 1..10', async () => {
    await request(app).get('/api/meatspace/post/recommendations?limit=99');
    expect(getPostRecommendations).toHaveBeenCalledWith({ limit: 10, history: expect.any(Object) });
    await request(app).get('/api/meatspace/post/recommendations?limit=0');
    expect(getPostRecommendations).toHaveBeenCalledWith({ limit: 1, history: expect.any(Object) });
  });
});
