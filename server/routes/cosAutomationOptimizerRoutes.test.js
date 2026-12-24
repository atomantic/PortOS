import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup, tempRoot } = mockPathsDataRoot({ prefix: 'automation-optimizer-route-' });
vi.mock('../lib/fileUtils.js', async original => makeProxy(await original()));
const optimizerStoreFixture = join(tempRoot, 'cos', 'automation-optimizer.json');

// In-memory managed apps: one PortOS app and two others, with per-app overrides.
const fixture = vi.hoisted(() => ({ apps: [], overrides: {}, graphOptions: null }));

vi.mock('../services/apps.js', () => ({
  getActiveApps: async () => fixture.apps,
  getAppTaskTypeOverrides: async (id) => structuredClone(fixture.overrides[id] || {}),
  updateAppTaskTypeOverrides: async (id, patches) => {
    if (!fixture.apps.some(app => app.id === id)) return null;
    const current = fixture.overrides[id] || (fixture.overrides[id] = {});
    for (const [taskType, patch] of Object.entries(patches)) {
      const next = { ...current[taskType] };
      if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
      if (patch.interval !== undefined) next.interval = patch.interval;
      current[taskType] = next;
    }
    return { id };
  },
}));

vi.mock('../services/taskScheduleStore.js', () => ({
  loadSchedule: async () => ({
    tasks: {
      'pr-reviewer': { type: 'on-demand', enabled: true },
      'reference-watch': { type: 'cron', cronExpression: '0 3 * * *', enabled: true },
      'feature-ideas': { type: 'on-demand', enabled: true },
      'issue-reconcile': { type: 'on-demand', perpetual: true, enabled: true },
      'branch-reconcile': { type: 'on-demand', perpetual: true, autoStart: false, enabled: true, ...fixture.branchReconcile },
    },
    executions: { 'task:pr-reviewer': { lastRun: null, count: 4, perApp: { 'app-busy': { lastRun: '2026-12-01T10:00:00.000Z', count: 4 } } } },
  }),
}));

vi.mock('../services/workflow.js', () => ({
  getWorkflowGraph: async (options) => {
    fixture.graphOptions = options;
    return {
      nodes: [
        { id: 'task:pr-reviewer', kind: 'task', label: 'pr-reviewer', enabled: true, spawnsAgents: true },
        { id: 'job:projection', kind: 'job', label: 'World projection', enabled: true, spawnsAgents: false },
        { id: 'automation:backup-daily', kind: 'automation', label: 'Backup', enabled: true, spawnsAgents: false },
      ],
      timeline: {
        occurrences: [
          { id: 'a', nodeId: 'task:pr-reviewer', at: '2026-12-05T09:00:00.000Z', apps: ['app-busy'], collision: true },
          { id: 'b', nodeId: 'automation:backup-daily', at: '2026-12-05T09:05:00.000Z', collision: false },
          { id: 'c', nodeId: 'job:projection', at: '2026-12-05T09:15:00.000Z', collision: false },
        ],
      },
    };
  },
}));

vi.mock('../services/userTimezone.js', () => ({ getUserTimezone: async () => 'UTC' }));

const { default: optimizerRoutes } = await import('./cosAutomationOptimizerRoutes.js');

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/cos', optimizerRoutes);
  return app;
}

const plan = (changes, extra = {}) => ({ summary: 'Tune PR lanes by activity', changes, ...extra });

