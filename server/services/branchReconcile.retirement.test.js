import { describe, expect, it, vi } from 'vitest';
import {
  cleanupMerged,
  dashboardEvents,
  ensureForgeReachableMock,
  execGh,
  execGit,
  getOriginInfo,
  getAppByIdMock,
  git,
  gitFixtureResult,
  hasCompletedCheckoutEvidence,
  isMergedPrHeadMock,
  join,
  parseRemoteHeads,
  partitionRemoteOrphans,
  PINNED_ENV,
  pinnedRef,
  readMergedClaimEvidence,
  reapOrphanedRemotes,
  reconcile,
  recordHeldCheckoutRetirement,
  resolveForgeExecOptionsMock,
  RETIRE_HEAD,
  retireMergedCheckouts,
  setWorktreeMtime,
  upstreamBranchName,
  wt,
} from './fixtures/branchReconcile.testFixtures.js';

it('refuses mismatched checkout paths in upstream contribution mode before inspecting branches', async () => {
  getAppByIdMock.mockResolvedValue({ id: 'app-1', contributionMode: 'upstream', repoPath: '/different' });
  await expect(reconcile('/repo', { appId: 'app-1' })).rejects.toThrow('Managed contribution checkout changed');
  expect(getAppByIdMock).toHaveBeenCalledWith('app-1');
  expect(git.getBranches).not.toHaveBeenCalled();
  expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
});


const mockOwnedClaim = () => execGh.mockImplementation(async (args) => {
  if (args[0] === 'api') return 'example-owner';
  if (args[0] === 'issue' && args[1] === 'view') return JSON.stringify({ assignees: [{ login: 'example-owner' }] });
  return '[]';
});

describe('unverified issue reservations in reconcile', () => {
  it('retires the local checkout while leaving possible same-account peer markers untouched before its first commit', async () => {
    mockOwnedClaim();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    getOriginInfo.mockResolvedValue({ hasOrigin: true, host: 'github.example.com', fullName: 'example/app' });
    wt.reapMergedWorktrees.mockResolvedValue({ reaped: [{ branch: 'claim/issue-42', branchDeleted: true }], skipped: [] });
    git.getBranches.mockResolvedValue([]);
    const result = await reconcile('/repo', { forgeAccount: 'app-account' });
    // Leaving unverified peer markers alone is the designed policy on every local retirement: stdout.
    expect(log).toHaveBeenCalledWith(expect.stringContaining('issue #42 markers untouched'));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('markers untouched'));
    expect(result.cleaned).toEqual(['claim/issue-42']);
    expect(result.claimMarkersHeld).toEqual([{ branch: 'claim/issue-42', issue: 42, reason: 'claim-reservation-owner-unverified', markerState: 'unknown', ownerState: 'unknown' }]);
    expect(execGh.mock.calls.some(([args]) => args[0] === 'api' || (args[0] === 'issue' && args[1] !== 'view'))).toBe(false);
  });

  it.each([
    [{ state: 'CLOSED', labels: [{ name: 'in-progress' }], assignees: [] }, false],
    [{ state: 'OPEN', labels: [], assignees: [] }, false],
    [{ state: 'OPEN', labels: [{ name: 'in-progress' }], assignees: [] }, true],
    [{ state: 'OPEN', labels: [], assignees: [{ login: 'example-peer' }] }, true],
    [{ state: 'OPEN' }, true],
  ])('reads the issue to settle a reservation nobody holds: %j', async (view, held) => {
    execGh.mockImplementation(async (args) => args[0] === 'issue' ? JSON.stringify(view) : '[]');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    getOriginInfo.mockResolvedValue({ hasOrigin: true, host: 'github.com', fullName: 'example/app' });
    wt.reapMergedWorktrees.mockResolvedValue({ reaped: [{ branch: 'claim/issue-42', branchDeleted: true }], skipped: [] });
    git.getBranches.mockResolvedValue([]);
    const result = await reconcile('/repo');
    expect(result.claimMarkersHeld.map(hold => hold.issue)).toEqual(held ? [42] : []);
    expect(execGh.mock.calls.filter(([args]) => args[0] === 'issue').map(([args]) => args.slice(0, 2))).toEqual([['issue', 'view']]);
  });

  it('reports unverified reservations separately even when the forge is unavailable', async () => {
    wt.reapMergedWorktrees.mockResolvedValue({ reaped: [{ branch: 'claim/issue-42', branchDeleted: true }], skipped: [] });
    ensureForgeReachableMock.mockResolvedValueOnce({ ok: false, status: 'unavailable' });
    const result = await reconcile('/repo');
    expect(result.cleaned).toEqual(['claim/issue-42']);
    expect(result.forgeUnavailable).toBe(true);
    expect(result.claimMarkersHeld[0].reason).toBe('claim-reservation-owner-unverified');
    expect(execGh).not.toHaveBeenCalled();
  });

  it('does not release protected claims, unrelated branches, or non-GitHub issues', async () => {
    wt.reapMergedWorktrees.mockResolvedValue({
      reaped: [{ branch: 'feature/issue-42', branchDeleted: true }, { branch: 'claim/issue-44', branchDeleted: false }],
      skipped: [{ branch: 'claim/issue-43', reason: 'worktree-active-agent' }]
    });
    git.getBranches.mockResolvedValue([]);
    await reconcile('/repo');
    expect(execGh.mock.calls.filter(([args]) => args[0] === 'issue')).toEqual([]);
    execGh.mockClear();
    getOriginInfo.mockResolvedValue({ hasOrigin: true, host: 'gitlab.com', fullName: 'example/app' });
    wt.reapMergedWorktrees.mockResolvedValue({ reaped: [{ branch: 'claim/issue-42', branchDeleted: true }] });
    await reconcile('/repo');
    expect(execGh).not.toHaveBeenCalled();
  });
});

