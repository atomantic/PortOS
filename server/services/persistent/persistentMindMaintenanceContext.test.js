import { beforeEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ root: null, scan: vi.fn(), actions: vi.fn(), reviewAlerts: vi.fn(), queue: vi.fn(), save: vi.fn(), visibility: vi.fn(), reports: vi.fn(), scheduled: vi.fn(), history: vi.fn(), schedule: vi.fn(), responsibility: vi.fn() }));
vi.mock('../cos/cosState.js', () => ({ loadState: async () => mock.root, saveState: (...args) => mock.save(...args), withStateLock: fn => fn() }));
vi.mock('../developmentWatchdog.js', () => ({ runDevelopmentWatchdog: (...args) => mock.scan(...args), readDevelopmentWatchdogSnapshot: (...args) => mock.scan(...args) }));
vi.mock('../userActions.js', () => ({ listUserActions: (...args) => mock.actions(...args) }));
vi.mock('../review.js', () => ({ getPendingCounts: () => mock.reviewAlerts() }));
vi.mock('../reviewQueue.js', () => ({ buildQueue: (...args) => mock.queue(...args) }));
vi.mock('./persistentMindVisibility.js', () => ({ readPersistentMindVisibility: (...args) => mock.visibility(...args) }));
vi.mock('./persistentMindProfile.js', () => ({ resolvePersistentMindProfile: async () => ({ ok: true, provider: { id: 'example' } }) }));
vi.mock('./persistentMindProcessAudit.js', () => ({ readProcessAuditSummary: (...args) => mock.reports(...args) }));
vi.mock('../cos/cosTaskViews.js', () => ({ countBlockedTasks: async () => 2 }));
vi.mock('./persistentMindResponsibilities.js', async importOriginal => ({ ...(await importOriginal()), readMindResponsibilities: (...args) => mock.responsibility(...args) }));
vi.mock('../taskScheduleStore.js', () => ({ loadSchedule: () => mock.schedule() }));
vi.mock('../eventScheduler.js', () => ({ getScheduledEvents: () => mock.scheduled(), getHistory: () => mock.history() }));
const { summarizePersistentMindMaintenanceWake: summarize, readPersistentMindMaintenanceContext: read, buildPersistentMindMaintenancePrompt: prompt } = await import('./persistentMindMaintenanceContext.js');
const now = Date.parse('2026-01-02T00:00:00Z');
const visibility = { capturedAt: new Date(now).toISOString(), health: { system: 'available', forge: 'ready', database: 'unknown' } };
beforeEach(() => {
  vi.clearAllMocks();
  mock.scheduled.mockReturnValue([]);
  mock.history.mockReturnValue([]);
  mock.schedule.mockResolvedValue({ tasks: {}, executions: {} });
  mock.visibility.mockResolvedValue(visibility);
  mock.reports.mockResolvedValue({ sources: [{ appId: 'example', state: 'available', pending: 1, partial: true, metrics: { recovery: 2, lineageKnown: 1, cost: null } }], partial: true, providerCalls: 0 });
  mock.root = { config: { persistentMindMaintainer: { enabled: true, appIds: ['example'] }, persistentMindCapabilities: { readPortos: true, allowedAppIds: ['example'] } } };
  mock.scan.mockResolvedValue({ id: 'receipt', checkedAt: new Date(now).toISOString(), complete: true, blockers: [], apps: [{ appId: 'example', complete: true, blockers: [],
    pullRequests: [{ number: 12, disposition: 'actively-owned', url: 'private-url', headBranch: 'private-branch' }],
    issues: [{ number: 34, disposition: 'blocked' }] }], recoveryByApp: {} });
  mock.actions.mockResolvedValue([{ actor: 'user', type: 'cos.schedule.trigger', summary: 'private-summary' }, { actor: 'system', type: 'cos.task.create' }]);
  mock.reviewAlerts.mockResolvedValue({ alert: 0 });
  mock.queue.mockResolvedValue({ generatedAt: new Date(now).toISOString(), partial: false, nextCursor: null,
    items: [{ title: 'private-obligation', id: 'private-id' }],
    sources: { cos: { availability: 'available', total: 0, lowerBound: 0, truncation: false } } });
});

