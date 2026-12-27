import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import taskTypeRoutes from './taskTypes.js';

// Only the apps service is mocked; SELF_IMPROVEMENT_TASK_TYPES (taskScheduleRegistry) and
// the shared cron validator (lib/cronValidation.js) run for real, as do the
// sanitizeTaskMetadata validators.
const recordUserAction = vi.hoisted(() => vi.fn(async () => ({ id: 'evt' })));
vi.mock('../../services/userActions.js', () => ({ recordUserAction }));

vi.mock('../../services/apps.js', () => ({
  getAppById: vi.fn(),
  updateAppTaskTypeOverride: vi.fn(),
  getAppTaskTypeOverrides: vi.fn(),
  getAppWorkTracker: vi.fn(),
  toggleAllAppTaskTypes: vi.fn(),
  bulkUpdateAppTaskTypeOverride: vi.fn(),
  PORTOS_APP_ID: 'portos-default'
}));

// The work-item picker composes the claim-work metadata resolver (so the preview
// scans under the same author filter the run will) with the tracker lister.
vi.mock('../../services/workItems.js', () => ({
  listWorkItems: vi.fn()
}));

// The quality-schedule planner has its own suite (repo scanning, busy-window
// collection, plan placement); here only the route's validation and wiring are
// under test, so the service is a double.
vi.mock('../../services/appQualitySchedule.js', () => ({
  buildQualitySchedulePlan: vi.fn(),
  applyQualitySchedulePlan: vi.fn()
}));
vi.mock('../../services/cos/cosTaskClaimWork.js', async (importActual) => ({
  ...(await importActual()),
  resolveClaimWorkMetadata: vi.fn(),
  resolveAppClaimReviewers: vi.fn()
}));

import * as appsService from '../../services/apps.js';
import { listWorkItems } from '../../services/workItems.js';
import { buildQualitySchedulePlan, applyQualitySchedulePlan } from '../../services/appQualitySchedule.js';
import { resolveClaimWorkMetadata, resolveAppClaimReviewers } from '../../services/cos/cosTaskClaimWork.js';

