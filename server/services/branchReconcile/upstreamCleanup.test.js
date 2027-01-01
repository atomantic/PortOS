import { describe, it, expect, vi, beforeEach } from 'vitest';
const mocks = vi.hoisted(() => ({
  resolveAppContributionTarget: vi.fn(), readContributionRuntimeBranches: vi.fn(), readRepoBranchSnapshot: vi.fn(),
  resolveForgeExecOptions: vi.fn(), execGh: vi.fn(), getAppById: vi.fn(), cleanupMerged: vi.fn(),
  gatherRecoveryWorktrees: vi.fn(), readClaimOwnershipAgents: vi.fn(), getOriginInfo: vi.fn(), readPendingMergeBranches: vi.fn(),
}));
vi.mock('../managedAppRepositories.js', () => ({ resolveAppContributionTarget: mocks.resolveAppContributionTarget,
  configuredRuntimeBranch: vi.fn(), isBranchName: branch => Boolean(branch) }));
vi.mock('../upstreamContributionFollowUp.js', async importOriginal => ({
  ...await importOriginal(), readContributionRuntimeBranches: mocks.readContributionRuntimeBranches,
}));
vi.mock('../repoBranchSnapshot.js', () => ({ readRepoBranchSnapshot: mocks.readRepoBranchSnapshot, repoObservationEnv: () => ({}) }));
vi.mock('../forgeExecOptions.js', () => ({ resolveForgeExecOptions: mocks.resolveForgeExecOptions }));
vi.mock('../github/ghCli.js', () => ({ execGh: mocks.execGh }));
vi.mock('../reconcileOwnership.js', () => ({ readPendingMergeBranches: mocks.readPendingMergeBranches }));
vi.mock('../apps.js', () => ({ getAppById: mocks.getAppById }));
vi.mock('../cos/cosClaimOwnership.js', () => ({ readClaimOwnershipAgents: mocks.readClaimOwnershipAgents }));
vi.mock('../../lib/gitRemote.js', () => ({ getOriginInfo: mocks.getOriginInfo }));
vi.mock('../../lib/git/runningCheckoutGuard.js', () => ({ runningCheckoutRefusal: () => null }));
vi.mock('./retireCheckouts.js', () => ({ cleanupMerged: mocks.cleanupMerged, gatherRecoveryWorktrees: mocks.gatherRecoveryWorktrees,
  gatherDetachedWorktrees: vi.fn(), reapDetachedWorktrees: vi.fn(), externalDetachedHasWork: vi.fn(), worktreeAgeMs: vi.fn() }));
import { contributionDisposition, reconcileUpstream } from './upstreamCleanup.js';
const tip = 'a'.repeat(40);
const target = { origin: { repositoryId: 1, fullName: 'example/fork', owner: 'example', branch: 'main', host: 'github.com' },
  upstream: { repositoryId: 2, fullName: 'upstream/widget', branch: 'main', apiHost: 'github.com', webHost: 'github.com' } };
const app = { id: 'example', repoPath: '/fixture/repo', contributionMode: 'upstream' };
const pr = { number: 7, state: 'closed', head: { ref: 'fix/widget', sha: tip, repo: { id: 1, full_name: 'example/fork' } },
  base: { ref: 'main', repo: { id: 2, full_name: 'upstream/widget' } }, merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: 'b'.repeat(40) };