it('does no collection without both opt-in and current scoped read grant', async () => {
  mock.root.config.persistentMindCapabilities.readPortos = false;
  expect(await read({ now })).toEqual({ enabled: true, granted: false });
  expect(mock.scan).not.toHaveBeenCalled(); expect(mock.actions).not.toHaveBeenCalled();
  mock.root.config.persistentMindCapabilities.readPortos = true;
  mock.root.config.persistentMindCapabilities.allowedAppIds = [];
  expect((await read({ now })).granted).toBe(false);
  expect(mock.scan).not.toHaveBeenCalled();
});

it('uses the shared cadence-aware watchdog, excludes automation/prose, and honors canonical settled totals', async () => {
  const result = await read({ visibility, now });
  expect(mock.scan).toHaveBeenCalledExactlyOnceWith();
  expect(mock.actions).toHaveBeenCalledWith(expect.objectContaining({ actor: 'user', limit: 201 }));
  expect(mock.queue).toHaveBeenCalledWith(expect.objectContaining({ query: { view: 'today' }, limit: 25 }));
  expect(result.sources.operator.maintenanceInterventions).toBe(1);
  expect(result.sources.actions.sources.cos.total).toBe(0);
  expect(result.sources.watchdog).toMatchObject({ observedAt: new Date(now).toISOString(), ageMinutes: 0, apps: [{ appId: 'example', pullRequests: { 'actively-owned': 1 }, issues: { blocked: 1 } }] });
  expect(result.metrics.current).toMatchObject({ savedCognitiveTime: null });
  expect(JSON.stringify(result)).not.toMatch(/private-summary|private-obligation|private-url|private-branch|private-id/);
  expect(prompt(result)).toContain('Treat verified Eidoverse health or stewardship as a possible priority');
});

it('retires historical Nexus alert counts only after a verified clear', async () => {
  mock.reviewAlerts.mockResolvedValueOnce({ alert: 7 });
  const first = await read({ visibility, now });
  expect(first.sources.reviewAlerts).toMatchObject({ total: 7, disposition: 'open' });
  const second = await read({ visibility, now });
  expect(second.sources.reviewAlerts).toMatchObject({ total: 0, disposition: 'clear' });
  expect(second.changed).toBe(true);
  expect(prompt(second)).toContain('retire any previously reported Nexus review_alerts');
  expect(summarize(second)).toContain('0 pending Nexus review alerts');
  mock.reviewAlerts.mockRejectedValueOnce(new Error('unavailable'));
  const unknown = await read({ visibility, now });
  expect(unknown.sources.reviewAlerts).toEqual({ state: 'unavailable', partial: true });
  expect(summarize(unknown)).toContain('pending Nexus review alerts unverified');
});

it('does not mistake a fresh receipt timestamp for changed evidence and retains a bounded baseline', async () => {
  const first = await read({ visibility, now });
  mock.scan.mockResolvedValue({ ...(await mock.scan()), id: 'new-receipt', checkedAt: new Date(now + 60000).toISOString() });
  const second = await read({ visibility, now: now + 60000 });
  expect(first.changed).toBe(true); expect(second.changed).toBe(false);
  expect(second.metrics.baseline.observedAt).toBe(new Date(now).toISOString());
  expect(mock.root.persistentMindMaintenanceContext.samples).toHaveLength(2);
  const refreshed = await read({ now: now + 60000 });
  expect(refreshed.changed).toBe(false);
  expect(mock.visibility).toHaveBeenCalledTimes(1);
});

