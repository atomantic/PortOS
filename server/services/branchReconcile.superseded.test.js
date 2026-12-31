import { beforeEach, describe, expect, it, vi } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';

const externalProbe = vi.hoisted(() => vi.fn(async () => false));
vi.mock('../lib/processCwdProbe.js', async importOriginal => ({
  ...await importOriginal(), createProcessCwdProbe: () => externalProbe, probeProcessCwdInside: externalProbe,
}));
vi.mock('./branchReconcile/checkoutIdle.js', () => ({ checkoutIdleMs: vi.fn(async () => 2 * 24 * 60 * 60 * 1000) }));
import {
  cleanupMerged,
  describeIdleReconcilePark,
  execGh,
  execGit,
  formatInFlightForPrompt,
  git,
  gitFixtureResult,
  isMergedPrHeadMock,
  pinnedRef,
  reapSupersededBranches,
  reconcile,
  recordHeldCheckoutRetirement,
  recordWorkspaceCheckoutRetirement,
  RETIRE_HEAD,
  setWorktreeMtime,
  SUPERSEDED_UNMANAGED_IDLE_MS,
  tryReadFileMock,
  wt,
} from './fixtures/branchReconcile.testFixtures.js';
import { externalDetachedHasWork } from './branchReconcile/retireCheckouts.js';

