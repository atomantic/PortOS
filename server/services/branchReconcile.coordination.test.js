import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetForgeNoAccessLog,
  actionableSignature,
  classifyBranch,
  classifyBranches,
  cleanupMerged,
  describeIdleReconcilePark,
  desiredEndState,
  ensureForgeReachableMock,
  execGh,
  execGit,
  formatInFlightForPrompt,
  gatherBranchState,
  getIssueDispatchHintMock,
  getOriginInfo,
  git,
  gitFixtureResult,
  hasCompletedCheckoutEvidence,
  listRemoteHeads,
  markHostShuttingDown,
  PINNED_ENV,
  pinnedRef,
  reconcile,
  resetHostShutdownFlagForTests,
  resolveForgeExecOptionsMock,
  RETIRE_HEAD,
  setWorktreeMtime,
  wt,
} from './fixtures/branchReconcile.testFixtures.js';

// #3358 — an unreachable forge must read as "we could not ask", never as
// "this branch has no PR". Concluding the latter is what turned a firewalled
// `gh` into a NEEDS_PR list the coordinator would act on by opening duplicate
// PRs on top of the ones that already exist.
describe('unreachable forge (#3358)', () => {
  it('classifies a pushed branch as WIP — never NEEDS_PR — when PR state is unknown', () => {
    const branch = { isMerged: false, worktreeDirty: false, hasUpstream: true, openPr: null };
    expect(classifyBranch(branch)).toBe('NEEDS_PR');
    expect(classifyBranch({ ...branch, prStateUnavailable: true })).toBe('WIP');
  });

  it('still reports MERGED when PR state is unknown — that verdict is pure git truth', () => {
    expect(classifyBranch({ isMerged: true, hasUpstream: true, openPr: null, prStateUnavailable: true })).toBe('MERGED');
  });

  it('marks every gathered branch prStateUnavailable when gh pr list fails', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-1', isDefault: false, current: false, tracking: 'origin/claim/issue-1', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    execGh.mockRejectedValue(new Error('connect: bad file descriptor'));
    git.hasBranchMergeEvidence.mockResolvedValue(false);

    const inputs = await gatherBranchState('/repo', { defaultBranch: 'main' });
    expect(inputs[0].prStateUnavailable).toBe(true);
    expect(classifyBranches(inputs)[0].state).toBe('WIP');
  });

  it('leaves prStateUnavailable false when gh answers with an empty list', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-1', isDefault: false, current: false, tracking: 'origin/claim/issue-1', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    execGh.mockResolvedValue('[]');
    git.hasBranchMergeEvidence.mockResolvedValue(false);

    const inputs = await gatherBranchState('/repo', { defaultBranch: 'main' });
    expect(inputs[0].prStateUnavailable).toBe(false);
    expect(classifyBranches(inputs)[0].state).toBe('NEEDS_PR');
  });

  it('surfaces a mid-cycle gh failure as prStateUnavailable so the caller retries instead of parking', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-1', isDefault: false, current: false, tracking: 'origin/claim/issue-1', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    execGh.mockRejectedValue(new Error('connect: bad file descriptor'));
    git.hasBranchMergeEvidence.mockResolvedValue(false);

    const res = await reconcile('/repo');
    // The probe passed, so the cycle ran — but the in-flight set is empty for a
    // reason that says nothing about the repo, and parking on it would sit out a
    // full recheck cadence.
    expect(res.forgeUnavailable).toBeUndefined();
    expect(res.prStateUnavailable).toBe(true);
    expect(res.inFlight).toEqual([]);
  });

  it('opts the `gh pr list` read into execGh\'s consecutive-failure backoff, keyed by repo spec', async () => {
    // The actual backoff/cooldown mechanics live in execGh itself (github.js,
    // mocked wholesale here) so every polling caller shares one implementation —
    // this only proves branch-reconcile hands it the right key. See
    // github.test.js for the backoff behavior itself.
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-1', isDefault: false, current: false, tracking: 'origin/claim/issue-1', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    execGh.mockResolvedValue('[]');

    await reconcile('/repo');

    const [, , options] = execGh.mock.calls.find(([callArgs]) => callArgs[0] === 'pr' && callArgs[1] === 'list');
    expect(options).toMatchObject({ backoffKey: 'github.com/atomantic/PortOS' });
  });

  it('reuses the successful origin read for PR state instead of reopening a fail-closed gap', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-1', isDefault: false, current: false, tracking: 'origin/claim/issue-1', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    execGit.mockImplementation(async (args) => pinnedRef(args) ? { stdout: RETIRE_HEAD, exitCode: 0 } : args[0] === 'ls-remote'
      ? { stdout: 'sha\trefs/heads/claim/issue-1\n', exitCode: 0 }
      : { stdout: '', exitCode: 0 });
    execGh.mockResolvedValue(JSON.stringify([
      { number: 1, headRefName: 'claim/issue-1', mergeable: 'MERGEABLE', isDraft: false, url: 'https://example.com/pr/1' }
    ]));
    const origin = { hasOrigin: true, isGithub: true, host: 'github.com', fullName: 'example/portos' };
    getOriginInfo.mockResolvedValueOnce(origin).mockRejectedValueOnce(new Error('origin read blipped'));

    const res = await reconcile('/repo');

    expect(res.inFlight.map(({ branch, state }) => [branch, state]))
      .toEqual([['claim/issue-1', 'IN_REVIEW']]);
    expect(getOriginInfo).toHaveBeenCalledOnce();
  });

  it('runs `gh pr list` with the per-repo credential, honouring the app\'s forgeAccount pin', async () => {
    // #7540: without this the poll used gh's ambient active login and 404'd
    // forever on a private repo owned by another GitHub account.
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-1', isDefault: false, current: false, tracking: 'origin/claim/issue-1', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    execGh.mockResolvedValue('[]');

    await reconcile('/repo', { forgeAccount: 'other-account' });

    expect(resolveForgeExecOptionsMock).toHaveBeenCalledWith('/repo', { forgeAccount: 'other-account' });
    const [, , options] = execGh.mock.calls.find(([callArgs]) => callArgs[0] === 'pr' && callArgs[1] === 'list');
    expect(options).toMatchObject({ cwd: '/repo', env: PINNED_ENV });
    // One resolve per cycle, shared by the reachability probe and the PR read.
    expect(resolveForgeExecOptionsMock).toHaveBeenCalledOnce();
  });

  it.each(['GITHUB_QUOTA_WAIT', 'GH_BACKOFF_ACTIVE'])('logs a handled %s wait on stdout, never stderr', async (code) => {
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-1', isDefault: false, current: false, tracking: 'origin/claim/issue-1', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    execGh.mockRejectedValue(Object.assign(new Error('gh waiting'), { code }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await reconcile('/repo');
      expect(error).not.toHaveBeenCalledWith(expect.stringContaining('gh pr list failed'));
      expect(log).toHaveBeenCalledWith(expect.stringContaining('⏭️ branch-reconcile: gh pr list waiting'));
    } finally {
      log.mockRestore(); error.mockRestore();
    }
  });

  it('logs a no-access 404 ONCE per repo instead of once per cycle', async () => {
    // #7540: `Could not resolve to a Repository` is permanent until credentials
    // change, so re-narrating it every scheduler tick is pure noise.
    __resetForgeNoAccessLog();
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-1', isDefault: false, current: false, tracking: 'origin/claim/issue-1', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    const noAccess = Object.assign(new Error("GraphQL: Could not resolve to a Repository with the name 'o/r'. (repository)"), {
      ghExitCode: 1, ghNoAccess: true,
    });
    execGh.mockRejectedValue(noAccess);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const first = await reconcile('/repo');
    const second = await reconcile('/repo');

    // The cycle is still reported unreadable both times — only the LOG is deduped.
    expect(first.prStateUnavailable).toBe(true);
    expect(second.prStateUnavailable).toBe(true);
    const noAccessLines = errors.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('not visible to the gh account'));
    expect(noAccessLines).toHaveLength(1);
    expect(noAccessLines[0]).toContain('Forge account');
    errors.mockRestore();
  });

  it('leaves prStateUnavailable false on a clean cycle', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-1', isDefault: false, current: false, tracking: 'origin/claim/issue-1', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    execGh.mockResolvedValue('[]');
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    expect((await reconcile('/repo')).prStateUnavailable).toBe(false);
  });

  it('probes THIS repo\'s API host so an enterprise checkout is not gated on github.com', async () => {
    getOriginInfo.mockResolvedValue({ hasOrigin: true, isGithub: false, host: 'github.acme-corp.example', fullName: 'o/r' });
    ensureForgeReachableMock.mockResolvedValueOnce({ ok: false, status: 'not-authenticated', detail: null });
    await reconcile('/repo');
    expect(ensureForgeReachableMock).toHaveBeenCalledWith('branch-reconcile', {
      hostname: 'github.acme-corp.example',
      env: PINNED_ENV,
    });
  });

  it('does not gate a non-GitHub repo on the gh probe — it has no gh PR state to lose', async () => {
    // A GitLab or origin-less checkout would otherwise be blocked forever from
    // the git-only merged-branch cleanup by a probe that can never pass.
    getOriginInfo.mockResolvedValue({ hasOrigin: true, isGithub: false, host: 'gitlab.example', fullName: 'g/p' });
    git.getBranches.mockResolvedValue([
      { name: 'feature/x', isDefault: false, current: false, tracking: 'origin/feature/x', merged: true }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    git.hasBranchMergeEvidence.mockResolvedValue(true);

    const res = await reconcile('/repo');
    expect(ensureForgeReachableMock).not.toHaveBeenCalled();
    expect(res.forgeUnavailable).toBeUndefined();
    expect(res.cleaned).toEqual(['feature/x']);
  });

  it('runs clean-and-merged worktree cleanup before a forge probe', async () => {
    wt.reapMergedWorktrees.mockResolvedValueOnce({ reaped: [{ branch: 'feature/done', branchDeleted: true }], skipped: [] });
    ensureForgeReachableMock.mockResolvedValueOnce({ ok: false, status: 'unreachable', detail: 'dial tcp' });

    const res = await reconcile('/repo');
    expect(res.cleaned).toEqual(['feature/done']);
    expect(wt.reapMergedWorktrees).toHaveBeenCalledWith('/repo', {
      activeAgentIds: new Set(), includeClaudeTrees: true,
      claimOwners: { agents: [], readAgents: expect.any(Function) },
    });
    expect(wt.reapMergedWorktrees.mock.invocationCallOrder[0])
      .toBeLessThan(ensureForgeReachableMock.mock.invocationCallOrder[0]);
  });

  it('skips branch classification when the gh probe is not ok', async () => {
    ensureForgeReachableMock.mockResolvedValueOnce({ ok: false, status: 'unreachable', detail: 'dial tcp' });
    const res = await reconcile('/repo');
    expect(res.forgeUnavailable).toBe(true);
    expect(res.forgeStatus).toBe('unreachable');
    expect(res.inFlight).toEqual([]);
    expect(res.cleaned).toEqual([]);
    // Crucially: no branch enumeration and no deletion happened, so the empty
    // result can't be mistaken for "the repo is clean". The cleanup-first pass
    // still ran, but had no candidates in this case.
    expect(git.getBranches).not.toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });
});