it('retires the legacy recovery baseline and compares scoped inventory across receipt refreshes', async () => {
  const { recoveryByApp: _, ...legacy } = await mock.scan();
  mock.scan.mockResolvedValue({ ...legacy, recovery: [{ taskId: 'private-task' }] });
  mock.root.persistentMindMaintenanceContext = {
    scopeKey: '["example"]', baseline: { observedAt: 'old', recoveryFollowUps: 2, manualInterventions: 3 },
  };
  const old = await read({ visibility, now });
  expect(old.metrics.baseline).toMatchObject({ recoveryFollowUps: null, manualInterventions: 3 });
  expect(old.metrics.current.recoveryFollowUps).toBeNull();
  const example = { total: 1, completed: 1, byKind: { recovery: 1 }, byJobType: { 'claim-issue': 1 } };
  mock.scan.mockResolvedValue({ ...legacy, id: 'fresh', recoveryByApp: {
    example, 'private-app': { ...example, total: 6 },
  } });
  const fresh = await read({ visibility, now });
  expect(fresh.sources.watchdog.recovery).toEqual(example);
  expect(fresh.metrics.baseline).toMatchObject({ observedAt: 'old', recoveryFollowUps: 1,
    recoveryObservedAt: new Date(now).toISOString(), manualInterventions: 3 });
  expect(prompt(fresh)).not.toMatch(/private-task|private-app/);
  mock.scan.mockResolvedValue({ ...(await mock.scan()), id: 'refreshed', checkedAt: new Date(now + 60000).toISOString() });
  expect((await read({ visibility, now: now + 60000 })).changed).toBe(false);
});

it('marks failed and truncated sources explicitly rather than reporting zero work', async () => {
  mock.scan.mockRejectedValue(new Error('private-error'));
  mock.actions.mockResolvedValue(Array.from({ length: 201 }, () => ({ actor: 'user', type: 'cos.task.create' })));
  mock.queue.mockRejectedValue(new Error('private-queue-error'));
  const result = await read({ now });
  expect(result.partial).toBe(true);
  expect(result.sources.watchdog.state).toBe('unavailable');
  expect(result.sources.operator).toMatchObject({ partial: true, nextOffset: 200, maintenanceInterventions: 200 });
  expect(prompt(result)).not.toContain('private-error');
});

it('rechecks scope after collection and discards evidence revoked in flight', async () => {
  mock.actions.mockImplementation(async () => { mock.root.config.persistentMindCapabilities.readPortos = false; return []; });
  expect(await read({ visibility, now })).toEqual({ enabled: true, granted: false });
  expect(mock.save).not.toHaveBeenCalled();
});

it('includes bounded recovery metrics only with the separate current report grant', async () => {
  await read({ visibility, now });
  expect(mock.reports).not.toHaveBeenCalled();
  mock.root.config.persistentMindCapabilities.auditReports = true;
  const result = await read({ visibility, now });
  expect(mock.reports).toHaveBeenCalledWith({ appIds: ['example'] });
  expect(result.sources.reports.sources[0].metrics).toEqual({ recovery: 2, lineageKnown: 1, cost: null });
  expect(result.partial).toBe(true);
});

it('bounds oversized evidence without emitting a partial JSON document', () => {
  const value = { enabled: true, granted: true, sources: { watchdog: { state: 'available', apps: Array(500).fill('x'.repeat(500)) } }, metrics: {} };
  const rendered = prompt(value);
  expect(rendered.length).toBeLessThan(12000);
  expect(JSON.parse(rendered.slice(rendered.indexOf('\n{') + 1)).truncated).toBe(true);
});

it('reports observed checks, not a synthetic all-clear, even when the model did no work', async () => {
  mock.scheduled.mockReturnValue([{ id: 'job:one', active: true }, { id: 'other', active: true }]);
  mock.history.mockReturnValue([
    { eventId: 'job:one', runAt: now - 10, success: true, skipped: true },
    { eventId: 'job:one', runAt: now - 20, success: false, error: 'private-scheduler-error' },
    { eventId: 'job:one', runAt: now - 30, success: true },
    { eventId: 'job:old', runAt: now - 90000000, success: false },
  ]);
  const input = { ...visibility, scheduler: { capacity: { active: 2, limit: 3 } } };
  const result = await read({ visibility: input, now });
  expect(result.sources.automations).toMatchObject({ armed: 1, recentJobs: 1, failedLatest: 1 });
  expect(summarize(result)).toContain('1 armed CoS job, 1 failed timer run across 1 recently observed job; 0 recorded schedule failure scopes; 2 active agents; 2 blocked tasks');
  expect(summarize(result)).toContain('software update items unverified');
  expect(summarize(result)).toContain('No Mind tools run.');
  expect(summarize(result)).not.toContain('private-scheduler-error');
  expect(summarize({ ...result, changed: false }, [{ state: 'failed' }])).toContain('No new evidence');
  expect(summarize(result, [{ state: 'failed' }])).toContain('Mind tools: 0/1 completed.');
  expect(summarize({ enabled: true, granted: false })).toContain('checks not run');
});