describe('exact upstream contribution retirement', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.resolveAppContributionTarget.mockResolvedValue(target);
    mocks.readContributionRuntimeBranches.mockResolvedValue(['runtime']);
    mocks.readRepoBranchSnapshot.mockResolvedValue({ branches: ['main', 'runtime', 'fix/widget', 'fix/local'].map(name => ({ name, tip })), worktrees: [{ path: '/fixture/repo', branch: 'refs/heads/runtime' }] });
    mocks.resolveForgeExecOptions.mockResolvedValue({ cwd: app.repoPath, env: {} });
    mocks.execGh.mockImplementation(async args => JSON.stringify(args.at(-1).includes('fix%2Fwidget') ? [pr] : []));
    mocks.getAppById.mockResolvedValue(app);
    mocks.getOriginInfo.mockResolvedValue({ fullName: 'example/fork', host: 'github.com' });
    mocks.readClaimOwnershipAgents.mockResolvedValue([]);
    mocks.readPendingMergeBranches.mockResolvedValue(undefined);
    mocks.gatherRecoveryWorktrees.mockResolvedValue([]);
    mocks.cleanupMerged.mockResolvedValue({ cleaned: ['fix/widget'], skipped: [] });
  });
  it('requires exact upstream head, repo IDs, default base, and actual merge even for squash', () => {
    expect(contributionDisposition([pr], target, 'fix/widget', tip).merged).toBe(true);
    for (const row of [
      { ...pr, merged_at: null }, { ...pr, head: { ...pr.head, sha: 'c'.repeat(40) } },
      { ...pr, head: { ...pr.head, repo: { ...pr.head.repo, id: 999 } } },
      { ...pr, base: { ...pr.base, ref: 'other' } }, { ...pr, base: { ...pr.base, repo: { ...pr.base.repo, id: 999 } } },
    ]) expect(contributionDisposition([row], target, 'fix/widget', tip).merged).toBeUndefined();
    expect(contributionDisposition([pr, { ...pr, number: 8, state: 'open' }], target, 'fix/widget', tip).reason).toBe('upstream-pr-awaiting-maintainer');
    expect(contributionDisposition(null, target, 'fix/widget', tip).reason).toBe('upstream-pr-state-unavailable');
    expect(contributionDisposition(Array(100).fill(pr), target, 'fix/widget', tip).merged).toBeUndefined();
  });
  it('never inspects runtime/default as contributions; only exact merged head can retire', async () => {
    const result = await reconcileUpstream(app);
    expect(result).toMatchObject({ upstreamCleanupOnly: true, cleaned: ['fix/widget'], inFlight: [],
      skipped: [{ branch: 'fix/local', reason: 'upstream-contribution-unverified' }], orphanRemotes: { reaped: [] } });
    expect(mocks.cleanupMerged).toHaveBeenCalledTimes(1);
    const [repo, head, rows, options] = mocks.cleanupMerged.mock.calls[0];
    expect([repo, head, rows[0].branch, options.manualReconcile]).toEqual([app.repoPath, tip, 'fix/widget', false]);
    expect(await options.upstreamRetirementGuard(tip, null)).toBeNull();
    expect(await options.upstreamRetirementGuard('d'.repeat(40), null)).toBe('branch-head-changed');
    expect(await options.upstreamRetirementGuard(tip, '/external/checkout')).toBe('worktree-unmanaged-location');
    mocks.execGh.mockResolvedValueOnce(JSON.stringify([pr, { ...pr, number: 8, state: 'open' }]));
    expect(await options.upstreamRetirementGuard(tip, null)).toBe('upstream-pr-awaiting-maintainer');
    mocks.resolveAppContributionTarget.mockResolvedValueOnce({ ...target, upstream: { ...target.upstream, repositoryId: 42 } });
    expect(await options.upstreamRetirementGuard(tip, null)).toBe('upstream-contribution-target-changed');
    mocks.readPendingMergeBranches.mockResolvedValueOnce(new Set(['fix/widget']));
    expect(await options.upstreamRetirementGuard(tip, null)).toBe('pending-merge-owner');
    mocks.readContributionRuntimeBranches.mockResolvedValue(['fix/widget']);
    expect(await options.upstreamRetirementGuard(tip, null)).toBe('protected-branch');
  });
  it('read-only refresh and queued owners never retire merged branches', async () => {
    expect((await reconcileUpstream(app, { cleanup: false })).skipped[0].reason).toBe('cleanup-disabled');
    expect((await reconcileUpstream(app, { pendingMergeBranches: new Set(['fix/widget']) })).skipped[0].reason).toBe('pending-merge-owner');
    expect(mocks.cleanupMerged).not.toHaveBeenCalled();
  });
});