describe('cleanupMerged', () => {
  it('retains human claims without successful exact checkout completion evidence', async () => {
    const { hasCompletedCheckoutEvidence } = await import('./completedCheckoutEvidence.js');
    hasCompletedCheckoutEvidence.mockResolvedValueOnce(false);
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    const branch = 'claim/issue-42';
    const worktreePath = '/repo/.claude/worktrees/claim-issue-42';
    const result = await cleanupMerged('/repo', 'main', [{ branch, worktreePath }]);
    expect(result.skipped).toEqual([expect.objectContaining({ branch, reason: 'claim-completion-unverified' })]);
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(wt.deleteCompletedLocalBranch).not.toHaveBeenCalled();
  });

  it.each([
    ['forward-slash fixture', '/repo/.claude/worktrees/next-2190'],
    ['native-joined fixture', join('/repo', '.claude', 'worktrees', 'next-2190')]
  ])('removes worktree + deletes branch when merged and clean (%s)', async (_label, worktreePath) => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGit.mockImplementation(gitFixtureResult('', 0)); // clean worktree
    const res = await cleanupMerged('/repo', 'main', [{ branch: 'next/issue-2190', worktreePath }]);
    expect(res.cleaned).toEqual(['next/issue-2190']);
    expect(res.skipped).toEqual([]);
    expect(wt.forceRemoveWorktreeDir).toHaveBeenCalledWith('/repo', worktreePath, expect.any(Object));
    expect(wt.deleteCompletedLocalBranch).toHaveBeenCalledWith('/repo', 'next/issue-2190', RETIRE_HEAD, expect.objectContaining({ onRetired: expect.any(Function) }));
  });

  it('reports worktreesRemoved only for branches whose linked worktree was removed', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGit.mockImplementation(gitFixtureResult('', 0));
    const res = await cleanupMerged('/repo', 'main', [
      { branch: 'next/issue-2190', worktreePath: '/repo/.claude/worktrees/next-2190' },
      { branch: 'feature/branch-only' }
    ]);
    expect(res.cleaned).toEqual(['next/issue-2190', 'feature/branch-only']);
    expect(res.worktreesRemoved).toEqual(['next/issue-2190']);
  });

  it.each([
    '/repo/.claude/worktrees-other/next-2190',
    '/repo/.claude/worktrees/../outside/next-2190'
  ])('retires a merged clean worktree outside the managed root (%s)', async (worktreePath) => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGit.mockImplementation(gitFixtureResult('', 0));
    const res = await cleanupMerged('/repo', 'main', [{ branch: 'next/issue-2190', worktreePath }]);
    expect(res.cleaned).toEqual(['next/issue-2190']);
    expect(res.skipped).toEqual([]);
    expect(wt.forceRemoveWorktreeDir).toHaveBeenCalledWith('/repo', worktreePath, expect.any(Object));
    expect(wt.deleteCompletedLocalBranch).toHaveBeenCalledWith('/repo', 'next/issue-2190', RETIRE_HEAD, expect.any(Object));
  });

  it('does not delete the branch or report it cleaned when the worktree survives removal', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGit.mockImplementation(gitFixtureResult('', 0)); // clean worktree
    wt.forceRemoveWorktreeDir.mockResolvedValue({ removed: false, warning: 'Worktree cleanup incomplete — retryable' });
    const res = await cleanupMerged('/repo', 'main', [{ branch: 'next/issue-2190', worktreePath: '/repo/.claude/worktrees/next-2190' }]);
    expect(res.cleaned).toEqual([]);
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });

  it('skips when re-check says not merged (fail closed)', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    const res = await cleanupMerged('/repo', 'main', [{ branch: 'next/issue-2190', worktreePath: '/repo/.claude/worktrees/next-2190' }]);
    expect(res.cleaned).toEqual([]);
    expect(res.skipped).toEqual([{ branch: 'next/issue-2190', reason: 'not-merged-on-recheck' }]);
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });

  it('skips when the worktree has real uncommitted changes', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGit.mockImplementation(gitFixtureResult(' M server/index.js', 0)); // dirty
    const res = await cleanupMerged('/repo', 'main', [{ branch: 'next/issue-2196', worktreePath: '/repo/.claude/worktrees/next-2196' }]);
    expect(res.cleaned).toEqual([]);
    expect(res.skipped).toEqual([{ branch: 'next/issue-2196', path: '/repo/.claude/worktrees/next-2196', reason: 'worktree-dirty' }]);
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });

  it('retires a dirty checkout whose PR merged at the observed head', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    isMergedPrHeadMock.mockResolvedValue(true);
    execGit.mockImplementation(gitFixtureResult(' M server/index.js\n?? scratch.txt\n', 0));
    const res = await cleanupMerged('/repo', 'main', [{ branch: 'next/issue-2196', worktreePath: '/repo/.claude/worktrees/next-2196' }]);
    expect(isMergedPrHeadMock).toHaveBeenCalledWith('/repo', 'next/issue-2196', RETIRE_HEAD);
    expect(res.cleaned).toEqual(['next/issue-2196']);
    expect(wt.forceRemoveWorktreeDir).toHaveBeenCalled();
    const { verifyRemoval } = wt.forceRemoveWorktreeDir.mock.calls[0][2];
    expect(await verifyRemoval({ branch: 'refs/heads/next/issue-2196', head: 'b'.repeat(40) })).toBe('worktree-holder-changed');
  });

  it('uses the guarded removal path for a merged checkout', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    const worktreePath = '/repo/.claude/worktrees/next-2190';
    const res = await cleanupMerged('/repo', 'main', [{ branch: 'next/issue-2190', worktreePath }]);
    expect(res.cleaned).toEqual(['next/issue-2190']);
  });

  // Merged and superseded retirement share this recorder (#16100).
  it('reports a retired branch as cleaned when its display-history write is rejected', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    const fallback = gitFixtureResult('', 0);
    execGit.mockImplementation(async (args, ...rest) => (args[0] === 'show-ref' ? { stdout: '', exitCode: 1 } : fallback(args, ...rest)));
    wt.deleteCompletedLocalBranch.mockImplementationOnce(async (_repo, _branch, _head, { onRetired }) => { await onRetired(); return true; });
    recordHeldCheckoutRetirement.mockRejectedValueOnce(new Error('synthetic history persistence failure'));
    const worktreePath = '/repo/.claude/worktrees/next-2190';
    const res = await cleanupMerged('/repo', 'main', [{ branch: 'next/issue-2190', worktreePath }], { appId: 'app-1' });
    expect(recordHeldCheckoutRetirement).toHaveBeenCalledWith('app-1', expect.objectContaining({ branch: 'next/issue-2190', path: worktreePath, head: RETIRE_HEAD, branchDeleted: true }));
    expect(res.cleaned).toEqual(['next/issue-2190']);
  });

  it('deletes a merged branch with no worktree', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    const res = await cleanupMerged('/repo', 'main', [{ branch: 'orphan', worktreePath: null }]);
    expect(res.cleaned).toEqual(['orphan']);
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
  });

  it('keeps snapshot-only callers behind locked / completion-proof / active-agent gates', async () => {
    hasCompletedCheckoutEvidence.mockResolvedValue(false);
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    const activeAgentIds = new Set(['agent-abc12345']);
    const res = await cleanupMerged('/repo', 'main', [
      { branch: 'locked-b', worktreePath: '/repo/data/cos/worktrees/locked', worktreeLocked: true },
      { branch: 'claim-b', worktreePath: '/repo/data/cos/worktrees/claim-foo' },
      { branch: 'active-b', worktreePath: '/repo/data/cos/worktrees/agent-abc12345' }
    ], { activeAgentIds, claimOwners: { agents: [] } });
    expect(res.cleaned).toEqual([]);
    expect(res.skipped).toEqual([
      { branch: 'locked-b', path: '/repo/data/cos/worktrees/locked', reason: 'worktree-locked' },
      { branch: 'claim-b', path: '/repo/data/cos/worktrees/claim-foo', reason: 'claim-completion-unverified' },
      { branch: 'active-b', path: '/repo/data/cos/worktrees/agent-abc12345', reason: 'worktree-active-agent' }
    ]);
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });

  it('reaps an old claim worktree with verified completion evidence', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGit.mockImplementation(gitFixtureResult('', 0)); // clean
    const res = await cleanupMerged('/repo', 'main', [
      // 10 days old — comfortably past the 7-day STALE_CLAIM_IDLE_MS default
      { branch: 'claim/issue-1933', worktreePath: '/repo/data/cos/worktrees/claim-issue-1933', worktreeAgeMs: 10 * 24 * 60 * 60 * 1000 }
    ]);
    expect(res.cleaned).toEqual(['claim/issue-1933']);
    expect(wt.forceRemoveWorktreeDir).toHaveBeenCalledWith('/repo', '/repo/data/cos/worktrees/claim-issue-1933', expect.any(Object));
    expect(wt.deleteCompletedLocalBranch).toHaveBeenCalledWith('/repo', 'claim/issue-1933', RETIRE_HEAD, expect.objectContaining({ onRetired: expect.any(Function) }));
  });

  it('leaves global issue markers untouched after successful local deletion without asserting they exist', async () => {
    mockOwnedClaim();
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    const result = await cleanupMerged('/repo', 'main', [{ branch: 'claim/issue-42', worktreePath: '/repo/.claude/worktrees/retired' }]);
    expect(result.cleaned).toEqual(['claim/issue-42']);
    expect(result.claimMarkersHeld).toEqual([{ branch: 'claim/issue-42', issue: 42, reason: 'claim-reservation-owner-unverified', markerState: 'unknown', ownerState: 'unknown' }]);
    expect(execGit.mock.calls.some(([args]) => args[0] === 'update-ref')).toBe(true);
    expect(execGh).not.toHaveBeenCalled();
  });

  it.each([
    { assignees: [] },
    { assignees: [{ login: 'other-owner' }] },
    { assignees: [{ login: 'example-owner' }, { login: 'other-owner' }] }
  ])('preserves claim markers when the assignees are not solely ours: %j', async ({ assignees }) => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGh.mockImplementation(async (args) => args[0] === 'api'
      ? 'example-owner'
      : JSON.stringify({ assignees }));
    const result = await cleanupMerged('/repo', 'main', [{ branch: 'claim/issue-42' }]);
    expect(result.cleaned).toEqual(['claim/issue-42']);
    expect(execGh.mock.calls.some(([args]) => args[0] === 'issue' && args[1] === 'edit')).toBe(false);
  });

  // #16625: a merge by ancestry of a /do:next branch also needs its issue released.
  // The Git page passes no credential overlay; retirement resolves one itself.
  it.each([
    ['a closed issue retires the branch', { state: 'CLOSED', labels: [], assignees: [] }, 'cleaned'],
    ['an assigned open issue holds it', { state: 'OPEN', labels: [], assignees: [{ login: 'someone' }] }, 'claim-issue-reserved'],
  ])('reads a merged-by-ancestry claim\'s issue reservation without a caller-supplied credential: %s', async (_name, issue, expected) => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    git.readBranchLineage.mockResolvedValue('ancestry');
    execGh.mockImplementation(async args => (args[0] === 'issue' && args[1] === 'view' ? JSON.stringify(issue) : '[]'));
    const result = await cleanupMerged('/repo', 'main', [{ branch: 'next/issue-77' }]);
    if (expected === 'cleaned') expect(result.cleaned).toEqual(['next/issue-77']);
    else expect(result.skipped).toEqual([expect.objectContaining({ branch: 'next/issue-77', reason: expected })]);
    expect(resolveForgeExecOptionsMock).toHaveBeenCalledWith('/repo', { forgeAccount: null });
    expect(execGh).toHaveBeenCalledWith(['issue', 'view', '77', '--repo', expect.any(String), '--json', 'state,labels,assignees'], undefined, expect.objectContaining({ env: PINNED_ENV }));
  });

  it('leaves markers intact for a live owner or a failed branch deletion', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    const branch = { branch: 'claim/issue-42', worktreePath: '/repo/data/cos/worktrees/claim-issue-42', worktreeAgeMs: 10 * 24 * 60 * 60 * 1000 };
    const held = await cleanupMerged('/repo', 'main', [branch], { activeAgentIds: new Set(['claim-issue-42']) });
    expect(held.skipped[0].reason).toBe('worktree-active-agent');
    expect(execGh).not.toHaveBeenCalled();
    execGit.mockImplementation(async args => args[0] === 'update-ref' ? { exitCode: 1, stdout: '' } : gitFixtureResult()(args));
    const failed = await cleanupMerged('/repo', 'main', [branch]);
    expect(failed.cleaned).toEqual([]);
    expect(execGh).not.toHaveBeenCalled();
  });

  it('reaps the invalid empty-issue claim when merged, clean, and completion is verified', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGit.mockImplementation(gitFixtureResult('', 0));

    const res = await cleanupMerged('/repo', 'main', [
      { branch: 'claim/issue-', worktreePath: '/repo/data/cos/worktrees/claim-issue-', worktreeAgeMs: 2 * 60 * 60 * 1000 }
    ]);

    expect(res.cleaned).toEqual(['claim/issue-']);
    expect(wt.forceRemoveWorktreeDir).toHaveBeenCalledWith('/repo', '/repo/data/cos/worktrees/claim-issue-', expect.any(Object));
    expect(wt.deleteCompletedLocalBranch).toHaveBeenCalledWith('/repo', 'claim/issue-', RETIRE_HEAD, expect.objectContaining({ onRetired: expect.any(Function) }));
  });

  it('retains a recent unverified claim for snapshot-only callers without a time-based expiry', async () => {
    hasCompletedCheckoutEvidence.mockResolvedValue(false);
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGit.mockImplementation(gitFixtureResult('', 0)); // clean
    const res = await cleanupMerged('/repo', 'main', [
      { branch: 'claim/issue-9999', worktreePath: '/repo/data/cos/worktrees/claim-issue-9999', worktreeAgeMs: 60 * 1000 } // 1 min old
    ], { claimOwners: { agents: [] } });
    expect(res.cleaned).toEqual([]);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0]).toMatchObject({ branch: 'claim/issue-9999', reason: 'claim-completion-unverified' });
    expect(res.skipped[0]).not.toHaveProperty('retryAt');
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });

  it('requires completion proof for shipped claims and preserves dirty or actively owned checkouts', async () => {
    const HOUR = 60 * 60 * 1000;
    const shipped = (over) => ({
      worktreePath: '/repo/data/cos/worktrees/claim-x', worktreeAgeMs: 2 * HOUR, upstreamGone: true, ...over
    });
    git.hasBranchMergeEvidence.mockResolvedValue(true);

    execGit.mockImplementation(gitFixtureResult('', 0)); // clean
    const reaped = await cleanupMerged('/repo', 'main', [{ branch: 'claim/issue-0', ...shipped() }], { claimOwners: { agents: [] } });
    expect(reaped.cleaned).toEqual(['claim/issue-0']);

    // The dirty gate is independent — a shorter window never overrides it.
    execGit.mockImplementation(gitFixtureResult(' M server/index.js', 0)); // dirty
    const dirty = await cleanupMerged('/repo', 'main', [{ branch: 'claim/issue-1', ...shipped() }], { claimOwners: { agents: [] } });
    expect(dirty.cleaned).toEqual([]);
    expect(dirty.skipped).toEqual([{ branch: 'claim/issue-1', path: '/repo/data/cos/worktrees/claim-x', reason: 'worktree-dirty' }]);

    execGit.mockImplementation(gitFixtureResult('', 0)); // clean
    // Neither age nor upstream disappearance substitutes for a receipt bound
    // to this checkout's exact head and incarnation.
    hasCompletedCheckoutEvidence.mockResolvedValue(false);
    const unshipped = await cleanupMerged('/repo', 'main', [
      { branch: 'claim/issue-2', ...shipped({ upstreamGone: false }) }
    ], { claimOwners: { agents: [] } });
    expect(unshipped.cleaned).toEqual([]);
    expect(unshipped.skipped[0]).toMatchObject({ branch: 'claim/issue-2', reason: 'claim-completion-unverified' });

    // A remote branch deleted by a peer still leaves this local unverified
    // checkout held, even if it is clean and recently touched.
    const busy = await cleanupMerged('/repo', 'main', [
      { branch: 'claim/issue-3', ...shipped({ worktreeAgeMs: 60 * 1000 }) }
    ], { claimOwners: { agents: [] } });
    expect(busy.cleaned).toEqual([]);
    expect(busy.skipped[0]).toMatchObject({ branch: 'claim/issue-3', reason: 'claim-completion-unverified' });
    expect(busy.skipped[0]).not.toHaveProperty('retryAt');

    hasCompletedCheckoutEvidence.mockResolvedValue(true);
    const active = await cleanupMerged('/repo', 'main', [
      { branch: 'claim/issue-4', ...shipped() }
    ], { claimOwners: { agents: [] }, activeAgentIds: new Set(['claim-x']) });
    expect(active.cleaned).toEqual([]);
    expect(active.skipped[0]).toMatchObject({ branch: 'claim/issue-4', reason: 'worktree-active-agent' });
  });

  it('omits retryAt for holds that do NOT lift on a clock', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    const res = await cleanupMerged('/repo', 'main', [
      { branch: 'locked-b', worktreePath: '/repo/data/cos/worktrees/locked', worktreeLocked: true, worktreeAgeMs: 60 * 1000 },
      { branch: 'active-b', worktreePath: '/repo/data/cos/worktrees/agent-abc12345', worktreeAgeMs: 60 * 1000 }
    ], { activeAgentIds: new Set(['agent-abc12345']) });
    // A lock and a running agent both end at a time nothing here can predict —
    // inventing one would park the drain past a hold that may already be gone.
    expect(res.skipped).toEqual([
      { branch: 'locked-b', path: '/repo/data/cos/worktrees/locked', reason: 'worktree-locked' },
      { branch: 'active-b', path: '/repo/data/cos/worktrees/agent-abc12345', reason: 'worktree-active-agent' }
    ]);
  });
});

