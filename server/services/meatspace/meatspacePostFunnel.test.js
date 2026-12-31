/**
 * The POST prompt funnel through its public boundaries: the report endpoint of
 * each step, the metrics report and its aggregate.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
vi.mock('../instanceFeatures.js', () => ({ getInstanceFeatureStatus: vi.fn(async () => 'enabled') }));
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

const { getInstanceFeatureStatus } = await import('../instanceFeatures.js');
const { getPostSessions } = await import('./postSessionHistory.js');
const { getAllTrainingEntries } = await import('../postTrainingLogStore.js');
const { errorMiddleware } = await import('../../lib/errorHandler.js');
const { default: routes } = await import('../../routes/meatspacePostRoutes.js');
const { getPortosMetricsReport } = await import('../portosMetrics/report.js');
const { getProductEngagement, toProductMetricsAggregate } = await import('../portosProductMetrics.js');
const { readPostFunnel } = await import('./meatspacePostFunnel.js');
const postConfigModule = await import('./postConfig.js');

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
  getInstanceFeatureStatus.mockResolvedValue('enabled');
  getPostSessions.mockResolvedValue([]);
  getAllTrainingEntries.mockResolvedValue([]);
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
    mkdirSync(join(tempRoot, 'meatspace'), { recursive: true });
    writeFileSync(join(tempRoot, 'meatspace', 'post-config.json'), JSON.stringify({ reminder: { enabled: true, time: '09:00' } }));

    await step({ step: 'opened', surface: 'reminder' });
    await step({ step: 'started' });
    expect((await funnel()).surfaces.reminder).toMatchObject({
      status: 'ok',
      last7: counts(1, 1, 1, 0),
    });

    expect((await complete()).status).toBe(201);
    const { surfaces } = await funnel();
    expect(surfaces.reminder).toMatchObject({
      status: 'ok',
      last7: counts(1, 1, 1, 1),
    });
    expect(surfaces.direct.last7).toMatchObject(counts(0, 0, 0, 0));
  });

  it('credits the explicit surface when started arrives before opened', async () => {
    expect((await step({ step: 'started', surface: 'dashboard' })).status).toBe(204);
    expect((await step({ step: 'opened', surface: 'dashboard' })).status).toBe(204);

    const { surfaces } = await funnel();
    expect(surfaces.dashboard.last7).toMatchObject(counts(1, 1, 1, 0));
    expect(surfaces.direct.last7).toMatchObject(counts(0, 0, 0, 0));
  });

  it('reports surfaces.reminder as disabled when opt-in reminders are off and unavailable when config is unreadable', async () => {
    expect((await funnel()).surfaces.reminder).toEqual({ status: 'disabled' });

    mkdirSync(join(tempRoot, 'meatspace'), { recursive: true });
    writeFileSync(join(tempRoot, 'meatspace', 'post-config.json'), '{not json');
    expect((await funnel()).surfaces.reminder).toEqual({
      status: 'unavailable',
      reason: 'reminder-config-read-failed',
    });
  });

  it('reconciles active completion dates into direct completions on read without writing post-funnel.json', async () => {
    getPostSessions.mockResolvedValue([{ startedAt: '2026-07-10T08:00:00.000Z' }]);
    getAllTrainingEntries.mockResolvedValue([{ timestamp: '2026-07-08T08:00:00.000Z' }]);

    const { surfaces } = await funnel();
    expect(surfaces.direct.last7).toMatchObject(counts(0, 0, 2, 2));
    expect(existsSync(join(tempRoot, 'meatspace', 'post-funnel.json'))).toBe(false);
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

  it('reaches the aggregate, and disappears when POST is disabled', async () => {
    await step({ step: 'shown', surface: 'review' });
    expect(toProductMetricsAggregate(await getProductEngagement()).post.funnel.surfaces.review.last7.shown).toBe(1);

    getInstanceFeatureStatus.mockResolvedValue('disabled');
    expect((await getPortosMetricsReport()).post).toEqual({ status: 'disabled' });
    expect(toProductMetricsAggregate(await getProductEngagement()).post).toBeUndefined();
  });

  it('derives reminder status from an explicit postConfig option without reading post-config.json and shares one read per report', async () => {
    mkdirSync(join(tempRoot, 'meatspace'), { recursive: true });
    // Corrupt file on disk proves readPostFunnel uses the passed postConfig instead of reading disk.
    writeFileSync(join(tempRoot, 'meatspace', 'post-config.json'), '{not json');

    const enabledFunnel = await readPostFunnel('2026-07-10', {
      postConfig: { reminder: { enabled: true } },
    });
    expect(enabledFunnel.surfaces.reminder.status).toBe('ok');

    const disabledFunnel = await readPostFunnel('2026-07-10', {
      postConfig: { reminder: { enabled: false } },
    });
    expect(disabledFunnel.surfaces.reminder).toEqual({ status: 'disabled' });

    const unavailableFunnel = await readPostFunnel('2026-07-10', {
      postConfig: { status: 'unavailable', reason: 'post-config-read-failed' },
    });
    expect(unavailableFunnel.surfaces.reminder).toEqual({
      status: 'unavailable',
      reason: 'reminder-config-read-failed',
    });

    const nullConfigFunnel = await readPostFunnel('2026-07-10', { postConfig: null });
    expect(nullConfigFunnel.surfaces.reminder).toEqual({
      status: 'unavailable',
      reason: 'reminder-config-read-failed',
    });

    // Backward-compatible call without postConfig falls back to reading post-config.json.
    const fallbackFunnel = await readPostFunnel('2026-07-10', { activeDates: [] });
    expect(fallbackFunnel.surfaces.reminder).toEqual({
      status: 'unavailable',
      reason: 'reminder-config-read-failed',
    });

    // Full report reads postConfig once so funnel.surfaces.reminder.status and learning.configStatus match.
    const configSpy = vi.spyOn(postConfigModule, 'getPostConfig');
    try {
      const report = await getPortosMetricsReport();
      expect(configSpy).toHaveBeenCalledTimes(1);
      expect(report.post.learning.configStatus).toEqual({
        status: 'unavailable',
        reason: 'post-config-read-failed',
      });
      expect(report.post.funnel.surfaces.reminder).toEqual({
        status: 'unavailable',
        reason: 'reminder-config-read-failed',
      });
    } finally {
      configSpy.mockRestore();
    }
  });
});
