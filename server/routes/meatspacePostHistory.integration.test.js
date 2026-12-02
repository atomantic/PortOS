import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const storage = vi.hoisted(() => ({
  isTestRunner: true,
  sessions: [],
  training: [],
  queries: [],
}));
const fakeDb = vi.hoisted(() => ({
  query: vi.fn(async (sql) => {
    storage.queries.push(sql);
    if (sql.includes('FROM post_runs')) return { rows: storage.sessions.map((data) => ({ data })) };
    if (sql.includes('FROM post_attempts')) return { rows: storage.training.map((data) => ({ data })) };
    throw new Error('Unexpected SQL in POST route history test');
  }),
}));

vi.mock('../lib/runtimeEnv.js', async (importOriginal) => ({
  ...(await importOriginal()), isTestRunner: () => storage.isTestRunner,
}));
vi.mock('../lib/pgFileFacade.js', async (importOriginal) => ({
  ...(await importOriginal()), resolvePgBackend: async ({ makePg }) => makePg(fakeDb),
}));
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return makePathsProxy({ ...actual, readJSONFile: vi.fn(async (_path, defaultValue) => defaultValue) }, {
    dataRoot: () => lazyTempDataRoot('portos-post-history-routes-'),
  });
});
vi.mock('../services/userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));

import { listPostSessions } from '../services/postRunStore.js';
import { getPostStats } from '../services/meatspace/meatspacePostStats.js';
import { getPostRecommendations } from '../services/meatspace/meatspacePostRecommendations.js';
import { getPostProgress, getMultiplicationProgress, getCognitiveProgress, getMasteredSkills } from '../services/meatspace/meatspacePost.js';
import { getTrainingStats } from '../services/meatspace/meatspacePostTraining.js';
import { getMorseProgress } from '../services/meatspace/meatspacePostMorse.js';
import { getCacheStats } from '../services/meatspace/meatspacePostDrillCache.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import meatspacePostRoutes from './meatspacePostRoutes.js';

const app = express();
app.use(express.json());
app.use('/api/meatspace', meatspacePostRoutes);
app.use(errorMiddleware);

const historyQueryCounts = () => ({
  postRuns: storage.queries.filter((sql) => sql.includes('FROM post_runs')).length,
  postAttempts: storage.queries.filter((sql) => sql.includes('FROM post_attempts')).length,
});

describe('POST history route snapshot integration', () => {
  afterAll(cleanupTempDataRoots);
  afterEach(() => vi.useRealTimers());

  it('matches the legacy service responses and reads a fresh snapshot once per history route', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T12:00:00.000Z'));
    storage.sessions = [{
      id: 'example-run-1', date: '2026-12-02', startedAt: '2026-12-02T11:00:00.000Z',
      score: 75, durationMs: 30000,
      tasks: [{ module: 'mental-math', type: 'multiplication', score: 75,
        config: { level: 1 }, questions: [{ prompt: '2 × 3', answered: 6, correct: true, responseMs: 900 }] }],
    }];
    storage.training = [{
      id: 'example-attempt-1', runId: 'example-training-1', date: '2026-12-02', timestamp: '2026-12-02T11:30:00.000Z',
      module: 'mental-math', drillType: 'multiplication', correctCount: 1, questionCount: 1, totalMs: 800,
    }];

    // Select only postRunStore's PostgreSQL facade against this in-memory SQL
    // double. Other stores retain their test file backend and `/tmp` paths.
    storage.isTestRunner = false;
    await listPostSessions();
    storage.isTestRunner = true;

    const legacyResponse = async (path, read) => {
      storage.queries = [];
      const response = await read();
      const readsHistory = !['/morse/progress', '/drill-cache/status'].includes(path);
      expect(historyQueryCounts(), `legacy ${path}`).toEqual({ postRuns: readsHistory ? 1 : 0, postAttempts: readsHistory ? 1 : 0 });
      return response;
    };
    const legacy = new Map([
      ['/stats', await legacyResponse('/stats', () => getPostStats(30))],
      ['/progress', await legacyResponse('/progress', () => getPostProgress({ days: 90, bucket: 'day' }))],
      ['/recommendations', await legacyResponse('/recommendations', () => getPostRecommendations())],
      ['/multiplication-progress', await legacyResponse('/multiplication-progress', () => getMultiplicationProgress())],
      ['/cognitive-progress', await legacyResponse('/cognitive-progress', () => getCognitiveProgress())],
      ['/training/stats', await legacyResponse('/training/stats', () => getTrainingStats(30))],
      ['/morse/progress', await legacyResponse('/morse/progress', () => getMorseProgress(30))],
      ['/drill-cache/status', await legacyResponse('/drill-cache/status', () => getCacheStats())],
    ]);

    storage.queries = [];
    await getMasteredSkills();
    expect(historyQueryCounts(), 'getMasteredSkills fan-out').toEqual({ postRuns: 1, postAttempts: 1 });

    const urls = ['/stats', '/progress', '/recommendations', '/multiplication-progress', '/cognitive-progress', '/training/stats', '/morse/progress', '/drill-cache/status'];
    for (const path of urls) {
      storage.queries = [];
      const response = await request(app).get(`/api/meatspace/post${path}`);
      expect(response.status, path).toBe(200);
      expect(response.text, path).toBe(JSON.stringify(legacy.get(path)));
      const reads = historyQueryCounts();
      const readsHistory = !['/morse/progress', '/drill-cache/status'].includes(path);
      expect(reads).toEqual({ postRuns: readsHistory ? 1 : 0, postAttempts: readsHistory ? 1 : 0 });
    }

    // A committed new run is visible on the very next request; there is no
    // cross-request history cache.
    storage.sessions = [...storage.sessions, {
      id: 'example-run-2', date: '2026-12-02', startedAt: '2026-12-02T11:45:00.000Z',
      score: 90, durationMs: 30000, tasks: [],
    }];
    storage.queries = [];
    const fresh = await request(app).get('/api/meatspace/post/progress');
    expect(fresh.status).toBe(200);
    expect(fresh.body.totals.sessions).toBe(2);
    expect(historyQueryCounts()).toEqual({ postRuns: 1, postAttempts: 1 });
  });
});