describe('reconcile', () => {
  // The daily agent-data-cleanup job retires shipped claims through this entry
  // point (#17377). It is reconcile itself, so every hold a manual
  // branch-reconcile run applies here too.
  describe('retireMergedCheckouts', () => {
    const HOUR = 60 * 60 * 1000;
    const CLAIM_PATH = '/repo/data/cos/worktrees/claim-issue-4348';
    const arrangeManualClaim = ({ idleMs = 4 * HOUR, status = '', locked = false, forgeMerge = { mergedAt: new Date(Date.now() - 3 * HOUR).toISOString() }, openPr = false } = {}) => {
      // No run receipt: a `/claim` run outside CoS, proven only by the forge.
      hasCompletedCheckoutEvidence.mockResolvedValue(false);
      readMergedClaimEvidence.mockResolvedValue(forgeMerge);
      git.getBranches.mockResolvedValue([
        { name: 'claim/issue-4348', isDefault: false, current: false, tracking: 'origin/claim/issue-4348', merged: true }
      ]);
      wt.listWorktrees.mockResolvedValue([
        { head: RETIRE_HEAD, path: CLAIM_PATH, branch: 'refs/heads/claim/issue-4348', locked }
      ]);
      execGh.mockResolvedValue(openPr
        ? JSON.stringify([{ number: 7, headRefName: 'claim/issue-4348', mergeable: 'MERGEABLE', isDraft: false, url: 'u' }])
        : '[]');
      // Origin lost the claim branch when its PR merged; a merged orphan remote
      // sits beside main to prove the remote reap stays report-only.
      execGit.mockImplementation(async (args) => pinnedRef(args) ? { stdout: RETIRE_HEAD, exitCode: 0 }
        : args[0] === 'rev-parse' && args[1] === '--absolute-git-dir' ? { stdout: '/repo/.git/worktrees/claim-issue-4348', exitCode: 0 }
        : args[0] === 'ls-remote' ? { stdout: `abc123\trefs/heads/main\n${'b'.repeat(40)}\trefs/heads/old-merged\n`, exitCode: 0 }
        : args[0] === 'status' ? { stdout: status, exitCode: 0 }
        : { stdout: '', exitCode: 0 });
      setWorktreeMtime(Date.now() - idleMs);
      git.hasBranchMergeEvidence.mockResolvedValue(true);
    };
    const retire = (activeAgentIds = new Set()) => retireMergedCheckouts('/repo', {
      appId: 'app-1', activeAgentIds, claimOwners: { agents: [], readAgents: async () => [] }
    });

    it('removes a clean, idle claim whose PR merged at its exact head without touching any pull request', async () => {
      arrangeManualClaim();
      const res = await retire();
      expect(res.cleaned).toEqual(['claim/issue-4348']);
      expect(wt.forceRemoveWorktreeDir).toHaveBeenCalledWith('/repo', CLAIM_PATH, expect.any(Object));
      expect(wt.deleteCompletedLocalBranch).toHaveBeenCalled();
      // Forge reads only: no PR is opened, merged or edited, and remotes stay.
      expect(execGh.mock.calls.some(([args]) => args[0] === 'pr' && ['create', 'merge', 'edit', 'review'].includes(args[1]))).toBe(false);
      expect(git.deleteMergedRemoteBranches).not.toHaveBeenCalled();
      expect(res.orphanRemotes.reported).toEqual([{ branch: 'old-merged', reason: 'reap-disabled' }]);
    });

    it.each([
      ['idle only ten minutes', { idleMs: 10 * 60 * 1000 }, new Set(), { reason: 'claim-completion-unverified' }],
      // Uncommitted work is not MERGED at all: it is reported in-flight, and this
      // caller never dispatches the agent that would finish it.
      ['dirty', { status: ' M server/index.js' }, new Set(), { state: 'ABANDONED_WIP' }],
      ['locked', { locked: true }, new Set(), { reason: 'worktree-locked' }],
      ['owned by a live session', {}, new Set(['claim-issue-4348']), { reason: 'worktree-active-agent' }],
      ['without a forge merge at its exact head', { forgeMerge: null, openPr: true }, new Set(), { reason: 'claim-completion-unverified' }],
    ])('leaves a merged claim in place when %s', async (_label, arrangement, activeAgentIds, expected) => {
      arrangeManualClaim(arrangement);
      const res = await retire(activeAgentIds);
      expect(res.cleaned).toEqual([]);
      expect([...res.skipped, ...res.inFlight].find(entry => entry.branch === 'claim/issue-4348')).toMatchObject(expected);
      expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
      expect(git.deleteBranch).not.toHaveBeenCalled();
    });
  });
});