it('shows a first failed reconciliation and a parked schedule only in the granted scope', async () => {
  mock.schedule.mockResolvedValue({
    tasks: { 'branch-reconcile': {}, 'pr-reviewer': {} },
    executions: {
      'task:branch-reconcile': { perApp: {
        example: { branchReconcileOutcome: { status: 'incomplete', reason: 'agent-failed', remaining: [{ path: '/private-checkout' }] } },
        other: { consecutiveFailures: 8, failureParkedAt: 'recorded' },
      } },
      'task:pr-reviewer': { perApp: { example: { consecutiveFailures: 6, failureParkedAt: 'recorded', lastError: 'private-error' } } },
    },
  });
  const result = await read({ visibility, now });
  expect(result.sources.automations.scheduledFailures).toEqual({
    state: 'available', total: 2, partial: false, rows: [
      { taskType: 'pr-reviewer', appId: 'example', consecutiveFailures: 6, parked: true, reconcileFailed: false },
      { taskType: 'branch-reconcile', appId: 'example', consecutiveFailures: 0, parked: false, reconcileFailed: true },
    ],
  });
  expect(prompt(result)).not.toMatch(/private-checkout|private-error/);
});

it('gives the direct maintenance read the same selected evidence as the wake', async () => {
  mock.root.config.persistentMindPlaybook = { responsibilities: ['scheduled-failures'] };
  const evidence = { status: 'available', partial: false, rows: [{ disposition: 'investigate', recovery: 'in_progress' }] };
  mock.responsibility.mockResolvedValue(evidence);
  const wake = await read({ visibility, now, scheduledFailureEvidence: evidence });
  expect(mock.responsibility).not.toHaveBeenCalled();
  const direct = await read({ visibility, now });
  expect(mock.responsibility).toHaveBeenCalledOnce();
  expect(direct.sources.automations.scheduledFailures).toMatchObject({ state: 'available', total: 1, partial: false });
  expect(direct.fingerprint).toBe(wake.fingerprint);
  expect(direct.changed).toBe(false);
  mock.responsibility.mockResolvedValue({ ...evidence, rows: [{ ...evidence.rows[0], taskType: 'pr-reviewer' }] });
  expect((await read({ visibility, now })).changed).toBe(true);
});

const scanApps = (count, openTail = 0) => Array.from({ length: count }, (_, index) => {
  const appId = `app-${String(index + 1).padStart(2, '0')}`;
  const open = index >= count - openTail;
  return { appId, complete: true, blockers: [], pullRequests: open ? [{ number: 100 + index, disposition: 'actively-owned' }] : [], issues: [] };
});
const withApps = (apps, appIds) => {
  mock.root.config.persistentMindMaintainer.appIds = appIds;
  mock.root.config.persistentMindCapabilities.allowedAppIds = appIds;
  mock.scan.mockResolvedValue({ id: 'receipt', checkedAt: new Date(now).toISOString(), complete: apps.every(app => app.complete), blockers: [], apps, recoveryByApp: {} });
};