describe('reconcile', () => {
  it('refuses the running PortOS checkout under the test runner without touching git', async () => {
    git.getBranches.mockClear();
    wt.listWorktrees.mockClear();
    execGit.mockClear();
    await expect(reconcile(process.cwd())).rejects.toThrow(/refused under the test runner/);
    expect(execGit).not.toHaveBeenCalled();
    expect(git.getBranches).not.toHaveBeenCalled();
    expect(wt.listWorktrees).not.toHaveBeenCalled();
  });

  it('orders in-flight branches by work-branch priority', async () => {
    // A plain unrecognized branch, a feature branch, and a claim branch — all
    // NEEDS_PR (pushed, not merged, no PR, clean). The claim/feature branches must
    // lead the unrecognized one regardless of gather order.
    git.getBranches.mockResolvedValue([
      { name: 'scratch-thing', isDefault: false, current: false, tracking: 'origin/scratch-thing', merged: false },
      { name: 'feature/new-thing', isDefault: false, current: false, tracking: 'origin/feature/new-thing', merged: false },
      { name: 'claim/issue-42', isDefault: false, current: false, tracking: 'origin/claim/issue-42', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    execGh.mockResolvedValue('[]');
    git.hasBranchMergeEvidence.mockResolvedValue(false);

    const res = await reconcile('/repo');
    expect(res.inFlight.map((i) => i.branch)).toEqual(['claim/issue-42', 'feature/new-thing', 'scratch-thing']);
    expect(res.inFlight.every((i) => i.state === 'NEEDS_PR')).toBe(true);
  });

  // The regression this whole `upstreamGone` path exists for: four claims whose
  // PRs had merged (deleting their remote branches) sat with their worktrees
  // intact, and every run reported "cleaned 0 / merged branches held back" for a
  // week because the claim grace window outranked the fact that they were done.
  it('cleans a shipped claim with verified completion evidence end to end', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-4348', isDefault: false, current: false, tracking: 'origin/claim/issue-4348', merged: true }
    ]);
    wt.listWorktrees.mockResolvedValue([
      { head: RETIRE_HEAD, path: '/repo/data/cos/worktrees/claim-issue-4348', branch: 'refs/heads/claim/issue-4348' }
    ]);
    execGh.mockResolvedValue('[]');
    // ls-remote reports origin has only main — the claim's remote branch was
    // deleted when its PR merged. Everything else (status, etc.) reads clean.
    execGit.mockImplementation(async (args) => pinnedRef(args) ? { stdout: RETIRE_HEAD, exitCode: 0 } : args[0] === 'ls-remote'
      ? { stdout: 'abc123\trefs/heads/main\n', exitCode: 0 }
      : { stdout: '', exitCode: 0 });
    // Idle for hours — past SHIPPED_CLAIM_IDLE_MS, so no live session is implied.
    setWorktreeMtime(Date.now() - 4 * 60 * 60 * 1000);
    git.hasBranchMergeEvidence.mockResolvedValue(true);

    const res = await reconcile('/repo');
    expect(res.cleaned).toEqual(['claim/issue-4348']);
    expect(res.skipped).toEqual([]);
    // Nothing left to report as held back — the park reason must be "quiet repo",
    // not "waiting on a protected worktree".
    expect(describeIdleReconcilePark(res.skipped, res.wip).reason).toBe('no-in-flight-branches');
    expect(wt.forceRemoveWorktreeDir).toHaveBeenCalledWith('/repo', '/repo/data/cos/worktrees/claim-issue-4348', expect.any(Object));
  });

  // A reused claim branch, or a checkout left behind while the branch shipped
  // from another checkout, has no merged PR at its exact head. Merge evidence
  // plus a forge read with no open PR and an idle checkout proves it finished.
  it.each([
    ['idle with no open PR', {}, true],
    ['an open PR', { openPr: true }, false],
    ['recent checkout activity', { mtime: Date.now() - 60 * 1000 }, false],
    ['an unreadable checkout', { gitDir: '' }, false],
  ])('retires a merged manual claim with no exact-head PR only when idle: %s', async (_label, { openPr = false, mtime = Date.now() - 4 * 60 * 60 * 1000, gitDir = '/repo/.git/worktrees/claim-issue-4348' }, cleaned) => {
    hasCompletedCheckoutEvidence.mockResolvedValue(false);
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-4348', isDefault: false, current: false, tracking: '', merged: true }
    ]);
    wt.listWorktrees.mockResolvedValue([
      { head: RETIRE_HEAD, path: '/repo/data/cos/worktrees/claim-issue-4348', branch: 'refs/heads/claim/issue-4348' }
    ]);
    execGh.mockResolvedValue(openPr
      ? JSON.stringify([{ number: 7, headRefName: 'claim/issue-4348', mergeable: 'MERGEABLE', isDraft: false, url: 'u' }])
      : '[]');
    execGit.mockImplementation(async (args, cwd) => pinnedRef(args) ? { stdout: RETIRE_HEAD, exitCode: 0 }
      : args[0] === 'rev-parse' && args[1] === '--absolute-git-dir' ? { stdout: gitDir, exitCode: 0 }
      : args[0] === 'rev-parse' && args[1] === '--show-toplevel' ? { stdout: cwd, exitCode: 0 }
      : args[0] === 'ls-remote' ? { stdout: 'abc123\trefs/heads/main\n', exitCode: 0 }
      : { stdout: '', exitCode: 0 });
    setWorktreeMtime(mtime);
    git.hasBranchMergeEvidence.mockResolvedValue(true);

    const res = await reconcile('/repo');
    if (cleaned) {
      expect(res.cleaned).toEqual(['claim/issue-4348']);
      expect(wt.forceRemoveWorktreeDir).toHaveBeenCalledWith('/repo', '/repo/data/cos/worktrees/claim-issue-4348', expect.any(Object));
    } else {
      expect(res.cleaned).toEqual([]);
      expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    }
  });

  // The fail-safe half of the same signal: "we could not read origin" must never
  // read as "the remote branch is gone", or an unreachable network would start
  // reaping claim worktrees that were never shipped.
  it('does NOT treat an unreadable remote as proof a claim completed', async () => {
    hasCompletedCheckoutEvidence.mockResolvedValue(false);
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-4348', isDefault: false, current: false, tracking: 'origin/claim/issue-4348', merged: true }
    ]);
    wt.listWorktrees.mockResolvedValue([
      { head: RETIRE_HEAD, path: '/repo/data/cos/worktrees/claim-issue-4348', branch: 'refs/heads/claim/issue-4348' }
    ]);
    execGh.mockResolvedValue('[]');
    execGit.mockImplementation(async (args) => pinnedRef(args) ? { stdout: RETIRE_HEAD, exitCode: 0 } : args[0] === 'ls-remote'
      ? { stdout: '', exitCode: 1 } // ls-remote failed → listRemoteHeads returns null
      : { stdout: '', exitCode: 0 });
    // Idle beyond the old short window, but with no exact completion receipt.
    setWorktreeMtime(Date.now() - 4 * 60 * 60 * 1000);
    git.hasBranchMergeEvidence.mockResolvedValue(true);

    // A snapshot-only caller cannot substitute missing remote or ownership
    // data for exact successful completion evidence.
    const res = await reconcile('/repo', { claimOwners: { agents: [] } });
    expect(res.cleaned).toEqual([]);
    expect(res.skipped[0]).toMatchObject({ branch: 'claim/issue-4348', reason: 'claim-completion-unverified' });
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
  });

  it('cleans merged, returns in-flight + wip partitions', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'next/issue-2190', isDefault: false, current: false, tracking: 'origin/x', merged: true },
      { name: 'next/issue-2199', isDefault: false, current: false, tracking: 'origin/y', merged: false },
      { name: 'wip-local', isDefault: false, current: false, tracking: '', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    execGh.mockResolvedValue(JSON.stringify([
      { number: 2206, headRefName: 'next/issue-2199', mergeable: 'MERGEABLE', isDraft: false, url: 'u' }
    ]));
    // Branch-aware: only 2190 is merged (gather short-circuits it via merged:true;
    // this also satisfies the cleanup re-check). 2199 must stay un-merged so it
    // classifies IN_REVIEW rather than being swept into cleanup.
    git.hasBranchMergeEvidence.mockImplementation(async (_dir, branch) => branch === 'next/issue-2190' || branch === RETIRE_HEAD);

    const res = await reconcile('/repo');
    expect(res.cleaned).toEqual(['next/issue-2190']);
    expect(res.inFlight.map((i) => i.branch)).toEqual(['next/issue-2199']);
    expect(res.inFlight[0].state).toBe('IN_REVIEW');
    expect(res.wip.map((i) => i.branch)).toEqual(['wip-local']);
  });

  // The overnight re-dispatch loop's other half: a RUNNING agent's branch, clean
  // and with an open PR, classified IN_REVIEW and was handed to the coordinator —
  // which then raced the live session's pushes, each of which re-advanced the
  // drain's progress signature. It belongs in wip (with a liveOwnerReason), not inFlight.
  it('holds a LIVE agent\'s branch out of the in-flight set even with an open PR', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'cos/task-y/agent-live1234', isDefault: false, current: false, tracking: 'origin/cos/task-y/agent-live1234', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([
      { head: RETIRE_HEAD, path: '/repo/data/cos/worktrees/agent-live1234', branch: 'refs/heads/cos/task-y/agent-live1234' }
    ]);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    execGh.mockResolvedValue(JSON.stringify([
      { number: 4001, headRefName: 'cos/task-y/agent-live1234', mergeable: 'MERGEABLE', isDraft: false, url: 'u' }
    ]));
    // Clean worktree — the agent has committed and pushed but is still running.
    execGit.mockImplementation(gitFixtureResult('', 0));

    const res = await reconcile('/repo', { activeAgentIds: new Set(['agent-live1234']) });
    expect(res.inFlight).toEqual([]);
    expect(res.wip.map((b) => [b.branch, b.liveOwnerReason]))
      .toEqual([['cos/task-y/agent-live1234', 'branch-active-agent']]);
    // …and the SAME repo with that agent gone is actionable again, so the hold is
    // the liveness answer and not an unconditional "cos branches are off-limits".
    const after = await reconcile('/repo', { activeAgentIds: new Set() });
    expect(after.inFlight.map((i) => i.state)).toEqual(['IN_REVIEW']);
    expect(after.wip).toEqual([]);
  });

  // The narrower window the worktree-only check missed: /do:pr Phase-7 removes the
  // agent's worktree while the agent is still running and still pushing.
  it('holds a live agent\'s branch when its worktree is ALREADY GONE', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'cos/task-z/agent-live5678', isDefault: false, current: false, tracking: 'origin/cos/task-z/agent-live5678', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]); // worktree already cleaned up
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    execGh.mockResolvedValue(JSON.stringify([
      { number: 4002, headRefName: 'cos/task-z/agent-live5678', mergeable: 'MERGEABLE', isDraft: false, url: 'u' }
    ]));
    execGit.mockImplementation(gitFixtureResult('', 0));

    const res = await reconcile('/repo', { activeAgentIds: new Set(['agent-live5678']) });
    expect(res.inFlight).toEqual([]);
    expect(res.wip.map((b) => b.liveOwnerReason)).toEqual(['branch-active-agent']);
  });

  it('surfaces a clean claim worktree with an open PR after its claim agent exits', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-42', isDefault: false, current: false, tracking: 'origin/claim/issue-42', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([
      { head: RETIRE_HEAD, path: '/repo/data/cos/worktrees/claim-issue-42', branch: 'refs/heads/claim/issue-42' }
    ]);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    execGh.mockResolvedValue(JSON.stringify([
      { number: 4200, headRefName: 'claim/issue-42', mergeable: 'MERGEABLE', isDraft: false, url: 'u' }
    ]));
    // The claim has committed its work and is no longer running. A clean claim
    // tree must be eligible for the same PR reconciliation as any other branch;
    // the cleanup-side claim guard is tested separately above.
    execGit.mockImplementation(gitFixtureResult('', 0));

    const res = await reconcile('/repo', { activeAgentIds: new Set() });
    expect(res.inFlight.map((b) => [b.branch, b.state])).toEqual([['claim/issue-42', 'IN_REVIEW']]);
    expect(res.inFlight[0].liveOwnerReason).toBeNull();
    expect(res.wip).toEqual([]);
  });

  // Regression for the "3 orphan cos branches, no active agents, reconcile says
  // nothing in flight" report: surface the branch instead of silently skipping it,
  // and — critically — do NOT delete the worktree holding the only copy of the work.
  it('surfaces a dead agent\'s uncommitted work as in-flight instead of skipping it, and never deletes the worktree', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'cos/task-x/agent-deadbeef', isDefault: false, current: false, tracking: 'origin/main', merged: true }
    ]);
    wt.listWorktrees.mockResolvedValue([
      { head: RETIRE_HEAD, path: '/repo/data/cos/worktrees/agent-deadbeef', branch: 'refs/heads/cos/task-x/agent-deadbeef' }
    ]);
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    // Uncommitted work in the worktree.
    execGit.mockImplementation(gitFixtureResult(' M server/services/thing.js\n?? server/services/newThing.js\n', 0));

    const res = await reconcile('/repo', { activeAgentIds: new Set() });
    expect(res.inFlight.map((i) => i.state)).toEqual(['ABANDONED_WIP']);
    expect(res.cleaned).toEqual([]);
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });

  it('surfaces an inactive dirty claim worktree as in-flight instead of parking it as human-owned', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-42', isDefault: false, current: false, tracking: null, merged: true }
    ]);
    wt.listWorktrees.mockResolvedValue([
      { head: RETIRE_HEAD, path: '/repo/data/cos/worktrees/claim-issue-42', branch: 'refs/heads/claim/issue-42' }
    ]);
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGit.mockImplementation(gitFixtureResult(' M server/services/thing.js\n', 0));

    const res = await reconcile('/repo', { activeAgentIds: new Set() });

    expect(res.inFlight.map((i) => i.state)).toEqual(['ABANDONED_WIP']);
    expect(res.inFlight[0]).toMatchObject({
      branch: 'claim/issue-42',
      worktreePath: '/repo/data/cos/worktrees/claim-issue-42',
      abandonedClaimWorktree: true,
    });
    expect(res.cleaned).toEqual([]);
    expect(res.skipped).toEqual([]);
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });

  // #10089: a claim run that cut its own checkout keeps the SOURCE repository as
  // its registered workspace, so the basename Set never names it. Its registered
  // branch binding must hold the dirty tree; once the run is verifiably over the
  // same tree is genuine abandoned work again.
  describe('a live claim owner registered on the source repository', () => {
    const dirtyClaim = () => {
      git.getBranches.mockResolvedValue([
        { name: 'claim/issue-101', isDefault: false, current: false, tracking: null, merged: true }
      ]);
      wt.listWorktrees.mockResolvedValue([
        { head: RETIRE_HEAD, path: '/repo/data/cos/worktrees/claim-issue-101', branch: 'refs/heads/claim/issue-101' }
      ]);
      git.hasBranchMergeEvidence.mockResolvedValue(true);
      execGit.mockImplementation(gitFixtureResult('?? server/services/newThing.test.js\n', 0));
    };
    // Pinned to epic 100, then bound child 101 before cutting it.
    const owner = (status, metadata = {}) => ({
      id: 'agent-epicrun', status, workspacePath: '/repo',
      metadata: { claimBranch: 'claim/issue-100', claimPicksOwnBranch: false, claimBranches: ['claim/issue-101'], sourceWorkspace: '/repo', ...metadata },
    });

    it('holds its dirty child checkout instead of dispatching it as abandoned', async () => {
      dirtyClaim();
      for (const status of ['running', 'paused']) {
        const res = await reconcile('/repo', { activeAgentIds: new Set(['agent-epicrun']), claimOwners: { agents: [owner(status)] } });
        expect(res.inFlight).toEqual([]);
        // A fresh child branch with only uncommitted work still points at a
        // default-branch commit, so it lands in MERGED — held, never retired.
        expect(res.skipped.map((w) => [w.branch, w.reason])).toEqual([['claim/issue-101', 'claim-owner-active']]);
      }
      expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
      expect(git.deleteBranch).not.toHaveBeenCalled();
    });

    it('holds every claim checkout in the repository while a pinned run has not bound its selection yet', async () => {
      dirtyClaim();
      const choosing = owner('running', { claimBranches: undefined, claimSelectionPending: true });
      const res = await reconcile('/repo', { activeAgentIds: new Set(), claimOwners: { agents: [choosing] } });
      expect(res.inFlight).toEqual([]);
      expect(res.skipped.map((w) => w.reason)).toEqual(['claim-owner-ambiguous']);
    });

    it('defers without dispatching when the registry is unreadable', async () => {
      dirtyClaim();
      const res = await reconcile('/repo', { activeAgentIds: new Set(), claimOwners: { agents: null } });
      expect(res.inFlight).toEqual([]);
      expect(res.skipped.map((w) => w.reason)).toEqual(['claim-ownership-unreadable']);
    });

    it('recovers the tree as abandoned work once the owner completed or released the branch', async () => {
      dirtyClaim();
      for (const agents of [[owner('completed')], [owner('running', { claimBranches: [], claimReleasedBranches: ['claim/issue-101'] })]]) {
        const res = await reconcile('/repo', { activeAgentIds: new Set(), claimOwners: { agents } });
        expect(res.inFlight.map((i) => [i.branch, i.state])).toEqual([['claim/issue-101', 'ABANDONED_WIP']]);
      }
    });

    it('re-reads ownership right before retirement, so a bind after the scan still holds the checkout', async () => {
      git.getBranches.mockResolvedValue([
        { name: 'claim/issue-101', isDefault: false, current: false, tracking: 'origin/claim/issue-101', merged: true }
      ]);
      wt.listWorktrees.mockResolvedValue([
        { head: RETIRE_HEAD, path: '/repo/data/cos/worktrees/claim-issue-101', branch: 'refs/heads/claim/issue-101' }
      ]);
      git.hasBranchMergeEvidence.mockResolvedValue(true);
      execGit.mockImplementation(gitFixtureResult('', 0));
      // The scan saw nobody; the run bound the branch before cleanup reached it.
      const late = await reconcile('/repo', { activeAgentIds: new Set(), claimOwners: { agents: [], readAgents: async () => [owner('running')] } });
      expect(late.skipped).toEqual([expect.objectContaining({ branch: 'claim/issue-101', reason: 'claim-owner-active' })]);
      const unreadable = await reconcile('/repo', { activeAgentIds: new Set(), claimOwners: { agents: [], readAgents: async () => { throw new Error('state unreadable'); } } });
      expect(unreadable.skipped).toEqual([expect.objectContaining({ reason: 'claim-ownership-unreadable' })]);
      expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
      expect(git.deleteBranch).not.toHaveBeenCalled();
    });

    it('preserves work written after the scan even when the claim has no owner', async () => {
      git.hasBranchMergeEvidence.mockResolvedValue(true);
      execGit.mockImplementation(gitFixtureResult('?? unfinished.js\n', 0));
      const result = await cleanupMerged('/repo', 'main', [{
        branch: 'claim/issue-101', worktreePath: '/repo/data/cos/worktrees/claim-issue-101', worktreeAgeMs: 0,
      }], { activeAgentIds: new Set(), claimOwners: { agents: [], readAgents: async () => [] } });
      expect(result.skipped).toEqual([{ branch: 'claim/issue-101', path: '/repo/data/cos/worktrees/claim-issue-101', reason: 'worktree-dirty' }]);
      expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
      expect(git.deleteBranch).not.toHaveBeenCalled();
    });

    it('preserves a recent claim when a workspace owner appears after the scan', async () => {
      dirtyClaim();
      setWorktreeMtime(Date.now());
      execGit.mockImplementation(gitFixtureResult('', 0));
      const result = await reconcile('/repo', {
        activeAgentIds: new Set(),
        claimOwners: { agents: [], readAgents: async () => [{
          id: 'agent-late', status: 'running', workspacePath: '/repo/data/cos/worktrees/claim-issue-101',
        }] },
      });
      expect(result.cleaned).toEqual([]);
      expect(result.skipped).toHaveLength(1);
      expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
      expect(git.deleteBranch).not.toHaveBeenCalled();
    });

    it('never retires a merged, clean claim checkout its live owner is still handing off', async () => {
      git.getBranches.mockResolvedValue([
        { name: 'claim/issue-101', isDefault: false, current: false, tracking: 'origin/claim/issue-101', merged: true }
      ]);
      wt.listWorktrees.mockResolvedValue([
        { head: RETIRE_HEAD, path: '/repo/data/cos/worktrees/claim-issue-101', branch: 'refs/heads/claim/issue-101' }
      ]);
      git.hasBranchMergeEvidence.mockResolvedValue(true);
      execGit.mockImplementation(gitFixtureResult('', 0));
      const res = await reconcile('/repo', { activeAgentIds: new Set(), claimOwners: { agents: [owner('running')] } });
      expect(res.skipped).toEqual([expect.objectContaining({ branch: 'claim/issue-101', reason: 'claim-owner-active' })]);
      expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
      expect(git.deleteBranch).not.toHaveBeenCalled();
    });
  });

  it('still leaves that branch untouched while its agent is running', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'cos/task-x/agent-deadbeef', isDefault: false, current: false, tracking: 'origin/main', merged: true }
    ]);
    wt.listWorktrees.mockResolvedValue([
      { head: RETIRE_HEAD, path: '/repo/data/cos/worktrees/agent-deadbeef', branch: 'refs/heads/cos/task-x/agent-deadbeef' }
    ]);
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    execGit.mockImplementation(gitFixtureResult(' M server/services/thing.js\n', 0));

    const res = await reconcile('/repo', { activeAgentIds: new Set(['agent-deadbeef']) });
    expect(res.inFlight).toEqual([]);
    expect(res.skipped.map((s) => s.reason)).toEqual(['worktree-active-agent']);
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
  });
});

