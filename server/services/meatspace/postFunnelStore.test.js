/**
 * The POST prompt funnel through its public boundaries: the report endpoint of
 * each step, the metrics report and the Layered Intelligence source.
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'post-funnel-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));
vi.mock('../userTimezone.js', () => ({
  getUserTimezone: vi.fn(async () => 'UTC'),
  userLocalToday: vi.fn(async () => new Date().toISOString().slice(0, 10)),
}));
vi.mock('../instanceFeatures.js', () => ({ isInstanceFeatureEnabled: vi.fn(async () => true) }));
vi.mock('./postSessionHistory.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getPostSessions: vi.fn(async () => []),
}));
vi.mock('../postTrainingLogStore.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAllTrainingEntries: vi.fn(async () => []),
}));
vi.mock('../creativeCommissions/store.js', () => ({ listCommissions: vi.fn(async () => []) }));
vi.mock('./postProgress.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getPostProgress: vi.fn(async () => ({ series: { byDay: [], byDomain: {} }, mastery: {}, totals: {} })),
}));
vi.mock('./meatspacePostTraining.js', () => ({ submitTrainingRun: vi.fn(async () => ({ id: 'run' })) }));

const { isInstanceFeatureEnabled } = await import('../instanceFeatures.js');
const { errorMiddleware } = await import('../../lib/errorHandler.js');
const { default: routes } = await import('../../routes/meatspacePostRoutes.js');
const { getPortosMetricsReport } = await import('../portosMetrics/report.js');
const { getProductMetricsSource } = await import('../portosProductMetrics.js');

const app = express();
app.use(express.json());
app.use('/api/meatspace', routes);
app.use(errorMiddleware);

const step = (body) => request(app).post('/api/meatspace/post/funnel').send(body);
const complete = () => request(app).post('/api/meatspace/post/training/runs').send({
  id: '11111111-1111-4111-8111-111111111111',
  mode: 'training',
  attempts: [{
    id: 'attempt-1', module: 'mental-math', drillType: 'multiplication',
    questionCount: 2, correctCount: 1, latencyMs: 1200,
  }],
});
const funnel = async () => (await getPortosMetricsReport()).post.funnel;
const counts = (shown, opened, started, completed) => ({ shown, opened, started, completed });

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-07-10T12:00:00.000Z'), toFake: ['Date'] });
  isInstanceFeatureEnabled.mockResolvedValue(true);
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(join(tempRoot, 'meatspace'), { recursive: true, force: true });
});
afterAll(cleanup);

describe('POST prompt funnel', () => {
  it('counts a shown-but-ignored prompt once per day, and reading the metrics never counts one', async () => {
    await step({ step: 'shown', surface: 'dashboard' });
    await step({ step: 'shown', surface: 'dashboard' });

    await funnel();
    const { surfaces } = await funnel();

    expect(surfaces.dashboard.last7).toEqual({
      ...counts(1, 0, 0, 0),
      conversionPct: { opened: 0, started: null, completed: null },
    });
    expect(surfaces.review.last30).toMatchObject(counts(0, 0, 0, 0));
  });

  it('keeps an abandoned session at started, then credits completion to the opening surface', async () => {
    await step({ step: 'opened', surface: 'reminder' });
    await step({ step: 'started' });
    expect((await funnel()).surfaces.reminder.last7).toMatchObject(counts(1, 1, 1, 0));

    expect((await complete()).status).toBe(201);
    const { surfaces } = await funnel();
    expect(surfaces.reminder.last7).toMatchObject(counts(1, 1, 1, 1));
    expect(surfaces.direct.last7).toMatchObject(counts(0, 0, 0, 0));
  });

  it('records unprompted practice as direct and windows older days out of the last 7', async () => {
    vi.setSystemTime(new Date('2026-07-01T12:00:00.000Z'));
    await complete();
    vi.setSystemTime(new Date('2026-07-10T12:00:00.000Z'));

    const { surfaces } = await funnel();
    expect(surfaces.direct.last7).toMatchObject(counts(0, 0, 0, 0));
    expect(surfaces.direct.last30).toMatchObject(counts(0, 0, 1, 1));
  });

  it('refuses surfaces outside the allowlist and client-claimed completion', async () => {
    expect((await step({ step: 'opened', surface: 'direct' })).status).toBe(400);
    expect((await step({ step: 'completed' })).status).toBe(400);
  });

  it('reports unavailable for an unreadable store, leaves it alone and does not break practice', async () => {
    mkdirSync(join(tempRoot, 'meatspace'), { recursive: true });
    writeFileSync(join(tempRoot, 'meatspace', 'post-funnel.json'), '{not json');

    expect((await complete()).status).toBe(201);
    expect(await funnel()).toEqual({ status: 'unavailable', reason: 'post-funnel-read-failed' });
  });

  it('reaches Layered Intelligence, and disappears when POST is disabled', async () => {
    await step({ step: 'shown', surface: 'review' });
    expect(JSON.parse(await getProductMetricsSource()).post.funnel.surfaces.review.last7.shown).toBe(1);

    isInstanceFeatureEnabled.mockResolvedValue(false);
    expect((await getPortosMetricsReport()).post).toEqual({ status: 'disabled' });
    expect(JSON.parse(await getProductMetricsSource()).post).toBeUndefined();
  });
});