it('names an app with open work in full and every quiet app once in quietApps', async () => {
  const appIds = scanApps(18).map(app => app.appId);
  withApps(scanApps(18, 2), appIds);
  const result = await read({ visibility, now });
  const { apps, quietApps, leftOutCount, truncated } = result.sources.watchdog;
  expect(apps.map(app => app.appId)).toEqual(['app-17', 'app-18']);
  expect(apps[0]).toMatchObject({ appId: 'app-17', pullRequests: { 'actively-owned': 1 } });
  expect(quietApps).toHaveLength(16);
  expect(leftOutCount).toBe(0);
  expect(truncated).toBe(false);
  const named = [...apps.map(app => app.appId), ...quietApps].sort();
  expect(named).toEqual([...appIds].sort());
  expect(result.sources.watchdog.partial).toBe(false);
});

it('names every selected app once, counts incomplete and blocked apps as not quiet, and flags a missing entry', async () => {
  const apps = scanApps(18, 1).map((app, index) => index === 3 ? { ...app, complete: false, blockers: ['gh-rate-limited'] }
    : index === 5 ? { ...app, blockers: ['unsupported-forge'] } : app);
  const appIds = [...scanApps(18).map(app => app.appId), 'app-19'];
  withApps(apps.slice(0, 17), appIds);
  const result = await read({ visibility, now });
  const watchdog = result.sources.watchdog;
  const named = [...watchdog.apps.map(app => app.appId), ...watchdog.quietApps, ...watchdog.leftOutApps];
  expect(named.sort()).toEqual([...appIds].sort());
  expect(new Set(named).size).toBe(named.length);
  expect(watchdog.quietApps).not.toContain('app-04');
  expect(watchdog.quietApps).not.toContain('app-06');
  expect(watchdog.apps.find(app => app.appId === 'app-19')).toMatchObject({ blockers: ['no-receipt-entry'] });
  expect(watchdog.partial).toBe(true);
});

it('counts apps with open work beyond the ten full entries as left out and names them', async () => {
  const appIds = scanApps(12).map(app => app.appId);
  withApps(scanApps(12, 12).map(app => ({ ...app, pullRequests: [{ number: 1, disposition: 'idle' }] })), appIds);
  const result = await read({ visibility, now });
  const watchdog = result.sources.watchdog;
  expect(watchdog.apps).toHaveLength(10);
  expect(watchdog.leftOutCount).toBe(2);
  expect(watchdog.leftOutApps).toEqual(['app-11', 'app-12']);
  expect(watchdog.truncated).toBe(true);
  expect(prompt(result)).toContain('"leftOutCount":2');
});

it('orders by dispositions and app ID, not by observation time', async () => {
  const appIds = scanApps(3).map(app => app.appId);
  const idle = { number: 9, disposition: 'idle', firstObservedAt: new Date(now - 1000).toISOString() };
  const first = [{ appId: 'app-03', complete: true, blockers: [], pullRequests: [{ ...idle }], issues: [] },
    { appId: 'app-01', complete: true, blockers: [], pullRequests: [], issues: [] }, { appId: 'app-02', complete: true, blockers: [], pullRequests: [], issues: [] }];
  withApps(first, appIds);
  const a = (await read({ visibility, now })).sources.watchdog;
  withApps(first.map(app => ({ ...app, pullRequests: app.pullRequests.map(pr => ({ ...pr, firstObservedAt: new Date(now - 999999).toISOString() })) })).reverse(), appIds);
  const b = (await read({ visibility, now: now + 60000 })).sources.watchdog;
  expect(a.apps.map(app => app.appId)).toEqual(b.apps.map(app => app.appId));
  expect(a.quietApps).toEqual(b.quietApps);
});

it('keeps an 18-app context under the summary threshold and within 20% of the prior length', async () => {
  // 5867 characters for this fixture on the implementation before this change (origin/main).
  const BEFORE_PROMPT_CHARS = 5867;
  const appIds = scanApps(18).map(app => app.appId);
  withApps(scanApps(18, 2), appIds);
  const rendered = prompt(await read({ visibility, now }));
  expect(rendered).not.toContain('"truncated":true');
  expect(rendered.length).toBeLessThan(10000);
  expect(rendered.length).toBeLessThanOrEqual(BEFORE_PROMPT_CHARS * 1.2);
});