describe('automation optimizer routes', () => {
  let app;
  beforeEach(async () => {
    fixture.apps = [
      { id: 'portos-default', name: 'PortOS', repoPath: '/repo/portos' },
      { id: 'app-busy', name: 'Busy App', repoPath: '/repo/busy' },
      { id: 'app-quiet', name: 'Quiet App', repoPath: '/repo/quiet' },
    ];
    fixture.branchReconcile = {};
    fixture.overrides = {
      'portos-default': {},
      'app-busy': { 'pr-reviewer': { enabled: true, interval: '0 9 * * *' } },
      'app-quiet': { 'pr-reviewer': { enabled: true, interval: '0 * * * *' } },
    };
    app = makeApp();
    // Reset settings between tests (the store file persists in the temp root).
    await request(app).put('/api/cos/automation-optimizer/settings').send({ portosMaintainer: false, excludedAppIds: [], runWindow: null, weekdaysOnly: false, avoidOverlap: true, minGapMinutes: 15, applyMode: 'auto' });
  });
  afterAll(cleanup);

  it.each(['fresh install', 'legacy automatic setting'])('requires manual opt-in on a %s', async (setup) => {
    if (setup === 'fresh install') await rm(optimizerStoreFixture);
    else await writeFile(optimizerStoreFixture, JSON.stringify({ settings: { portosMaintainer: null }, runs: [] }));

    fixture.overrides['portos-default'] = { 'reference-watch': { enabled: true, interval: '0 3 * * *' } };
    let state = (await request(app).get('/api/cos/automation-optimizer')).body;
    expect(state.defaults.portosMaintainer).toBe(false);
    expect(state.settings.portosMaintainer).toBe(false);
    expect(state.maintainer.effective).toBe(false);
    expect(state.apps.find(entry => entry.id === 'portos-default')).toMatchObject({ included: false, reason: 'not-maintainer' });
    expect(state.apps.find(entry => entry.id === 'app-busy').included).toBe(true);

    const { run } = (await request(app).post('/api/cos/automation-optimizer/plan').send(plan([
      { appId: 'portos-default', taskType: 'reference-watch', enabled: false, reason: 'Try to disable the watcher' },
    ]))).body;
    expect(run.changes[0]).toMatchObject({ status: 'rejected', rejection: expect.stringMatching(/PortOS maintainer/) });
    expect(fixture.overrides['portos-default']['reference-watch']).toEqual({ enabled: true, interval: '0 3 * * *' });

    // Explicit true survives a read and unrelated settings changes, even without automations.
    fixture.overrides['portos-default'] = {};
    await request(app).put('/api/cos/automation-optimizer/settings').send({ portosMaintainer: true });
    state = (await request(app).put('/api/cos/automation-optimizer/settings').send({ weekdaysOnly: true })).body;
    expect(state.settings.portosMaintainer).toBe(true);
    expect(state.maintainer.effective).toBe(true);
    expect(state.apps.find(entry => entry.id === 'portos-default').included).toBe(true);

    state = (await request(app).put('/api/cos/automation-optimizer/settings').send({ portosMaintainer: false })).body;
    expect(state.maintainer.effective).toBe(false);
    expect(state.apps.find(entry => entry.id === 'portos-default').included).toBe(false);
  });

  it('rejects unknown settings keys and malformed windows', async () => {
    expect((await request(app).put('/api/cos/automation-optimizer/settings').send({ surprise: true })).status).toBe(400);
    expect((await request(app).put('/api/cos/automation-optimizer/settings').send({ runWindow: { startHour: 30, endHour: 2 } })).status).toBe(400);
  });

  it('serves an inventory of in-scope apps, their automations and the upcoming timeline', async () => {
    await request(app).put('/api/cos/automation-optimizer/settings').send({ excludedAppIds: ['app-quiet'] });
    const inventory = (await request(app).get('/api/cos/automation-optimizer/inventory')).body;
    const busy = inventory.apps.find(entry => entry.id === 'app-busy');
    expect(busy.automations).toEqual([expect.objectContaining({ taskType: 'pr-reviewer', appEnabled: true, effectiveInterval: '0 9 * * *', runCount: 4 })]);
    expect(inventory.apps.find(entry => entry.id === 'app-quiet')).toEqual({ id: 'app-quiet', name: 'Quiet App', included: false, reason: 'excluded' });
    expect(inventory.timeline.find(track => track.id === 'automation:backup-daily').spawnsAgents).toBe(false);
    expect(inventory.timeline.find(track => track.id === 'job:projection').spawnsAgents).toBe(false);
    expect(inventory.timeline.find(track => track.id === 'task:pr-reviewer').spawnsAgents).toBe(true);
    expect(inventory.collisionCount).toBe(1);
  });

  it('uses the saved spacing preferences for inventory and accepted no-change plans', async () => {
    await request(app).put('/api/cos/automation-optimizer/settings').send({ minGapMinutes: 5 });
    await request(app).get('/api/cos/automation-optimizer/inventory');
    expect(fixture.graphOptions).toEqual({ horizonHours: 168, collisionGapMinutes: 5 });

    await request(app).put('/api/cos/automation-optimizer/settings').send({ avoidOverlap: false });
    const response = await request(app).post('/api/cos/automation-optimizer/plan').send(plan([]));
    expect(response.body.run.status).toBe('no-change');
    expect(fixture.graphOptions).toEqual({ horizonHours: 168, collisionGapMinutes: 0 });
  });

  it('applies valid changes, refuses out-of-scope or out-of-window ones, and logs before/after', async () => {
    await request(app).put('/api/cos/automation-optimizer/settings').send({ runWindow: { startHour: 8, endHour: 22 } });
    const response = await request(app).post('/api/cos/automation-optimizer/plan').send(plan([
      { appId: 'app-quiet', taskType: 'pr-reviewer', interval: '0 10 * * 1', reason: 'No PRs in 30 days' },
      { appId: 'app-busy', taskType: 'pr-reviewer', interval: '30 2 * * *', reason: 'Night review' },
      { appId: 'portos-default', taskType: 'reference-watch', enabled: true, reason: 'Maintainer lane' },
      { appId: 'app-busy', taskType: 'not-a-task', enabled: false, reason: 'Typo' },
    ]));
    expect(response.status).toBe(200);
    const statuses = response.body.run.changes.map(change => [change.appId, change.status]);
    expect(statuses).toEqual([['app-quiet', 'applied'], ['app-busy', 'rejected'], ['portos-default', 'rejected'], ['app-busy', 'rejected']]);
    expect(response.body.run.changes[1].rejection).toMatch(/outside the allowed 8:00-22:00 window/);
    expect(response.body.run.changes[2].rejection).toMatch(/PortOS maintainer/);
    expect(response.body.run.changes[0]).toMatchObject({ before: { enabled: true, interval: '0 * * * *' }, after: { enabled: true, interval: '0 10 * * 1' } });
    expect(fixture.overrides['app-quiet']['pr-reviewer'].interval).toBe('0 10 * * 1');
    expect(fixture.overrides['app-busy']['pr-reviewer'].interval).toBe('0 9 * * *');
  });

  it('refuses to start a self-starting automation on inherit inside a run window, and marks it in the inventory', async () => {
    await request(app).put('/api/cos/automation-optimizer/settings').send({ runWindow: { startHour: 8, endHour: 18 } });
    const inventory = (await request(app).get('/api/cos/automation-optimizer/inventory')).body;
    const flags = Object.fromEntries(inventory.taskTypes.map(task => [task.taskType, task.selfStarting]));
    expect(flags).toMatchObject({ 'issue-reconcile': true, 'branch-reconcile': false, 'pr-reviewer': false });

    const { run } = (await request(app).post('/api/cos/automation-optimizer/plan').send(plan([
      { appId: 'app-quiet', taskType: 'issue-reconcile', enabled: true, reason: 'Zombie issues' },
      { appId: 'app-busy', taskType: 'issue-reconcile', enabled: true, interval: '0 9 * * *', reason: 'Zombie issues' },
      { appId: 'app-quiet', taskType: 'branch-reconcile', enabled: true, reason: 'Manual only' },
    ]))).body;
    expect(run.changes.map(change => change.status)).toEqual(['rejected', 'applied', 'applied']);
    expect(run.changes[0].rejection).toBe('this automation starts itself at any hour; set a cron interval inside the window');
    expect(fixture.overrides['app-quiet']['issue-reconcile']).toBeUndefined();

    // It starts when agents are done, at whatever hour that is.
    fixture.branchReconcile = { quietStartMinutes: 15 };
    const again = (await request(app).get('/api/cos/automation-optimizer/inventory')).body;
    expect(again.taskTypes.find(task => task.taskType === 'branch-reconcile').selfStarting).toBe(true);
  });

  it('holds plans for review, then applies on the owner’s tap', async () => {
    await request(app).put('/api/cos/automation-optimizer/settings').send({ applyMode: 'review' });
    const { run } = (await request(app).post('/api/cos/automation-optimizer/plan').send(plan([
      { appId: 'app-quiet', taskType: 'pr-reviewer', enabled: false, reason: 'Never gets PRs' },
    ]))).body;
    expect(run.status).toBe('proposed');
    expect(fixture.overrides['app-quiet']['pr-reviewer'].enabled).toBe(true);

    const applied = (await request(app).post(`/api/cos/automation-optimizer/runs/${run.id}/apply`)).body;
    expect(applied.status).toBe('applied');
    expect(fixture.overrides['app-quiet']['pr-reviewer'].enabled).toBe(false);
    expect((await request(app).post(`/api/cos/automation-optimizer/runs/${run.id}/apply`)).status).toBe(409);
  });

  it('reverts a run but keeps changes the owner edited since', async () => {
    const { run } = (await request(app).post('/api/cos/automation-optimizer/plan').send(plan([
      { appId: 'app-quiet', taskType: 'pr-reviewer', interval: '0 10 * * 1', reason: 'Quiet' },
      { appId: 'app-busy', taskType: 'pr-reviewer', interval: '15 * * * *', reason: 'Busy' },
    ]))).body;
    fixture.overrides['app-busy']['pr-reviewer'].interval = '45 * * * *';

    const reverted = (await request(app).post(`/api/cos/automation-optimizer/runs/${run.id}/revert`)).body;
    expect(reverted.changes.map(change => change.status)).toEqual(['reverted', 'superseded']);
    expect(fixture.overrides['app-quiet']['pr-reviewer'].interval).toBe('0 * * * *');
    expect(fixture.overrides['app-busy']['pr-reviewer'].interval).toBe('45 * * * *');
  });

  it('dry-runs a plan without writing or logging it', async () => {
    const response = await request(app).post('/api/cos/automation-optimizer/plan').send(plan([
      { appId: 'app-quiet', taskType: 'pr-reviewer', enabled: false, reason: 'Quiet' },
    ], { dryRun: true }));
    expect(response.body).toMatchObject({ dryRun: true, changes: [expect.objectContaining({ status: 'proposed' })] });
    expect(fixture.overrides['app-quiet']['pr-reviewer'].enabled).toBe(true);
  });

  it('validates run ids', async () => {
    expect((await request(app).post('/api/cos/automation-optimizer/runs/../revert')).status).toBe(404);
    expect((await request(app).post('/api/cos/automation-optimizer/runs/aor-missing1/revert')).status).toBe(404);
    expect((await request(app).post('/api/cos/automation-optimizer/runs/bad id/revert')).status).toBe(400);
  });
});
