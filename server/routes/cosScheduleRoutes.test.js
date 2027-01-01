import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { afterAll, describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { remoteRequestHandler } from '../lib/requestOrigin.js';
import { expectHostDetailsHidden } from '../test/helpers/hostControlTestHarness.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-cos-schedule-routes-') }));
afterAll(cleanupTempDataRoots);
const { PATHS } = await import('../lib/fileUtils.js');
const { default: scheduleRoutes } = await import('./cosScheduleRoutes.js');

const recordUserAction = vi.hoisted(() => vi.fn(async () => ({ id: 'evt' })));
vi.mock('../services/userActions.js', () => ({ recordUserAction }));
const maintenance = vi.hoisted(() => ({ listMaintenanceRuns: vi.fn(), startMaintenanceRun: vi.fn(), stopMaintenanceRun: vi.fn() }));
vi.mock('../services/maintenanceRun.js', () => maintenance);
const recovery = vi.hoisted(() => ({ retireInventoriedCheckout: vi.fn() }));
vi.mock('../services/heldCheckoutRecovery.js', () => recovery);
const archivePrunable = vi.hoisted(() => vi.fn());
vi.mock('../services/prunableCheckoutRecovery.js', () => ({ archiveInventoriedPrunableCheckout: archivePrunable }));
const refreshInventory = vi.hoisted(() => vi.fn());
vi.mock('../services/branchReconcileRefresh.js', () => ({ refreshBranchReconcileInventory: refreshInventory }));

const annotateSpy = vi.hoisted(() => vi.fn());
vi.mock('../services/branchReconcileOutcome.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, annotateMissingCheckouts: (...args) => { annotateSpy(...args); return actual.annotateMissingCheckouts(...args); } };
});

vi.mock('../services/taskSchedule.js', () => ({
  getScheduleStatus: vi.fn(),
  getTaskPromptDetail: vi.fn(),
  getUpcomingTasks: vi.fn(),
  getTaskInterval: vi.fn(),
  shouldRunTask: vi.fn(),
  viewedScheduleStatus: vi.fn(async (_taskType, _interval, check) => check),
  loadActiveTypeCheck: vi.fn().mockResolvedValue('active-check'),
  updateTaskInterval: vi.fn(),
  triggerOnDemandTask: vi.fn(),
  clearTaskTypeFailurePark: vi.fn(),
  INTERVAL_TYPES: { ON_DEMAND: 'on-demand', CRON: 'cron' }
}));

import * as taskSchedule from '../services/taskSchedule.js';