// #3842 — a SUPERSEDED branch is left untouched by design and is never `isMerged`
// (its work landed on the default branch under other names), so nothing reaps it
// and every recheck paid a full coordinator run to re-derive the same verdict.
// Two branches in this install were analyzed sixteen times that way.
describe('reconcile — cached SUPERSEDED verdicts (#3842)', () => {
  const BRANCH = 'cos/task-x/agent-deadbeef';
  const WORKTREE = '/repo/data/cos/worktrees/agent-deadbeef';
  const DIRTY = ' M server/services/thing.js\n';

  // The abandoned-worktree shape: branch fully behind main, uncommitted work in a
  // dead agent's worktree, one collision path with the default branch.
  const setupAbandoned = ({ tip = RETIRE_HEAD, replacedByReachable = true, status = DIRTY } = {}) => {
    git.getBranches.mockResolvedValue([
      { name: BRANCH, tip, isDefault: false, current: false, tracking: 'origin/main', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([{ head: RETIRE_HEAD, path: WORKTREE, branch: `refs/heads/${BRANCH}` }]);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    execGit.mockImplementation(async (args) => {
      if (pinnedRef(args)) return { stdout: RETIRE_HEAD, exitCode: 0 };
      const [cmd] = args;
      if (cmd === 'rev-parse') return { stdout: `${tip}\n`, exitCode: 0 };
      if (cmd === 'merge-base' && args[1] === '--is-ancestor') {
        return { stdout: '', exitCode: replacedByReachable ? 0 : 1 };
      }
      if (cmd === 'merge-base') return { stdout: 'base000\n', exitCode: 0 };
      // `diff --name-only` on BOTH sides yields the same path → one collision.
      if (cmd === 'diff') return { stdout: 'server/services/thing.js\n', exitCode: 0 };
      if (cmd === 'rev-list') return { stdout: '301\t0\n', exitCode: 0 };
      // `status --porcelain` in the worktree.
      return { stdout: status, exitCode: 0 };
    });
  };

  const ledger = (over = {}) => JSON.stringify({
    version: 1,
    entries: [{
      branch: BRANCH,
      repoPath: '/repo',
      verdict: 'SUPERSEDED',
      tip: RETIRE_HEAD,
      dirtyPaths: ['server/services/thing.js'],
      collisionPaths: ['server/services/thing.js'],
      replacedBy: ['ffffff1'],
      replacedByNote: 'thing.js now exports doTheThing()',
      ...over
    }]
  });

  it('retains superseded unmerged work by default even with cleanup enabled', async () => {
    setupAbandoned();
    tryReadFileMock.mockResolvedValue(ledger());
    const res = await reconcile('/repo', { activeAgentIds: new Set() });
    expect(res.reapedSuperseded).toEqual([]);
    expect(res.superseded.map(entry => entry.branch)).toEqual([BRANCH]);
    expect(res.skipped).toContainEqual({ branch: BRANCH, reason: 'reap-superseded-disabled' });
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(wt.deleteCompletedLocalBranch).not.toHaveBeenCalled();
  });

  it('retains an explicitly opted-in superseded checkout whose head changes just before removal', async () => {
    setupAbandoned({ status: '' });
    tryReadFileMock.mockResolvedValue(ledger({ dirtyPaths: [] }));
    const original = { head: RETIRE_HEAD, path: WORKTREE, branch: `refs/heads/${BRANCH}` };
    const changed = { ...original, head: 'b'.repeat(40) };
    // Only the recheck made by the retirement's final `prepare` step sees the new head.
    wt.listWorktrees.mockImplementation(async () => [new Error().stack.includes('prepare') ? changed : original]);
    const res = await reconcile('/repo', { reapSuperseded: true, activeAgentIds: new Set() });
    expect(res.reapedSuperseded).toEqual([]);
    expect(res.skipped).toContainEqual({ branch: BRANCH, reason: 'worktree-holder-changed' });
    expect(wt.deleteCompletedLocalBranch).not.toHaveBeenCalled();
  });

  it('retains an explicitly opted-in superseded ref when its deletion lease fails', async () => {
    setupAbandoned({ status: '' });
    tryReadFileMock.mockResolvedValue(ledger({ dirtyPaths: [] }));
    wt.deleteCompletedLocalBranch.mockResolvedValue(false);
    const res = await reconcile('/repo', { reapSuperseded: true, activeAgentIds: new Set() });
    expect(res.reapedSuperseded).toEqual([]);
    expect(res.skipped).toContainEqual({ branch: BRANCH, reason: 'branch-ref-changed-or-delete-failed' });
    expect(wt.deleteCompletedLocalBranch).toHaveBeenCalledWith('/repo', BRANCH, RETIRE_HEAD, expect.objectContaining({ onRetired: expect.any(Function) }));
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });

  it('holds a verified-superseded branch whose worktree has uncommitted work, since nothing is copied first', async () => {
    setupAbandoned();
    tryReadFileMock.mockResolvedValue(ledger());
    const res = await reconcile('/repo', { reapSuperseded: true, activeAgentIds: new Set() });
    expect(res.reapedSuperseded).toEqual([]);
    expect(res.skipped).toContainEqual({ branch: BRANCH, reason: 'worktree-dirty' });
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(wt.deleteCompletedLocalBranch).not.toHaveBeenCalled();
  });

  it('reaps a branch with a fresh cached verdict', async () => {
    setupAbandoned({ status: '' });
    tryReadFileMock.mockResolvedValue(ledger({ dirtyPaths: [] }));

    const res = await reconcile('/repo', { reapSuperseded: true, activeAgentIds: new Set() });
    expect(res.inFlight).toEqual([]);
    // Reported under its own key, NOT `cleaned` — a superseded branch's work is
    // not on the default branch — and gone from the prompt's superseded block.
    expect(res.reapedSuperseded).toEqual([BRANCH]);
    expect(res.cleaned).not.toContain(BRANCH);
    expect(res.superseded).toEqual([]);
    expect(wt.deleteCompletedLocalBranch).toHaveBeenCalledWith('/repo', BRANCH, RETIRE_HEAD, expect.objectContaining({ onRetired: expect.any(Function) }));
  });

  // Verified-superseded work has already been replaced on the default branch.
  // Eligible clean checkouts must not be held back
  // by the human claim idle window, but explicit locks and active agents still hold.
  it('reaps a verified-superseded claim worktree even when inside the claim idle window', async () => {
    const CLAIM = 'claim/issue-5769';
    const CLAIM_TREE = '/repo/data/cos/worktrees/claim-issue-5769';
    git.getBranches.mockResolvedValue([
      { name: CLAIM, tip: RETIRE_HEAD, isDefault: false, current: false, tracking: null, merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([{ head: RETIRE_HEAD, path: CLAIM_TREE, branch: `refs/heads/${CLAIM}` }]);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    execGit.mockImplementation(async (args) => {
      if (pinnedRef(args)) return { stdout: RETIRE_HEAD, exitCode: 0 };
      const [cmd] = args;
      if (cmd === 'rev-parse') return { stdout: `${RETIRE_HEAD}\n`, exitCode: 0 };
      if (cmd === 'merge-base' && args[1] === '--is-ancestor') return { stdout: '', exitCode: 0 };
      if (cmd === 'merge-base') return { stdout: 'base000\n', exitCode: 0 };
      if (cmd === 'diff') return { stdout: 'server/services/thing.js\n', exitCode: 0 };
      if (cmd === 'rev-list') return { stdout: '600\t3\n', exitCode: 0 };
      return { stdout: '', exitCode: 0 };  // clean worktree
    });
    setWorktreeMtime(Date.now());  // claimed minutes ago, not abandoned
    tryReadFileMock.mockResolvedValue(JSON.stringify({
      version: 1,
      entries: [{
        branch: CLAIM, repoPath: '/repo', verdict: 'SUPERSEDED', tip: RETIRE_HEAD,
        dirtyPaths: [], collisionPaths: ['server/services/thing.js'], replacedBy: ['ffffff1']
      }]
    }));

    const res = await reconcile('/repo', { reapSuperseded: true, activeAgentIds: new Set() });
    expect(wt.forceRemoveWorktreeDir).toHaveBeenCalledWith('/repo', CLAIM_TREE, expect.anything());
    expect(wt.deleteCompletedLocalBranch).toHaveBeenCalledWith('/repo', CLAIM, RETIRE_HEAD, expect.objectContaining({ onRetired: expect.any(Function) }));
    expect(res.reapedSuperseded).toEqual([CLAIM]);
    expect(res.superseded).toEqual([]);
  });

  it('holds the reap of a superseded branch when the worktree is locked', async () => {
    const CLAIM = 'claim/issue-5769';
    const CLAIM_TREE = '/repo/data/cos/worktrees/claim-issue-5769';
    const superseded = [{
      branch: CLAIM,
      tip: RETIRE_HEAD,
      worktreePath: CLAIM_TREE,
      worktreeLocked: true,
      dirtyPaths: [],
      verdict: {
        branch: CLAIM, repoPath: '/repo', verdict: 'SUPERSEDED', tip: RETIRE_HEAD,
        dirtyPaths: [], collisionPaths: ['server/services/thing.js'], replacedBy: ['ffffff1']
      }
    }];

    const res = await reapSupersededBranches('/repo', 'main', superseded, { activeAgentIds: new Set() });
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
    expect(res.held.map((b) => b.branch)).toEqual([CLAIM]);
    expect(res.skipped.find((sk) => sk.branch === CLAIM)?.reason).toBe('worktree-locked');
  });

  // A verified-superseded branch whose worktree lives OUTSIDE the managed roots
  // (an agent's `/tmp` checkout) used to be held with
  // 'worktree-unmanaged-location' on every cycle — a hold nothing ever lifts,
  // so the coordinator was told "PortOS reaps it" about a branch PortOS never
  // would. The verdict and a clean tree are the independent proof #10270's
  // location gate lacks; a short idle floor covers a process still in the tree.
  it('reaps a superseded branch from an unmanaged location once its worktree has sat idle', async () => {
    const TMP_TREE = '/private/tmp/portos-deep-oversized-order';
    wt.listWorktrees.mockResolvedValue([{ head: RETIRE_HEAD, path: TMP_TREE, branch: `refs/heads/${BRANCH}` }]);
    const verdict = {
      branch: BRANCH, repoPath: '/repo', verdict: 'SUPERSEDED', tip: RETIRE_HEAD,
      dirtyPaths: [], collisionPaths: ['server/services/thing.js'], replacedBy: ['ffffff1']
    };
    const entry = (worktreeAgeMs) => ({ branch: BRANCH, tip: RETIRE_HEAD, worktreePath: TMP_TREE, worktreeLocked: false, worktreeAgeMs, dirtyPaths: [], verdict });

    const young = await reapSupersededBranches('/repo', 'main', [entry(5 * 60 * 1000)], { activeAgentIds: new Set() });
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(young.reaped).toEqual([]);
    const hold = young.skipped.find((sk) => sk.branch === BRANCH);
    expect(hold.reason).toBe('worktree-unmanaged-location');
    // The hold lifts on a clock, so the park can wake for it instead of waiting out a recheck.
    expect(Date.parse(hold.retryAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(hold.retryAt)).toBeLessThanOrEqual(Date.now() + SUPERSEDED_UNMANAGED_IDLE_MS);
    // The held entry names its own hold, so the prompt and the park log can too.
    expect(young.held[0]).toMatchObject({ branch: BRANCH, holdReason: 'worktree-unmanaged-location', holdRetryAt: hold.retryAt });

    const idle = await reapSupersededBranches('/repo', 'main', [entry(SUPERSEDED_UNMANAGED_IDLE_MS)], { activeAgentIds: new Set() });
    expect(wt.forceRemoveWorktreeDir).toHaveBeenCalledWith('/repo', TMP_TREE, expect.anything());
    expect(wt.deleteCompletedLocalBranch).toHaveBeenCalledWith('/repo', BRANCH, RETIRE_HEAD, expect.objectContaining({ onRetired: expect.any(Function) }));
    expect(idle.reaped).toEqual([BRANCH]);
    expect(idle.held).toEqual([]);
  });

  it('retires a clean external checkout without a PR or readable checkout age', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGit.mockImplementation(gitFixtureResult('', 0));
    const path = '/private/tmp/portos-next-2190';
    const res = await cleanupMerged('/repo', 'main', [{
      branch: 'next/issue-2190', worktreePath: path, worktreeAgeMs: null,
    }]);
    expect(res.cleaned).toEqual(['next/issue-2190']);
    expect(res.skipped).toEqual([]);
    expect(wt.forceRemoveWorktreeDir).toHaveBeenCalledWith('/repo', path, expect.any(Object));
    expect(wt.deleteCompletedLocalBranch).toHaveBeenCalledWith('/repo', 'next/issue-2190', RETIRE_HEAD, expect.any(Object));
    expect(isMergedPrHeadMock).not.toHaveBeenCalled();
  });

  it.each([
    ['locked', { worktreeLocked: true }, new Set(), '', 'worktree-locked'],
    ['active', {}, new Set(['agent-external']), '', 'worktree-active-agent'],
    ['unknown liveness', {}, null, '', 'worktree-agent-liveness-unknown'],
    ['dirty', {}, new Set(), '?? unfinished.txt', 'worktree-dirty'],
  ])('retains an external checkout that is %s', async (_label, fields, activeAgentIds, status, reason) => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGit.mockImplementation(gitFixtureResult(status, 0));
    const path = '/private/tmp/agent-external';
    const res = await cleanupMerged('/repo', 'main', [{
      branch: 'next/issue-2190', worktreePath: path, ...fields,
    }], { activeAgentIds });
    expect(res.cleaned).toEqual([]);
    expect(res.skipped).toEqual([expect.objectContaining({ branch: 'next/issue-2190', path, reason })]);
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(wt.deleteCompletedLocalBranch).not.toHaveBeenCalled();
  });

  it('holds the reap of a superseded branch when an active CoS agent is running in it', async () => {
    const superseded = [{
      branch: BRANCH,
      tip: RETIRE_HEAD,
      worktreePath: WORKTREE,
      worktreeLocked: false,
      dirtyPaths: ['server/services/thing.js'],
      verdict: {
        branch: BRANCH, repoPath: '/repo', verdict: 'SUPERSEDED', tip: RETIRE_HEAD,
        dirtyPaths: ['server/services/thing.js'], collisionPaths: ['server/services/thing.js'], replacedBy: ['ffffff1']
      }
    }];

    const res = await reapSupersededBranches('/repo', 'main', superseded, { activeAgentIds: new Set(['agent-deadbeef']) });
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
    expect(res.held.map((b) => b.branch)).toEqual([BRANCH]);
    expect(res.skipped.find((sk) => sk.branch === BRANCH)?.reason).toBe('worktree-active-agent');
  });

  // `cleanupMerged` means "delete branches whose work is already on main". This
  // deletes branches whose work is NOT, so it gets its own switch for a caller
  // (repoSync) whose toggle never meant that.
  it('is refusable on its own, without turning off merged cleanup', async () => {
    setupAbandoned();
    tryReadFileMock.mockResolvedValue(ledger());

    const res = await reconcile('/repo', { reapSuperseded: false, activeAgentIds: new Set() });
    expect(git.deleteBranch).not.toHaveBeenCalled();
    expect(res.reapedSuperseded).toEqual([]);
    expect(res.skipped).toContainEqual({ branch: BRANCH, reason: 'reap-superseded-disabled' });
  });

  it('reports but never reaps with cleanup disabled', async () => {
    setupAbandoned();
    tryReadFileMock.mockResolvedValue(ledger());

    const res = await reconcile('/repo', { cleanup: false, activeAgentIds: new Set() });
    expect(git.deleteBranch).not.toHaveBeenCalled();
    expect(res.skipped).toContainEqual({ branch: BRANCH, reason: 'reap-superseded-disabled' });
    expect(res.superseded.map((b) => b.branch)).toEqual([BRANCH]);
  });

  // Cross-version: this install's ledger predates classifyWorktreeDirt subtracting
  // PortOS's own runtime scratch, so its recorded dirtyPaths list it while the live
  // side no longer does. Both the partition and the reap must subtract it — a raw
  // compare in either one strands the branch it was written to retire.
  it('reaps a verdict recorded before the scratch subtraction shipped', async () => {
    setupAbandoned({ status: '?? PORTOS_PUBLIC_REVIEW_INPUT.json\n' });
    tryReadFileMock.mockResolvedValue(ledger({
      dirtyPaths: ['PORTOS_PUBLIC_REVIEW_INPUT.json']
    }));

    const res = await reconcile('/repo', { reapSuperseded: true, activeAgentIds: new Set() });
    expect(res.reapedSuperseded).toEqual([BRANCH]);
    expect(res.skipped).not.toContainEqual(
      expect.objectContaining({ branch: BRANCH, reason: 'verdict-does-not-match-branch' })
    );
  });

  it('holds a branch whose verdict names a genuinely different change set', async () => {
    setupAbandoned();
    tryReadFileMock.mockResolvedValue(ledger());
    // Freshness passed on the gathered entry, but the entry handed to the reap
    // disagrees with its own verdict — the contract check a direct caller needs.
    const { reapSupersededBranches } = await import('./branchReconcile.js');
    const out = await reapSupersededBranches('/repo', 'main', [{
      branch: BRANCH, tip: RETIRE_HEAD, worktreePath: WORKTREE, dirtyPaths: ['other.js'],
      verdict: { tip: RETIRE_HEAD, dirtyPaths: ['server/services/thing.js'] }
    }], { activeAgentIds: new Set() });
    expect(out.reaped).toEqual([]);
    expect(out.skipped).toEqual([{ branch: BRANCH, reason: 'verdict-does-not-match-branch' }]);
  });

  it('re-analyzes when the branch tip moved', async () => {
    setupAbandoned({ tip: 'bbbbbbb' });
    tryReadFileMock.mockResolvedValue(ledger());

    const res = await reconcile('/repo', { reapSuperseded: true, activeAgentIds: new Set() });
    expect(res.inFlight.map((i) => i.branch)).toEqual([BRANCH]);
    expect(res.superseded).toEqual([]);
  });

  it('re-analyzes when the uncommitted change set moved', async () => {
    // An ABANDONED_WIP branch's entire deliverable is its dirty tree, so a tip SHA
    // alone would not notice a human editing the worktree.
    setupAbandoned();
    tryReadFileMock.mockResolvedValue(ledger({ dirtyPaths: ['server/services/other.js'] }));

    const res = await reconcile('/repo', { reapSuperseded: true, activeAgentIds: new Set() });
    expect(res.inFlight.map((i) => i.branch)).toEqual([BRANCH]);
    expect(res.superseded).toEqual([]);
  });

  it('re-analyzes when a recorded collision path stopped colliding', async () => {
    setupAbandoned();
    tryReadFileMock.mockResolvedValue(ledger({ collisionPaths: ['server/services/thing.js', 'server/services/restored.js'] }));

    const res = await reconcile('/repo', { reapSuperseded: true, activeAgentIds: new Set() });
    expect(res.inFlight.map((i) => i.branch)).toEqual([BRANCH]);
  });

  it('re-analyzes when what superseded the branch was reverted off the default branch', async () => {
    setupAbandoned({ replacedByReachable: false });
    tryReadFileMock.mockResolvedValue(ledger());

    const res = await reconcile('/repo', { reapSuperseded: true, activeAgentIds: new Set() });
    expect(res.inFlight.map((i) => i.branch)).toEqual([BRANCH]);
    expect(res.superseded).toEqual([]);
  });

  it('fails open on a malformed ledger rather than hiding the branch', async () => {
    setupAbandoned();
    tryReadFileMock.mockResolvedValue('{ not json');

    const res = await reconcile('/repo', { reapSuperseded: true, activeAgentIds: new Set() });
    expect(res.inFlight.map((i) => i.branch)).toEqual([BRANCH]);
  });

  // One ledger serves every managed app; `feature/x` in two apps is two branches.
  it('ignores a verdict recorded against a different app\'s repo', async () => {
    setupAbandoned();
    tryReadFileMock.mockResolvedValue(ledger({ repoPath: '/some/other-app' }));

    const res = await reconcile('/repo', { reapSuperseded: true, activeAgentIds: new Set() });
    expect(res.inFlight.map((i) => i.branch)).toEqual([BRANCH]);
    expect(res.superseded).toEqual([]);
  });
});

// PortOS materializes the public-review bundle INTO the worktree it hands a
// reviewer model, and nothing ever commits it. Counted as uncommitted work, a
// worktree holding only that read as ABANDONED_WIP forever: cleanupMerged
// refused to delete a dirty tree, and every pass instead spent a coordinator run
// that came back "no real work product, a human should discard it".
describe('reconcile — detached-HEAD worktrees (#10825)', () => {
  const MAIN = { path: '/repo', head: 'aaa111', branch: 'refs/heads/main' };
  const detachedTree = (path, extra = {}) => ({ path, head: 'bbb222', detached: true, ...extra });
  // Only the ancestry probe cares about argv; status reads clean unless a test says otherwise.
  const stubGit = ({ merged = true, dirty = false } = {}) => execGit.mockImplementation(async (args) => {
      if (pinnedRef(args)) return { stdout: RETIRE_HEAD, exitCode: 0 };
    if (args[0] === 'merge-base') return { stdout: '', exitCode: merged ? 0 : 1 };
    if (args[0] === 'symbolic-ref') return { stdout: '', exitCode: 1 };
    if (args[0] === 'rev-parse') return { stdout: 'bbb222\n', exitCode: 0 };
    if (args[0] === 'status') return { stdout: dirty ? ' M src/a.js\n' : '', exitCode: 0 };
    return { stdout: '', exitCode: 0 };
  });

  beforeEach(() => {
    git.getBranches.mockResolvedValue([]);
    execGh.mockResolvedValue('[]');
  });

  it('removes a clean managed detached tree at a merged commit and lists it in cleaned', async () => {
    const path = '/repo/data/cos/worktrees/agent-1234abcd';
    wt.listWorktrees.mockResolvedValue([MAIN, detachedTree(path)]);
    stubGit();
    const res = await reconcile('/repo');
    expect(res.cleaned).toContain(path);
    expect(wt.forceRemoveWorktreeDir).toHaveBeenCalledWith('/repo', path, expect.any(Object));
    expect(res.detachedWorktrees).toEqual([]);
  });

  it('settles a removed detached tree with a checkout-only receipt that never claims a branch deletion', async () => {
    const path = '/repo/data/cos/worktrees/agent-1234abcd';
    wt.listWorktrees.mockResolvedValue([MAIN, detachedTree(path)]);
    stubGit();
    const res = await reconcile('/repo', { appId: 'app-1' });
    expect(res.cleaned).toContain(path);
    expect(recordHeldCheckoutRetirement).toHaveBeenCalledWith('app-1', expect.objectContaining({
      path, head: 'bbb222', branchDeleted: false, checkoutOnly: true,
    }));
    expect(recordHeldCheckoutRetirement.mock.calls[0][1]).not.toHaveProperty('branch');
  });

  it('settles only a stored inventory row when no managed app is known', async () => {
    const path = '/repo/data/cos/worktrees/agent-1234abcd';
    wt.listWorktrees.mockResolvedValue([MAIN, detachedTree(path)]);
    stubGit();
    const res = await reconcile('/repo');
    expect(res.cleaned).toContain(path);
    expect(recordHeldCheckoutRetirement).not.toHaveBeenCalled();
    expect(recordWorkspaceCheckoutRetirement).toHaveBeenCalledWith('/repo', expect.objectContaining({ path, checkoutOnly: true, branchDeleted: false }));
  });

  it('reports a removed detached tree as cleaned when its display-history write is rejected', async () => {
    const path = '/repo/data/cos/worktrees/agent-1234abcd';
    wt.listWorktrees.mockResolvedValue([MAIN, detachedTree(path)]);
    stubGit();
    recordHeldCheckoutRetirement.mockRejectedValueOnce(new Error('synthetic history persistence failure'));
    const res = await reconcile('/repo', { appId: 'app-1' });
    expect(res.cleaned).toContain(path);
    expect(res.detachedWorktrees).not.toContainEqual(expect.objectContaining({ path }));
  });

  it.each([
    ['locked', { locked: true }, false, 'worktree-locked'],
    ['dirty', {}, true, 'worktree-dirty'],
  ])('holds a %s managed detached tree with its worktree-* reason', async (_name, extra, dirty, reason) => {
    const path = '/repo/data/cos/worktrees/some-tree';
    wt.listWorktrees.mockResolvedValue([MAIN, detachedTree(path, extra)]);
    stubGit({ dirty });
    const res = await reconcile('/repo');
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(res.skipped).toContainEqual(expect.objectContaining({ path, reason, detached: true }));
    expect(res.detachedWorktrees).toContainEqual(expect.objectContaining({ path, reason }));
    // Not double-counted as a merged BRANCH held back.
    expect(describeIdleReconcilePark(res.skipped, []).heldBackMerged).toEqual([]);
  });

  it('holds a managed tree owned by a live agent', async () => {
    const path = '/repo/data/cos/worktrees/agent-1234abcd';
    wt.listWorktrees.mockResolvedValue([MAIN, detachedTree(path)]);
    stubGit();
    const res = await reconcile('/repo', { activeAgentIds: new Set(['agent-1234abcd']) });
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(res.skipped[0]).toMatchObject({ path, detached: true, reason: expect.stringMatching(/^worktree-/) });
  });

  it('reports, never removes, a detached tree outside the managed roots — and renders it for the coordinator', async () => {
    const path = '/tmp/example-validation-tree';
    wt.listWorktrees.mockResolvedValue([MAIN, detachedTree(path)]);
    stubGit();
    const res = await reconcile('/repo');
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(res.cleaned).toEqual([]);
    expect(res.skipped).toEqual([]);
    expect(res.detachedWorktrees).toEqual([expect.objectContaining({ path, managed: false, reason: 'worktree-unmanaged-location' })]);
    const prompt = await formatInFlightForPrompt([], { defaultBranch: 'main', detachedWorktrees: res.detachedWorktrees });
    expect(prompt).toContain(path);
    expect(prompt).toContain('retain this unmanaged checkout');
    expect(prompt).not.toContain('git worktree remove');
  });

  it('retires inactive integrated Antigravity and Codex detached checkouts without force', async () => {
    externalProbe.mockResolvedValue(false);
    const paths = [join(homedir(), '.gemini', 'antigravity-cli', 'worktrees', 'run-id', 'subagent-fix'),
      join(homedir(), '.codex', 'worktrees', 'abcd', 'example-repo')];
    wt.listWorktrees.mockResolvedValue([MAIN, ...paths.map(path => detachedTree(path))]);
    stubGit();
    const res = await reconcile('/repo');
    expect(res.detachedWorktrees).toEqual([]);
    for (const path of paths) {
      expect(res.cleaned).toContain(path);
      expect(wt.forceRemoveWorktreeDir).toHaveBeenCalledWith('/repo', path, expect.objectContaining({ force: false }));
    }
  });

  it('holds an external checkout that becomes occupied immediately before removal', async () => {
    const path = join(homedir(), '.gemini', 'antigravity-cli', 'worktrees', 'run-id', 'subagent-fix');
    wt.listWorktrees.mockResolvedValue([MAIN, detachedTree(path)]);
    stubGit();
    externalProbe.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const res = await reconcile('/repo');
    expect(res.detachedWorktrees).toContainEqual(expect.objectContaining({ path, reason: 'checkout-process-active' }));
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
  });

  it('preserves ignored data and every non-ignored edit in foreign trees', async () => {
    expect(await externalDetachedHasWork(null)).toBeNull();
    expect(await externalDetachedHasWork('')).toBe(false);
    expect(await externalDetachedHasWork('!! node_modules/\0!! admin/dist/\0')).toBe(true);
    expect(await externalDetachedHasWork('!! config/.env\0')).toBe(true);
    expect(await externalDetachedHasWork(' M package-lock.json\0')).toBe(true);
    expect(await externalDetachedHasWork('?? node_modules\0')).toBe(true);
  });

  it('does not remove a tree whose HEAD moved onto a branch after the gather', async () => {
    wt.listWorktrees.mockResolvedValue([MAIN, detachedTree('/repo/data/cos/worktrees/agent-1234abcd')]);
    stubGit();
    const detachedStub = execGit.getMockImplementation();
    execGit.mockImplementation(async (args, ...rest) => args[0] === 'symbolic-ref'
      ? { stdout: 'refs/heads/feature/x\n', exitCode: 0 }
      : detachedStub(args, ...rest));
    const res = await reconcile('/repo');
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(res.cleaned).toEqual([]);
  });

  it('never gathers the main checkout or a detached tree at unmerged commits', async () => {
    wt.listWorktrees.mockResolvedValue([
      { path: '/repo', head: 'aaa111', detached: true },
      detachedTree('/repo/data/cos/worktrees/unmerged-work'),
    ]);
    stubGit({ merged: false });
    const res = await reconcile('/repo');
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(res.detachedWorktrees).toEqual([]);
    expect(res.skipped).toEqual([]);
    expect(res.worktreeInventory).toEqual([expect.objectContaining({ detached: true, reason: 'worktree-detached-head-not-verified' })]);
  });
});

describe('reconcile — a worktree holding only PortOS runtime scratch', () => {
  const BRANCH = 'cos/app-improve-pr-reviewer-x/agent-985a8c77';
  const WORKTREE = '/repo/data/cos/worktrees/agent-985a8c77';

  const setup = (porcelain) => {
    git.getBranches.mockResolvedValue([
      { name: BRANCH, isDefault: false, current: false, tracking: null, merged: true }
    ]);
    wt.listWorktrees.mockResolvedValue([{ head: RETIRE_HEAD, path: WORKTREE, branch: `refs/heads/${BRANCH}` }]);
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGit.mockImplementation(async (args) => {
      if (pinnedRef(args)) return { stdout: RETIRE_HEAD, exitCode: 0 };
      if (args[0] === 'rev-list') return { stdout: '114\t0\n', exitCode: 0 };
      if (args[0] === 'status') return { stdout: porcelain, exitCode: 0 };
      return { stdout: '', exitCode: 0 };
    });
  };

  it('reaps it instead of dispatching an agent to look at it', async () => {
    setup('?? PORTOS_PUBLIC_REVIEW_INPUT.json\n?? .portos-public-review/\n');

    const res = await reconcile('/repo', { activeAgentIds: new Set() });
    expect(res.inFlight).toEqual([]);
    expect(res.cleaned).toContain(BRANCH);
    expect(wt.forceRemoveWorktreeDir).toHaveBeenCalledWith('/repo', WORKTREE, expect.anything());
    expect(wt.deleteCompletedLocalBranch).toHaveBeenCalledWith('/repo', BRANCH, RETIRE_HEAD, expect.objectContaining({ onRetired: expect.any(Function) }));
  });

  it('still holds a worktree carrying one real change alongside the scratch', async () => {
    setup('?? PORTOS_PUBLIC_REVIEW_INPUT.json\n M server/services/thing.js\n');

    const res = await reconcile('/repo', { activeAgentIds: new Set() });
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
    // The real change makes it ABANDONED_WIP — dispatched to an agent, not reaped —
    // and the scratch is subtracted from the change set the agent is pointed at.
    expect(res.inFlight.map((b) => b.branch)).toEqual([BRANCH]);
    expect(res.inFlight[0].dirtyPaths).toEqual(['server/services/thing.js']);
  });
});
