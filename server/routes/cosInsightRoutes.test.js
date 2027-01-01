import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import insightRoutes from './cosInsightRoutes.js';

vi.mock('../services/cos/cosTaskStore.js', () => ({
  getActionableInsightTasks: vi.fn(),
  getQuickSummaryTaskCounts: vi.fn(),
}));
vi.mock('../services/cos/cosAgentLifecycle.js', () => ({
  getAgents: vi.fn(async () => [])
}));
vi.mock('../services/cos/cosHealthMonitor.js', () => ({
  runHealthCheck: vi.fn(),
  getHealthStatus: vi.fn()
}));
vi.mock('../services/cos/cosReports.js', () => ({
  getTodayActivity: vi.fn(),
  getRecentTasks: vi.fn()
}));

vi.mock('../services/cos/cosActivityCalendar.js', () => ({
  getActivityCalendar: vi.fn()
}));

vi.mock('../services/goalProgress.js', () => ({
  getGoalProgressSummary: vi.fn()
}));

vi.mock('../services/decisionLog.js', () => ({
  getDecisionSummary: vi.fn(),
}));

vi.mock('../services/userActionDetectors.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, peekIdleLeftoverBranches: vi.fn(actual.peekIdleLeftoverBranches) };
});
vi.mock('../services/apps.js', () => ({ getActiveApps: vi.fn() }));
vi.mock('../services/taskScheduleStore.js', async (importOriginal) => ({
  ...await importOriginal(), loadSchedule: async () => ({ tasks: {} }),
}));
vi.mock('../services/agent/agentState.js', () => ({ getActiveAgentIds: vi.fn() }));
vi.mock('../services/branchReconcile.js', () => ({
  gatherBranchState: vi.fn(),
  classifyBranches: rows => rows,
}));
vi.mock('../services/git/status.js', () => ({ getDefaultBranch: async () => 'main' }));
vi.mock('../services/userActions.js', () => ({ listUserActions: async () => [] }));


const space = vi.hoisted(() => ({ state: { level: null, freeBytes: null, plan: null } }));
vi.mock('../services/spaceRecovery/spaceRecovery.js', () => ({
  STORAGE_PATH: '/system-resources/storage', peekSpaceRecovery: () => space.state,
}));

import { setTimeout as delay } from 'node:timers/promises';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { getActiveApps } from '../services/apps.js';
import { getActiveAgentIds } from '../services/agent/agentState.js';
import { gatherBranchState } from '../services/branchReconcile.js';
import { dashboardEvents } from '../services/dashboardEvents.js';
import { detectIdleLeftoverBranches, peekIdleLeftoverBranches, __resetLeftoverBranchCache } from '../services/userActionDetectors.js';
import { getAgents } from '../services/cos/cosAgentLifecycle.js';
import { getActionableInsightTasks, getQuickSummaryTaskCounts } from '../services/cos/cosTaskStore.js';
import { getHealthStatus, runHealthCheck } from '../services/cos/cosHealthMonitor.js';
import { getRecentTasks, getTodayActivity } from '../services/cos/cosReports.js';
import { getActivityCalendar } from '../services/cos/cosActivityCalendar.js';
import * as goalProgress from '../services/goalProgress.js';
import * as decisionLog from '../services/decisionLog.js';

