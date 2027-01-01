import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import onboarding from './onboarding.js';
import { getAppById } from '../../services/apps.js';
import { requestHasOperatorHostControl } from '../../lib/requestOrigin.js';
import { inspectAppOnboarding, configureAppOnboarding, verifyAppOnboarding, queueAppOnboardingPr } from '../../services/appOnboarding.js';
import { claimRepoOperation, endRepoOperation } from '../../services/appOperations.js';

vi.mock('../../services/apps.js', () => ({ getAppById: vi.fn() }));
vi.mock('../../lib/requestOrigin.js', () => ({ requestHasOperatorHostControl: vi.fn() }));
vi.mock('../../services/appOnboarding.js', () => ({
  inspectAppOnboarding: vi.fn(), configureAppOnboarding: vi.fn(), verifyAppOnboarding: vi.fn(), queueAppOnboardingPr: vi.fn(), disableAppOnboarding: vi.fn(),
}));
vi.mock('../../services/appOperations.js', () => ({ claimRepoOperation: vi.fn(), endRepoOperation: vi.fn() }));
vi.mock('../../lib/maintenanceAdmission.js', () => ({ maintenance: { run: (_type, _resource, callback) => callback() } }));
const fixture = { id: 'example-app', repoPath: '/fixture/repo', contributionMode: 'upstream' };
const base = '/api/apps/example-app/onboarding/';
const plan = { status: 'ready', host: '100.64.0.50', dnsName: 'example-device.example-tailnet.ts.net', token: 'a'.repeat(64) };
let app;

beforeEach(() => {
  vi.resetAllMocks();
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { if (req.headers['x-fixture-host']) req.headers.host = req.headers['x-fixture-host']; next(); });
  app.use('/api/apps', onboarding);
  app.use(errorMiddleware);
  getAppById.mockResolvedValue(fixture);
  requestHasOperatorHostControl.mockReturnValue(true);
  inspectAppOnboarding.mockResolvedValue(plan);
  configureAppOnboarding.mockResolvedValue({ ...plan, status: 'configured' });
  verifyAppOnboarding.mockResolvedValue({ ...plan, reachable: true });
  queueAppOnboardingPr.mockResolvedValue({ id: 'fixture-task' });
  claimRepoOperation.mockReturnValue({ ok: true, resource: 'fixture', operation: 'onboarding' });
});

describe('operator onboarding routes', () => {
  it('refuses peer or delegated credentials before reading or preparing', async () => {
    requestHasOperatorHostControl.mockReturnValue(false);
    for (const action of ['preview', 'configure', 'verify', 'disable', 'prepare-pr']) {
      expect((await request(app).post(base + action).send({})).status).toBe(403);
    }
    expect(inspectAppOnboarding).not.toHaveBeenCalled();
    expect(queueAppOnboardingPr).not.toHaveBeenCalled();
  });

  it('requires a separate browser hostname and explicit reviewed-exposure acknowledgment', async () => {
    expect((await request(app).post(base + 'configure').set('x-fixture-host', plan.host).send({ token: plan.token, reviewedExposure: true })).status).toBe(409);
    expect((await request(app).post(base + 'configure').set('x-fixture-host', plan.dnsName).send({ token: plan.token })).status).toBe(400);
    expect(configureAppOnboarding).not.toHaveBeenCalled();
    expect((await request(app).post(base + 'configure').set('x-fixture-host', plan.dnsName).send({ token: plan.token, reviewedExposure: true })).status).toBe(200);
    expect(configureAppOnboarding).toHaveBeenCalledWith(fixture, plan.token);
    expect(endRepoOperation).toHaveBeenCalledWith('fixture', 'onboarding');
  });

  it('refuses busy repository operations; does not configure stale state', async () => {
    claimRepoOperation.mockReturnValue({ ok: false, message: 'Busy' });
    expect((await request(app).post(base + 'configure').set('x-fixture-host', plan.dnsName).send({ token: plan.token, reviewedExposure: true })).status).toBe(409);
    expect(configureAppOnboarding).not.toHaveBeenCalled();
  });

  it('queues only explicit supported destinations and never accepts injected target repos', async () => {
    expect((await request(app).post(base + 'prepare-pr').send({ destination: 'upstream', repo: 'unrelated/example' })).status).toBe(400);
    expect((await request(app).post(base + 'prepare-pr').send({ destination: 'origin' })).status).toBe(200);
    expect(queueAppOnboardingPr).toHaveBeenCalledWith(fixture, 'origin');
  });
});