describe('actionableSignature', () => {
  it('is order-independent', () => {
    const a = [{ branch: 'x', state: 'NEEDS_PR', openPr: null }, { branch: 'y', state: 'IN_REVIEW', openPr: { number: 5 } }];
    const b = [{ branch: 'y', state: 'IN_REVIEW', openPr: { number: 5 } }, { branch: 'x', state: 'NEEDS_PR', openPr: null }];
    expect(actionableSignature(a)).toBe(actionableSignature(b));
  });

  it('changes when a branch advances state (progress) — drives the drain forward', () => {
    const before = [{ branch: 'x', state: 'NEEDS_PR', openPr: null }];
    const after = [{ branch: 'x', state: 'IN_REVIEW', openPr: { number: 9 } }];
    expect(actionableSignature(before)).not.toBe(actionableSignature(after));
  });

  it('is identical for the same stuck set (no progress) — the park trigger', () => {
    const set = [{ branch: 'stuck', state: 'NEEDS_PR', openPr: null }];
    expect(actionableSignature(set)).toBe(actionableSignature([{ branch: 'stuck', state: 'NEEDS_PR', openPr: null }]));
  });

  it('changes when a branch leaves the set (merged/cleaned)', () => {
    const two = [{ branch: 'a', state: 'IN_REVIEW', openPr: { number: 1 } }, { branch: 'b', state: 'NEEDS_PR', openPr: null }];
    const one = [{ branch: 'b', state: 'NEEDS_PR', openPr: null }];
    expect(actionableSignature(two)).not.toBe(actionableSignature(one));
  });

  // GitHub computes mergeability asynchronously and answers UNKNOWN until it
  // lands, so this field flaps across consecutive reads of a completely static PR.
  // Counting that as progress is what let the drain re-dispatch ~40 coordinators in
  // one night against two unchanged branches, so `mergeable` is deliberately OUT of
  // the signature. Nothing is lost: CONFLICTING is what makes classifyBranch return
  // CONFLICTED, so every real mergeability transition still shows up in `state`.
  it('ignores openPr.mergeable — GitHub flaps UNKNOWN → MERGEABLE with no real change', () => {
    const unknown = [{ branch: 'a', state: 'IN_REVIEW', openPr: { number: 3, mergeable: 'UNKNOWN' } }];
    const mergeable = [{ branch: 'a', state: 'IN_REVIEW', openPr: { number: 3, mergeable: 'MERGEABLE' } }];
    expect(actionableSignature(unknown)).toBe(actionableSignature(mergeable));
  });

  it('still changes when mergeability turns into a real state change (IN_REVIEW → CONFLICTED)', () => {
    const review = [{ branch: 'a', state: 'IN_REVIEW', openPr: { number: 3, mergeable: 'MERGEABLE' } }];
    const conflicted = [{ branch: 'a', state: 'CONFLICTED', openPr: { number: 3, mergeable: 'CONFLICTING' } }];
    expect(actionableSignature(review)).not.toBe(actionableSignature(conflicted));
  });

  it('empty set yields an empty signature', () => {
    expect(actionableSignature([])).toBe('');
  });
});