describe('CoS Schedule Routes', () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/cos', scheduleRoutes);
    vi.clearAllMocks();
  });

  describe('Music Video standing approvals', () => {
    const taskType = 'music-video-autopilot';
    const route = `/api/cos/schedule/task/${taskType}`;
    const put = (app, params) => request(app).put(route).send({ taskMetadata: { musicVideoAutopilot: params } });
    const session = { enabled: true, authenticated: true, method: 'session', sessionId: 'fixture-agent-session' };
    const local = { enabled: false };
    const mount = (auth) => {
      const gated = express();
      gated.use((req, _res, next) => { req.portosAuthContext = auth; next(); });
      gated.use(app);
      app.use(errorMiddleware);
      return gated;
    };

    it.each([
      [session, { kind: 'session', sessionId: 'fixture-agent-session' }],
      [local, { kind: 'local' }],
    ])('persists server-stamped provenance for a verified operator', async (auth, authorizedBy) => {
      taskSchedule.updateTaskInterval.mockImplementation(async (_taskType, settings) => settings);
      const response = await put(mount(auth), {
        autoApprove: ['proof', 'art', 'proof'],
        orchestrator: { providerId: 'fixture-reviewer', model: 'fixture-model' },
      });
      expect(response.status).toBe(200);
      const params = response.body.interval.taskMetadata.musicVideoAutopilot;
      expect(params).toMatchObject({
        autoApprove: ['art', 'proof'],
        orchestrator: { providerId: 'fixture-reviewer', model: 'fixture-model' },
        standingGrant: { authorizedBy, authorizedAt: expect.stringMatching(/^\d{4}-/) },
      });
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledExactlyOnceWith(taskType, {
        taskMetadata: { musicVideoAutopilot: params },
      }, { existingOnly: true });
    });

    it('saves explicit revocation without any provenance', async () => {
      taskSchedule.updateTaskInterval.mockImplementation(async (_taskType, settings) => settings);
      const response = await put(mount(session), { autoApprove: [], orchestrator: null });
      expect(response.status).toBe(200);
      const params = response.body.interval.taskMetadata.musicVideoAutopilot;
      expect(params.autoApprove).toEqual([]);
      expect(params).not.toHaveProperty('orchestrator');
      expect(params).not.toHaveProperty('standingGrant');
    });

    it.each([
      ['remote', local],
      ['unauthenticated', { enabled: true, authenticated: false }],
      ['Basic', { enabled: true, authenticated: true, method: 'basic' }],
      ['peer', { enabled: true, authenticated: true, method: 'peer' }],
    ])('refuses %s grants', async (_label, auth) => {
      const response = await put(remoteRequestHandler(mount(auth)), { autoApprove: ['proof'] });
      expect(response.body).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });
      expect(response.status).toBe(403);
      expect(taskSchedule.updateTaskInterval).not.toHaveBeenCalled();
    });

    it('rejects caller-supplied provenance even in a verified session', async () => {
      const response = await put(mount(session), {
        autoApprove: ['art'],
        standingGrant: { authorizedBy: { kind: 'local' }, authorizedAt: '2026-11-29T00:00:00.000Z' },
      });
      expect(response.status).toBe(400);
      expect(taskSchedule.updateTaskInterval).not.toHaveBeenCalled();
    });
  });

  it('refreshes only a validated managed app target', async () => {
    const result = { appId: 'app-1', outcome: { status: 'drained', remaining: [] } };
    refreshInventory.mockResolvedValue(result);
    const response = await request(app).post('/api/cos/schedule/branch-reconcile/refresh').send({ appId: 'app-1' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual(result);
    expect(refreshInventory).toHaveBeenCalledWith('app-1');
    refreshInventory.mockClear();
    for (const body of [{}, { appId: null }, { appId: 4 }, { appId: 'app-1', cleanup: true }]) {
      expect((await request(app).post('/api/cos/schedule/branch-reconcile/refresh').send(body)).status).toBe(400);
    }
    expect(refreshInventory).not.toHaveBeenCalled();
  });

  it.each([false, true])('retires in one step from the observed tuple, with optional observation identity: %s', async withObservation => {
    const tuple = { path: '/synthetic/checkout', head: 'a'.repeat(40), branch: 'claim/42', locked: false, lockReason: null };
    if (withObservation) Object.assign(tuple, { checkoutIdentity: 'c'.repeat(64), observedAt: '2026-10-23T00:00:00Z' });
    recovery.retireInventoriedCheckout.mockResolvedValue({ ok: true });
    expect((await request(app).post('/api/cos/schedule/branch-reconcile/checkouts/retire').send({ appId: 'app-1', ...tuple })).status).toBe(200);
    expect(recovery.retireInventoriedCheckout).toHaveBeenCalledWith({ appId: 'app-1', release: tuple });
    recovery.retireInventoriedCheckout.mockClear();
    expect((await request(app).post('/api/cos/schedule/branch-reconcile/checkouts/retire').send({ appId: 'app-1', ...tuple, head: 'nope' })).status).toBe(400);
    expect(recovery.retireInventoriedCheckout).not.toHaveBeenCalled();
  });

  it('routes a scoped explicit broken-checkout archive, never the ordinary retirement handler', async () => {
    const tuple = { path: '/synthetic/broken', head: 'a'.repeat(40), branch: null, locked: false, lockReason: null, directoryPresent: true };
    archivePrunable.mockReset().mockResolvedValue({ ok: true, branchDeleted: false, archiveDir: '/synthetic/archive' });
    const response = await request(app).post('/api/cos/schedule/branch-reconcile/checkouts/archive-prunable').send({ appId: 'app-1', ...tuple });
    expect(response.status).toBe(200);
    expect(archivePrunable).toHaveBeenCalledWith({ appId: 'app-1', release: tuple });
    archivePrunable.mockClear();
    expect((await request(app).post('/api/cos/schedule/branch-reconcile/checkouts/archive-prunable').send({ appId: 'app-1', ...tuple, head: 'bad' })).status).toBe(400);
    expect((await request(app).post('/api/cos/schedule/branch-reconcile/checkouts/archive-prunable').send({ appId: 'app-1', ...tuple, directoryPresent: 'false' })).status).toBe(400);
    expect(archivePrunable).not.toHaveBeenCalled();
    archivePrunable.mockResolvedValue({ ok: false, reason: 'prunable-recovery-incomplete', archiveDir: '/synthetic/archive' });
    app.use(errorMiddleware);
    const refused = await request(app).post('/api/cos/schedule/branch-reconcile/checkouts/archive-prunable').send({ appId: 'app-1', ...tuple });
    expect(refused.status).toBe(409);
    expect(refused.body.context).toEqual({ reason: 'prunable-recovery-incomplete', archiveDir: '/synthetic/archive' });
  });

  it('routes the explicit back-up-and-retire action to the superseded path and relays its refusal reason', async () => {
    const tuple = { path: '/synthetic/checkout', head: 'a'.repeat(40), branch: 'claim/42', locked: false, lockReason: null };
    recovery.retireInventoriedCheckout.mockClear();
    recovery.retireInventoriedCheckout.mockResolvedValue({ ok: true, branchDeleted: true, archiveDir: '/synthetic/backup' });
    const ok = await request(app).post('/api/cos/schedule/branch-reconcile/checkouts/retire-superseded').send({ appId: 'app-1', ...tuple });
    expect(ok.status).toBe(200);
    expect(recovery.retireInventoriedCheckout).toHaveBeenCalledWith({ appId: 'app-1', release: tuple, superseded: true });
    recovery.retireInventoriedCheckout.mockClear();
    expect((await request(app).post('/api/cos/schedule/branch-reconcile/checkouts/retire-superseded').send({ appId: 'app-1', ...tuple, head: 'nope' })).status).toBe(400);
    expect(recovery.retireInventoriedCheckout).not.toHaveBeenCalled();
    recovery.retireInventoriedCheckout.mockResolvedValue({ ok: false, reason: 'superseded-verdict-invalid' });
    app.use(errorMiddleware);
    const refused = await request(app).post('/api/cos/schedule/branch-reconcile/checkouts/retire-superseded').send({ appId: 'app-1', ...tuple });
    expect(refused.status).toBe(409);
    expect(refused.body.context).toEqual({ reason: 'superseded-verdict-invalid' });
  });

  it('no longer exposes the digest-bound review endpoint', async () => {
    const response = await request(app).post('/api/cos/schedule/branch-reconcile/checkouts/review').send({ appId: 'app-1' });
    expect(response.status).toBe(404);
  });

  it('returns only the refusal reason from a kept checkout', async () => {
    const tuple = { path: '/synthetic/checkout', head: 'a'.repeat(40), branch: 'feature/unmerged', locked: false, lockReason: null };
    const result = { ok: false, reason: 'not-merged-on-recheck' };
    recovery.retireInventoriedCheckout.mockResolvedValue(result);
    app.use(errorMiddleware);
    const response = await request(app).post('/api/cos/schedule/branch-reconcile/checkouts/retire').send({ appId: 'app-1', ...tuple });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'CHECKOUT_RETIREMENT_REFUSED' });
    expect(response.body.context).toEqual({ reason: result.reason });
    expect(response.body).not.toHaveProperty('archiveDir');
    expect(JSON.stringify(response.body)).not.toContain(tuple.path);
  });

  describe('GET /api/cos/schedule', () => {
    it('surfaces unavailable schedule inputs as errors and recovers on the next read', async () => {
      taskSchedule.getScheduleStatus
        .mockRejectedValueOnce(new Error('app registry unavailable'))
        .mockRejectedValueOnce(new Error('app cadence unavailable'))
        .mockResolvedValueOnce({ tasks: {}, onDemandRequests: [] });

      expect((await request(app).get('/api/cos/schedule')).status).toBe(500);
      expect((await request(app).get('/api/cos/schedule')).status).toBe(500);
      const recovered = await request(app).get('/api/cos/schedule');
      expect(recovered.status).toBe(200);
      expect(recovered.body).toEqual({ tasks: {}, onDemandRequests: [] });
    });
  });

  describe('GET /api/cos/schedule host probes', () => {
    const status = { tasks: {}, onDemandRequests: [] };
    const mount = (auth, wrap = (handler) => handler) => {
      const gated = express();
      gated.use((req, _res, next) => { req.portosAuthContext = auth; next(); });
      gated.use('/api/cos', scheduleRoutes);
      return wrap(gated);
    };

    it('skips checkout annotation for a remote password-free caller', async () => {
      taskSchedule.getScheduleStatus.mockResolvedValue(status);
      const response = await request(remoteRequestHandler(mount({ enabled: false }))).get('/api/cos/schedule');
      expect(response.status).toBe(200);
      expect(response.body).toEqual(status);
      expect(annotateSpy).not.toHaveBeenCalled();
    });

    it('leaves the task settings of each app out for another device', async () => {
      const example = { enabled: true, appOverrides: { 'example-app': { enabled: true, taskMetadata: { issueExcludeLabels: ['HOST-label'] } } } };
      taskSchedule.getScheduleStatus.mockImplementation(async () => ({ tasks: { example }, onDemandRequests: [] }));
      const { device } = await expectHostDetailsHidden(['/api/cos', scheduleRoutes], '/schedule', /HOST-/);
      expect(device.tasks.example).toEqual({ enabled: true, appOverrides: { 'example-app': { enabled: true } } });
    });

    it.each([
      ['loopback auth-off', { enabled: false }],
      ['signed-in session', { enabled: true, authenticated: true, method: 'session', sessionId: 'fixture-session' }],
    ])('keeps live annotation for %s', async (_label, auth) => {
      taskSchedule.getScheduleStatus.mockResolvedValue(status);
      const response = await request(mount(auth)).get('/api/cos/schedule');
      expect(response.status).toBe(200);
      expect(annotateSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('on-demand schedule detail', () => {
    it('serves a task prompt and 404s an unknown task type', async () => {
      app.use(errorMiddleware);
      const detail = { taskType: 'security', prompt: 'p', stagePrompts: null, hasCustomPrompt: true };
      taskSchedule.getTaskPromptDetail.mockResolvedValueOnce(detail).mockResolvedValueOnce(null);
      const found = await request(app).get('/api/cos/schedule/task/security/prompt');
      expect(found.status).toBe(200);
      expect(found.body).toEqual(detail);
      expect(taskSchedule.getTaskPromptDetail).toHaveBeenCalledWith('security');
      expect((await request(app).get('/api/cos/schedule/task/nope/prompt')).status).toBe(404);
    });

    it('rejects unknown branch-reconcile query keys and serves inventories without writing', async () => {
      app.use(errorMiddleware);
      expect((await request(app).get('/api/cos/schedule/branch-reconcile?bogus=1')).status).toBe(400);
      const response = await request(app).get('/api/cos/schedule/branch-reconcile');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ outcomes: {} });
    });
  });

  describe('manual maintenance runs', () => {
    it('accepts an explicit draft disposition and rejects unknown policies', async () => {
      maintenance.startMaintenanceRun.mockResolvedValue({ run: { id: 'draft-run' } });
      const body = { appId: 'app-1', providerId: 'codex', model: 'gpt-6-astra', effort: 'medium', mode: 'fix', prCompletion: 'draft', taskTypes: ['security'] };
      expect((await request(app).post('/api/cos/schedule/maintenance-runs').send(body)).status).toBe(201);
      expect(maintenance.startMaintenanceRun).toHaveBeenCalledWith(body);
      expect((await request(app).post('/api/cos/schedule/maintenance-runs').send({ ...body, prCompletion: 'unknown' })).status).toBe(400);
    });

    it('accepts fix mode and rejects unknown modes', async () => {
      maintenance.startMaintenanceRun.mockResolvedValue({ run: { id: 'maint-1' } });
      const body = { appId: 'app-1', providerId: 'codex', model: 'gpt-5', mode: 'fix', claimBetweenAudits: false, claimHandler: { providerId: 'claude', model: 'sonnet', effort: 'low' } };
      expect((await request(app).post('/api/cos/schedule/maintenance-runs').send(body)).status).toBe(201);
      expect(maintenance.startMaintenanceRun).toHaveBeenCalledWith(body);
      expect((await request(app).post('/api/cos/schedule/maintenance-runs').send({ ...body, claimHandler: { providerId: 'claude' } })).status).toBe(400);
      expect((await request(app).post('/api/cos/schedule/maintenance-runs').send({ ...body, mode: 'unknown' })).status).toBe(400);
      for (const taskTypes of [[], ['claim-issue'], ['unknown']]) {
        expect((await request(app).post('/api/cos/schedule/maintenance-runs').send({ ...body, taskTypes })).status).toBe(400);
      }
      expect((await request(app).post('/api/cos/schedule/maintenance-runs').send({ ...body, taskTypes: ['security'] })).status).toBe(201);
      expect((await request(app).post('/api/cos/schedule/maintenance-runs').send({ ...body, claimBetweenAudits: 'false' })).status).toBe(400);
    });
    it('starts a run from a validated body and reports the first dispatch', async () => {
      maintenance.startMaintenanceRun.mockResolvedValue({ run: { id: 'maint-1', status: 'running' }, result: { dispatched: true, taskType: 'better-structural-drift' } });
      const response = await request(app).post('/api/cos/schedule/maintenance-runs').send({ appId: 'app-1', providerId: 'codex', model: 'gpt-5', effort: null });
      expect(response.status).toBe(201);
      expect(response.body.result.taskType).toBe('better-structural-drift');
      expect(maintenance.startMaintenanceRun).toHaveBeenCalledWith({ appId: 'app-1', providerId: 'codex', model: 'gpt-5', effort: null });
      // The model is not optional: a run must name what it spends.
      expect((await request(app).post('/api/cos/schedule/maintenance-runs').send({ appId: 'app-1', providerId: 'codex' })).status).toBe(400);
      expect(maintenance.startMaintenanceRun).toHaveBeenCalledTimes(1);
    });

    it('caps the maintenance run page and preserves the service order', async () => {
      const runs = Array.from({ length: 510 }, (_, index) => ({ id: `maint-${index}` }));
      maintenance.listMaintenanceRuns.mockResolvedValueOnce(runs);

      const response = await request(app).get('/api/cos/schedule/maintenance-runs?limit=501&offset=4');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ items: runs.slice(4, 504), total: 510, limit: 500, offset: 4 });
    });

    it('lists and stops runs, and 404s an unknown id', async () => {
      maintenance.listMaintenanceRuns.mockResolvedValue([{ id: 'maint-1' }]);
      expect((await request(app).get('/api/cos/schedule/maintenance-runs')).body).toEqual({ runs: [{ id: 'maint-1' }] });
      maintenance.stopMaintenanceRun.mockResolvedValue({ id: 'maint-1', status: 'stopped' });
      expect((await request(app).post('/api/cos/schedule/maintenance-runs/maint-1/stop')).body.run.status).toBe('stopped');
      maintenance.stopMaintenanceRun.mockResolvedValue(null);
      expect((await request(app).post('/api/cos/schedule/maintenance-runs/missing/stop')).status).toBe(404);
    });
  });

  describe('GET /api/cos/upcoming', () => {
    it('should return upcoming tasks with default limit', async () => {
      taskSchedule.getUpcomingTasks.mockResolvedValue([{ taskType: 'review', dueIn: 300 }]);

      const response = await request(app).get('/api/cos/upcoming');

      expect(response.status).toBe(200);
      expect(taskSchedule.getUpcomingTasks).toHaveBeenCalledWith(10);
    });

    it('should respect custom limit', async () => {
      taskSchedule.getUpcomingTasks.mockResolvedValue([]);

      const response = await request(app).get('/api/cos/upcoming?limit=3');

      expect(response.status).toBe(200);
      expect(taskSchedule.getUpcomingTasks).toHaveBeenCalledWith(3);
    });

    // #7527: getUpcomingTasks now rejects (rather than silently returning a
    // partial []) when an app inventory/override/readiness read fails. The
    // route must not answer 200 with incomplete deadlines.
    it('does not return 200 when the upcoming-tasks calculation is unavailable', async () => {
      taskSchedule.getUpcomingTasks.mockRejectedValue(new Error('app inventory read failed'));

      const response = await request(app).get('/api/cos/upcoming');

      expect(response.status).toBe(503);
      expect(response.body.code).toBe('UPCOMING_TASKS_UNAVAILABLE');
    });
  });

  describe('PUT /api/cos/schedule/task/:taskType', () => {
    it('rejects unknown task types before writing schedule state', async () => {
      const actual = await vi.importActual('../services/taskSchedule.js');
      app.use(errorMiddleware);
      for (const id of ['missing-task', 'a'.repeat(300), 'has space', '00000000-0000-4000-8000-000000000000']) {
        taskSchedule.updateTaskInterval.mockImplementationOnce(actual.updateTaskInterval);
        const response = await request(app).put(`/api/cos/schedule/task/${encodeURIComponent(id)}`).send({ enabled: true });
        expect(response.status).toBe(404);
        expect(response.body.code).toBe('NOT_FOUND');
      }
      await expect(access(join(PATHS.cos, 'task-schedule.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(recordUserAction).not.toHaveBeenCalled();
    });

    it('updates a pre-existing custom task schedule', async () => {
      const actual = await vi.importActual('../services/taskSchedule.js');
      await actual.updateTaskInterval('custom-fixture', { enabled: false });
      taskSchedule.updateTaskInterval.mockImplementationOnce(actual.updateTaskInterval);
      const response = await request(app).put('/api/cos/schedule/task/custom-fixture').send({ enabled: true });
      expect(response.status).toBe(200);
      expect(response.body.interval.enabled).toBe(true);
      expect((await actual.getTaskInterval('custom-fixture')).enabled).toBe(true);
    });


    it('rejects malformed execution fields before writing any schedule settings', async () => {
      for (const field of ['prompt', 'providerId', 'model']) {
        for (const value of [{ text: 'Example prompt' }, ['example'], true, 42]) {
          const response = await request(app).put('/api/cos/schedule/task/documentation').send({ [field]: value });
          expect(response.status).toBe(400);
          expect(response.body.code).toBe('VALIDATION_ERROR');
        }
      }
      expect(taskSchedule.updateTaskInterval).not.toHaveBeenCalled();
    });

    it('preserves valid execution fields, picker clears, and omitted values', async () => {
      taskSchedule.updateTaskInterval.mockResolvedValue({});
      for (const fields of [
        { prompt: '  Example custom prompt  ', providerId: 'example-provider', model: 'example-model' },
        { prompt: null, providerId: null, model: null },
        { prompt: '', providerId: '', model: '' },
        { enabled: true },
      ]) {
        expect((await request(app).put('/api/cos/schedule/task/documentation').send(fields)).status).toBe(200);
        expect(taskSchedule.updateTaskInterval).toHaveBeenLastCalledWith('documentation', fields, { existingOnly: true });
      }
    });

    it('normalizes empty effort to null and rejects invalid effort strings', async () => {
      taskSchedule.updateTaskInterval.mockResolvedValue({});
      expect((await request(app).put('/api/cos/schedule/task/documentation').send({ effort: '' })).status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenLastCalledWith('documentation', { effort: null }, { existingOnly: true });
      expect((await request(app).put('/api/cos/schedule/task/documentation').send({ effort: 'high' })).status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenLastCalledWith('documentation', { effort: 'high' }, { existingOnly: true });
      taskSchedule.updateTaskInterval.mockClear();
      const response = await request(app).put('/api/cos/schedule/task/documentation').send({ effort: 'bogus' });
      expect(response.status).toBe(400);
      expect(taskSchedule.updateTaskInterval).not.toHaveBeenCalled();
    });

    it('passes weekdaysOnly through so a weekday-only default can be turned off', async () => {
      taskSchedule.updateTaskInterval.mockResolvedValue({});
      for (const weekdaysOnly of [false, true]) {
        expect((await request(app).put('/api/cos/schedule/task/pr-reviewer').send({ weekdaysOnly })).status).toBe(200);
        expect(taskSchedule.updateTaskInterval).toHaveBeenLastCalledWith('pr-reviewer', { weekdaysOnly }, { existingOnly: true });
      }
      taskSchedule.updateTaskInterval.mockClear();
      const response = await request(app).put('/api/cos/schedule/task/pr-reviewer').send({ weekdaysOnly: 'no' });
      expect(response.status).toBe(400);
      expect(taskSchedule.updateTaskInterval).not.toHaveBeenCalled();
    });

    it('should update interval for task type', async () => {
      taskSchedule.updateTaskInterval.mockResolvedValue({ type: 'daily' });

      const response = await request(app)
        .put('/api/cos/schedule/task/review')
        .send({ type: 'daily', enabled: true });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
    });

    it('returns the post-write readiness status for an updated schedule', async () => {
      const status = {
        shouldRun: false,
        reason: 'cron-cooldown',
        cronExpression: '0 3 * * 0,1,3,4,5,6',
        nextRunAt: '2026-09-23T10:00:00.000Z',
      };
      taskSchedule.updateTaskInterval.mockResolvedValue({
        type: 'cron',
        cronExpression: status.cronExpression,
      });
      taskSchedule.shouldRunTask.mockResolvedValue(status);

      const response = await request(app)
        .put('/api/cos/schedule/task/do-release')
        .send({ type: 'cron', cronExpression: status.cronExpression });

      expect(response.status).toBe(200);
      expect(response.body.status).toEqual(status);
      expect(taskSchedule.shouldRunTask).toHaveBeenCalledWith('do-release', null, { hasActiveTask: 'active-check' });
    });

    it('returns the status the Schedule page shows, not the bare global verdict', async () => {
      const interval = { type: 'cron', cronExpression: '0 9 * * *', enabled: true };
      const shown = { shouldRun: false, reason: 'on-demand-only' };
      taskSchedule.updateTaskInterval.mockResolvedValue(interval);
      taskSchedule.shouldRunTask.mockResolvedValue({ shouldRun: false, reason: 'cron-cooldown' });
      taskSchedule.viewedScheduleStatus.mockResolvedValueOnce(shown);

      const response = await request(app).put('/api/cos/schedule/task/do-release').send({ enabled: true });

      expect(response.body.status).toEqual(shown);
    });

    it('should return 400 for invalid enabled type', async () => {
      const response = await request(app)
        .put('/api/cos/schedule/task/review')
        .send({ enabled: 'not-bool' });

      expect(response.status).toBe(400);
    });

    it('should return 400 for negative intervalMs', async () => {
      const response = await request(app)
        .put('/api/cos/schedule/task/review')
        .send({ intervalMs: -1 });

      expect(response.status).toBe(400);
    });

    it('should filter self-references from runAfter', async () => {
      taskSchedule.updateTaskInterval.mockResolvedValue({ type: 'rotation' });

      const response = await request(app)
        .put('/api/cos/schedule/task/review')
        .send({ runAfter: ['review', 'deploy'] });

      expect(response.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('review', expect.objectContaining({
        runAfter: ['deploy']
      }), { existingOnly: true });
      expect(recordUserAction).toHaveBeenCalledWith(expect.objectContaining({
        type: 'cos.schedule.update',
        target: 'review',
        payload: expect.objectContaining({
          keysChanged: ['runAfter'],
          changes: { runAfter: { changed: true } },
        }),
      }));
    });

    it('records a long prompt as { changed: true }, never the body', async () => {
      taskSchedule.updateTaskInterval.mockResolvedValue({ type: 'daily' });
      const prompt = 'x'.repeat(200);
      const response = await request(app)
        .put('/api/cos/schedule/task/review')
        .send({ prompt });
      expect(response.status).toBe(200);
      expect(recordUserAction).toHaveBeenCalledWith(expect.objectContaining({
        type: 'cos.schedule.update',
        payload: expect.objectContaining({
          keysChanged: ['prompt'],
          changes: { prompt: { changed: true } },
        }),
      }));
      expect(JSON.stringify(recordUserAction.mock.calls.at(-1)[0])).not.toContain(prompt);
    });

    it('keeps an emptied suggestedAfter as [], so the shipped default is not re-seeded', async () => {
      taskSchedule.updateTaskInterval.mockResolvedValue({ type: 'on-demand' });

      const response = await request(app)
        .put('/api/cos/schedule/task/review')
        .send({ suggestedAfter: [] });

      expect(response.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('review', expect.objectContaining({
        suggestedAfter: []
      }), { existingOnly: true });
    });

    it('normalizes suggestedAfter — self-reference and duplicates dropped, never nulled', async () => {
      taskSchedule.updateTaskInterval.mockResolvedValue({ type: 'on-demand' });

      const response = await request(app)
        .put('/api/cos/schedule/task/review')
        .send({ suggestedAfter: ['review', 'deploy', 'deploy'] });

      expect(response.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('review', expect.objectContaining({
        suggestedAfter: ['deploy']
      }), { existingOnly: true });
    });

    it('rejects a suggestedAfter that is not a list of task type strings', async () => {
      const response = await request(app)
        .put('/api/cos/schedule/task/review')
        .send({ suggestedAfter: [{ taskType: 'deploy' }] });

      expect(response.status).toBe(400);
    });

    it('should set runAfter to null when only self-reference remains', async () => {
      taskSchedule.updateTaskInterval.mockResolvedValue({ type: 'rotation' });

      const response = await request(app)
        .put('/api/cos/schedule/task/review')
        .send({ runAfter: ['review'] });

      expect(response.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('review', expect.objectContaining({
        runAfter: null
      }), { existingOnly: true });
    });

    it('validates and forwards registered data input ids', async () => {
      taskSchedule.updateTaskInterval.mockResolvedValue({ type: 'weekly' });
      const response = await request(app)
        .put('/api/cos/schedule/task/plan-feature')
        .send({ dataInputs: ['project-goals', 'open-issues', 'project-goals'] });

      expect(response.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('plan-feature', expect.objectContaining({
        dataInputs: ['project-goals', 'open-issues']
      }), { existingOnly: true });
    });

    it('rejects unknown data input ids', async () => {
      const response = await request(app)
        .put('/api/cos/schedule/task/plan-feature')
        .send({ dataInputs: ['not-registered'] });

      expect(response.status).toBe(400);
      expect(taskSchedule.updateTaskInterval).not.toHaveBeenCalled();
    });

    // promptSource carries the stored prompt's provenance (#5432). An explicit
    // prompt write stamps it server-side, so the allowlist entry exists for the
    // writes that carry provenance WITHOUT a prompt — restoring a saved config,
    // or releasing a pin back to the auto-upgrade path without clearing the body.
    // The enum is validated here so neither can persist an unrecognized value.
    it('forwards a valid promptSource', async () => {
      taskSchedule.updateTaskInterval.mockResolvedValue({ type: 'weekly' });

      const response = await request(app)
        .put('/api/cos/schedule/task/documentation')
        .send({ promptSource: 'user' });

      expect(response.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('documentation', expect.objectContaining({
        promptSource: 'user'
      }), { existingOnly: true });
    });

    it('normalizes an empty promptSource to null', async () => {
      taskSchedule.updateTaskInterval.mockResolvedValue({ type: 'weekly' });

      const response = await request(app)
        .put('/api/cos/schedule/task/documentation')
        .send({ promptSource: '' });

      expect(response.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('documentation', expect.objectContaining({
        promptSource: null
      }), { existingOnly: true });
    });

    it('rejects an unknown promptSource', async () => {
      const response = await request(app)
        .put('/api/cos/schedule/task/documentation')
        .send({ promptSource: 'made-up' });

      expect(response.status).toBe(400);
      expect(taskSchedule.updateTaskInterval).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/cos/schedule/task/:taskType/unpark', () => {
    it.each([
      [{ appId: 'app-1' }, 'app-1'],
      [{}, null],
    ])('clears the named park scope without queueing a run', async (body, appId) => {
      taskSchedule.clearTaskTypeFailurePark.mockResolvedValue(true);
      const response = await request(app).post('/api/cos/schedule/task/reference-watch/unpark').send(body);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ success: true, taskType: 'reference-watch', appId, unparked: true });
      expect(taskSchedule.clearTaskTypeFailurePark).toHaveBeenCalledExactlyOnceWith('reference-watch', appId);
      expect(taskSchedule.triggerOnDemandTask).not.toHaveBeenCalled();
      expect(recordUserAction).toHaveBeenCalledOnce();
    });

    it('rejects unknown body fields', async () => {
      app.use(errorMiddleware);
      const response = await request(app).post('/api/cos/schedule/task/reference-watch/unpark').send({ appId: 'app-1', run: true });
      expect(response.status).toBe(400);
      expect(taskSchedule.clearTaskTypeFailurePark).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/cos/schedule/trigger', () => {
    it('limits the external checkout handoff to explicit app reconciliation requests', async () => {
      taskSchedule.triggerOnDemandTask.mockResolvedValue({ id: 'req-1' });
      for (const [taskType, manualReconcile] of [['branch-reconcile', true], ['branch-reconcile', undefined], ['review', true]]) {
        const response = await request(app).post('/api/cos/schedule/trigger').send({ taskType, appId: 'example', manualReconcile });
        expect(response.status).toBe(200);
        expect(taskSchedule.triggerOnDemandTask.mock.lastCall[2].manualReconcile).toBe(taskType === 'branch-reconcile' ? manualReconcile : undefined);
      }
    });

    it('should trigger an on-demand task', async () => {
      taskSchedule.triggerOnDemandTask.mockResolvedValue({ id: 'req-1' });

      const response = await request(app)
        .post('/api/cos/schedule/trigger')
        .send({ taskType: 'review', appId: 'my-app' });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(taskSchedule.triggerOnDemandTask).toHaveBeenCalledWith('review', 'my-app', {
        provider: undefined,
        model: undefined,
        effort: undefined,
        executionOptions: undefined,
        targetModels: null,
        targetPullRequest: undefined,
      });
    });

    it('forwards provider, model, effort, executionOptions, and targetModels to triggerOnDemandTask', async () => {
      taskSchedule.triggerOnDemandTask.mockResolvedValue({ id: 'req-2' });

      const response = await request(app)
        .post('/api/cos/schedule/trigger')
        .send({
          taskType: 'model-comparison-refresh',
          appId: null,
          provider: 'anthropic',
          model: 'claude-3-7-sonnet',
          effort: 'high',
          executionOptions: { serviceTier: 'fast' },
          targetModels: ['gpt-6-luna', 'claude-opus-5-5'],
        });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(taskSchedule.triggerOnDemandTask).toHaveBeenCalledWith('model-comparison-refresh', null, {
        provider: 'anthropic',
        model: 'claude-3-7-sonnet',
        effort: 'high',
        executionOptions: { serviceTier: 'fast' },
        targetModels: ['gpt-6-luna', 'claude-opus-5-5'],
        targetPullRequest: undefined,
      });
    });

    it('rejects missing or malformed taskType before triggering an on-demand task', async () => {
      for (const body of [{}, { taskType: '' }, { taskType: 42 }]) {
        const response = await request(app)
          .post('/api/cos/schedule/trigger')
          .send(body);

        expect(response.status).toBe(400);
      }
      expect(taskSchedule.triggerOnDemandTask).not.toHaveBeenCalled();
    });

    it('rejects unknown effort, invalid provider refs, and unrecognized executionOptions with 400', async () => {
      app.use(errorMiddleware);
      for (const body of [
        { taskType: 'review', effort: 'turbo' },
        { taskType: 'review', provider: 'not a ref!' },
        { taskType: 'review', executionOptions: { bogusOption: true } },
      ]) {
        const response = await request(app).post('/api/cos/schedule/trigger').send(body);
        expect(response.status).toBe(400);
      }
      expect(taskSchedule.triggerOnDemandTask).not.toHaveBeenCalled();
    });

    it('normalizes an empty effort to null and an empty provider to undefined', async () => {
      taskSchedule.triggerOnDemandTask.mockResolvedValue({ id: 'req-3' });
      const response = await request(app)
        .post('/api/cos/schedule/trigger')
        .send({ taskType: 'review', effort: '', provider: '' });
      expect(response.status).toBe(200);
      expect(taskSchedule.triggerOnDemandTask).toHaveBeenCalledWith('review', undefined, expect.objectContaining({
        provider: undefined,
        effort: null,
      }));
    });

    it('should return 409 when triggerOnDemandTask returns an error', async () => {
      taskSchedule.triggerOnDemandTask.mockResolvedValue({ error: 'Improvement is disabled — enable it in Chief of Staff → Config to run on-demand tasks' });

      const response = await request(app)
        .post('/api/cos/schedule/trigger')
        .send({ taskType: 'feature-ideas', appId: 'critical-mass' });

      expect(response.status).toBe(409);
      expect(response.body.error || response.body.message || '').toMatch(/disabled/i);
    });
  });

  describe('PUT /api/cos/schedule/task/:taskType — cadence validation', () => {
    it('accepts the perpetual flag on either cadence and rejects a non-boolean', async () => {
      const ok = await request(app)
        .put('/api/cos/schedule/task/security')
        .send({ type: 'cron', cronExpression: '0 9 * * *', perpetual: true });
      expect(ok.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('security', expect.objectContaining({
        type: 'cron', cronExpression: '0 9 * * *', perpetual: true
      }), { existingOnly: true });

      const bad = await request(app).put('/api/cos/schedule/task/security').send({ perpetual: 'yes' });
      expect(bad.status).toBe(400);
    });

    it('rewrites a legacy cadence name from an older client instead of rejecting it', async () => {
      taskSchedule.updateTaskInterval.mockClear();
      const weekly = await request(app).put('/api/cos/schedule/task/security').send({ type: 'weekly' });
      expect(weekly.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('security', expect.objectContaining({
        type: 'cron', cronExpression: '0 7 * * 1'
      }), { existingOnly: true });

      taskSchedule.updateTaskInterval.mockClear();
      const perpetual = await request(app).put('/api/cos/schedule/task/security').send({ type: 'perpetual' });
      expect(perpetual.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('security', expect.objectContaining({
        type: 'on-demand', perpetual: true
      }), { existingOnly: true });
    });

    it('accepts manual perpetual starts and rejects malformed start flags', async () => {
      const settings = { type: 'on-demand', perpetual: true, autoStart: false };
      const response = await request(app).put('/api/cos/schedule/task/security').send(settings);
      expect(response.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('security', settings, { existingOnly: true });
      const invalid = await request(app).put('/api/cos/schedule/task/security').send({ autoStart: 'false' });
      expect(invalid.status).toBe(400);
    });

    it('rejects an unrecognized cadence name rather than silently making it manual-only', async () => {
      const response = await request(app).put('/api/cos/schedule/task/security').send({ type: 'hourly-ish' });
      expect(response.status).toBe(400);
    });

    it('rejects a cronExpression that is not 5 fields', async () => {
      const response = await request(app)
        .put('/api/cos/schedule/task/security')
        .send({ type: 'cron', cronExpression: '0 9 * *' });
      expect(response.status).toBe(400);
    });

    // #6634: a 5-token expression with an out-of-range field used to be saved
    // and enabled, then silently dropped by the scheduler — an 'enabled'
    // schedule that never fires. The store must not be written at all.
    it('rejects an out-of-range cronExpression before persisting it', async () => {
      for (const cronExpression of ['99 9 * * *', '0 25 * * *']) {
        taskSchedule.updateTaskInterval.mockClear();
        const response = await request(app)
          .put('/api/cos/schedule/task/security')
          .send({ type: 'cron', cronExpression });
        expect(response.status, cronExpression).toBe(400);
        expect(taskSchedule.updateTaskInterval).not.toHaveBeenCalled();
      }
    });

    it('rejects an out-of-range recheckCron before persisting it, and still clears on empty', async () => {
      taskSchedule.updateTaskInterval.mockClear();
      const bad = await request(app)
        .put('/api/cos/schedule/task/security')
        .send({ recheckCron: '99 9 * * *' });
      expect(bad.status).toBe(400);
      expect(taskSchedule.updateTaskInterval).not.toHaveBeenCalled();

      taskSchedule.updateTaskInterval.mockClear();
      const cleared = await request(app)
        .put('/api/cos/schedule/task/security')
        .send({ recheckCron: '  ' });
      expect(cleared.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('security', { recheckCron: null }, { existingOnly: true });

      taskSchedule.updateTaskInterval.mockClear();
      const ok = await request(app)
        .put('/api/cos/schedule/task/security')
        .send({ recheckCron: ' 0 */6 * * * ' });
      expect(ok.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('security', { recheckCron: '0 */6 * * *' }, { existingOnly: true });
    });

    // Syntax validity is not 'has an occurrence in the search window' — the
    // scheduler's bounded walk finds no leap day within two years of this
    // reference, but the expression is still savable.
    it('accepts a leap-day cron that has no occurrence in the search window', async () => {
      taskSchedule.updateTaskInterval.mockClear();
      const response = await request(app)
        .put('/api/cos/schedule/task/security')
        .send({ type: 'cron', cronExpression: '0 0 29 2 *' });
      expect(response.status).toBe(200);
      expect(taskSchedule.updateTaskInterval).toHaveBeenCalledWith('security', expect.objectContaining({
        type: 'cron', cronExpression: '0 0 29 2 *'
      }), { existingOnly: true });
    });
  });

  it('normalizes labels, supports clearing, and rejects invalid labels before writing', async () => {
    taskSchedule.updateTaskInterval.mockResolvedValue({ labels: ['backend'] });
    const response = await request(app).put('/api/cos/schedule/task/security').send({ labels: [' Backend ', 'backend'] });
    expect(response.status).toBe(200);
    expect(taskSchedule.updateTaskInterval).toHaveBeenLastCalledWith('security', { labels: ['backend'] }, { existingOnly: true });
    expect((await request(app).put('/api/cos/schedule/task/security').send({ labels: [] })).status).toBe(200);
    taskSchedule.updateTaskInterval.mockClear();
    for (const labels of [null, 'backend', [''], ['x'.repeat(41)], Array(21).fill('x')]) {
      expect((await request(app).put('/api/cos/schedule/task/security').send({ labels })).status).toBe(400);
    }
    expect(taskSchedule.updateTaskInterval).not.toHaveBeenCalled();
  });

});
