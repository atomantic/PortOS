import { beforeEach, describe, expect, it, vi } from 'vitest';

// The schedule adapter serializes each write and returns fresh objects on read,
// matching persistence rather than sharing an in-memory execution record.
const persisted = vi.hoisted(() => ({ json: '' }));
vi.mock('./taskScheduleStore.js', async importOriginal => ({
  ...(await importOriginal()),
  loadSchedule: async () => JSON.parse(persisted.json),
  updateSchedule: async (mutate) => {
    const schedule = JSON.parse(persisted.json);
    const { result, changed } = await mutate(schedule);
    if (changed) persisted.json = JSON.stringify(schedule);
    return result;
  },
}));
vi.mock('./branchReconcile.js', async (importOriginal) => ({
  ...await importOriginal(),
  reconcile: vi.fn(),
  formatInFlightForPrompt: vi.fn(async (branches) => branches.map(b => b.branch).join(',')),
}));
vi.mock('../lib/execGit.js', async importOriginal => ({ ...await importOriginal(), execGit: vi.fn(async () => { throw new Error('No git in this suite'); }) }));
vi.mock('./cos/cosClaimOwnership.js', () => ({ readClaimOwnershipAgents: vi.fn(async () => []) }));
vi.mock('./agent/agentState.js', async (importOriginal) => ({ ...await importOriginal(), getActiveAgentIds: () => new Set() }));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: async () => 'UTC' }));
vi.mock('./apps.js', () => ({ getAppById: vi.fn(async id => id === app.id ? app : null) }));

import { execGit } from '../lib/execGit.js';
import { reconcile } from './branchReconcile.js';
import { readClaimOwnershipAgents } from './cos/cosClaimOwnership.js';
import { applyPerpetualDrainCap, resolveBranchReconcileBlock } from './cos/cosTaskPreStepBlocks.js';
import * as schedule from './taskSchedule.js';
import { perpetualRefillPlan } from './cos/cos.js';

const app = { id: 'example-app', name: 'Example App', repoPath: '/example/repo' };
const branch = name => ({ branch: name, state: 'NEEDS_PR', head: name });
const scan = (inFlight = [], extra = {}) => ({ defaultBranch: 'main', inFlight, cleaned: [], skipped: [], wip: [], ...extra });
const outcome = () => JSON.parse(persisted.json).executions['task:branch-reconcile'].perApp[app.id].branchReconcileOutcome;
const run = () => resolveBranchReconcileBlock(app, 'branch-reconcile', { branchesPerAgent: 2 }, schedule);

beforeEach(() => {
  vi.clearAllMocks();
  readClaimOwnershipAgents.mockResolvedValue([]);
  persisted.json = JSON.stringify({ tasks: { 'branch-reconcile': { enabled: true, perpetual: false, type: 'on-demand', drainDispatchCap: 5 } }, executions: {} });
});

