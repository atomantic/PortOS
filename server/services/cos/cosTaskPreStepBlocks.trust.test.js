import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ check: vi.fn(), screen: vi.fn(), persist: vi.fn() }));
vi.mock('../apps.js', () => ({ getActiveApps: vi.fn() }));
vi.mock('./cosState.js', () => ({ readAgentsStateForSafetyCheck: vi.fn(async () => ({ trusted: true, agents: {} })) }));
vi.mock('../codeReview.js', () => ({ getCodeReviewDefaults: vi.fn() }));
vi.mock('./cosEvents.js', () => ({ emitLog: vi.fn() }));
vi.mock('../github/github.js', () => ({ execGh: vi.fn() }));
vi.mock('../../lib/gitRemote.js', () => ({ getOriginInfo: vi.fn(async () => ({ host: 'github.com' })) }));
const reconcileIssues = vi.hoisted(() => vi.fn());
vi.mock('../issueReconcile.js', async original => ({ ...await original(), reconcile: reconcileIssues }));
vi.mock('../forgeExecOptions.js', () => ({ resolveForgeExecOptions: vi.fn(async () => ({ cwd: '/repo', env: {} })) }));
vi.mock('../forgeMaintenanceEvidence.js', () => ({ screenForgeMaintenance: mock.screen }));
vi.mock('../prWatcher.js', () => ({
  checkPullRequests: mock.check,
  persistPrWatcherState: mock.persist,
  readPrWatcherState: app => app.prWatcherState,
  formatPullRequestsForPrompt: records => records.map(record => `PR #${record.number}`).join('\n'),
}));
import { resolveIssueReconcileBlock, resolvePrWatcherBlock } from './cosTaskPreStepBlocks.js';
import { emitLog } from './cosEvents.js';

describe('trusted PR scheduling after discussion screening', () => {
  const app = { id: 'example', name: 'Example', repoPath: '/repo', prWatcherState: { activityByPr: { 7: 'old' } } };
  beforeEach(() => {
    vi.clearAllMocks();
    mock.check.mockResolvedValue({ ok: true, firstRun: false, newPrs: [{ number: 7 }, { number: 8 }], newLastSeen: 8, activityByPr: { 7: 'changed', 8: 'new' }, repoFullName: 'example/project', repoHost: 'github.com', defaultBranch: 'main' });
  });

  it('dispatches cleared records and keeps the withheld fingerprint retryable', async () => {
    mock.screen.mockResolvedValue({ ok: true, records: [{ number: 8 }], withheld: [{ number: 7, code: 'injection' }], code: 'injection' });
    const metadata = {};
    const result = await resolvePrWatcherBlock(app, 'pr-watcher', metadata, { recordExecution: vi.fn() });
    expect(result).toMatchObject({ skip: false, block: 'PR #8' });
    expect(metadata.forgeMaintenanceVersion).toBe(1);
    // Finalize verifies only the PRs this run was actually handed (#15552).
    expect(metadata.prWatcherTargets).toEqual({ repoFullName: 'example/project', repoHost: 'github.com', prNumbers: [8] });
    expect(mock.persist).toHaveBeenCalledWith(app.id, expect.objectContaining({ activityByPr: { 7: 'old', 8: 'new' }, lastError: 'injection' }));
  });

  it('does not acknowledge any activity or authorize a task when screening is unavailable', async () => {
    mock.screen.mockResolvedValue({ ok: false, records: [], withheld: [{ number: 7, code: 'unavailable' }], code: 'unavailable' });
    const metadata = {};
    const recordExecution = vi.fn();
    expect(await resolvePrWatcherBlock(app, 'pr-watcher', metadata, { recordExecution })).toEqual({ skip: true });
    expect(mock.persist.mock.calls[0][1]).not.toHaveProperty('activityByPr');
    expect(metadata).not.toHaveProperty('forgeMaintenanceVersion');
    expect(metadata).not.toHaveProperty('prWatcherTargets');
    expect(recordExecution).toHaveBeenCalledOnce();
  });

  it('names external, held and waiting PRs on a quiet tick and records waiting fingerprints', async () => {
    const activityByPr = { 6: 'draft', 7: 'awaiting-review', 8: 'checks-running' };
    mock.check.mockResolvedValue({
      ok: true, firstRun: false, newPrs: [], newLastSeen: 9, activityByPr, externalPrs: [9], selfManagedHeld: [5],
      waitingPrs: [{ number: 6, reason: 'draft' }, { number: 7, reason: 'awaiting-review' }, { number: 8, reason: 'checks-running' }],
      repoFullName: 'example/project',
    });
    expect(await resolvePrWatcherBlock(app, 'pr-watcher', {}, { recordExecution: vi.fn() })).toEqual({ skip: true });
    expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining('1 external contributor PR(s) belong to pr-reviewer (#9)'), { appId: app.id });
    expect(emitLog.mock.calls[0][1]).toContain('self-managed PR(s) to their author until stale (#5)');
    expect(emitLog.mock.calls[0][1]).toContain('waiting PRs: #6 (draft), #7 (awaiting-review), #8 (checks-running)');
    expect(mock.persist).toHaveBeenCalledWith(app.id, expect.objectContaining({ activityByPr }));
    expect(mock.screen).not.toHaveBeenCalled();
  });
});

describe('issue-reconcile screening hold logging', () => {
  const app = { id: 'example', name: 'Example', repoPath: '/repo' };
  const heldLog = () => emitLog.mock.calls.find(([, message]) => message.startsWith('issue-reconcile held:'));
  beforeEach(() => {
    vi.clearAllMocks();
    reconcileIssues.mockResolvedValue({
      forge: 'github', repoSpec: 'github.com/example/project', fullName: 'example/project',
      zombies: [{ number: 3 }], stalled: [], reserved: [], abandoned: [],
    });
  });

  it('logs the deliberate maintenance-discussion hold at info', async () => {
    mock.screen.mockResolvedValue({ ok: false, code: 'maintenance-discussion-deferred' });
    expect(await resolveIssueReconcileBlock(app, 'issue-reconcile', {}, { parkPerpetual: vi.fn() })).toEqual({ skip: true });
    expect(heldLog()[0]).toBe('info');
  });

  it('keeps any other screening failure at warn', async () => {
    mock.screen.mockResolvedValue({ ok: false, code: 'unavailable' });
    await resolveIssueReconcileBlock(app, 'issue-reconcile', {}, { parkPerpetual: vi.fn() });
    expect(heldLog()[0]).toBe('warn');
  });
});
