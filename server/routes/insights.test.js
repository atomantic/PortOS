import { beforeEach, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import * as insightsService from '../services/insightsService.js';
import * as goalScorecard from '../services/goalScorecard.js';
import { getPortosMetricsReport } from '../services/portosMetrics/report.js';
import * as stitchReporting from '../services/portosMetrics/stitchReporting.js';
import insightsRoutes from './insights.js';

vi.mock('../services/portosMetrics/stitchReporting.js', () => ({
  getStitchReportingStatus: vi.fn(async () => ({ enabled: false, workspaceId: null })),
  saveStitchReportingEnabled: vi.fn(async (reportingEnabled) => ({ enabled: true, reportingEnabled })),
  saveStitchWorkspace: vi.fn(async (workspaceId) => ({ enabled: true, workspaceId })),
  sendStitchReport: vi.fn(async () => ({ enabled: true, workspaceId: 'w' })),
  startStitchLogin: vi.fn(async () => ({ url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' })),
  listStitchWorkspaces: vi.fn(async () => ({ workspaces: [{ id: 'w', label: 'W' }] })),
}));

vi.mock('../services/portosMetrics/report.js', () => ({
  getPortosMetricsReport: vi.fn(async () => ({ schema: 'portos.metrics', version: 1 })),
}));

vi.mock('../services/insightsService.js', () => ({
  refreshCrossDomainNarrative: vi.fn(async () => ({})),
}));

vi.mock('../services/goalScorecard.js', () => ({
  computeWeeklyScorecard: vi.fn(async () => ({})),
  refreshScorecardNarrative: vi.fn(async () => ({})),
  getEffectiveRules: vi.fn(async () => ({})),
  saveRuleOverrides: vi.fn(async () => ({})),
  updateSettings: vi.fn(async () => ({})),
}));

const app = express();
app.use(express.json());
app.use('/api/insights', insightsRoutes);
app.use(errorMiddleware);

beforeEach(() => vi.clearAllMocks());

it.each(['2026-13-45', '2026-02-30', '0000-00-00', '2025-02-29'])(
  'refuses to compute or store a scorecard for %s', async (weekStart) => {
    const response = await request(app).post('/api/insights/goal-scorecard/compute').send({ weekStart });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(goalScorecard.computeWeeklyScorecard).not.toHaveBeenCalled();
  },
);

it.each([
  ['/narrative/refresh', insightsService.refreshCrossDomainNarrative],
  ['/goal-scorecard/narrative', goalScorecard.refreshScorecardNarrative],
])('validates and normalizes provider references for %s', async (path, generate) => {
  const url = `/api/insights${path}`;
  const invalid = await request(app).post(url).send({ providerId: '../invalid' });
  expect(invalid.status).toBe(400);
  expect(generate).not.toHaveBeenCalled();

  const valid = await request(app).post(url).send({ providerId: ' direct.api@example ', model: 'example-model' });
  expect(valid.status).toBe(200);
  expect(generate).toHaveBeenCalledWith('direct.api@example', 'example-model');
});

it.each([
  ['post', '/compute', goalScorecard.computeWeeklyScorecard,
    { weekStart: '11/16/2026' }, { weekStart: '2024-02-29' }],
  ['put', '/settings', goalScorecard.updateSettings,
    { weekStartsOn: 8 }, { provider: null, model: null, weekStartsOn: 1 }],
  ['put', '/rules', goalScorecard.saveRuleOverrides,
    { 'goal-1': { keywords: 'walk' } }, { 'goal-1': { keywords: ['walk'], enabled: false } }],
])('validates goal scorecard %s %s before calling the service', async (method, path, save, invalid, valid) => {
  const url = `/api/insights/goal-scorecard${path}`;
  expect((await request(app)[method](url).send(invalid)).status).toBe(400);
  expect(save).not.toHaveBeenCalled();

  expect((await request(app)[method](url).send(valid)).status).toBe(200);
  expect(save).toHaveBeenCalledWith(valid);
});

it('serves the PortOS metrics report and refuses unknown query fields', async () => {
  const ok = await request(app).get('/api/insights/portos-metrics');
  expect(ok.status).toBe(200);
  expect(ok.body).toEqual({ schema: 'portos.metrics', version: 1 });

  const refused = await request(app).get('/api/insights/portos-metrics?days=7');
  expect(refused.status).toBe(400);
  expect(getPortosMetricsReport).toHaveBeenCalledTimes(1);
});

it('validates Stitch workspace ids and send options before calling the service', async () => {
  expect((await request(app).get('/api/insights/portos-metrics/stitch')).body).toEqual({ enabled: false, workspaceId: null });

  const bad = await request(app).put('/api/insights/portos-metrics/stitch').send({ workspaceId: '../x' });
  expect(bad.status).toBe(400);
  expect(stitchReporting.saveStitchWorkspace).not.toHaveBeenCalled();
  const saved = await request(app).put('/api/insights/portos-metrics/stitch').send({ workspaceId: ' abc-123 ' });
  expect(saved.status).toBe(200);
  expect(stitchReporting.saveStitchWorkspace).toHaveBeenCalledWith('abc-123');
  expect((await request(app).put('/api/insights/portos-metrics/stitch').send({ reportingEnabled: 'true' })).status).toBe(400);
  expect((await request(app).put('/api/insights/portos-metrics/stitch').send({ reportingEnabled: true, workspaceId: 'abc-123' })).status).toBe(400);
  expect(stitchReporting.saveStitchReportingEnabled).not.toHaveBeenCalled();
  expect((await request(app).put('/api/insights/portos-metrics/stitch').send({ reportingEnabled: false })).body.reportingEnabled).toBe(false);
  expect(stitchReporting.saveStitchReportingEnabled).toHaveBeenCalledWith(false, undefined);
  expect((await request(app).put('/api/insights/portos-metrics/stitch').send({ reportingEnabled: true })).status).toBe(400);
  expect((await request(app).put('/api/insights/portos-metrics/stitch').send({ reportingEnabled: true, expectedWorkspaceId: 'abc-123' })).body.reportingEnabled).toBe(true);
  expect(stitchReporting.saveStitchReportingEnabled).toHaveBeenCalledWith(true, 'abc-123');

  expect((await request(app).post('/api/insights/portos-metrics/stitch/send').send({ dryRun: 'yes' })).status).toBe(400);
  expect((await request(app).post('/api/insights/portos-metrics/stitch/send').send({ dryRun: true })).status).toBe(200);
  expect(stitchReporting.sendStitchReport).toHaveBeenCalledWith({ dryRun: true, reason: 'dry-run' });
});

it('starts the Stitch sign-in and lists workspaces, refusing unexpected input', async () => {
  expect((await request(app).post('/api/insights/portos-metrics/stitch/login').send({ port: 1 })).status).toBe(400);
  expect(stitchReporting.startStitchLogin).not.toHaveBeenCalled();
  const login = await request(app).post('/api/insights/portos-metrics/stitch/login').send({});
  expect(login.body.url).toMatch(/^https:\/\/accounts\.google\.com\//);
  expect((await request(app).get('/api/insights/portos-metrics/stitch/workspaces?all=1')).status).toBe(400);
  expect((await request(app).get('/api/insights/portos-metrics/stitch/workspaces')).body).toEqual({ workspaces: [{ id: 'w', label: 'W' }] });
});