describe('manual branch reconciliation sweep', () => {
  it('hands an unowned open PR without a PortOS review record to the manual coordinator', async () => {
    const metadata = { branchesPerAgent: 2 };
    reconcile.mockResolvedValueOnce(scan([{ branch: 'outside', state: 'IN_REVIEW', openPr: { number: 2 } }]));
    expect(await resolveBranchReconcileBlock(app, 'branch-reconcile', metadata, schedule, { manualReconcile: true }))
      .toMatchObject({ skip: false, block: 'outside' });
    expect(reconcile).toHaveBeenCalledWith(app.repoPath, expect.objectContaining({ manualReconcile: true }));
    expect(metadata.manualReconcile).toBe(true);
    const agent = { metadata: { taskAnalysisType: 'branch-reconcile', taskOnDemand: true, taskManualReconcile: true,
      taskOnDemandOrigin: 'refill', taskApp: app.id } };
    expect(perpetualRefillPlan(agent, { tasks: { 'branch-reconcile': { enabled: false } } })).toMatchObject({ lane: 'onDemand', appId: app.id });
  });

  it('allows one pass over the initial manual backlog plus verification without growing the budget on refills', async () => {
    const interval = { perpetual: false, drainDispatchCap: 1 };
    const cap = () => applyPerpetualDrainCap(app, 'branch-reconcile', interval, schedule, { onDemand: true, manualSweep: true });
    const next = () => resolveBranchReconcileBlock(app, 'branch-reconcile', { branchesPerAgent: 2 }, schedule, { manualReconcile: true });
    reconcile.mockResolvedValue(scan(['a', 'b', 'c'].map(branch)));
    expect(await next()).toMatchObject({ block: 'a,b' });
    expect(await cap()).toEqual({ skip: false });
    reconcile.mockResolvedValue(scan(['c', 'd', 'e', 'f', 'g', 'h', 'i'].map(branch)));
    expect(await next()).toMatchObject({ block: 'c,d' });
    expect(await cap()).toEqual({ skip: false });
    expect(await next()).toMatchObject({ block: 'e,f' });
    expect(await cap()).toEqual({ skip: true });
    await schedule.applyOnDemandRunResets({ taskType: 'branch-reconcile', origin: 'user', manualReconcile: true }, app.id);
    expect(await next()).toMatchObject({ block: 'c,d' });
  });

  it('processes multiple batches and performs the final scan with perpetual disabled', async () => {
    reconcile.mockResolvedValueOnce(scan(['a', 'b', 'c'].map(branch)))
      .mockResolvedValueOnce(scan([branch('c')], { cleaned: ['a', 'b'] }))
      .mockResolvedValueOnce(scan([], { cleaned: ['c'] }));
    expect(await run()).toMatchObject({ skip: false, block: 'a,b' });
    expect(perpetualRefillPlan({ metadata: { taskAnalysisType: 'branch-reconcile', taskOnDemand: true, taskApp: app.id } }, await schedule.loadSchedule()))
      .toEqual({ lane: 'onDemand', taskType: 'branch-reconcile', appId: app.id });
    expect(await run()).toMatchObject({ skip: false, block: 'c' });
    expect(await run()).toEqual({ skip: true });
    expect(outcome()).toMatchObject({ status: 'drained', remaining: [], nextAction: null });
    expect((await schedule.loadSchedule()).tasks['branch-reconcile'].perpetual).toBe(false);
    expect(await schedule.isPerpetualParkActive('branch-reconcile', app.id)).toBe(true);
  });

  it('dispatches comparison even without a writable reconciliation assignment', async () => {
    const metadata = { branchesPerAgent: 2 };
    reconcile.mockResolvedValueOnce(scan([{ branch: 'claim/issue-9', state: 'COMPARE_SHIPPED_CLAIM' }]))
      .mockResolvedValueOnce(scan([], { reapedSuperseded: ['claim/issue-9'] }));
    expect(await resolveBranchReconcileBlock(app, 'branch-reconcile', metadata, schedule))
      .toMatchObject({ skip: false, block: 'claim/issue-9' });
    expect(metadata.reconcileAssignment).toBeNull();
    expect(await run()).toEqual({ skip: true });
    expect(outcome()).toMatchObject({ status: 'drained', remaining: [] });
  });

  it('attempts later batches before declaring unchanged branches incomplete', async () => {
    reconcile.mockResolvedValue(scan(['a', 'b', 'c'].map(branch)));
    expect(await run()).toMatchObject({ block: 'a,b' });
    expect(await run()).toMatchObject({ block: 'c' });
    expect(await run()).toEqual({ skip: true });
    expect(outcome()).toMatchObject({ status: 'incomplete', reason: 'no-progress', remaining: ['a', 'b', 'c'].map(branch => ({ branch, reason: 'actionable' })) });
  });

  describe('a task that starts when agents are done', () => {
    let tip;
    const start = () => resolveBranchReconcileBlock(app, 'branch-reconcile', { branchesPerAgent: 2 }, schedule, { onlyChanged: true });
    const sweep = async () => {
      const blocks = [];
      for (let step = await start(); !step.skip; step = await start()) blocks.push(step.block);
      return blocks;
    };
    beforeEach(() => {
      tip = 'tip-1';
      execGit.mockImplementation(async () => ({ stdout: `${tip}\n` }));
    });

    it('starts no agent again for a branch that stays held, until the branch or the default branch changes', async () => {
      reconcile.mockResolvedValue(scan(['a', 'b', 'c'].map(branch)));
      expect(await sweep()).toEqual(['a,b', 'c']);
      expect(await sweep()).toEqual([]);
      expect(await sweep()).toEqual([]);

      reconcile.mockResolvedValue(scan([branch('a'), { ...branch('b'), tip: 'new-commit' }, branch('c')]));
      expect(await sweep()).toEqual(['b']);
      expect(await sweep()).toEqual([]);

      reconcile.mockResolvedValue(scan([branch('a'), { ...branch('b'), tip: 'new-commit', state: 'CONFLICTED' }]));
      expect(await sweep()).toEqual(['b']);

      tip = 'tip-2';
      expect(await sweep()).toEqual(['a,b']);
      expect(await sweep()).toEqual([]);
    });

    it('does not take its own merges as a change of the default branch', async () => {
      reconcile.mockResolvedValue(scan(['a', 'b', 'c'].map(branch)));
      expect(await start()).toMatchObject({ block: 'a,b' });
      tip = 'tip-after-merge';
      reconcile.mockResolvedValue(scan(['a', 'c'].map(branch)));
      expect(await sweep()).toEqual(['c']);
      expect(await sweep()).toEqual([]);
    });

    it('tries every branch again after Run Now or another start choice', async () => {
      reconcile.mockResolvedValue(scan([branch('a')]));
      expect(await sweep()).toEqual(['a']);
      await schedule.applyOnDemandRunResets({ taskType: 'branch-reconcile', origin: 'user' }, app.id);
      expect(await sweep()).toEqual(['a']);
      expect(await run()).toMatchObject({ block: 'a' });
    });

    it('leaves settled branches alone while the default branch cannot be read', async () => {
      reconcile.mockResolvedValue(scan([branch('a')]));
      expect(await sweep()).toEqual(['a']);
      execGit.mockRejectedValue(new Error('git unavailable'));
      expect(await sweep()).toEqual([]);
      expect(await sweep()).toEqual([]);
      tip = 'tip-2';
      execGit.mockImplementation(async () => ({ stdout: tip }));
      expect(await sweep()).toEqual(['a']);
    });

    it('settles too when the repository has no local default branch', async () => {
      reconcile.mockResolvedValue(scan([branch('a')]));
      execGit.mockRejectedValue(new Error('unknown revision'));
      expect(await sweep()).toEqual(['a']);
      expect(await sweep()).toEqual([]);
    });
  });

  it('applies the saved dispatch budget to a non-perpetual manual sweep and retains its last inventory', async () => {
    reconcile.mockResolvedValue(scan([branch('a')]));
    await run();
    const cap = await applyPerpetualDrainCap(app, 'branch-reconcile', { perpetual: false, drainDispatchCap: 1 }, schedule, { onDemand: true });
    expect(cap).toEqual({ skip: true });
    expect(outcome()).toMatchObject({ status: 'incomplete', reason: 'drain-cap', remaining: [{ branch: 'a', reason: 'actionable' }] });
  });

  it('retains checkout and gated-action holds instead of reporting a drained repository', async () => {
    reconcile.mockResolvedValue(scan([], {
      skipped: [{ branch: 'merged-held', path: '/example/held', reason: 'worktree-locked' }],
      detachedWorktrees: [{ path: '/example/detached', reason: 'worktree-unmanaged-location' }],
      wip: [{ branch: 'manual', liveOwnerReason: 'manual-handoff' }],
    }));
    expect(await run()).toEqual({ skip: true });
    expect(outcome()).toMatchObject({ status: 'incomplete', remaining: [
      { branch: 'merged-held', path: '/example/held', reason: 'worktree-locked' },
      { path: '/example/detached', reason: 'worktree-unmanaged-location' },
      { branch: 'manual', reason: 'manual-handoff' },
    ] });
  });

  it.each([
    [{ skipped: [{ branch: 'moved', reason: 'not-merged-on-recheck' }] }, { branch: 'moved', reason: 'not-merged-on-recheck' }],
    [{ orphanRemotes: { remoteUnavailable: true, reported: [] } }, { reason: 'remote-state-unavailable' }],
    [{ worktreeInventory: null }, { reason: 'worktree-inventory-unavailable' }],
    [{ worktreeInventory: [{ path: '/example/unmerged-detached', detached: true, head: 'abc123', locked: true, lockReason: 'owner handoff', managed: false, reason: 'worktree-locked' }] },
      { path: '/example/unmerged-detached', detached: true, head: 'abc123', locked: true, lockReason: 'owner handoff', managed: false, reason: 'worktree-locked' }],
  ])('does not report drained when the final scan has incomplete evidence (%j)', async (extra, remaining) => {
    reconcile.mockResolvedValue(scan([], extra));
    expect(await run()).toEqual({ skip: true });
    expect(outcome()).toMatchObject({ status: 'incomplete', remaining: [remaining] });
  });

  it('preserves the last observation across a failed scan or unavailable ownership state', async () => {
    reconcile.mockResolvedValueOnce(scan([branch('a')])).mockRejectedValueOnce(new Error('git unavailable'));
    await run();
    const observedAt = outcome().observedAt;
    expect(await run()).toEqual({ skip: true });
    expect(outcome()).toMatchObject({ status: 'incomplete', reason: 'scan-unavailable', observedAt, remaining: [{ branch: 'a', reason: 'actionable' }] });
    readClaimOwnershipAgents.mockRejectedValueOnce(new Error('registry unavailable'));
    expect(await run()).toEqual({ skip: true });
    expect(outcome()).toMatchObject({ status: 'incomplete', reason: 'owner-state-unavailable' });
  });
});