describe('Apps Task-Type Routes', () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/apps', taskTypeRoutes);
    vi.clearAllMocks();
  });

  describe('GET /api/apps/:id/work-items', () => {
  it('rejects a repeated query key with 400 (work-items, #16428)', async () => {
    const res = await request(app).get('/api/apps/app-001/work-items?issueAuthorFilter=a&issueAuthorFilter=b');
    expect(res.status).toBe(400);
  });

    beforeEach(() => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', name: 'App' });
      resolveClaimWorkMetadata.mockResolvedValue({ metadata: {}, interval: {} });
      listWorkItems.mockResolvedValue({
        tracker: 'github', source: 'origin', promptTaskType: 'claim-issue',
        items: [{ ref: '7', title: 'Fix the thing' }], count: 1,
        reason: 'actionable-issues', transient: false
      });
    });

    it('scans with the app\'s configured author filter when the caller sends none', async () => {
      resolveClaimWorkMetadata.mockResolvedValue({ metadata: { issueAuthorFilter: 'any' }, interval: {} });

      const response = await request(app).get('/api/apps/app-001/work-items');

      expect(response.status).toBe(200);
      expect(listWorkItems).toHaveBeenCalledWith(expect.objectContaining({ id: 'app-001' }), { issueAuthorFilter: 'any', issueExcludeLabels: undefined });
      // Echoed back so the picker's select shows what was actually scanned.
      expect(response.body.issueAuthorFilter).toBe('any');
      expect(response.body.items).toEqual([{ ref: '7', title: 'Fix the thing' }]);
      expect(response.body.tracker).toBe('github');
    });

    it('defaults to the self boundary when nothing is configured', async () => {
      await request(app).get('/api/apps/app-001/work-items');
      expect(listWorkItems).toHaveBeenCalledWith(expect.anything(), { issueAuthorFilter: 'self', issueExcludeLabels: undefined });
    });

    it('lets an explicit query filter override the configured one', async () => {
      resolveClaimWorkMetadata.mockResolvedValue({ metadata: { issueAuthorFilter: 'self' }, interval: {} });

      const response = await request(app).get('/api/apps/app-001/work-items?issueAuthorFilter=owner');

      expect(response.status).toBe(200);
      expect(listWorkItems).toHaveBeenCalledWith(expect.anything(), { issueAuthorFilter: 'owner', issueExcludeLabels: undefined });
    });

    it('ignores an out-of-vocabulary filter rather than passing it through', async () => {
      resolveClaimWorkMetadata.mockResolvedValue({ metadata: { issueAuthorFilter: 'any' }, interval: {} });

      await request(app).get('/api/apps/app-001/work-items?issueAuthorFilter=everyone');

      expect(listWorkItems).toHaveBeenCalledWith(expect.anything(), { issueAuthorFilter: 'any', issueExcludeLabels: undefined });
    });

    it('passes the app\'s configured issueExcludeLabels through to the picker', async () => {
      resolveClaimWorkMetadata.mockResolvedValue({ metadata: { issueAuthorFilter: 'self', issueExcludeLabels: ['good first issue'] }, interval: {} });

      const response = await request(app).get('/api/apps/app-001/work-items');

      expect(response.status).toBe(200);
      expect(listWorkItems).toHaveBeenCalledWith(expect.anything(), { issueAuthorFilter: 'self', issueExcludeLabels: ['good first issue'] });
    });

    it('returns 404 for an unknown app', async () => {
      appsService.getAppById.mockResolvedValue(null);
      const response = await request(app).get('/api/apps/app-999/work-items');
      expect(response.status).toBe(404);
      expect(listWorkItems).not.toHaveBeenCalled();
    });
  });

  // The route's own job is narrow: map the resolver's `overridden` boolean to the
  // `source` label the UI acts on, and publish only the fields a claim flow can
  // honor. The reviewer RESOLUTION it previews (layer precedence, copilot guard,
  // emitted CSV) belongs to `resolveAppClaimReviewers`, which the claim builder
  // shares — covered in cosTaskClaimWork.test.js and reviewerConfig.test.js.
  describe('GET /api/apps/:id/claim-reviewers', () => {
    const RESOLVED = {
      reviewers: ['codex', 'claude'], usernames: [], optionalReviewers: [],
      reviewerMaxRounds: {}, reviewerModels: {}, reviewerEfforts: {}, csv: 'codex,claude',
      prCompletion: 'review-then-merge',
      // resolveClaimReviewerConfig also carries these two, and a claim flow has no
      // slashdo flag string to put them in — the route must not publish them.
      stopMode: 'all', reviewerApplies: false
    };

    beforeEach(() => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', name: 'App' });
    });

    it('reports `task-override` so the UI sends the user to the override, not the defaults panel', async () => {
      // The #6202 shape: the install default had been moved to `antigravity`, but a
      // claim-work override saved months earlier still named codex + claude, so
      // every manual claim reviewed with those while every reviewer control on
      // screen showed `antigravity`.
      resolveAppClaimReviewers.mockResolvedValue({ ...RESOLVED, overridden: true });

      const response = await request(app).get('/api/apps/app-001/claim-reviewers');

      expect(response.status).toBe(200);
      expect(resolveAppClaimReviewers).toHaveBeenCalledWith({ id: 'app-001', name: 'App' });
      expect(response.body).toMatchObject({
        appId: 'app-001', source: 'task-override', reviewers: ['codex', 'claude'], csv: 'codex,claude', prCompletion: 'review-then-merge'
      });
    });

    it('publishes prCompletion alongside reviewer details', async () => {
      resolveAppClaimReviewers.mockResolvedValue({ ...RESOLVED, prCompletion: 'merge-on-green', reviewers: [], csv: '' });

      const response = await request(app).get('/api/apps/app-001/claim-reviewers');

      expect(response.status).toBe(200);
      expect(response.body.prCompletion).toBe('merge-on-green');
    });

    it('reports `defaults` when nothing overrode them', async () => {
      resolveAppClaimReviewers.mockResolvedValue({
        ...RESOLVED, overridden: false, reviewers: ['antigravity'], csv: 'antigravity[gemini-3.8-flash]'
      });

      const response = await request(app).get('/api/apps/app-001/claim-reviewers');

      expect(response.body.source).toBe('defaults');
      expect(response.body.csv).toBe('antigravity[gemini-3.8-flash]');
    });

    it('does not publish the run flags a claim flow has nowhere to put', async () => {
      resolveAppClaimReviewers.mockResolvedValue({ ...RESOLVED, overridden: false });

      const response = await request(app).get('/api/apps/app-001/claim-reviewers');

      expect(response.body.stopMode).toBeUndefined();
      expect(response.body.reviewerApplies).toBeUndefined();
    });
  });

  describe('PUT /api/apps/:id/task-types/:taskType', () => {
    it.each([
      { providerId: 'claude.cli@anthropic' },
      { providerId: 'invalid provider' },
      { intervalMs: 59_999 },
      { intervalMs: 60_000.5 },
    ])('rejects invalid scheduling override %j before persisting it', async (patch) => {
      const response = await request(app)
        .put('/api/apps/app-001/task-types/feature-ideas')
        .send(patch);

      expect(response.status).toBe(400);
      expect(appsService.updateAppTaskTypeOverride).not.toHaveBeenCalled();
    });

    it.each([
      { auditWorkflow: 'extended-v1' },
      { auditDepth: 'quick', auditWorkflow: 'extended-v1' },
      { auditDepth: 'deep', deepAuditId: 'old' },
    ])('rejects invalid audit taskMetadata %j with 400, not 500', async (taskMetadata) => {
      const response = await request(app)
        .put('/api/apps/app-001/task-types/feature-ideas')
        .send({ taskMetadata });

      expect(response.status).toBe(400);
      expect(appsService.updateAppTaskTypeOverride).not.toHaveBeenCalled();
    });

    it.each([
      { providerId: 'claude-code', intervalMs: 60_000 },
      { providerId: '', intervalMs: 120_000 },
      { providerId: null, intervalMs: null },
    ])('accepts scheduling override %j', async (patch) => {
      appsService.updateAppTaskTypeOverride.mockResolvedValue({ id: 'app-001', name: 'Test App', taskTypeOverrides: {} });

      const response = await request(app)
        .put('/api/apps/app-001/task-types/feature-ideas')
        .send(patch);

      expect(response.status).toBe(200);
      expect(appsService.updateAppTaskTypeOverride).toHaveBeenCalledWith(
        'app-001', 'feature-ideas', expect.objectContaining(patch)
      );
    });

    it('should accept valid taskMetadata with allowed boolean keys', async () => {
      appsService.updateAppTaskTypeOverride.mockResolvedValue({
        id: 'app-001',
        name: 'Test App',
        taskTypeOverrides: { 'feature-ideas': { taskMetadata: { useWorktree: true } } }
      });

      const response = await request(app)
        .put('/api/apps/app-001/task-types/feature-ideas')
        .send({ taskMetadata: { useWorktree: true, simplify: false } });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(recordUserAction).toHaveBeenCalledWith(expect.objectContaining({
        type: 'cos.schedule.update',
        target: 'feature-ideas',
        payload: expect.objectContaining({
          keysChanged: ['taskMetadata'],
          changes: { taskMetadata: { changed: true } },
          appId: 'app-001',
        }),
      }));
    });

    it('should accept taskMetadata: null to clear metadata', async () => {
      appsService.updateAppTaskTypeOverride.mockResolvedValue({
        id: 'app-001',
        name: 'Test App',
        taskTypeOverrides: {}
      });

      const response = await request(app)
        .put('/api/apps/app-001/task-types/feature-ideas')
        .send({ taskMetadata: null });

      expect(response.status).toBe(200);
    });

    it('should reject taskMetadata that is an array', async () => {
      const response = await request(app)
        .put('/api/apps/app-001/task-types/feature-ideas')
        .send({ taskMetadata: [1, 2, 3] });

      expect(response.status).toBe(400);
    });

    it('should reject taskMetadata with only unknown keys', async () => {
      const response = await request(app)
        .put('/api/apps/app-001/task-types/feature-ideas')
        .send({ taskMetadata: { unknownKey: true } });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(response.body)).toContain('unrecognized');
    });

    it('should reject taskMetadata with non-boolean values for allowed keys', async () => {
      const response = await request(app)
        .put('/api/apps/app-001/task-types/feature-ideas')
        .send({ taskMetadata: { useWorktree: 'yes' } });

      expect(response.status).toBe(400);
    });

    it('should return 400 when no valid fields provided', async () => {
      const response = await request(app)
        .put('/api/apps/app-001/task-types/feature-ideas')
        .send({});

      expect(response.status).toBe(400);
    });

    it('should reject an unknown taskType in the URL', async () => {
      const response = await request(app)
        .put('/api/apps/app-001/task-types/not-a-real-task-type')
        .send({ enabled: true });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('INVALID_TASK_TYPE');
    });

    // #6634: this route used to call parseCronToNextRun and discard its result,
    // on the belief that it throws for an out-of-range field. It returns null,
    // so these were saved as enabled per-app cadences that never fire.
    it('rejects an out-of-range cron interval before persisting it', async () => {
      for (const interval of ['99 9 * * *', '0 25 * * *']) {
        appsService.updateAppTaskTypeOverride.mockClear();
        const response = await request(app)
          .put('/api/apps/app-001/task-types/feature-ideas')
          .send({ interval });
        expect(response.status, interval).toBe(400);
        expect(appsService.updateAppTaskTypeOverride).not.toHaveBeenCalled();
      }
    });

    it('rejects a bare cron or unknown interval instead of clearing the override', async () => {
      for (const interval of ['cron', 'bogus-cadence']) {
        appsService.updateAppTaskTypeOverride.mockClear();
        const response = await request(app)
          .put('/api/apps/app-001/task-types/feature-ideas')
          .send({ interval });
        expect(response.status, interval).toBe(400);
        expect(response.body.code, interval).toBe('VALIDATION_ERROR');
        expect(appsService.updateAppTaskTypeOverride).not.toHaveBeenCalled();
      }
    });

    it('accepts a valid cron interval, a leap-day cron, a legacy cadence name, and null', async () => {
      appsService.updateAppTaskTypeOverride.mockResolvedValue({
        id: 'app-001', name: 'Test App', taskTypeOverrides: {}
      });

      // A leap-day cron has no occurrence in the scheduler's bounded two-year
      // search window, but is syntactically valid and must still save.
      for (const interval of [' 0 */6 * * * ', '0 0 29 2 *']) {
        appsService.updateAppTaskTypeOverride.mockClear();
        const ok = await request(app)
          .put('/api/apps/app-001/task-types/feature-ideas')
          .send({ interval });
        expect(ok.status, interval).toBe(200);
        expect(appsService.updateAppTaskTypeOverride).toHaveBeenCalledWith(
          'app-001', 'feature-ideas', expect.objectContaining({ interval: interval.trim() })
        );
      }

      // A retired cadence name from an older client is still decoded, not rejected.
      appsService.updateAppTaskTypeOverride.mockClear();
      const legacy = await request(app)
        .put('/api/apps/app-001/task-types/feature-ideas')
        .send({ interval: 'weekly' });
      expect(legacy.status).toBe(200);
      expect(appsService.updateAppTaskTypeOverride).toHaveBeenCalledWith(
        'app-001', 'feature-ideas', expect.objectContaining({ interval: '0 7 * * 1' })
      );

      // null clears the override back to inheriting the global cadence.
      appsService.updateAppTaskTypeOverride.mockClear();
      const cleared = await request(app)
        .put('/api/apps/app-001/task-types/feature-ideas')
        .send({ interval: null });
      expect(cleared.status).toBe(200);
      expect(appsService.updateAppTaskTypeOverride).toHaveBeenCalledWith(
        'app-001', 'feature-ideas', expect.objectContaining({ interval: null })
      );
    });
  });

  describe('PUT /api/apps/bulk-task-type/:taskType', () => {
    it('should reject an unknown taskType in the URL', async () => {
      const response = await request(app)
        .put('/api/apps/bulk-task-type/not-a-real-task-type')
        .send({ enabled: true });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('INVALID_TASK_TYPE');
    });
  });

  describe('PUT /api/apps/:id/task-types/all', () => {
    it('should toggle all task types for an app', async () => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', name: 'Test App' });
      appsService.toggleAllAppTaskTypes.mockResolvedValue({ id: 'app-001', name: 'Test App', taskTypeOverrides: { security: { enabled: true } } });

      const response = await request(app)
        .put('/api/apps/app-001/task-types/all')
        .send({ enabled: true });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.appId).toBe('app-001');
      expect(appsService.toggleAllAppTaskTypes).toHaveBeenCalledWith('app-001', true);
    });

    it('should return 400 when enabled is not a boolean', async () => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', name: 'Test App' });

      const response = await request(app)
        .put('/api/apps/app-001/task-types/all')
        .send({ enabled: 'yes' });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
    });

    it('should return 404 when app not found', async () => {
      appsService.getAppById.mockResolvedValue(null);

      const response = await request(app)
        .put('/api/apps/app-999/task-types/all')
        .send({ enabled: true });

      expect(response.status).toBe(404);
    });
  });

  describe('quality schedule planning', () => {
    const plan = { checksPerDay: 1, slots: [{ taskType: 'security', day: 1, hour: 9, cron: '0 9 * * 1', fileIssues: true }], claim: null, warnings: [], options: {} };
    const payload = { appId: 'app-001', appName: 'App', plan, checks: [], capabilities: {}, scanned: 10, busySources: [], claimTaskTypes: ['claim-work'] };

    beforeEach(() => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', name: 'App' });
      buildQualitySchedulePlan.mockResolvedValue(payload);
      applyQualitySchedulePlan.mockResolvedValue({ ...payload, applied: 1, disabled: 25 });
    });

    it('serves the service payload verbatim, adding nothing of its own', async () => {
      const response = await request(app).get('/api/apps/app-001/quality-schedule');
      expect(response.status).toBe(200);
      expect(response.body).toEqual(payload);
      expect(buildQualitySchedulePlan).toHaveBeenCalledWith({ id: 'app-001', name: 'App' }, {}, { hydrate: true });
    });

    it('skips hydration for the explicit reset-to-defaults read', async () => {
      await request(app).get('/api/apps/app-001/quality-schedule?defaults=1');
      expect(buildQualitySchedulePlan).toHaveBeenCalledWith({ id: 'app-001', name: 'App' }, {}, { hydrate: false });
    });

    it('routes a preview to the planner, never to the writer', async () => {
      const response = await request(app)
        .post('/api/apps/app-001/quality-schedule/preview')
        .send({ taskTypes: ['security'], checksPerDay: 2, fileIssuesByType: { security: false } });
      expect(response.status).toBe(200);
      expect(buildQualitySchedulePlan.mock.calls[0][1]).toMatchObject({ taskTypes: ['security'], checksPerDay: 2, fileIssuesByType: { security: false } });
      expect(applyQualitySchedulePlan).not.toHaveBeenCalled();
    });

    it('refuses a task type that is not an audit, so a form cannot rewrite the release cadence', async () => {
      const response = await request(app)
        .post('/api/apps/app-001/quality-schedule/apply')
        .send({ taskTypes: ['do-release'] });
      expect(response.status).toBe(400);
      expect(applyQualitySchedulePlan).not.toHaveBeenCalled();
    });

    it('applies the plan and records the schedule change in the operator ledger', async () => {
      const response = await request(app)
        .post('/api/apps/app-001/quality-schedule/apply')
        .send({ taskTypes: ['security'], claimBetween: false });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ success: true, applied: 1, disabled: 25 });
      expect(applyQualitySchedulePlan.mock.calls[0][1]).toMatchObject({ taskTypes: ['security'], claimBetween: false });
      // The ledger entry is the audit trail for a write that rewrote every
      // audit cadence on the app — a bare "was called" would not notice the
      // counts going missing.
      expect(recordUserAction).toHaveBeenCalledWith(expect.objectContaining({
        payload: expect.objectContaining({ qualityPlan: true, applied: 1, disabled: 25 }),
      }));
    });
  });
});
