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
const { computeUnifiedStreak, hasPostActivityOnDay } = await import('../../lib/post/postStreak.js');
const { hasPostRecordEvidence, hasRecordedEvidence } = await import('../../lib/post/postEvidence.js');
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

  it('does not count a non-lapsed zero-evidence ordinary expiry across save and metrics rollup', async () => {
    await step({ step: 'opened', surface: 'dashboard' });

    const res = await request(app).post('/api/meatspace/post/sessions').send({
      id: '22222222-2222-4222-8222-222222222222',
      modules: ['mental-math'],
      tasks: [{
        module: 'mental-math',
        type: 'multiplication',
        config: { count: 2 },
        questions: [
          { prompt: '6 × 7', expected: 42, answered: null, correct: false, responseMs: 0 },
          { prompt: '3 × 4', expected: 12, answered: null, correct: false, responseMs: 0 },
        ],
        totalMs: 60000,
      }],
    });
    expect(res.status).toBe(201);
    expect(res.body.status).toBeUndefined();

    // Feed the saved non-lapsed zero-evidence session into the history read used by stats and metrics.
    getPostSessions.mockResolvedValue([res.body]);

    // Manual history remains visible via GET /post/sessions.
    const historyRes = await request(app).get('/api/meatspace/post/sessions');
    expect(historyRes.status).toBe(200);
    expect(historyRes.body).toHaveLength(1);
    expect(historyRes.body[0].id).toBe('22222222-2222-4222-8222-222222222222');

    // Completion, streak, stats, engagement, and funnel surfaces all agree there is no completed activity.
    expect(hasPostActivityOnDay([res.body], [], '2026-07-10', 'UTC')).toBe(false);
    expect(computeUnifiedStreak([res.body], [], '2026-07-10', 'UTC')).toEqual({
      current: 0,
      longest: 0,
      lastActiveDate: null,
      completedToday: false,
    });

    const statsRes = await request(app).get('/api/meatspace/post/stats');
    expect(statsRes.status).toBe(200);
    expect(statsRes.body).toMatchObject({
      sessionCount: 0,
      overall: null,
      completedToday: false,
      currentStreak: 0,
      longestStreak: 0,
      lastDate: null,
      todayScore: null,
    });

    const report = await getPortosMetricsReport();
    expect(report.post).toMatchObject({
      status: 'ok',
      completedToday: false,
      currentStreak: 0,
      longestStreak: 0,
      activeDaysLast7: 0,
      activeDaysLast30: 0,
      adherenceLast30Percent: null,
      scoredSessionsLast7: 0,
      scoredSessionsLast30: 0,
    });
    expect(report.post.funnel.surfaces.dashboard.last7).toMatchObject(counts(1, 1, 0, 0));
    expect(report.post.funnel.surfaces.direct.last7).toMatchObject(counts(0, 0, 0, 0));
  });

  it('persists activityEvidence:false and blocks completion/stats for new memory-fill-blank and LLM empty-array submissions while preserving legacy history', async () => {
    await step({ step: 'opened', surface: 'dashboard' });

    // Accepted new memory-fill-blank session with generated drillData, score 0,
    // two minutes elapsed, and schema-default empty questions[]/responses[] arrays.
    const memoryRes = await request(app).post('/api/meatspace/post/sessions').send({
      id: '22222222-2222-4222-8222-222222222223',
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-fill-blank',
        drillData: {
          type: 'memory-fill-blank',
          questions: [{ prompt: 'Hydrogen is ___', blanks: [{ index: 0, expected: 'H' }] }],
        },
        score: 0,
        totalMs: 120000,
      }],
    });
    expect(memoryRes.status).toBe(201);
    expect(memoryRes.body.activityEvidence).toBe(false);
    expect(memoryRes.body.tasks[0].questions).toEqual([]);
    expect(memoryRes.body.tasks[0].responses).toEqual([]);
    expect(hasRecordedEvidence(memoryRes.body.tasks)).toBe(false);
    expect(hasPostRecordEvidence(memoryRes.body)).toBe(false);

    // Accepted new word-association LLM session with generated drillData, score 0,
    // two minutes elapsed, evaluation {overallScore:0,scores:[],summary:'none'},
    // and schema-default empty questions[]/responses[] arrays.
    const llmRes = await request(app).post('/api/meatspace/post/sessions').send({
      id: '22222222-2222-4222-8222-222222222224',
      modules: ['llm-drills'],
      tasks: [{
        module: 'llm-drills',
        type: 'word-association',
        drillData: {
          type: 'word-association',
          prompts: [{ prompt: 'Name words associated with ocean' }],
        },
        evaluation: { overallScore: 0, scores: [], summary: 'none' },
        score: 0,
        totalMs: 120000,
      }],
    });
    expect(llmRes.status).toBe(201);
    expect(llmRes.body.activityEvidence).toBe(false);
    expect(llmRes.body.tasks[0].questions).toEqual([]);
    expect(llmRes.body.tasks[0].responses).toEqual([]);
    expect(hasRecordedEvidence(llmRes.body.tasks)).toBe(false);
    expect(hasPostRecordEvidence(llmRes.body)).toBe(false);

    // Persisted records fed into GET /post/stats, streak helpers, and metrics report must not report completedToday.
    getPostSessions.mockResolvedValue([memoryRes.body, llmRes.body]);

    const statsRes = await request(app).get('/api/meatspace/post/stats');
    expect(statsRes.status).toBe(200);
    expect(statsRes.body).toMatchObject({
      sessionCount: 0,
      overall: null,
      completedToday: false,
      currentStreak: 0,
      longestStreak: 0,
      lastDate: null,
      todayScore: null,
    });
    expect(hasPostActivityOnDay([memoryRes.body], [], '2026-07-10', 'UTC')).toBe(false);
    expect(hasPostActivityOnDay([llmRes.body], [], '2026-07-10', 'UTC')).toBe(false);
    expect(computeUnifiedStreak([memoryRes.body], [], '2026-07-10', 'UTC')).toEqual({
      current: 0,
      longest: 0,
      lastActiveDate: null,
      completedToday: false,
    });
    expect(computeUnifiedStreak([llmRes.body], [], '2026-07-10', 'UTC')).toEqual({
      current: 0,
      longest: 0,
      lastActiveDate: null,
      completedToday: false,
    });

    // Prior genuinely legacy compact history (absent activityEvidence marker) remains preserved.
    const legacySession = {
      id: 'legacy-compact-history-1',
      date: '2026-07-09',
      score: 0,
      modules: ['memory'],
      tasks: [{
        module: 'memory',
        type: 'memory-fill-blank',
        questions: [],
        responses: [],
        score: 0,
      }],
    };
    expect(hasPostRecordEvidence(legacySession)).toBe(true);
    expect(hasPostActivityOnDay([legacySession, memoryRes.body, llmRes.body], [], '2026-07-09', 'UTC')).toBe(true);
    expect(hasPostActivityOnDay([legacySession, memoryRes.body, llmRes.body], [], '2026-07-10', 'UTC')).toBe(false);
    expect(computeUnifiedStreak([legacySession, memoryRes.body, llmRes.body], [], '2026-07-10', 'UTC')).toEqual({
      current: 1,
      longest: 1,
      lastActiveDate: '2026-07-09',
      completedToday: false,
    });

    const report = await getPortosMetricsReport();
    expect(report.post).toMatchObject({
      status: 'ok',
      completedToday: false,
      currentStreak: 0,
      activeDaysLast7: 0,
      scoredSessionsLast7: 0,
    });
    expect(report.post.funnel.surfaces.dashboard.last7).toMatchObject(counts(1, 1, 0, 0));
    expect(report.post.funnel.surfaces.direct.last7).toMatchObject(counts(0, 0, 0, 0));
  });

  it('distinguishes unattended go-no-go timeouts from legitimate deliberate non-press evidence across save and rollup', async () => {
    const drillRes = await request(app).post('/api/meatspace/post/drill').send({
      type: 'go-no-go',
      config: { trials: 4, seed: 'funnel-regression' },
    });
    expect(drillRes.status).toBe(200);
    const goNoGoDrill = drillRes.body;

    // 1. Unattended ordinary expiry: zero presses across mixed go + no-go trials.
    await step({ step: 'opened', surface: 'dashboard' });
    const unattendedRes = await request(app).post('/api/meatspace/post/sessions').send({
      id: '33333333-3333-4333-8333-333333333333',
      modules: ['cognitive'],
      tasks: [{
        module: 'cognitive',
        type: 'go-no-go',
        config: goNoGoDrill.config,
        drillData: goNoGoDrill,
        questions: goNoGoDrill.trials.map((trial, index) => ({
          prompt: trial.symbol,
          index,
          expected: trial.kind === 'no-go' ? 'withhold' : 'go',
          answered: null,
          correct: trial.kind === 'no-go',
          responseMs: 1400,
          noGo: trial.kind === 'no-go',
        })),
        totalMs: 6000,
      }],
    });
    expect(unattendedRes.status).toBe(201);
    expect(unattendedRes.body.tasks[0].omissions).toBeGreaterThan(0);

    getPostSessions.mockResolvedValue([unattendedRes.body]);
    const unattendedStats = await request(app).get('/api/meatspace/post/stats');
    expect(unattendedStats.status).toBe(200);
    expect(unattendedStats.body).toMatchObject({
      sessionCount: 0,
      completedToday: false,
      currentStreak: 0,
    });
    const unattendedReport = await getPortosMetricsReport();
    expect(unattendedReport.post).toMatchObject({
      completedToday: false,
      currentStreak: 0,
      activeDaysLast7: 0,
      scoredSessionsLast7: 0,
    });
    expect(unattendedReport.post.funnel.surfaces.dashboard.last7).toMatchObject(counts(1, 1, 0, 0));
    expect(unattendedReport.post.funnel.surfaces.direct.last7).toMatchObject(counts(0, 0, 0, 0));

    // 2. Legitimate deliberate non-press: only no-go trials attempted, zero go omissions.
    const noGoIndices = goNoGoDrill.trials
      .map((trial, index) => ({ trial, index }))
      .filter(({ trial }) => trial.kind === 'no-go');
    expect(noGoIndices.length).toBeGreaterThan(0);
    const deliberateRes = await request(app).post('/api/meatspace/post/sessions').send({
      id: '44444444-4444-4444-8444-444444444444',
      modules: ['cognitive'],
      tasks: [{
        module: 'cognitive',
        type: 'go-no-go',
        config: goNoGoDrill.config,
        drillData: goNoGoDrill,
        questions: noGoIndices.map(({ trial, index }) => ({
          prompt: trial.symbol,
          index,
          expected: 'withhold',
          answered: null,
          correct: true,
          responseMs: 1400,
          noGo: true,
        })),
        totalMs: 2000,
      }],
    });
    expect(deliberateRes.status).toBe(201);
    expect(deliberateRes.body.tasks[0].omissions).toBe(0);
    expect(deliberateRes.body.tasks[0].correctRejections).toBe(noGoIndices.length);

    getPostSessions.mockResolvedValue([deliberateRes.body]);
    const deliberateStats = await request(app).get('/api/meatspace/post/stats');
    expect(deliberateStats.status).toBe(200);
    expect(deliberateStats.body).toMatchObject({
      sessionCount: 1,
      completedToday: true,
      currentStreak: 1,
    });
    const deliberateReport = await getPortosMetricsReport();
    expect(deliberateReport.post).toMatchObject({
      completedToday: true,
      currentStreak: 1,
      activeDaysLast7: 1,
      scoredSessionsLast7: 1,
    });
    expect(deliberateReport.post.funnel.surfaces.dashboard.last7).toMatchObject(counts(1, 1, 1, 1));
    expect(deliberateReport.post.funnel.surfaces.direct.last7).toMatchObject(counts(0, 0, 0, 0));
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