describe('formatInFlightForPrompt', () => {
  beforeEach(() => {
    // Default: no dispatch hint. Keeps these tests from asserting on a line
    // that only the dedicated dispatch-hint tests below exercise.
    getIssueDispatchHintMock.mockReset();
    getIssueDispatchHintMock.mockResolvedValue({ status: 'unavailable', model: null, effort: null });
  });

  it('renders each long instruction sentence once for four branches awaiting PRs', async () => {
    const branches = Array.from({ length: 4 }, (_, i) => ({
      branch: `feature/${i}`, state: 'NEEDS_PR', hasUpstream: false, behind: i + 1,
      collisionPaths: [`server/services/feature-${i}.js`],
    }));
    const block = await formatInFlightForPrompt(branches, { defaultBranch: 'main', appId: 'app-x' });
    const sentences = block.split(/(?<=[.!?])\s+|\n/).filter(sentence => sentence.length >= 120);
    expect(sentences).toEqual([...new Set(sentences)]);
    expect(block.indexOf('### Procedures')).toBeLessThan(block.indexOf('### `feature/0`'));
    expect(block.match(/^- Do: .* → Verify before publishing → Open the PR → Drive to merge$/gm)).toHaveLength(4);
    expect(block).not.toContain('**Uncommitted work**');
  });

  it.each([true, false])('preserves the instructions for all batched states with autoMerge=%s', async autoMerge => {
    const branches = [
      { branch: 'feature/wip', state: 'ABANDONED_WIP', worktreePath: '/wt/wip', collisionPaths: ['server/services/feature.js'], behind: 8 },
      { branch: 'feature/ready', state: 'NEEDS_PR', behind: 3 },
      { branch: 'feature/conflict', state: 'CONFLICTED', openPr: { number: 42, mergeable: 'CONFLICTING' } },
      { branch: 'feature/review', state: 'IN_REVIEW', openPr: { number: 43, mergeable: 'MERGEABLE' } },
    ];
    const actions = { autoMerge };
    const block = await formatInFlightForPrompt(branches, { defaultBranch: 'main', actions, mergeHandoff: true });
    const [procedures] = block.split('### `feature/wip`');
    for (const { state, collisionPaths } of branches) {
      const inline = desiredEndState(state, actions, {
        collisionPaths: collisionPaths?.length ? ['<collision-files>'] : [],
        mergeHandoff: true,
      });
      for (const sentence of inline.split(/(?<=[.!?])\s+/)) {
        expect(procedures, state).toContain(sentence);
      }
    }
    const [, wip, , conflicted, review] = block.split(/^### `feature\/[^\n]+$/m);
    expect(wip).toContain('Still needed? (with collisions) → Uncommitted work');
    expect(wip).toContain('- Worktree: `/wt/wip`');
    expect(wip).toContain('- Drift: 8 commit(s) behind');
    expect(wip).toContain('`server/services/feature.js`');
    expect(conflicted).toContain(autoMerge ? 'Drive to merge (PR #42)' : 'Stop after resolving conflicts');
    expect(review).toContain(autoMerge ? 'Drive to merge (PR #43)' : 'Stop when ready to merge');
    expect(procedures.includes('**Drive to merge**')).toBe(autoMerge);
  });

  it('keeps a single branch’s entire inline prompt', async () => {
    const branch = { branch: 'feature/ready', state: 'NEEDS_PR', hasUpstream: false, behind: 3, ahead: 2 };
    expect(await formatInFlightForPrompt([branch], { defaultBranch: 'main' })).toBe([
      'Default branch: `main`. Branches to reconcile (1):',
      '',
      '### `feature/ready` [NEEDS_PR] — no PR',
      '- Never pushed: no upstream on `origin` — the push that opens the PR must create one (`git push -u origin <branch>`).',
      '- Drift: 3 commit(s) behind `main`, 2 ahead',
      `- Do: ${desiredEndState(branch.state, {}, { behind: branch.behind })}`,
      '',
    ].join('\n'));
  });

  it('gives each branch a pre-mutation ownership recheck when the app is known (#10089)', async () => {
    const block = await formatInFlightForPrompt([
      { branch: 'claim/issue-101', state: 'ABANDONED_WIP', worktreePath: '/wt/claim-issue-101' },
      { branch: 'feature/x', state: 'NEEDS_PR' }
    ], { defaultBranch: 'main', actions: {}, appId: 'app-x' });
    expect(block).toContain('Ownership recheck: run a branch\'s "Recheck" command before anything else touches that branch');
    expect(block).toContain('/api/cos/claim-ownership');
    expect(block).toContain('{"action":"check","appId":"app-x","branch":"claim/issue-101","worktreePath":"/wt/claim-issue-101","agentId":"{agentId}"}');
    expect(block).toContain('{"action":"check","appId":"app-x","branch":"feature/x","agentId":"{agentId}"}');
    expect(block).toContain('Authorization: Bearer');
    expect(await formatInFlightForPrompt([{ branch: 'feature/x', state: 'NEEDS_PR' }], { defaultBranch: 'main', actions: {} }))
      .not.toContain('claim-ownership');
  });

  it('renders the default branch, each branch with its PR + worktree + Do line', async () => {
    const block = await formatInFlightForPrompt([
      { branch: 'next/issue-1', state: 'IN_REVIEW', worktreePath: '/wt/1', openPr: { number: 42, mergeable: 'MERGEABLE', url: 'https://pr/42' } },
      { branch: 'next/issue-2', state: 'NEEDS_PR' }
    ], { defaultBranch: 'main', actions: {} });
    expect(block).toContain('Default branch: `main`');
    expect(block).toContain('Branches to reconcile (2)');
    expect(block).toContain('### `next/issue-1` [IN_REVIEW] — PR #42 (MERGEABLE) https://pr/42');
    expect(block).toContain('- Worktree: `/wt/1`');
    expect(block).toContain('### `next/issue-2` [NEEDS_PR] — no PR');
    expect(block).toContain('- Do: ');
  });

  it('flags a never-pushed NEEDS_PR branch so the agent knows the push needs -u', async () => {
    const block = await formatInFlightForPrompt([
      { branch: 'claim/issue-1', state: 'NEEDS_PR', hasUpstream: false },
      { branch: 'claim/issue-2', state: 'NEEDS_PR', hasUpstream: true }
    ], { defaultBranch: 'main', actions: {} });
    const [first, second] = block.split('### `claim/issue-2`');
    expect(first).toContain('Never pushed: no upstream on `origin`');
    expect(second).not.toContain('Never pushed');
  });

  it('states the configured batch limit when supplied', async () => {
    const block = await formatInFlightForPrompt(
      [{ branch: 'next/issue-1', state: 'NEEDS_PR' }],
      { defaultBranch: 'main', actions: {}, branchesPerAgent: 3 }
    );
    expect(block).toContain('limited to up to 3 branch(es)');
  });

  // The collision set gets its own line, not just prose inside the Do: text, so
  // the agent can open those files directly instead of re-deriving the set.
  it('surfaces drift and the collision files as their own lines', async () => {
    const block = await formatInFlightForPrompt([{
      branch: 'cos/task-x/agent-deadbeef',
      state: 'ABANDONED_WIP',
      worktreePath: '/wt/agent-deadbeef',
      behind: 101,
      ahead: 0,
      collisionPaths: ['server/services/agent/agentWorktreeCleanup.js']
    }], { defaultBranch: 'main', actions: {} });
    expect(block).toContain('- Drift: 101 commit(s) behind `main`, 0 ahead');
    expect(block).toContain('**read these first — they are where supersession shows up**');
    expect(block).toContain('`server/services/agent/agentWorktreeCleanup.js`');
    expect(block).toContain('holds UNCOMMITTED work');
  });

  it('omits the drift and collision lines when there is nothing to report', async () => {
    const block = await formatInFlightForPrompt(
      [{ branch: 'fresh', state: 'NEEDS_PR', behind: 0, ahead: 3, collisionPaths: [] }],
      { defaultBranch: 'main', actions: {} }
    );
    expect(block).toContain('- Drift: 0 commit(s) behind');
    expect(block).not.toContain('supersession shows up');
  });

  // Dispatch-hint routing (#6373) — mirrors the swarm block's per-issue
  // routing, but here it's real code reading the forge rather than prose
  // telling an LLM coordinator to do it.
  it("names the issue's model:/effort: labels for a claim/issue-<num> branch", async () => {
    getIssueDispatchHintMock.mockResolvedValue({ status: 'known', model: 'heavy', effort: 'max' });
    const block = await formatInFlightForPrompt(
      [{ branch: 'claim/issue-77', state: 'NEEDS_PR' }],
      { defaultBranch: 'main', actions: {}, repoPath: '/repo' }
    );
    expect(block).toContain("Recommended dispatch (issue #77's labels): model:heavy, effort:max");
    expect(getIssueDispatchHintMock).toHaveBeenCalledWith(77, expect.objectContaining({ cwd: '/repo' }));
  });

  it("looks the issue's labels up with the app's per-repo forgeAccount credential", async () => {
    getIssueDispatchHintMock.mockResolvedValue({ status: 'known', model: 'heavy', effort: null });
    await formatInFlightForPrompt(
      [{ branch: 'claim/issue-77', state: 'NEEDS_PR' }],
      { defaultBranch: 'main', actions: {}, repoPath: '/repo', app: { forgeAccount: 'other-account' } }
    );
    expect(resolveForgeExecOptionsMock).toHaveBeenCalledWith('/repo', { forgeAccount: 'other-account' });
    expect(getIssueDispatchHintMock).toHaveBeenCalledWith(77, { cwd: '/repo', env: PINNED_ENV });
  });

  it("names the issue's number from a cos/<task>/issue-<num>/<agent> branch", async () => {
    getIssueDispatchHintMock.mockResolvedValue({ status: 'known', model: 'light', effort: null });
    const block = await formatInFlightForPrompt(
      [{ branch: 'cos/branch-reconcile/issue-5/agent-abc', state: 'NEEDS_PR' }],
      { defaultBranch: 'main', actions: {} }
    );
    expect(block).toContain("Recommended dispatch (issue #5's labels): model:light");
    expect(getIssueDispatchHintMock).toHaveBeenCalledWith(5, expect.anything());
  });

  it('omits the line when the branch is not issue-derived', async () => {
    const block = await formatInFlightForPrompt(
      [{ branch: 'cos/task-x/agent-deadbeef', state: 'NEEDS_PR' }],
      { defaultBranch: 'main', actions: {} }
    );
    expect(getIssueDispatchHintMock).not.toHaveBeenCalled();
    expect(block).not.toContain('Recommended dispatch');
  });

  it('omits the line when the issue carries neither dispatch label', async () => {
    getIssueDispatchHintMock.mockResolvedValue({ status: 'known', model: null, effort: null });
    const block = await formatInFlightForPrompt(
      [{ branch: 'claim/issue-9', state: 'NEEDS_PR' }],
      { defaultBranch: 'main', actions: {} }
    );
    expect(block).not.toContain('Recommended dispatch');
  });

  it('a failed forge read omits the line rather than blocking or reshaping the rest of the block', async () => {
    getIssueDispatchHintMock.mockRejectedValue(new Error('gh: rate limited'));
    const block = await formatInFlightForPrompt(
      [{ branch: 'claim/issue-9', state: 'NEEDS_PR' }],
      { defaultBranch: 'main', actions: {} }
    );
    expect(block).not.toContain('Recommended dispatch');
    expect(block).toContain('### `claim/issue-9` [NEEDS_PR] — no PR');
    expect(block).toContain('- Do: ');
  });
});

describe('describeIdleReconcilePark', () => {
  const CLAIM_HOLD = { branch: 'claim/issue-4348', reason: 'worktree-human-claim', retryAt: '2026-01-15T00:00:00.000Z' };

  it('reports a quiet repo when nothing is held', () => {
    expect(describeIdleReconcilePark([], [])).toEqual({
      reason: 'no-in-flight-branches', heldBackMerged: [], counts: null, skipCauses: null, remaining: [], notLaterThan: null
    });
    expect(describeIdleReconcilePark()).toMatchObject({ reason: 'no-in-flight-branches' });
  });

  it('shows a held superseded checkout\'s verdict (replacing commits and note) in the persisted inventory row', () => {
    const verdict = { verdict: 'SUPERSEDED', replacedBy: ['c'.repeat(40)], replacedByNote: 'n'.repeat(400), was: 'internal', tip: 'b'.repeat(40) };
    const [row] = describeIdleReconcilePark([], [], { superseded: [{
      branch: 'claim/issue-1', worktreePath: '/example/claim-1', tip: 'b'.repeat(40), holdReason: 'worktree-dirty', verdict,
    }] }).remaining;
    expect(row).toMatchObject({ delivery: 'superseded', reason: 'worktree-dirty' });
    expect(row.supersededVerdict).toEqual({ replacedBy: ['c'.repeat(40)], replacedByNote: 'n'.repeat(300) });
  });

  it('names merged branches held back, with the count and the earliest lift', () => {
    // The regression this exists for: four merged claim branches queued behind a
    // grace window used to persist as 'no-in-flight-branches' / zero counts, so
    // the task read as idle — indistinguishable from not running at all.
    const out = describeIdleReconcilePark([
      CLAIM_HOLD,
      { branch: 'claim/issue-4442', reason: 'worktree-human-claim', retryAt: '2026-01-13T00:00:00.000Z' }
    ], []);
    expect(out.reason).toBe('merged-branches-held-back');
    expect(out.counts).toEqual({ heldBackMerged: 2, heldBranches: 2, heldDetached: 0 });
    expect(out.notLaterThan).toBe('2026-01-13T00:00:00.000Z');
    expect(out.heldBackMerged).toHaveLength(2);
  });

  it('reports mixed holds without attributing every branch to a live owner', () => {
    const out = describeIdleReconcilePark([CLAIM_HOLD], [{ branch: 'cos/x', liveOwnerReason: 'worktree-active-agent' }]);
    expect(out.reason).toBe('branches-blocked');
    // The held-back set still travels, so the log/UI can name both.
    expect(out.counts).toEqual({ heldBackMerged: 1, heldBranches: 2, heldDetached: 0 });
  });

  it('reports disabled cleanup and deletion failure as blockers', () => {
    // A failed merge recheck leaves a surviving branch, just like disabled
    // cleanup and a failed deletion. A one-shot sweep must report all three.
    const out = describeIdleReconcilePark([
      { branch: 'a', reason: 'cleanup-disabled' },
      { branch: 'b', reason: 'not-merged-on-recheck' },
      { branch: 'c', reason: 'delete-failed: boom' }
    ], []);
    expect(out).toEqual({ reason: 'branches-blocked', heldBackMerged: [], counts: { heldBranches: 3, heldDetached: 0 }, skipCauses: { 'cleanup-disabled': 1, 'not-merged-on-recheck': 1, 'branch-delete-failed': 1 }, remaining: [{ branch: 'a', reason: 'cleanup-disabled' }, { branch: 'b', reason: 'not-merged-on-recheck' }, { branch: 'c', reason: 'branch-delete-failed' }], notLaterThan: null });
  });

  it('preserves archive capacity and generation evidence in the remaining checkout status', () => {
    const archiveLimit = { scope: 'content', kind: 'total', limitBytes: 250 * 1024 * 1024, observedBytes: 264 * 1024 * 1024 };
    const row = { branch: 'feature/example', reason: 'retirement-archive-limit-exceeded', archiveLimit,
      createdAt: '2026-10-24T00:00:00Z',
      preservationReceipt: { archiveDir: '/archive' }, preservationEvidence: { status: 'unresolved' }, checkoutMissing: true, branchMissing: true };
    const out = describeIdleReconcilePark([row]);
    expect(out.skipCauses).toEqual({ 'retirement-archive-limit-exceeded': 1 });
    expect(out.remaining).toEqual([row]);
  });

  it('ignores an unreadable retryAt rather than parking on NaN', () => {
    const out = describeIdleReconcilePark([
      { branch: 'a', reason: 'worktree-human-claim', retryAt: 'not-a-date' },
      { branch: 'b', reason: 'worktree-human-claim', retryAt: '2026-01-14T00:00:00.000Z' }
    ], []);
    expect(out.notLaterThan).toBe('2026-01-14T00:00:00.000Z');
  });

  it('holds with no scheduled lift park on the normal cadence', () => {
    const out = describeIdleReconcilePark([{ branch: 'a', reason: 'worktree-locked' }], []);
    expect(out.reason).toBe('merged-branches-held-back');
    expect(out.notLaterThan).toBeNull();
  });
});

describe('shutdown interruption (#6992)', () => {
  afterEach(() => {
    resetHostShutdownFlagForTests();
    vi.restoreAllMocks();
  });

  it('keeps PR state unknown without reporting a cancellation as a forge error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    git.getBranches.mockResolvedValue([
      { name: 'claim/issue-1', isDefault: false, current: false, tracking: 'origin/claim/issue-1', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    execGh.mockRejectedValue(Object.assign(new Error('gh command cancelled by SIGTERM'), { name: 'AbortError', signal: 'SIGTERM' }));
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    const inputs = await gatherBranchState('/repo', { defaultBranch: 'main' });
    expect(inputs[0].prStateUnavailable).toBe(true);
    expect(classifyBranches(inputs)[0].state).toBe('WIP');
    expect(error).not.toHaveBeenCalled();
  });

  it('never treats interrupted partial remote output as an answered branch list', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    execGit.mockResolvedValue({ stdout: 'abc\trefs/heads/main', stderr: '', exitCode: null, signal: 'SIGTERM', terminated: true });
    await expect(listRemoteHeads('/repo')).resolves.toBeNull();
    expect(error).not.toHaveBeenCalled();
    markHostShuttingDown();
    execGit.mockRejectedValue(new Error('child gone'));
    await expect(listRemoteHeads('/repo')).resolves.toBeNull();
    expect(error).not.toHaveBeenCalled();
  });

  it('still reports unexpected signals outside shutdown with their signal name', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    execGit.mockResolvedValue({ stdout: '', stderr: '', exitCode: null, signal: 'SIGSEGV', terminated: true });
    await expect(listRemoteHeads('/repo')).resolves.toBeNull();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('signal SIGSEGV'));
  });
});

it('compares a closed delivery without instructing the agent to acquire or mutate the branch', async () => {
  const branch = { branch: 'claim/issue-9', state: 'COMPARE_SHIPPED_CLAIM', tip: 'b'.repeat(40),
    dirtyPaths: ['src/game.js'], closedClaimReplacement: { issue: 9, closedPrs: [24], mergedPr: 18, mergeCommit: 'a'.repeat(40) } };
  const prompt = await formatInFlightForPrompt([branch], { defaultBranch: 'main', appId: 'app-1' });
  expect(prompt).toContain('merged PR #18');
  expect(prompt).toContain('Uncommitted paths: src/game.js');
  expect(prompt).toContain('record a SUPERSEDED verdict');
  expect(prompt).not.toContain('Recheck:');
  expect(prompt).not.toContain('/do:pr');
  expect(prompt).not.toContain('gh pr merge');
});