describe('orphaned remote branches', () => {
  // `git ls-remote --heads` output is tab-separated: <sha>\trefs/heads/<branch>.
  const lsRemote = (entries) =>
    entries.map(([branch, sha]) => `${sha}\trefs/heads/${branch}`).join('\n');

  /**
   * Route `execGit` by subcommand so a case can state what origin holds without
   * disturbing the rev-parse/rev-list calls the rest of the gather makes.
   */
  const mockRemote = (stdout, { exitCode = 0 } = {}) => {
    execGit.mockImplementation(async (args) =>
      pinnedRef(args) ? { stdout: RETIRE_HEAD, exitCode: 0 } : args[0] === 'ls-remote' ? { stdout, exitCode } : { stdout: '', exitCode: 0 }
    );
  };

  describe('upstreamBranchName', () => {
    it('strips exactly the origin/ prefix, leaving slashes in the branch name', () => {
      expect(upstreamBranchName('origin/cos/task-x/agent-y')).toBe('cos/task-x/agent-y');
    });

    it('ignores a remote we cannot delete against', () => {
      // deleteBranch hardcodes `git push origin --delete`, so an upstream on any
      // other remote must not be treated as a claim WE could act on.
      expect(upstreamBranchName('upstream/main')).toBeNull();
      expect(upstreamBranchName('fork/feature')).toBeNull();
    });

    it('returns null for a branch with no upstream', () => {
      expect(upstreamBranchName('')).toBeNull();
      expect(upstreamBranchName(null)).toBeNull();
      expect(upstreamBranchName(undefined)).toBeNull();
      // `origin/` with nothing after it names no branch.
      expect(upstreamBranchName('origin/')).toBeNull();
    });
  });

  describe('parseRemoteHeads', () => {
    it('maps branch to SHA and ignores non-head refs', () => {
      const heads = parseRemoteHeads([
        'aaa1\trefs/heads/main',
        'bbb2\trefs/heads/feature/x',
        'ccc3\trefs/tags/v1.0.0',
        'ddd4\trefs/pull/42/head'
      ].join('\n'));
      expect([...heads.keys()].sort()).toEqual(['feature/x', 'main']);
      expect(heads.get('feature/x')).toBe('bbb2');
    });

    it('yields an empty map for empty output', () => {
      expect(parseRemoteHeads('').size).toBe(0);
    });
  });

  describe('partitionRemoteOrphans', () => {
    it('treats a same-named local branch as a claim even with no upstream', () => {
      // A local `foo` with no tracking still owns `origin/foo` — that is where a
      // plain `git push` sends it. Reaping it would delete a live branch.
      const orphans = partitionRemoteOrphans(
        new Map([['foo', 'aaa']]),
        [{ name: 'foo', tracking: '' }],
        { defaultBranch: 'main' }
      );
      expect(orphans).toEqual([]);
    });

    it('treats a differently-named tracked branch as a claim', () => {
      // The case the name check alone misses, and the reason gatherBranchState
      // carries `tracking` rather than only the hasUpstream boolean.
      const orphans = partitionRemoteOrphans(
        new Map([['remote-name', 'aaa']]),
        [{ name: 'local-name', tracking: 'origin/remote-name' }],
        { defaultBranch: 'main' }
      );
      expect(orphans).toEqual([]);
    });

    it('never reports a protected or default branch as an orphan', () => {
      const orphans = partitionRemoteOrphans(
        new Map([['main', 'aaa'], ['release', 'bbb'], ['gh-pages', 'ccc']]),
        [],
        { defaultBranch: 'main' }
      );
      expect(orphans).toEqual([]);
    });

    it('surfaces a remote branch nothing local points at, name-sorted', () => {
      const orphans = partitionRemoteOrphans(
        new Map([['zeta', 'zzz'], ['alpha', 'aaa'], ['kept', 'kkk']]),
        [{ name: 'kept', tracking: 'origin/kept' }],
        { defaultBranch: 'main' }
      );
      expect(orphans).toEqual([
        { branch: 'alpha', sha: 'aaa' },
        { branch: 'zeta', sha: 'zzz' }
      ]);
    });
  });

  describe('reapOrphanedRemotes', () => {
    it('reports a merged orphan instead of deleting it by default', async () => {
      // The destructive step is opt-in: `git push origin --delete` reaches a
      // shared forge and cannot be undone from here.
      mockRemote(lsRemote([['stale/merged', 'sha-merged']]));
      git.getBranches.mockResolvedValue([]);
      git.hasBranchMergeEvidence.mockResolvedValue(true);

      const res = await reapOrphanedRemotes('/repo', 'main');
      expect(res.reaped).toEqual([]);
      expect(res.reported).toEqual([{ branch: 'stale/merged', reason: 'reap-disabled' }]);
      expect(git.deleteMergedRemoteBranches).not.toHaveBeenCalled();
      expect(git.deleteBranch).not.toHaveBeenCalled();
    });

    it('retires only scanned merged orphans through the fresh remote safety gate', async () => {
      mockRemote(lsRemote([['stale/merged', 'sha-merged']]));
      git.getBranches.mockResolvedValue([]);
      git.hasBranchMergeEvidence.mockResolvedValue(true);
      git.deleteBranch.mockResolvedValue({ branch: 'stale/merged', results: { remote: 'deleted' } });

      const res = await reapOrphanedRemotes('/repo', 'main', { reap: true });
      expect(res.reaped).toEqual(['stale/merged']);
      expect(res.reported).toEqual([]);
      expect(git.deleteMergedRemoteBranches).toHaveBeenCalledWith('/repo', ['stale/merged'], { defaultBranch: 'main' });
      expect(git.deleteBranch).not.toHaveBeenCalled();
    });

    it('reports the fresh safety gate reason and does not fall back to unleased deletion', async () => {
      mockRemote(lsRemote([['stale/merged', 'sha-merged']]));
      git.getBranches.mockResolvedValue([]);
      git.hasBranchMergeEvidence.mockResolvedValue(true);
      git.deleteMergedRemoteBranches.mockResolvedValue({ deleted: [], skipped: [{ branch: 'stale/merged', reason: 'head changed or deletion failed' }] });
      const res = await reapOrphanedRemotes('/repo', 'main', { reap: true });
      expect(res.reaped).toEqual([]);
      expect(res.reported).toEqual([{ branch: 'stale/merged', reason: 'head changed or deletion failed' }]);
      expect(git.deleteBranch).not.toHaveBeenCalled();
    });

    it('names the repo and git\'s own reason when the remote cannot be read', async () => {
      // One shared log line serves every caller across every managed app, so a
      // bare "ls-remote failed" tells the operator neither which repo went
      // unread nor whether it was a network blip or a broken remote.
      execGit.mockResolvedValue({
        stdout: '', stderr: 'ssh: Could not resolve hostname github.com', exitCode: 128
      });
      git.getBranches.mockResolvedValue([]);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

      const res = await reapOrphanedRemotes('/repo', 'main');
      expect(res.remoteUnavailable).toBe(true);
      const line = errors.mock.calls.map(([msg]) => String(msg)).find((m) => m.includes('ls-remote'));
      expect(line).toContain('/repo');
      expect(line).toContain('Could not resolve hostname');
      errors.mockRestore();
    });

    it('merge-checks the SHA ls-remote reported, not the branch name', async () => {
      // A stale `origin/<branch>` ref can say "merged" about commits origin has
      // since moved past; the live SHA is the only safe thing to judge.
      mockRemote(lsRemote([['stale/merged', 'sha-from-ls-remote']]));
      git.getBranches.mockResolvedValue([]);
      git.hasBranchMergeEvidence.mockResolvedValue(true);

      await reapOrphanedRemotes('/repo', 'main', { reap: true });
      expect(git.hasBranchMergeEvidence).toHaveBeenCalledWith('/repo', 'sha-from-ls-remote', 'main', expect.any(Map));
    });

    it('never deletes an unmerged remote-only branch — it may be a peer\'s live work', async () => {
      mockRemote(lsRemote([['peer/in-progress', 'sha-unmerged']]));
      git.getBranches.mockResolvedValue([]);
      git.hasBranchMergeEvidence.mockResolvedValue(false);

      const res = await reapOrphanedRemotes('/repo', 'main', { reap: true });
      expect(res.reaped).toEqual([]);
      expect(res.reported).toEqual([{ branch: 'peer/in-progress', reason: 'unmerged-remote-only' }]);
      expect(git.deleteBranch).not.toHaveBeenCalled();
    });

    it('fails closed when the merge check itself errors', async () => {
      // An unfetched SHA cannot be resolved locally — "unknown" must read as
      // "leave it alone", never as "not merged, so safe to assume".
      mockRemote(lsRemote([['never/fetched', 'sha-missing']]));
      git.getBranches.mockResolvedValue([]);
      git.hasBranchMergeEvidence.mockRejectedValue(new Error('bad object'));

      const res = await reapOrphanedRemotes('/repo', 'main', { reap: true });
      expect(res.reaped).toEqual([]);
      expect(res.reported).toEqual([{ branch: 'never/fetched', reason: 'unmerged-remote-only' }]);
      expect(git.deleteBranch).not.toHaveBeenCalled();
    });

    it('reports nothing when the remote cannot be read', async () => {
      // An unreadable remote must not read as "origin has no branches" — and an
      // unknowable claim set must not make every remote branch look orphaned.
      mockRemote('', { exitCode: 128 });
      git.getBranches.mockResolvedValue([]);

      const res = await reapOrphanedRemotes('/repo', 'main', { reap: true });
      expect(res).toEqual({ reaped: [], reported: [], remoteUnavailable: true });
      expect(git.deleteBranch).not.toHaveBeenCalled();
    });

    it('reports nothing when the local branch list cannot be read', async () => {
      mockRemote(lsRemote([['anything', 'sha']]));
      git.getBranches.mockRejectedValue(new Error('not a git repo'));

      const res = await reapOrphanedRemotes('/repo', 'main', { reap: true });
      expect(res.remoteUnavailable).toBe(true);
      expect(git.deleteBranch).not.toHaveBeenCalled();
    });

    it('bounds orphan merge checks to 5, shares observedTips, and preserves reported/candidate order', async () => {
      const pairs = Array.from({ length: 12 }, (_, idx) => [
        `orphan/branch-${String(idx).padStart(2, '0')}`,
        `sha-${String(idx).padStart(2, '0')}`,
      ]);
      mockRemote(lsRemote(pairs));
      git.getBranches.mockResolvedValue([]);

      let inFlight = 0;
      let peakInFlight = 0;
      const tipMaps = new Set();
      git.hasBranchMergeEvidence.mockImplementation(async (_repo, sha, _target, observedTips) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        tipMaps.add(observedTips);
        const idx = pairs.findIndex(([, s]) => s === sha);
        await new Promise((resolve) => setTimeout(resolve, (pairs.length - idx) * 3));
        inFlight -= 1;
        return idx % 2 === 0;
      });

      const res = await reapOrphanedRemotes('/repo', 'main', { reap: true });
      expect(peakInFlight).toBeGreaterThan(1);
      expect(peakInFlight).toBeLessThanOrEqual(5);
      expect(tipMaps.size).toBe(1);
      expect([...tipMaps][0]).toBeInstanceOf(Map);

      const expectedCandidates = pairs.filter((_, idx) => idx % 2 === 0).map(([branch]) => branch);
      const expectedReported = pairs.filter((_, idx) => idx % 2 === 1).map(([branch]) => ({
        branch,
        reason: 'unmerged-remote-only',
      }));
      expect(git.deleteMergedRemoteBranches).toHaveBeenCalledWith('/repo', expectedCandidates, { defaultBranch: 'main' });
      expect(res.reaped).toEqual(expectedCandidates);
      expect(res.reported).toEqual(expectedReported);
    });

  });

  describe('reconcile wiring', () => {
    it('holds no-PR claims closed as not planned without deleting them and rechecks reopened issues', async () => {
      const closed = 'claim/issue-41';
      const reopened = 'claim/issue-42';
      const hasPr = 'claim/issue-43';
      const unknown = 'claim/issue-44';
      git.getBranches.mockResolvedValue([closed, reopened, hasPr, unknown].map(name => ({
        name, isDefault: false, current: false, tracking: `origin/${name}`, merged: false,
      })));
      wt.listWorktrees.mockResolvedValue([]);
      git.hasBranchMergeEvidence.mockResolvedValue(false);
      mockRemote(lsRemote([closed, reopened, hasPr, unknown].map(branch => [branch, RETIRE_HEAD])));
      execGh.mockImplementation(async args => args[0] === 'api'
        ? JSON.stringify({ data: { repository: {
          // Renamed on GitHub since the remote was set: it answers with the new name.
          nameWithOwner: 'example/new-name',
          i41: { number: 41, state: 'CLOSED', stateReason: 'NOT_PLANNED' },
          i42: { number: 42, state: 'OPEN', stateReason: 'REOPENED' },
          i44: null,
        } } })
        : JSON.stringify([{ number: 8, headRefName: hasPr, headRefOid: RETIRE_HEAD, mergeable: 'MERGEABLE' }]));
      const result = await reconcile('/repo', { checkNotPlannedClaims: true });
      expect(result.skipped).toEqual([expect.objectContaining({ branch: closed, issue: 41, reason: 'claim-closed-not-planned' })]);
      expect(result.inFlight.map(row => row.branch)).toEqual(expect.arrayContaining([reopened, hasPr, unknown]));
      expect(result.inFlight.map(row => row.branch)).not.toContain(closed);
      const queries = execGh.mock.calls.filter(([args]) => args[0] === 'api');
      expect(queries).toHaveLength(1);
      expect(queries[0][0].join(' ')).not.toContain('i43:');
      expect(wt.deleteCompletedLocalBranch).not.toHaveBeenCalled();
      expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    });

    it('reports the merged orphan a local cleanup left behind, without deleting it', async () => {
      // The composition this sweep exists for: cleanupMerged deletes the merged
      // LOCAL branch and leaves `origin/<branch>` behind, which the sweep — running
      // after it — then notices.
      git.getBranches.mockResolvedValue([
        { name: 'next/issue-1', isDefault: false, current: false, tracking: 'origin/next/issue-1', merged: true }
      ]);
      wt.listWorktrees.mockResolvedValue([]);
      execGh.mockResolvedValue('[]');
      git.hasBranchMergeEvidence.mockResolvedValue(true);
      mockRemote(lsRemote([['left/behind', 'sha-merged'], ['main', 'sha-main']]));

      const finished = vi.fn();
      dashboardEvents.once('leftover-branches:stale', finished);
      const res = await reconcile('/repo');
      dashboardEvents.off('leftover-branches:stale', finished);
      expect(finished).toHaveBeenCalledTimes(1);
      expect(res.cleaned).toEqual(['next/issue-1']);
      expect(res.orphanRemotes.reaped).toEqual([]);
      expect(res.orphanRemotes.reported).toEqual([{ branch: 'left/behind', reason: 'reap-disabled' }]);
      // Only the local half of the cleanup ran.
      expect(wt.deleteCompletedLocalBranch).toHaveBeenCalledWith('/repo', 'next/issue-1', RETIRE_HEAD, expect.objectContaining({ onRetired: expect.any(Function) }));
      expect(git.deleteBranch).not.toHaveBeenCalledWith('/repo', 'left/behind', { remote: true });
    });

    // getOriginInfo returns a fully-populated object with `hasOrigin: false` for an
    // origin-less repo — it does NOT return null — so a truthiness gate would run
    // the sweep anyway and log an ls-remote failure on every single cycle.
    it('skips the sweep on a repo whose origin-info says there is no origin', async () => {
      getOriginInfo.mockResolvedValue({
        hasOrigin: false, originUrl: null, host: null, owner: null, repo: null,
        fullName: null, isUpstream: false, isGithub: false, isFork: false
      });
      git.getBranches.mockResolvedValue([]);
      wt.listWorktrees.mockResolvedValue([]);
      mockRemote(lsRemote([['would/be/orphan', 'sha']]));

      const res = await reconcile('/repo');
      expect(res.orphanRemotes).toEqual({ reaped: [], reported: [] });
      expect(execGit).not.toHaveBeenCalledWith(
        expect.arrayContaining(['ls-remote']), expect.anything(), expect.anything()
      );
    });

    it('skips the sweep when origin-info could not be read at all', async () => {
      getOriginInfo.mockRejectedValue(new Error('not a git repo'));
      git.getBranches.mockResolvedValue([]);
      wt.listWorktrees.mockResolvedValue([]);

      const res = await reconcile('/repo');
      expect(res.orphanRemotes).toEqual({ reaped: [], reported: [] });
    });
  });
});