describe('CoS Insight Routes', () => {
  let app;

  // A password-free install: the loopback test client is a local operator.
  const appFor = (address) => {
    const instance = express();
    instance.use((req, _res, next) => {
      if (address) Object.defineProperty(req.socket, 'remoteAddress', { value: address });
      req.portosAuthContext = { enabled: false };
      next();
    });
    instance.use(express.json());
    instance.use('/api/cos', insightRoutes);
    return instance;
  };

  beforeEach(() => {
    app = appFor();
    vi.clearAllMocks();
    __resetLeftoverBranchCache();
    getActiveApps.mockResolvedValue([{ id: PORTOS_APP_ID, repoPath: '/example/repo' }]);
    getActiveAgentIds.mockReturnValue([]);
    gatherBranchState.mockResolvedValue([]);
    // clearAllMocks keeps implementations, so a per-test override would leak
    // into later tests — restore the default empty notification list here.
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    // Let any default refresh started by a route test finish before resetting.
    if (getActiveApps.mock.calls.length) await detectIdleLeftoverBranches();
  });

  describe('GET /api/cos/activity-calendar', () => {
    it('defaults to 12 weeks', async () => {
      getActivityCalendar.mockResolvedValue({ weeks: [], maxTasks: 1, summary: {} });

      const response = await request(app).get('/api/cos/activity-calendar');

      expect(response.status).toBe(200);
      expect(getActivityCalendar).toHaveBeenCalledWith(12);
    });

    it('respects a custom week count', async () => {
      getActivityCalendar.mockResolvedValue({ weeks: [], maxTasks: 1, summary: {} });

      const response = await request(app).get('/api/cos/activity-calendar?weeks=4');

      expect(response.status).toBe(200);
      expect(getActivityCalendar).toHaveBeenCalledWith(4);
    });

    // The grid materializes one object per day, so an unbounded week count
    // would build millions of them and exhaust memory.
    it.each([
      ['?weeks=999999', 260],
      ['?weeks=-5', 1],
    ])('clamps %s to %i weeks', async (query, expected) => {
      getActivityCalendar.mockResolvedValue({ weeks: [], maxTasks: 1, summary: {} });

      const response = await request(app).get(`/api/cos/activity-calendar${query}`);

      expect(response.status).toBe(200);
      expect(getActivityCalendar).toHaveBeenCalledWith(expected);
    });
  });

  describe('GET /api/cos/actionable-insights', () => {
    const readInsights = (handler = app) => request(handler).get('/api/cos/actionable-insights?cachedHealth=1');
    const leftoverBranch = { branch: 'claim/example', state: 'NEEDS_PR' };

    const emptyActionableTasks = () => ({ awaitingApproval: [], blockedUser: [], blockedCos: [], pendingUser: [] });

    beforeEach(() => {
      getActionableInsightTasks.mockResolvedValue(emptyActionableTasks());
      getHealthStatus.mockResolvedValue({ issues: [] });
    });

    it('answers five cold reads during one four-wide sweep shared with a service caller', async () => {
      getActiveApps.mockResolvedValue(Array.from({ length: 8 }, (_, index) => ({
        id: index === 0 ? PORTOS_APP_ID : `app-${index}`,
        repoPath: `/example/repo-${index}`,
      })));
      const held = Promise.withResolvers();
      let activeGathers = 0;
      let maxActiveGathers = 0;
      gatherBranchState.mockImplementation(async repoPath => {
        activeGathers += 1;
        maxActiveGathers = Math.max(maxActiveGathers, activeGathers);
        await held.promise;
        activeGathers -= 1;
        return repoPath === '/example/repo-1' ? [leftoverBranch] : [];
      });
      const emit = vi.spyOn(dashboardEvents, 'emit');
      const reads = Array.from({ length: 5 }, () => Promise.resolve(readInsights()));
      const watchdog = new AbortController();
      let sharedSweep;
      try {
        // Bound a deadlock so the held work and sockets can drain on failure.
        const cold = await Promise.race([Promise.all(reads), delay(10_000, null, { signal: watchdog.signal })]);
        expect(cold, 'Cold responses must finish while branch gathering is held').not.toBeNull();
        for (const response of cold) {
          expect(response.status).toBe(200);
          expect(response.body.insights).toEqual([]);
        }
        expect(activeGathers).toBe(4);
        sharedSweep = detectIdleLeftoverBranches();
      } finally {
        watchdog.abort();
        held.resolve();
        await Promise.allSettled(reads);
      }
      const findings = await sharedSweep;

      expect(getActiveApps).toHaveBeenCalledTimes(1);
      expect(gatherBranchState).toHaveBeenCalledTimes(8);
      expect(maxActiveGathers).toBe(4);
      expect(findings).toMatchObject([{ appId: 'app-1', branches: ['claim/example'] }]);
      expect(emit.mock.calls).toEqual([['cos:insights:changed']]);
      const warm = await readInsights();
      expect(warm.body.insights).toMatchObject([{ type: 'leftover-branches', count: 1 }]);
    });

    it('serves a single cold response within the 200 ms server budget', async () => {
      let elapsed;
      // Measure request handling through response completion on the server.
      const response = await readInsights((req, res) => {
        const started = performance.now();
        res.once('finish', () => { elapsed = performance.now() - started; });
        app(req, res);
      });

      expect(response.status).toBe(200);
      expect(response.body.insights).toEqual([]);
      expect(elapsed).toBeLessThan(200);
    });

    it('refreshes after invalidation without broadcasting unchanged findings', async () => {
      gatherBranchState.mockResolvedValue([leftoverBranch]);
      await detectIdleLeftoverBranches();

      const emit = vi.spyOn(dashboardEvents, 'emit');
      const warm = await readInsights();
      expect(warm.body.insights).toMatchObject([{ type: 'leftover-branches', count: 1 }]);
      expect(gatherBranchState).toHaveBeenCalledTimes(1);

      dashboardEvents.emit('leftover-branches:stale');
      emit.mockClear();
      const stale = await readInsights();
      expect(stale.body.insights).toEqual(warm.body.insights);
      await detectIdleLeftoverBranches();
      expect(gatherBranchState).toHaveBeenCalledTimes(2);
      expect(emit).not.toHaveBeenCalled();
    });

    it('keeps the next read due when a reconciliation finishes during the current sweep', async () => {
      const entered = Promise.withResolvers();
      const held = Promise.withResolvers();
      gatherBranchState.mockImplementationOnce(() => {
        entered.resolve();
        return held.promise;
      });

      const first = detectIdleLeftoverBranches();
      await entered.promise;
      dashboardEvents.emit('leftover-branches:stale');
      await readInsights();
      expect(gatherBranchState).toHaveBeenCalledTimes(1);
      held.resolve([]);
      await first;
      await readInsights();
      expect(gatherBranchState).toHaveBeenCalledTimes(2);
    });

    it('revalidates after ten minutes and hides even cached findings while an agent runs', async () => {
      const at = Date.now();
      const now = vi.spyOn(Date, 'now').mockReturnValue(at);
      gatherBranchState.mockResolvedValue([leftoverBranch]);
      await detectIdleLeftoverBranches();

      getActiveAgentIds.mockReturnValue(['agent-1']);
      expect((await readInsights()).body.insights).toEqual([]);
      await expect(detectIdleLeftoverBranches()).resolves.toEqual([]);
      expect(gatherBranchState).toHaveBeenCalledTimes(1);
      getActiveAgentIds.mockReturnValue([]);

      now.mockReturnValue(at + 599_999);
      await readInsights();
      expect(gatherBranchState).toHaveBeenCalledTimes(1);
      now.mockReturnValue(at + 600_000);
      gatherBranchState.mockResolvedValue([]);
      const emit = vi.spyOn(dashboardEvents, 'emit');
      await readInsights();
      await detectIdleLeftoverBranches();
      expect(gatherBranchState).toHaveBeenCalledTimes(2);
      expect((await readInsights()).body.insights).toEqual([]);
      expect(emit.mock.calls).toEqual([['cos:insights:changed']]);
    });

    it('keeps prior findings and logs one line for a failed sweep', async () => {
      getActiveApps.mockResolvedValue([
        { id: PORTOS_APP_ID, repoPath: '/example/repo-1' },
        { id: 'app-2', repoPath: '/example/repo-2' },
      ]);
      gatherBranchState.mockResolvedValue([leftoverBranch]);
      const findings = await detectIdleLeftoverBranches();

      const held = Promise.withResolvers();
      gatherBranchState.mockImplementation(async () => {
        await held.promise;
        throw new Error('git unavailable');
      });
      dashboardEvents.emit('leftover-branches:stale');
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const emit = vi.spyOn(dashboardEvents, 'emit');
      expect((await readInsights()).body.insights).toMatchObject([{ type: 'leftover-branches', count: 2 }]);
      const refreshed = detectIdleLeftoverBranches();
      held.resolve();
      await expect(refreshed).resolves.toEqual(findings);
      expect(log.mock.calls).toEqual([['❌ Leftover-branch refresh failed: git unavailable']]);
      expect(emit).not.toHaveBeenCalled();
      gatherBranchState.mockResolvedValue([leftoverBranch]);
      await readInsights();
      expect(getActiveApps).toHaveBeenCalledTimes(3);
      expect(emit).not.toHaveBeenCalled();
    });

    it('offers one-click recovery when space is low, in place of the plain disk issue', async () => {
      getActionableInsightTasks.mockResolvedValue(emptyActionableTasks());
      getHealthStatus.mockResolvedValue({ issues: [{ type: 'warning', category: 'disk', message: 'Low disk space: 2.0 GB free' }] });
      space.state = { level: 'critical', freeBytes: 2 * 1024 ** 3, plan: {
        recommended: [{ id: 'cache:uv', label: 'uv package cache' }], recommendedBytes: 5, review: [{ id: 'hf:big' }],
      } };
      const response = await request(app).get('/api/cos/actionable-insights');
      space.state = { level: null, freeBytes: null, plan: null };
      expect(response.body.insights).toEqual([expect.objectContaining({
        type: 'space-recovery', priority: 'critical', title: 'Low disk space: 2.0 GB free',
        recovery: { ids: ['cache:uv'], estimatedBytes: 5 },
        action: { label: 'Review storage', route: '/system-resources/storage' },
      })]);
    });

    it.each([
      ['local operator without cachedHealth', undefined, ''],
      ['local operator with cachedHealth=1', undefined, '?cachedHealth=1'],
      ['remote caller without cachedHealth', '192.0.2.10', ''],
      ['remote caller with cachedHealth=1', '192.0.2.10', '?cachedHealth=1'],
    ])('always reads persisted health without running PM2 sweeps (%s)', async (_label, address, query) => {
      getActionableInsightTasks.mockResolvedValue(emptyActionableTasks());
      getHealthStatus.mockResolvedValue({ issues: [] });
      const response = await request(address ? appFor(address) : app).get(`/api/cos/actionable-insights${query}`);
      expect(response.status).toBe(200);
      expect(getHealthStatus).toHaveBeenCalledTimes(1);
      expect(runHealthCheck).not.toHaveBeenCalled();
      expect(response.body.insights).toEqual([]);
      expect(response.body.unavailableSources).toEqual([]);
    });

    it('returns persisted health issues without HEALTH_UNAVAILABLE while CoS is stopped', async () => {
      // When CoS is stopped, runHealthCheck() short-circuits with undefined
      // while getHealthStatus() still reads persisted issues from state.
      runHealthCheck.mockResolvedValue(undefined);
      getHealthStatus.mockResolvedValue({
        lastCheck: '2026-08-28T10:00:00.000Z',
        issues: [{ type: 'error', category: 'processes', message: 'example-app failed to auto-restart' }]
      });

      const response = await request(app).get('/api/cos/actionable-insights');

      expect(response.status).toBe(200);
      expect(getHealthStatus).toHaveBeenCalledTimes(1);
      expect(runHealthCheck).not.toHaveBeenCalled();
      expect(response.body.unavailableSources).toEqual([]);
      expect(response.body.insights).toEqual([expect.objectContaining({
        type: 'health',
        priority: 'critical',
        description: 'example-app failed to auto-restart',
        count: 1
      })]);
    });

    it('still validates cachedHealth query values for backward compatibility', async () => {
      const response = await request(app).get('/api/cos/actionable-insights?cachedHealth=0');

      expect(response.status).toBe(400);
      expect(runHealthCheck).not.toHaveBeenCalled();
      expect(getHealthStatus).not.toHaveBeenCalled();
    });

    it('should return actionable insights sorted by priority', async () => {
      getActionableInsightTasks.mockResolvedValue({
        awaitingApproval: [{ id: 'a1', description: 'Approve me' }],
        blockedUser: [],
        blockedCos: [],
        pendingUser: [{ id: 't1', status: 'pending', description: 'Task' }],
      });

      const response = await request(app).get('/api/cos/actionable-insights');

      expect(response.status).toBe(200);
      expect(response.body.hasActionableItems).toBe(true);
      expect(response.body.insights.length).toBeGreaterThan(0);
      expect(response.body.insights[0].type).toBe('approval');
      expect(response.body.insights[0]).toMatchObject({
        action: { label: 'Approve' },
        tasks: [{ id: 'a1', description: 'Approve me' }],
      });
      // Finished runs are never listed as waiting for a rating.
      expect(response.body.insights.map((insight) => insight.type)).not.toContain('agent-feedback');
    });

    it('excludes mid-spawn pending user tasks and formats blocked task blockers', async () => {
      getActionableInsightTasks.mockResolvedValue({
        awaitingApproval: [],
        blockedUser: [{ id: 'bu1', description: 'Blocked user task', blocker: 'Waiting on credentials' }],
        blockedCos: [{ id: 'bc1', description: 'Blocked CoS task', blocker: null }],
        pendingUser: [
          { id: 't-spawning', status: 'pending', description: 'Already spawning' },
          { id: 't-queued', status: 'pending', description: 'Still queued' },
        ],
      });
      getAgents.mockResolvedValue([
        { id: 'agent-1', taskId: 't-spawning', status: 'running', startedAt: new Date().toISOString() },
      ]);

      const response = await request(app).get('/api/cos/actionable-insights');

      expect(response.status).toBe(200);
      expect(response.body.insights).toEqual([
        expect.objectContaining({
          type: 'blocked',
          count: 2,
          description: 'Waiting on credentials',
          tasks: [
            { id: 'bu1', description: 'Blocked user task', blocker: 'Waiting on credentials', taskType: 'user' },
            { id: 'bc1', description: 'Blocked CoS task', blocker: null, taskType: 'internal' },
          ],
        }),
        expect.objectContaining({
          type: 'tasks',
          count: 1,
          title: '1 pending task',
          description: 'Still queued',
        }),
      ]);
    });

    it('surfaces leftover idle branches as a Run Now insight card', async () => {
      getActionableInsightTasks.mockResolvedValue(emptyActionableTasks());
      peekIdleLeftoverBranches.mockReturnValueOnce([{
        appId: 'app-acme', appName: 'Acme', leftoverCount: 3, states: { NEEDS_PR: 3 },
        branches: ['claim/one'], lastUserReconcileAt: null, agentsIdle: true,
      }]);

      const response = await request(app).get('/api/cos/actionable-insights');

      expect(response.status).toBe(200);
      expect(response.body.insights).toContainEqual(expect.objectContaining({
        type: 'leftover-branches',
        priority: 'medium',
        icon: 'AlertTriangle',
        title: '3 leftover branches on Acme, agents idle. Run branch-reconcile?',
        // The deep link opens the branch-reconcile task itself, not the bare page.
        action: { label: 'Run Now', route: '/cos/schedule?task=branch-reconcile' },
        apps: [{
          appId: 'app-acme', appName: 'Acme', leftoverCount: 3,
          states: { NEEDS_PR: 3 }, branches: ['claim/one'], lastUserReconcileAt: null,
        }],
        count: 3,
      }));
    });

    // A bare cross-app total ("20 branches across 6 apps") left the operator with
    // no way to know which app to run branch-reconcile for — the card now names
    // every app and carries the per-app rows the banner runs from.
    it('names each app holding leftover branches in the multi-app card', async () => {
      getActionableInsightTasks.mockResolvedValue(emptyActionableTasks());
      peekIdleLeftoverBranches.mockReturnValueOnce([
        { appId: 'app-acme', appName: 'Acme', leftoverCount: 4, states: { NEEDS_PR: 4 }, branches: [], lastUserReconcileAt: null, agentsIdle: true },
        { appId: 'app-beta', appName: 'Beta', leftoverCount: 1, states: { WIP: 1 }, branches: [], lastUserReconcileAt: '2026-08-28T10:00:00.000Z', agentsIdle: true },
      ]);

      const response = await request(app).get('/api/cos/actionable-insights');

      const insight = response.body.insights.find(i => i.type === 'leftover-branches');
      expect(insight.title).toBe('5 leftover branches across 2 apps, agents idle. Run branch-reconcile?');
      expect(insight.description).toBe('Acme (4) · Beta (1)');
      expect(insight.apps.map(app => app.appId)).toEqual(['app-acme', 'app-beta']);
    });

    // The health insight filtered on a `severity` field runHealthCheck never
    // writes, so a PM2 process that failed to auto-restart banner'd at the same
    // muted `medium` priority as a memory warning.
    it('raises the health insight to critical for an error-type issue', async () => {
      getActionableInsightTasks.mockResolvedValue(emptyActionableTasks());
      getHealthStatus.mockResolvedValue({
        issues: [
          { type: 'warning', category: 'memory', message: 'High memory usage in: example-app (900MB)' },
          { type: 'error', category: 'processes', message: 'example-app failed to auto-restart' }
        ]
      });

      const response = await request(app).get('/api/cos/actionable-insights');

      expect(response.status).toBe(200);
      expect(response.body.insights).toContainEqual(expect.objectContaining({
        type: 'health',
        priority: 'critical',
        count: 2,
        // …and it describes the error, not the warning that happened to sort first.
        description: 'example-app failed to auto-restart',
        action: { label: 'Check Health', route: '/system-resources/overview' }
      }));
    });

    it('keeps a warning-only health check at medium priority', async () => {
      getActionableInsightTasks.mockResolvedValue(emptyActionableTasks());
      getHealthStatus.mockResolvedValue({
        issues: [{ type: 'warning', category: 'memory', message: 'High memory usage in: example-app (900MB)' }]
      });

      const response = await request(app).get('/api/cos/actionable-insights');

      expect(response.status).toBe(200);
      expect(response.body.insights).toContainEqual(expect.objectContaining({
        type: 'health',
        priority: 'medium',
        description: 'High memory usage in: example-app (900MB)'
      }));
    });

    // The priority sort used `priorityOrder[p] || 5`, and `critical` ranks 0 —
    // so `0 || 5` demoted the single most urgent insight below every other
    // priority and it sorted LAST. Only reachable now that a health issue can
    // actually be `critical`.
    it('sorts a critical insight first', async () => {
      getActionableInsightTasks.mockResolvedValue({
        awaitingApproval: [{ id: 'a1', description: 'Approve me' }],
        blockedUser: [{ id: 'b1', description: 'Blocked task', blocker: null }],
        blockedCos: [],
        pendingUser: [],
      });
      peekIdleLeftoverBranches.mockReturnValueOnce([{ appId: 'app-acme', appName: 'Acme', leftoverCount: 1 }]);
      getHealthStatus.mockResolvedValue({
        issues: [{ type: 'error', category: 'processes', message: 'example-app failed to auto-restart' }]
      });

      const response = await request(app).get('/api/cos/actionable-insights');

      expect(response.status).toBe(200);
      expect(response.body.totalCount).toBe(4);
      expect(response.body.insights[0]).toMatchObject({ type: 'health', priority: 'critical' });
      expect(response.body.insights.map(i => i.priority)).toEqual(['critical', 'high', 'high', 'medium']);
    });

    it('keeps health observation failure visible when parallel calls fail', async () => {
      getActionableInsightTasks.mockRejectedValue(new Error('fail'));
      getHealthStatus.mockRejectedValue(new Error('fail'));

      const response = await request(app).get('/api/cos/actionable-insights');

      expect(response.status).toBe(200);
      expect(response.body.insights).toEqual([expect.objectContaining({ type: 'health-unavailable', priority: 'high' })]);
      expect(response.body.hasActionableItems).toBe(true);
      expect(response.body.totalCount).toBe(1);
      expect(response.body.unavailableSources).toEqual([{ source: 'health', code: 'HEALTH_UNAVAILABLE' }]);
    });

    it.each(['', '?cachedHealth=1'])('retains other insights while health is unavailable on %s', async query => {
      getActionableInsightTasks.mockResolvedValue({
        ...emptyActionableTasks(),
        awaitingApproval: [{ id: 'a1', description: 'Example approval' }],
      });
      runHealthCheck.mockRejectedValue(new Error('private failure details'));
      getHealthStatus.mockRejectedValue(new Error('private failure details'));

      const response = await request(app).get(`/api/cos/actionable-insights${query}`);

      expect(response.status).toBe(200);
      expect(response.body.insights.map(i => i.type)).toEqual(['approval', 'health-unavailable']);
      expect(response.body.unavailableSources).toEqual([{ source: 'health', code: 'HEALTH_UNAVAILABLE' }]);
      expect(JSON.stringify(response.body)).not.toContain('private failure details');
      expect(runHealthCheck).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/cos/recent-tasks', () => {
    it('should return recent tasks with default limit', async () => {
      getRecentTasks.mockResolvedValue([{ id: 't1' }]);

      const response = await request(app).get('/api/cos/recent-tasks');

      expect(response.status).toBe(200);
      expect(getRecentTasks).toHaveBeenCalledWith(10);
    });

    it('should respect custom limit', async () => {
      getRecentTasks.mockResolvedValue([]);

      const response = await request(app).get('/api/cos/recent-tasks?limit=5');

      expect(response.status).toBe(200);
      expect(getRecentTasks).toHaveBeenCalledWith(5);
    });
  });

  describe('GET /api/cos/quick-summary', () => {
    it('should return combined dashboard summary', async () => {
      getTodayActivity.mockResolvedValue({
        stats: { completed: 3, succeeded: 2, failed: 1, running: 0, successRate: 67 },
        time: { combined: '2h 30m' },
        isRunning: true,
        isPaused: false,
        lastEvaluation: Date.now(),
        accomplishments: ['Fixed bug']
      });
      getQuickSummaryTaskCounts.mockResolvedValue({
        awaitingApprovalCount: 2,
        pendingUserTaskIds: ['user/1'],
      });
      const response = await request(app).get('/api/cos/quick-summary');

      expect(response.status).toBe(200);
      expect(response.body.today.completed).toBe(3);
      expect(response.body.queue).toEqual({ pendingApprovals: 2, pendingUserTasks: 1, total: 3 });
      expect(response.body).not.toHaveProperty('streak');
      expect(response.body).not.toHaveProperty('nextJob');
      expect(response.body).not.toHaveProperty('weekComparison');
      expect(response.body).not.toHaveProperty('optimalTime');
      expect(response.body.today).not.toHaveProperty('accomplishments');
      expect(response.body.queue).not.toHaveProperty('estimate');
      expect(response.body).not.toHaveProperty('velocity');
    });

    it('does not count a task its agent is already running as queued', async () => {
      // The dashboard widget renders this payload's queue total beside its own
      // "N agents running" line, so the one task being worked read as BOTH.
      getTodayActivity.mockResolvedValue({
        stats: { completed: 0, succeeded: 0, failed: 0, running: 1, successRate: 0 },
        time: { combined: '0s' },
        isRunning: true,
        isPaused: false,
        lastEvaluation: Date.now()
      });
      getQuickSummaryTaskCounts.mockResolvedValue({
        awaitingApprovalCount: 0,
        pendingUserTaskIds: ['user/42'],
      });
      getAgents.mockResolvedValue([{ id: 'agent-1', taskId: 'user/42', status: 'running', startedAt: new Date().toISOString() }]);

      const response = await request(app).get('/api/cos/quick-summary');

      expect(response.status).toBe(200);
      expect(response.body.queue).toMatchObject({ pendingUserTasks: 0, total: 0 });
      expect(response.body.today.running).toBe(1);
    });
  });

  describe('GET /api/cos/goal-progress/summary', () => {
    it('should return goal progress summary', async () => {
      goalProgress.getGoalProgressSummary.mockResolvedValue({ topGoals: [] });

      const response = await request(app).get('/api/cos/goal-progress/summary');

      expect(response.status).toBe(200);
    });
  });

  // ============================================================
  // Decision Log Routes
  // ============================================================

  describe('GET /api/cos/decisions/summary', () => {
    it('should return decision summary', async () => {
      decisionLog.getDecisionSummary.mockResolvedValue({ total: 50, byType: {} });

      const response = await request(app).get('/api/cos/decisions/summary');

      expect(response.status).toBe(200);
      expect(response.body.total).toBe(50);
    });
  });

});
