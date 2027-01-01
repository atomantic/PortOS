import { describe, expect, it, vi } from 'vitest';
import {
  actionOn,
  branchPriorityRank,
  buildActiveOwnerIds,
  classifyBranch,
  classifyBranches,
  describeIdleReconcilePark,
  desiredEndState,
  execGh,
  execGit,
  filterActionable,
  gatherBranchState,
  gatherDivergence,
  getOriginInfo,
  git,
  isAbandonedAgentWorktree,
  isAbandonedClaimWorktree,
  limitBranchesForAgent,
  PINNED_ENV,
  pinnedRef,
  prioritizeBranches,
  readBranchUnshipped,
  resolveLiveOwnerReason,
  RETIRE_HEAD,
  SHIPPED_CLAIM_IDLE_MS,
  STALE_CLAIM_IDLE_MS,
  worktreeProtectionReason,
  wt,
} from './fixtures/branchReconcile.testFixtures.js';

describe('classifyBranch', () => {
  it('merged wins even over an open PR', () => {
    expect(classifyBranch({ isMerged: true, openPr: { mergeable: 'MERGEABLE' }, hasUpstream: true })).toBe('MERGED');
  });
  it('open conflicting PR → CONFLICTED', () => {
    expect(classifyBranch({ isMerged: false, openPr: { mergeable: 'CONFLICTING' }, hasUpstream: true })).toBe('CONFLICTED');
  });
  it('open mergeable PR → IN_REVIEW', () => {
    expect(classifyBranch({ isMerged: false, openPr: { mergeable: 'MERGEABLE' }, hasUpstream: true })).toBe('IN_REVIEW');
  });
  it('pushed, no PR, clean → NEEDS_PR', () => {
    expect(classifyBranch({ isMerged: false, openPr: null, hasUpstream: true, worktreeDirty: false })).toBe('NEEDS_PR');
  });
  it('pushed but dirty worktree → WIP', () => {
    expect(classifyBranch({ isMerged: false, openPr: null, hasUpstream: true, worktreeDirty: true })).toBe('WIP');
  });
  it('dirty worktree wins over an open PR → WIP (never hand a dirty tree to the agent)', () => {
    expect(classifyBranch({ isMerged: false, openPr: { mergeable: 'MERGEABLE' }, hasUpstream: true, worktreeDirty: true })).toBe('WIP');
    expect(classifyBranch({ isMerged: false, openPr: { mergeable: 'CONFLICTING' }, hasUpstream: true, worktreeDirty: true })).toBe('WIP');
  });
  // A branch somebody is working in right now keeps moving on its own; dispatching
  // an agent onto it both races the live session and re-advances the drain's
  // progress signature every cycle (the overnight re-dispatch loop).
  it('clean worktree of a LIVE owner → WIP, even with an open PR', () => {
    const live = { isMerged: false, hasUpstream: true, worktreeDirty: false, liveOwnerReason: 'worktree-active-agent' };
    expect(classifyBranch({ ...live, openPr: { mergeable: 'MERGEABLE' } })).toBe('WIP');
    expect(classifyBranch({ ...live, openPr: { mergeable: 'CONFLICTING' } })).toBe('WIP');
    expect(classifyBranch({ ...live, openPr: null })).toBe('WIP');
  });
  it('a live worktree does NOT hide a merged branch from cleanup (MERGED still wins)', () => {
    expect(classifyBranch({
      isMerged: true, hasUpstream: true, worktreeDirty: false,
      liveOwnerReason: 'worktree-active-agent', openPr: null
    })).toBe('MERGED');
  });
  it('an ABANDONED agent worktree is still driven (its owner is not live)', () => {
    expect(classifyBranch({
      isMerged: false, hasUpstream: true, worktreeDirty: true, abandonedAgentWorktree: true,
      liveOwnerReason: null, openPr: null
    })).toBe('ABANDONED_WIP');
  });
  it('drives an inactive dirty claim worktree even when its branch tip is merged', () => {
    expect(classifyBranch({
      isMerged: true, hasUpstream: false, worktreeDirty: true, abandonedClaimWorktree: true,
      liveOwnerReason: null, openPr: null
    })).toBe('ABANDONED_WIP');
  });
  it('never lets a live-owner verdict be overridden by an abandoned-worktree hint', () => {
    expect(classifyBranch({
      isMerged: true, worktreeDirty: true, abandonedClaimWorktree: true,
      liveOwnerReason: 'worktree-active-agent', openPr: null
    })).toBe('MERGED');
  });
  it('local-only bare pointer (no upstream, no commits of its own) → WIP', () => {
    expect(classifyBranch({ isMerged: false, openPr: null, hasUpstream: false, worktreeDirty: false })).toBe('WIP');
    expect(classifyBranch({
      isMerged: false, openPr: null, hasUpstream: false, worktreeDirty: false, ahead: 0, hasOrigin: true
    })).toBe('WIP');
  });

  // The shape of eight `claim/*` branches that sat unreconciled: each /claim
  // session committed real work and died before its `git push -u`, so the branch
  // had commits ahead of `main` and no upstream — classified WIP, never in-flight,
  // and every run parked on "no branches in flight" with the work still sitting there.
  it('classifies a never-pushed branch holding commits as NEEDS_PR', () => {
    expect(classifyBranch({
      isMerged: false, openPr: null, hasUpstream: false, worktreeDirty: false, ahead: 2, hasOrigin: true
    })).toBe('NEEDS_PR');
  });

  it('leaves a never-pushed branch WIP when its commit count is unreadable', () => {
    expect(classifyBranch({
      isMerged: false, openPr: null, hasUpstream: false, worktreeDirty: false, ahead: null, hasOrigin: true
    })).toBe('WIP');
  });

  // An origin-less repo has nowhere to push, so dispatching its local work would
  // spend a coordinator run to fail at `git push -u origin <branch>`. The gate is
  // scoped to the ahead-based arm: a branch that TRACKS a remote branch is itself
  // proof the remote exists, so it stays actionable.
  it('does not dispatch never-pushed work on a repo with no origin', () => {
    expect(classifyBranch({
      isMerged: false, openPr: null, hasUpstream: false, worktreeDirty: false, ahead: 2, hasOrigin: false
    })).toBe('WIP');
    // Omitted entirely — fail-closed, not an invented remote.
    expect(classifyBranch({
      isMerged: false, openPr: null, hasUpstream: false, worktreeDirty: false, ahead: 2
    })).toBe('WIP');
    expect(classifyBranch({
      isMerged: false, openPr: null, hasUpstream: true, worktreeDirty: false, ahead: 2, hasOrigin: false
    })).toBe('NEEDS_PR');
  });

  it('still protects a never-pushed branch that is dirty or live-owned', () => {
    expect(classifyBranch({
      isMerged: false, openPr: null, hasUpstream: false, worktreeDirty: true, ahead: 3, hasOrigin: true
    })).toBe('WIP');
    expect(classifyBranch({
      isMerged: false, openPr: null, hasUpstream: false, worktreeDirty: false, ahead: 3, hasOrigin: true,
      liveOwnerReason: 'worktree-active-agent'
    })).toBe('WIP');
  });

  it('does not conclude "no PR" for a never-pushed branch when the forge was unreadable', () => {
    expect(classifyBranch({
      isMerged: false, openPr: null, hasUpstream: false, worktreeDirty: false, ahead: 3, hasOrigin: true,
      prStateUnavailable: true
    })).toBe('WIP');
  });

  // The exact shape of the three branches that went unreconciled for weeks: a CoS
  // agent exited without committing, so its branch pointer sat on an old `main`
  // commit (reads as MERGED) while the whole deliverable stayed uncommitted in the
  // worktree. MERGED routed it to cleanupMerged, which correctly refused to delete
  // a dirty worktree — so it was only ever `skipped`, never in-flight, and every
  // run logged "nothing in-flight".
  it('classifies a dead agent\'s dirty worktree as ABANDONED_WIP even when the branch reads merged', () => {
    expect(classifyBranch({
      isMerged: true, worktreeDirty: true, abandonedAgentWorktree: true, hasUpstream: true, openPr: null
    })).toBe('ABANDONED_WIP');
  });

  it('leaves a LIVE agent\'s dirty worktree alone (MERGED/WIP, never ABANDONED_WIP)', () => {
    expect(classifyBranch({
      isMerged: true, worktreeDirty: true, abandonedAgentWorktree: false, hasUpstream: true, openPr: null
    })).toBe('MERGED');
    expect(classifyBranch({
      isMerged: false, worktreeDirty: true, abandonedAgentWorktree: false, hasUpstream: true, openPr: null
    })).toBe('WIP');
  });
});

describe('classifyBranches rule ids and wipParkCause', () => {
  const base = { hasUpstream: true, isMerged: false, worktreeDirty: false, openPr: null };
  it('names the matched rule next to the unchanged state', () => {
    const rule = (over) => { const { state, rule: id } = classifyBranches([{ ...base, ...over }])[0]; return [state, id]; };
    expect(rule({ openPr: { isDraft: true }, completionPolicyReason: 'pr-completion-review-required' })).toEqual(['WIP', 'draft']);
    expect(rule({ completionPolicyReason: 'pr-completion-review-required', isMerged: true })).toEqual(['WIP', 'completion-policy']);
    // An unshipped review obligation falls through to the ordinary rules, but a
    // merged pointer, an open PR and a live owner keep their holds.
    const unshipped = { completionPolicyReason: 'pr-completion-review-required', completionReviewUnshipped: true, hasUpstream: false, hasOrigin: true, ahead: 2 };
    expect(rule(unshipped)).toEqual(['NEEDS_PR', 'needs-pr']);
    expect(rule({ ...unshipped, isMerged: true })).toEqual(['WIP', 'completion-policy']);
    expect(rule({ ...unshipped, openPr: { mergeable: 'MERGEABLE' } })).toEqual(['WIP', 'completion-policy']);
    expect(rule({ ...unshipped, liveOwnerReason: 'active-agent' })).toEqual(['WIP', 'live-owner']);
    expect(rule({ prStateUnavailable: true, hasUpstream: false })).toEqual(['WIP', 'pr-state-unavailable']);
    expect(rule({ hasUpstream: false })).toEqual(['WIP', 'bare-pointer']);
    expect(rule({ isMerged: true })).toEqual(['MERGED', 'merged']);
  });
  it('dispatches redundant-branch comparison without weakening review or ownership rules', () => {
    const candidate = { ...base, closedClaimReplacement: { mergedPr: 12 }, completionPolicyReason: 'pr-completion-review-required' };
    expect(classifyBranch(candidate)).toBe('COMPARE_SHIPPED_CLAIM');
    expect(classifyBranch({ ...candidate, worktreeDirty: true })).toBe('COMPARE_SHIPPED_CLAIM');
    for (const guard of [{ worktreeLocked: true }, { liveOwnerReason: 'active-agent' },
      { openPr: {} }, { prStateUnavailable: true }, { worktreeStatusUnavailable: true },
      { completionPolicyReason: 'pr-completion-human-handoff' }]) {
      expect(classifyBranch({ ...candidate, ...guard })).toBe('WIP');
    }
  });
  it('parks a policy hold with a live owner as WIP under the live-owner cause', () => {
    const entry = classifyBranches([{ ...base, completionPolicyReason: 'pr-completion-review-required', liveOwnerReason: 'active-agent' }])[0];
    expect(entry).toMatchObject({ state: 'WIP', rule: 'completion-policy' });
    expect(describeIdleReconcilePark([], [], { wip: [entry] }).skipCauses).toEqual({ 'active-agent': 1 });
  });
});

describe('classifyBranches', () => {
  it('annotates each input with its state', () => {
    const out = classifyBranches([
      { branch: 'a', isMerged: true, hasUpstream: true },
      { branch: 'b', isMerged: false, openPr: null, hasUpstream: false }
    ]);
    expect(out.map((o) => o.state)).toEqual(['MERGED', 'WIP']);
  });
});

describe('worktreeProtectionReason', () => {
  it('flags locked, human-claim, and active-agent worktrees; passes ordinary ones', () => {
    expect(worktreeProtectionReason({ head: RETIRE_HEAD, path: '/wt/x', locked: true })).toBe('worktree-locked');
    expect(worktreeProtectionReason({ head: RETIRE_HEAD, path: '/x/claim-foo' })).toBe('worktree-human-claim');
    expect(worktreeProtectionReason({ head: RETIRE_HEAD, path: '/x/agent-1', activeAgentIds: new Set(['agent-1']) })).toBe('worktree-active-agent');
    expect(worktreeProtectionReason({ head: RETIRE_HEAD, path: '/repo/next-issue-2199', activeAgentIds: new Set(['agent-1']) })).toBeNull();
  });

  it('reaps an abandoned claim (stale age) but protects a recent one and unknown age', () => {
    const staleClaimIdleMs = 24 * 60 * 60 * 1000;
    // recent human /claim session (2h old) — still protected
    expect(worktreeProtectionReason({ head: RETIRE_HEAD, path: '/x/claim-foo', ageMs: 2 * 60 * 60 * 1000, staleClaimIdleMs })).toBe('worktree-human-claim');
    // abandoned claim (3d old, merged+clean) — reaped
    expect(worktreeProtectionReason({ head: RETIRE_HEAD, path: '/x/claim-foo', ageMs: 3 * 24 * 60 * 60 * 1000, staleClaimIdleMs })).toBeNull();
    // unknown age → fail safe toward protecting
    expect(worktreeProtectionReason({ head: RETIRE_HEAD, path: '/x/claim-foo', ageMs: null, staleClaimIdleMs })).toBe('worktree-human-claim');
    // locked always wins even when stale
    expect(worktreeProtectionReason({ head: RETIRE_HEAD, path: '/x/claim-foo', locked: true, ageMs: 3 * 24 * 60 * 60 * 1000, staleClaimIdleMs })).toBe('worktree-locked');
  });

  // A shipped claim gets a SHORTER window, not a bypass — so a worktree a live
  // claim process is still standing in (it just merged, or a peer machine merged
  // for it) is protected until it has been idle, and an unreadable mtime still
  // fails safe. Both properties come free from reusing the window; a bypass had
  // neither.
  it('honors the short shipped-claim window without abandoning the window itself', () => {
    const at = (ageMs, staleClaimIdleMs) => worktreeProtectionReason({ head: RETIRE_HEAD, path: '/x/claim-foo', ageMs, staleClaimIdleMs });
    // Just-merged and still busy: inside the short window, still protected.
    expect(at(60 * 1000, SHIPPED_CLAIM_IDLE_MS)).toBe('worktree-human-claim');
    // Idle past it: reaped, without waiting out the week-long window.
    expect(at(2 * 60 * 60 * 1000, SHIPPED_CLAIM_IDLE_MS)).toBeNull();
    expect(at(2 * 60 * 60 * 1000, STALE_CLAIM_IDLE_MS)).toBe('worktree-human-claim');
    // Unreadable mtime fails safe even for a shipped claim.
    expect(at(null, SHIPPED_CLAIM_IDLE_MS)).toBe('worktree-human-claim');
    expect(SHIPPED_CLAIM_IDLE_MS).toBeLessThan(STALE_CLAIM_IDLE_MS);
  });

  it('allows live claims through when allowLiveClaim is true, but locked and active-agent still hold', () => {
    expect(worktreeProtectionReason({ head: RETIRE_HEAD, path: '/x/claim-foo', allowLiveClaim: true })).toBeNull();
    expect(worktreeProtectionReason({ head: RETIRE_HEAD, path: '/x/claim-foo', allowLiveClaim: true, locked: true })).toBe('worktree-locked');
    expect(worktreeProtectionReason({ head: RETIRE_HEAD, path: '/x/claim-foo', allowLiveClaim: true, activeAgentIds: new Set(['claim-foo']) })).toBe('worktree-active-agent');
  });

  // #12990: unknown liveness is a hold, an empty Set is "nobody running", and a
  // missing path is never the null that means "safe to remove".
  it('holds agent trees on unknown liveness and never answers null for a missing path', () => {
    for (const activeAgentIds of [undefined, null]) {
      expect(worktreeProtectionReason({ path: '/x/agent-1', activeAgentIds })).toBe('worktree-agent-liveness-unknown');
    }
    expect(worktreeProtectionReason({ path: '/x/agent-1', activeAgentIds: new Set() })).toBeNull();
    expect(worktreeProtectionReason({ path: '' })).toBe('worktree-missing-path');
    expect(worktreeProtectionReason({ path: null, activeAgentIds: new Set() })).toBe('worktree-missing-path');
  });
});

describe('buildActiveOwnerIds', () => {
  it('keeps unknown runtime liveness unknown instead of coercing it to an empty Set', () => {
    const live = [{ id: 'agent-live', status: 'running', workspacePath: '/wt/claim-x' }];
    expect(buildActiveOwnerIds(null, live)).toBeNull();
    expect(buildActiveOwnerIds(undefined, live)).toBeNull();
    expect(buildActiveOwnerIds(new Set(), null)).toBeNull();
    expect([...buildActiveOwnerIds(new Set(['agent-rt']), live)].sort()).toEqual(['agent-live', 'agent-rt', 'claim-x']);
    expect(buildActiveOwnerIds(new Set(), [])).toEqual(new Set());
  });
});

// A review hold is released only on a definite "no open or closed-unmerged PR".
describe('readBranchUnshipped', () => {
  const read = () => readBranchUnshipped('/repo', 'cos/task-x/agent-1');
  it('asks the forge for every PR at the exact head and never reports "unshipped" when it cannot answer', async () => {
    execGh.mockResolvedValueOnce('[]');
    expect(await read()).toBe(true);
    expect(execGh.mock.lastCall[0]).toEqual(['pr', 'list', '--repo', 'github.com/atomantic/PortOS', '--state', 'all', '--head', 'cos/task-x/agent-1', '--json', 'state']);
    expect(execGh.mock.lastCall[2]).toMatchObject({ env: PINNED_ENV });
    execGh.mockResolvedValueOnce('[{"state":"MERGED"}]');
    expect(await read()).toBe(true);
    execGh.mockResolvedValueOnce('[{"state":"OPEN"}]');
    expect(await read()).toBe(false);
    execGh.mockResolvedValueOnce('[{"state":"MERGED"},{"state":"CLOSED"}]');
    expect(await read()).toBe(false);
    execGh.mockRejectedValueOnce(new Error('gh failed'));
    expect(await read()).toBeNull();
    execGh.mockResolvedValueOnce('not json');
    expect(await read()).toBeNull();
    getOriginInfo.mockResolvedValueOnce({ hasOrigin: true, isGithub: false, host: 'gitlab.example.com', fullName: 'o/r' });
    expect(await read()).toBeNull();
  });
});

describe('gatherBranchState', () => {
  it('gathers every candidate tip from enumeration without a per-branch ref lookup', async () => {
    const branches = ['feature/one', 'feature/two'].map((name, index) => ({
      name, merged: true, tip: String(index + 1).repeat(40),
    }));
    git.getBranches.mockResolvedValue(branches);
    wt.listWorktrees.mockResolvedValue([]);
    execGh.mockResolvedValue('[]');
    const gathered = await gatherBranchState('/repo', { defaultBranch: 'main' });
    expect(gathered.map(row => [row.branch, row.tip])).toEqual(branches.map(row => [row.name, row.tip]));
    expect(execGit.mock.calls.filter(([args]) => ['rev-parse', 'show-ref'].includes(args[0]))).toEqual([]);
  });

  it('recomputes divergence at the enumerated commits when the batch target moved', async () => {
    const target = '1'.repeat(40);
    const feature = '2'.repeat(40);
    git.getBranches.mockResolvedValue([{ name: 'feature', merged: true, tip: feature }]);
    wt.listWorktrees.mockResolvedValue([]);
    execGh.mockResolvedValue('[]');
    execGit.mockImplementation(async args => {
      if (args[0] === 'for-each-ref') return { exitCode: 0, stdout: [
        ['*', 'main', '', '', 'commit', target, '1 0'],
        [' ', 'feature', '', '', 'commit', feature, '7 3'],
      ].map(fields => fields.join('\0')).join('\n') };
      if (args[0] === 'rev-list') return { exitCode: 0, stdout: '2\t4' };
      return { exitCode: 0, stdout: '' };
    });
    expect(await gatherBranchState('/repo', { defaultBranch: 'main' })).toMatchObject([{ ahead: 4, behind: 2 }]);
    expect(execGit.mock.calls.some(([args]) => args[0] === 'rev-list' && args.includes(`${target}...${feature}`))).toBe(true);
  });

  it('holds every branch when the single policy snapshot is unreadable', async () => {
    const { readBranchCompletionPolicies } = await import('./branchCompletionPolicy.js');
    readBranchCompletionPolicies.mockRejectedValueOnce(new Error('synthetic archive failure'));
    git.getBranches.mockResolvedValue(['feature/one', 'feature/two'].map(name => ({ name, merged: true, tip: RETIRE_HEAD })));
    wt.listWorktrees.mockResolvedValue([]);
    execGh.mockResolvedValue('[]');
    const rows = await gatherBranchState('/repo', { defaultBranch: 'main' });
    expect(rows.map(row => row.completionPolicyReason)).toEqual(['pr-completion-policy-unavailable', 'pr-completion-policy-unavailable']);
    expect(readBranchCompletionPolicies).toHaveBeenCalledTimes(1);
  });

  it('excludes default/current/protected and folds in worktree + PR facts', async () => {
    git.getBranches.mockResolvedValue([
      { name: 'main', isDefault: true, current: true, tracking: 'origin/main', merged: false },
      { name: 'release', isDefault: false, current: false, tracking: 'origin/release', merged: false },
      // Long-lived shared branches that must never be reconciled or handed to the agent.
      { name: 'develop', isDefault: false, current: false, tracking: 'origin/develop', merged: false },
      { name: 'gh-pages', isDefault: false, current: false, tracking: 'origin/gh-pages', merged: false },
      { name: 'next/issue-2199', isDefault: false, current: false, tracking: 'origin/next/issue-2199', merged: false },
      { name: 'next/issue-2190', isDefault: false, current: false, tracking: 'origin/next/issue-2190', merged: true }
    ]);
    wt.listWorktrees.mockResolvedValue([
      { head: RETIRE_HEAD, path: '/wt/2199', branch: 'refs/heads/next/issue-2199' }
    ]);
    execGh.mockResolvedValue(JSON.stringify([
      { number: 2206, headRefName: 'next/issue-2199', mergeable: 'MERGEABLE', isDraft: false, url: 'u' }
    ]));
    git.hasBranchMergeEvidence.mockResolvedValue(false);

    const inputs = await gatherBranchState('/repo', { defaultBranch: 'main' });
    const names = inputs.map((i) => i.branch);
    expect(names).toEqual(['next/issue-2199', 'next/issue-2190']); // main/release/develop/gh-pages excluded

    const i2199 = inputs.find((i) => i.branch === 'next/issue-2199');
    expect(i2199.hasWorktree).toBe(true);
    expect(i2199.openPr.number).toBe(2206);
    expect(inputs.find((i) => i.branch === 'next/issue-2190').isMerged).toBe(true);
  });

  it('resolves PRs on a GitHub Enterprise host via a host-qualified --repo selector', async () => {
    // isGithub is github.com-only, but the enterprise host classifies as GitHub —
    // the scan must still run, targeting HOST/OWNER/REPO (not a bare OWNER/REPO,
    // which gh would resolve against github.com).
    getOriginInfo.mockResolvedValueOnce({
      hasOrigin: true, isGithub: false, host: 'github.acme.example', fullName: 'acme/app'
    });
    git.getBranches.mockResolvedValue([
      { name: 'next/issue-77', isDefault: false, current: false, tracking: 'origin/next/issue-77', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    execGh.mockResolvedValueOnce(JSON.stringify([
      { number: 77, headRefName: 'next/issue-77', mergeable: 'MERGEABLE', isDraft: false, url: 'u' }
    ]));

    const inputs = await gatherBranchState('/repo', { defaultBranch: 'main' });
    expect(inputs.find((i) => i.branch === 'next/issue-77').openPr.number).toBe(77);
    const args = execGh.mock.calls[0][0];
    const repoIdx = args.indexOf('--repo');
    expect(args[repoIdx + 1]).toBe('github.acme.example/acme/app');
  });

  it('returns no PR facts on a non-GitHub host (GitLab origin)', async () => {
    getOriginInfo.mockResolvedValueOnce({
      hasOrigin: true, isGithub: false, host: 'gitlab.com', fullName: 'acme/app'
    });
    git.getBranches.mockResolvedValue([
      { name: 'next/issue-88', isDefault: false, current: false, tracking: 'origin/next/issue-88', merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    execGh.mockClear();

    const inputs = await gatherBranchState('/repo', { defaultBranch: 'main' });
    expect(inputs.find((i) => i.branch === 'next/issue-88').openPr).toBeNull();
    expect(execGh).not.toHaveBeenCalled();
  });

  // The read-only leftover-branch detector calls this once per managed app, and
  // an app's repoPath can be a directory with no origin (a static-site folder,
  // a checkout whose remote was never added). `origin` is already resolved by
  // the time the reads fan out, so probing the remote anyway bought nothing and
  // logged `❌ … git ls-remote origin failed` for that app on every cycle — the
  // exact per-cycle failure reconcile's own two remote reads are gated to avoid.
  it('skips the remote probe on a repo with no origin', async () => {
    getOriginInfo.mockResolvedValue({
      hasOrigin: false, isGithub: false, host: null, fullName: null
    });
    git.getBranches.mockResolvedValue([
      { name: 'local/only', isDefault: false, current: false, tracking: null, merged: false }
    ]);
    wt.listWorktrees.mockResolvedValue([]);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    execGit.mockImplementation(async (args) => (args[0] === 'ls-remote'
      ? { stdout: '', stderr: "fatal: 'origin' does not appear to be a git repository", exitCode: 128 }
      : { stdout: '', exitCode: 0 }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const inputs = await gatherBranchState('/repo', { defaultBranch: 'main' });
    expect(inputs.find((i) => i.branch === 'local/only').hasOrigin).toBe(false);
    expect(execGit).not.toHaveBeenCalledWith(
      expect.arrayContaining(['ls-remote']), expect.anything(), expect.anything()
    );
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('bounds per-branch inspection concurrency to 5 and preserves exact candidate order', async () => {
    const names = Array.from({ length: 12 }, (_, idx) => `feature/branch-${String(idx).padStart(2, '0')}`);
    git.getBranches.mockResolvedValue(names.map((name) => ({
      name, isDefault: false, current: false, tracking: null, merged: false,
    })));
    wt.listWorktrees.mockResolvedValue([]);

    let inFlight = 0;
    let peakInFlight = 0;
    git.hasBranchMergeEvidence.mockImplementation(async (_repo, branch) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      // Earlier branches resolve slower than later ones so out-of-order completion would scramble results.
      const idx = names.indexOf(branch);
      await new Promise((resolve) => setTimeout(resolve, (names.length - idx) * 3));
      inFlight -= 1;
      return idx % 2 === 0;
    });

    const inputs = await gatherBranchState('/repo', { defaultBranch: 'main', hasOrigin: false, origin: null });
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(5);
    expect(inputs.map((row) => row.branch)).toEqual(names);
    expect(inputs.map((row) => row.isMerged)).toEqual(names.map((_, idx) => idx % 2 === 0));
  });
});

describe('isAbandonedAgentWorktree', () => {
  const live = new Set(['agent-aaaaaaaa']);

  it('is true only for an unlocked agent worktree whose agent is not running', () => {
    expect(isAbandonedAgentWorktree({ head: RETIRE_HEAD, path: '/wt/agent-bbbbbbbb', activeAgentIds: live })).toBe(true);
    expect(isAbandonedAgentWorktree({ head: RETIRE_HEAD, path: '/wt/agent-aaaaaaaa', activeAgentIds: live })).toBe(false);
    expect(isAbandonedAgentWorktree({ head: RETIRE_HEAD, path: '/wt/agent-bbbbbbbb', locked: true, activeAgentIds: live })).toBe(false);
  });

  it('never claims a human /claim worktree, a non-agent sibling, or a missing path', () => {
    expect(isAbandonedAgentWorktree({ head: RETIRE_HEAD, path: '/wt/claim-fix-thing', activeAgentIds: live })).toBe(false);
    expect(isAbandonedAgentWorktree({ head: RETIRE_HEAD, path: '/wt/next-issue-42', activeAgentIds: live })).toBe(false);
    expect(isAbandonedAgentWorktree({ head: RETIRE_HEAD, path: '', activeAgentIds: live })).toBe(false);
  });

  // Sentinel, not a plain collection: an empty Set is an authoritative "nothing is
  // running" (the common case), while an omitted/non-Set value means liveness is
  // unknown and must fail safe toward protecting the worktree.
  it('treats an empty Set as authoritative but an absent one as unknown', () => {
    expect(isAbandonedAgentWorktree({ head: RETIRE_HEAD, path: '/wt/agent-bbbbbbbb', activeAgentIds: new Set() })).toBe(true);
    expect(isAbandonedAgentWorktree({ head: RETIRE_HEAD, path: '/wt/agent-bbbbbbbb' })).toBe(false);
    expect(isAbandonedAgentWorktree({ head: RETIRE_HEAD, path: '/wt/agent-bbbbbbbb', activeAgentIds: ['agent-cccccccc'] })).toBe(false);
  });
});

describe('isAbandonedClaimWorktree', () => {
  it('recognizes an unlocked claim tree only with authoritative liveness', () => {
    const dirty = { head: RETIRE_HEAD, path: '/wt/claim-issue-42', worktreeDirty: true };
    expect(isAbandonedClaimWorktree({ ...dirty, activeAgentIds: new Set() })).toBe(true);
    expect(isAbandonedClaimWorktree({ ...dirty, activeAgentIds: new Set(['claim-issue-42']) })).toBe(false);
    expect(isAbandonedClaimWorktree({ ...dirty, locked: true, activeAgentIds: new Set() })).toBe(false);
    expect(isAbandonedClaimWorktree({ ...dirty })).toBe(false);
    expect(isAbandonedClaimWorktree({ ...dirty, worktreeDirty: false, activeAgentIds: new Set() })).toBe(false);
  });

  it('never treats an agent or ordinary sibling tree as a claim', () => {
    const activeAgentIds = new Set();
    expect(isAbandonedClaimWorktree({ head: RETIRE_HEAD, path: '/wt/agent-deadbeef', worktreeDirty: true, activeAgentIds })).toBe(false);
    expect(isAbandonedClaimWorktree({ head: RETIRE_HEAD, path: '/wt/next-issue-42', worktreeDirty: true, activeAgentIds })).toBe(false);
    expect(isAbandonedClaimWorktree({ head: RETIRE_HEAD, path: '', worktreeDirty: true, activeAgentIds })).toBe(false);
  });
});

describe('resolveLiveOwnerReason', () => {
  const live = new Set(['agent-aaaaaaaa']);

  it('reports dispatch-side ownership while cleanup keeps claim worktrees protected', () => {
    expect(resolveLiveOwnerReason({ head: RETIRE_HEAD, path: '/wt/agent-aaaaaaaa', activeAgentIds: live })).toBe('worktree-active-agent');
    expect(resolveLiveOwnerReason({ head: RETIRE_HEAD, path: '/wt/agent-bbbbbbbb', locked: true, activeAgentIds: live })).toBe('worktree-locked');
    // A claim directory identifies the claim, but not a live process — this side
    // passes allowLiveClaim. The cleanup-side protection remains covered by
    // worktreeProtectionReason. A lock still wins, structurally: the gate tests
    // it before the claim, so no slug rewriting happens here.
    expect(resolveLiveOwnerReason({ head: RETIRE_HEAD, path: '/wt/claim-fix-thing', activeAgentIds: live })).toBeNull();
    expect(resolveLiveOwnerReason({ head: RETIRE_HEAD, path: '/wt/claim-fix-thing', locked: true, activeAgentIds: live })).toBe('worktree-locked');
  });

  it('lets a LIVE owner outrank the claim exception, not the other way round', () => {
    // The scheduler adds live claim-worktree basenames to activeAgentIds, and
    // the gate tests liveness BEFORE the claim exception. Never hand a branch
    // to an agent while something says a process still owns it.
    expect(resolveLiveOwnerReason({ head: RETIRE_HEAD, path: '/wt/claim-fix-thing', activeAgentIds: new Set(['claim-fix-thing']) }))
      .toBe('worktree-active-agent');
  });

  it('is null for a free worktree, a dead agent, and no worktree at all', () => {
    expect(resolveLiveOwnerReason({ head: RETIRE_HEAD, path: '/wt/agent-bbbbbbbb', activeAgentIds: live })).toBeNull();
    expect(resolveLiveOwnerReason({ head: RETIRE_HEAD, path: '/wt/next-issue-42', activeAgentIds: live })).toBeNull();
    expect(resolveLiveOwnerReason({ head: RETIRE_HEAD, path: null, activeAgentIds: live })).toBeNull();
  });

  // The one case worktreeProtectionReason can't answer: it is only ever called with
  // an authoritative Set, so a missing one reads there as "nobody is running". For a
  // DISPATCH decision that default is backwards — presume live, like
  // isAbandonedAgentWorktree does.
  it('presumes an agent worktree is live when liveness is UNKNOWN', () => {
    expect(resolveLiveOwnerReason({ head: RETIRE_HEAD, path: '/wt/agent-bbbbbbbb' })).toBe('worktree-agent-liveness-unknown');
    expect(resolveLiveOwnerReason({ head: RETIRE_HEAD, path: '/wt/agent-bbbbbbbb', activeAgentIds: ['agent-cccccccc'] })).toBe('worktree-agent-liveness-unknown');
    // …but an authoritative empty Set really does mean nothing is running.
    expect(resolveLiveOwnerReason({ head: RETIRE_HEAD, path: '/wt/agent-bbbbbbbb', activeAgentIds: new Set() })).toBeNull();
    // and a non-agent worktree is nobody's live session either way.
    expect(resolveLiveOwnerReason({ head: RETIRE_HEAD, path: '/wt/next-issue-42' })).toBeNull();
  });

  // Ownership lives in the branch NAME (`cos/<taskId>/<agentId>`), so it outlives the
  // worktree. /do:pr's Phase-7 cleanup removes the worktree while the agent is still
  // running — without this the branch reads as un-owned, classifies IN_REVIEW, and
  // the coordinator is dispatched onto a branch its own agent is still pushing to.
  it('holds a branch whose OWNING agent is live even after its worktree is gone', () => {
    expect(resolveLiveOwnerReason({ branch: 'cos/task-abc/agent-aaaaaaaa', path: null, activeAgentIds: live }))
      .toBe('branch-active-agent');
    // A finished agent's branch is free again.
    expect(resolveLiveOwnerReason({ branch: 'cos/task-abc/agent-bbbbbbbb', path: null, activeAgentIds: live })).toBeNull();
    // Non-agent branch names are never owner keys, even by coincidence of suffix.
    expect(resolveLiveOwnerReason({ branch: 'feature/agent-aaaaaaaa-ui', path: null, activeAgentIds: live })).toBeNull();
    expect(resolveLiveOwnerReason({ branch: 'main', path: null, activeAgentIds: live })).toBeNull();
    // Liveness must be authoritative to claim a branch is owned — a non-Set can't
    // answer, and the branch alone (unlike an agent-* worktree) is not evidence.
    expect(resolveLiveOwnerReason({ branch: 'cos/task-abc/agent-aaaaaaaa', path: null })).toBeNull();
  });
});

describe('gatherDivergence', () => {
  // Drives execGit by subcommand so each probe can be answered independently.
  const mockGit = ({ counts = '3\t2', mergeBase = 'base1', defaultChanged = '', branchChanged = '' } = {}) => {
    execGit.mockImplementation(async (args) => {
      if (pinnedRef(args)) return { stdout: RETIRE_HEAD, exitCode: 0 };
      if (args[0] === 'rev-list') return { stdout: counts, exitCode: 0 };
      if (args[0] === 'merge-base') return { stdout: mergeBase, exitCode: 0 };
      if (args[0] === 'diff' && args[args.length - 1] === 'main') return { stdout: defaultChanged, exitCode: 0 };
      if (args[0] === 'diff') return { stdout: branchChanged, exitCode: 0 };
      return { stdout: '', exitCode: 0 };
    });
  };

  it('reports drift counts and the files BOTH sides changed since the merge base', async () => {
    mockGit({
      counts: '101\t1',
      defaultChanged: 'server/services/agent/agentWorktreeCleanup.js\nserver/lib/prDisposition.js\ndocs/UNRELATED.md',
      branchChanged: 'server/services/agent/agentWorktreeCleanup.js\nserver/services/prAutoMerge.js'
    });
    const d = await gatherDivergence('/repo', 'stale-branch', 'main');
    expect(d.behind).toBe(101);
    expect(d.ahead).toBe(1);
    // Only the shared file — the branch's own new file and main's unrelated doc are not collisions.
    expect(d.collisionPaths).toEqual(['server/services/agent/agentWorktreeCleanup.js']);
  });

  // An abandoned worktree's branch has NO commits, so its change set lives
  // entirely in the working tree. Probing only committed diffs would report a
  // clean, collision-free branch while the real collision sits uncommitted —
  // exactly the case this whole check exists for.
  it('counts uncommitted paths as part of the branch\'s change set', async () => {
    mockGit({ defaultChanged: 'server/services/agent/agentWorktreeCleanup.js', branchChanged: '' });
    const d = await gatherDivergence('/repo', 'abandoned', 'main', ['server/services/agent/agentWorktreeCleanup.js', 'server/services/prAutoMerge.js']);
    expect(d.collisionPaths).toEqual(['server/services/agent/agentWorktreeCleanup.js']);
  });

  // Every branch touches the changelog, so alphabetical order would put it first
  // on virtually every entry and bury the source files that actually reveal a
  // reimplementation. It stays listed (it IS a real conflict) but ranks last.
  it('ranks always-churning files (changelog, lockfiles, README) below source files', async () => {
    const shared = '.changelog/NEXT.md\nserver/lib/README.md\npackage-lock.json\nserver/services/agent/agentWorktreeCleanup.js\nclient/src/components/cos/constants.js';
    mockGit({ defaultChanged: shared, branchChanged: shared });
    const { collisionPaths } = await gatherDivergence('/repo', 'b', 'main');
    expect(collisionPaths).toEqual([
      'client/src/components/cos/constants.js',
      'server/services/agent/agentWorktreeCleanup.js',
      '.changelog/NEXT.md',
      'package-lock.json',
      'server/lib/README.md'
    ]);
  });

  it('reports no collisions when the default branch has not touched the same files', async () => {
    mockGit({ defaultChanged: 'docs/OTHER.md', branchChanged: 'server/services/thing.js' });
    expect((await gatherDivergence('/repo', 'b', 'main')).collisionPaths).toEqual([]);
  });

  // A git failure must degrade to "unknown", never to a confident "no drift" —
  // the gate keys off these values to decide how hard to look for supersession.
  it('degrades to null counts and no collisions when git fails', async () => {
    execGit.mockRejectedValue(new Error('not a git repository'));
    const d = await gatherDivergence('/repo', 'b', 'main');
    expect(d).toEqual({ behind: null, ahead: null, collisionPaths: [] });
  });

  it('degrades when the branches share no history (no merge base)', async () => {
    mockGit({ counts: '5\t5', mergeBase: '' });
    const d = await gatherDivergence('/repo', 'orphan', 'main');
    expect(d.behind).toBe(5);
    expect(d.collisionPaths).toEqual([]);
  });

  it('deduplicates concurrent defaultChanges diff lookups sharing a mergeBase', async () => {
    let defaultDiffCalls = 0;
    let releaseDefaultDiff;
    const defaultDiffGate = new Promise((resolve) => { releaseDefaultDiff = resolve; });

    execGit.mockImplementation(async (args) => {
      if (args[0] === 'merge-base') return { stdout: 'shared-base\n', exitCode: 0 };
      if (args[0] === 'diff' && args[args.length - 1] === 'main') {
        defaultDiffCalls += 1;
        await defaultDiffGate;
        return { stdout: 'server/shared.js\nserver/other.js\n', exitCode: 0 };
      }
      if (args[0] === 'diff') {
        const branch = args[args.length - 1];
        return { stdout: branch === 'b1' ? 'server/shared.js\n' : branch === 'b2' ? 'server/other.js\n' : '', exitCode: 0 };
      }
      return { stdout: '', exitCode: 0 };
    });

    const defaultChanges = new Map();
    const p1 = gatherDivergence('/repo', 'b1', 'main', [], { counts: { ahead: 1, behind: 2 }, defaultChanges });
    const p2 = gatherDivergence('/repo', 'b2', 'main', [], { counts: { ahead: 1, behind: 2 }, defaultChanges });
    const p3 = gatherDivergence('/repo', 'b3', 'main', ['server/shared.js'], { counts: { ahead: 0, behind: 2 }, defaultChanges });

    // Let all three reach the shared merge-base lookup before releasing the diff.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(defaultDiffCalls).toBe(1);
    releaseDefaultDiff();

    const [d1, d2, d3] = await Promise.all([p1, p2, p3]);
    expect(defaultDiffCalls).toBe(1);
    expect(d1.collisionPaths).toEqual(['server/shared.js']);
    expect(d2.collisionPaths).toEqual(['server/other.js']);
    expect(d3.collisionPaths).toEqual(['server/shared.js']);
  });

  it('evicts a failed shared defaultChanges promise so later calls retry and recover', async () => {
    let defaultDiffCalls = 0;
    let releaseFirstDiff;
    const firstDiffGate = new Promise((resolve) => { releaseFirstDiff = resolve; });

    execGit.mockImplementation(async (args) => {
      if (args[0] === 'merge-base') return { stdout: 'shared-base\n', exitCode: 0 };
      if (args[0] === 'diff' && args[args.length - 1] === 'main') {
        defaultDiffCalls += 1;
        if (defaultDiffCalls === 1) {
          await firstDiffGate;
          return { stdout: '', stderr: 'fatal: transient read failure', exitCode: 128 };
        }
        return { stdout: 'shared.js\n', exitCode: 0 };
      }
      if (args[0] === 'diff') return { stdout: 'shared.js\n', exitCode: 0 };
      return { stdout: '', exitCode: 0 };
    });

    const defaultChanges = new Map();
    const p1 = gatherDivergence('/repo', 'b1', 'main', [], { counts: { ahead: 1, behind: 2 }, defaultChanges });
    const p2 = gatherDivergence('/repo', 'b2', 'main', [], { counts: { ahead: 1, behind: 2 }, defaultChanges });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(defaultDiffCalls).toBe(1);
    releaseFirstDiff();

    const [d1, d2] = await Promise.all([p1, p2]);
    expect(d1.collisionPaths).toEqual([]);
    expect(d2.collisionPaths).toEqual([]);
    expect(defaultChanges.has('shared-base')).toBe(false);

    // Subsequent call after the failed cohort retries and caches the successful Set.
    const d3 = await gatherDivergence('/repo', 'b3', 'main', [], { counts: { ahead: 1, behind: 2 }, defaultChanges });
    expect(defaultDiffCalls).toBe(2);
    expect(d3.collisionPaths).toEqual(['shared.js']);
    expect(defaultChanges.has('shared-base')).toBe(true);

    // A further call reuses the cached successful Set without re-running git diff.
    const d4 = await gatherDivergence('/repo', 'b4', 'main', [], { counts: { ahead: 1, behind: 2 }, defaultChanges });
    expect(defaultDiffCalls).toBe(2);
    expect(d4.collisionPaths).toEqual(['shared.js']);
  });
});

describe('branchPriorityRank / prioritizeBranches', () => {
  it('ranks recognized work-branch prefixes ahead of unrecognized ones, in list order', () => {
    expect(branchPriorityRank('claim/issue-1')).toBeLessThan(branchPriorityRank('cos/task/agent'));
    expect(branchPriorityRank('cos/task/agent')).toBeLessThan(branchPriorityRank('feature/x'));
    expect(branchPriorityRank('feature/x')).toBeLessThan(branchPriorityRank('random-scratch'));
    // Hyphen and slash separators both match; a bare keyword substring does not.
    expect(branchPriorityRank('feature-x')).toBe(branchPriorityRank('feature/x'));
    expect(branchPriorityRank('featureful')).toBe(branchPriorityRank('random-scratch'));
  });

  it('sorts by priority, ties broken by name, without mutating the input', () => {
    const input = [
      { branch: 'zzz-scratch' },
      { branch: 'feature/b' },
      { branch: 'claim/issue-9' },
      { branch: 'feature/a' },
      { branch: 'cos/task/agent-1' }
    ];
    const out = prioritizeBranches(input);
    expect(out.map((b) => b.branch)).toEqual([
      'claim/issue-9', 'cos/task/agent-1', 'feature/a', 'feature/b', 'zzz-scratch'
    ]);
    // Pure: original order untouched.
    expect(input[0].branch).toBe('zzz-scratch');
  });
});

describe('actionOn', () => {
  it('is ON for absent/true, OFF only for explicit false', () => {
    expect(actionOn(undefined, 'openPr')).toBe(true);
    expect(actionOn({}, 'openPr')).toBe(true);
    expect(actionOn({ openPr: true }, 'openPr')).toBe(true);
    expect(actionOn({ openPr: false }, 'openPr')).toBe(false);
  });
});

describe('limitBranchesForAgent', () => {
  it('keeps the prioritized prefix and leaves the input untouched', () => {
    const input = [{ branch: 'claim/1' }, { branch: 'feature/2' }, { branch: 'fix/3' }];
    expect(limitBranchesForAgent(input, 2)).toEqual(input.slice(0, 2));
    expect(input).toHaveLength(3);
  });

  it('preserves legacy all-at-once behavior for an absent or invalid limit', () => {
    const input = [{ branch: 'a' }, { branch: 'b' }];
    expect(limitBranchesForAgent(input)).toBe(input);
    expect(limitBranchesForAgent(input, 0)).toBe(input);
    expect(limitBranchesForAgent(input, 1.5)).toBe(input);
  });
});

describe('filterActionable', () => {
  const inFlight = [
    { branch: 'a', state: 'NEEDS_PR' },
    { branch: 'b', state: 'CONFLICTED' },
    { branch: 'c', state: 'IN_REVIEW' }
  ];

  it('keeps every state when all actions are on (defaults)', () => {
    expect(filterActionable(inFlight, {}).map((b) => b.branch)).toEqual(['a', 'b', 'c']);
  });

  it('drops NEEDS_PR when openPr is off', () => {
    expect(filterActionable(inFlight, { openPr: false }).map((b) => b.branch)).toEqual(['b', 'c']);
  });

  it('drops CONFLICTED when resolveConflicts is off, and IN_REVIEW only when BOTH resolveConflicts and autoMerge are off', () => {
    expect(filterActionable(inFlight, { resolveConflicts: false }).map((b) => b.branch)).toEqual(['a', 'c']);
    expect(filterActionable(inFlight, { resolveConflicts: false, autoMerge: false }).map((b) => b.branch)).toEqual(['a']);
  });

  it('never surfaces a non-actionable state (MERGED/WIP)', () => {
    expect(filterActionable([{ branch: 'm', state: 'MERGED' }, { branch: 'w', state: 'WIP' }], {})).toEqual([]);
  });

  it('keeps ABANDONED_WIP by default and drops it only when finishAbandoned is off', () => {
    const abandoned = [{ branch: 'z', state: 'ABANDONED_WIP' }];
    expect(filterActionable(abandoned, {}).map((b) => b.branch)).toEqual(['z']);
    expect(filterActionable(abandoned, { finishAbandoned: false })).toEqual([]);
  });
});

describe('desiredEndState', () => {
  it('tells IN_REVIEW to merge only when autoMerge is on', () => {
    expect(desiredEndState('IN_REVIEW', {})).toContain('gh pr merge <num> --merge --match-head-commit <verified-head>');
    expect(desiredEndState('IN_REVIEW', { autoMerge: false })).toContain('Do NOT merge');
  });

  // The supersession gate is the answer to "is this work still needed?" — the one
  // failure a completeness check cannot catch, because superseded work IS
  // complete. It has to reach every state that can end in a merge, and it has to
  // come FIRST: once an agent has resolved the conflicts, the regression looks
  // like a deliberate merge.
  it.each(['ABANDONED_WIP', 'NEEDS_PR', 'CONFLICTED'])('opens the %s instruction with the supersession gate', (state) => {
    const instruction = desiredEndState(state, {}, {
      behind: 101,
      collisionPaths: ['server/services/agent/agentWorktreeCleanup.js', 'client/src/components/cos/constants.js'],
      worktreePath: '/wt/agent-deadbeef'
    });
    expect(instruction).toContain('101 commit(s) behind');
    expect(instruction).toContain('`server/services/agent/agentWorktreeCleanup.js`');
    expect(instruction).toContain('SUPERSEDED');
    expect(instruction).toContain('still needed');
    expect(instruction).toMatch(/[\\/]repo[\\/]data[\\/]cos[\\/]branch-reconcile-verdicts\.json/);
    expect(instruction).toContain('retires an eligible branch and clean checkout');
    expect(instruction).toContain('cleanup held (worktree-dirty)');
    expect(instruction).toContain('only at the absolute ledger path');
    // Ordering: the gate precedes any instruction to commit/rebase/resolve.
    const gateAt = instruction.indexOf('still needed');
    for (const later of ['/do:pr', 'resolve all conflicts', 'commit it on this branch']) {
      const at = instruction.indexOf(later);
      if (at !== -1) expect(at).toBeGreaterThan(gateAt);
    }
  });

  it('names a resolvable conflict as NOT proof the work is wanted', () => {
    const instruction = desiredEndState('CONFLICTED', {}, { behind: 40, collisionPaths: ['server/services/thing.js'] });
    expect(instruction).toContain('a conflict you can resolve is exactly how a regression gets in');
  });

  it('softens the gate but keeps it when nothing collides', () => {
    const instruction = desiredEndState('NEEDS_PR', {}, { behind: 2, collisionPaths: [] });
    expect(instruction).toContain('supersession is unlikely');
    expect(instruction).not.toContain('read the default branch\'s current version');
  });

  // Verification remains mandatory; unrelated base movement must not rewrite
  // the branch and invalidate its current-head checks.
  it.each(['ABANDONED_WIP', 'NEEDS_PR', 'CONFLICTED'])('makes %s verify before pushing without mandatory base rebasing', (state) => {
    const instruction = desiredEndState(state, {}, { worktreePath: '/wt/agent-deadbeef' });
    expect(instruction).toContain('Rebase only for actual conflicts');
    expect(instruction).toContain('Base movement alone does not require a rebase or another CI run');
    expect(instruction).not.toContain('Rebase onto the default branch before opening or updating a PR');
    expect(instruction).toContain('Never push a branch whose tests you have not seen pass');
  });

  it('tells ABANDONED_WIP to read and finish the whole worktree, then ship', () => {
    const instruction = desiredEndState('ABANDONED_WIP', {}, { worktreePath: '/wt/agent-deadbeef' });
    expect(instruction).toContain('/wt/agent-deadbeef');
    expect(instruction).toContain('UNCOMMITTED');
    expect(instruction).toContain('finish incomplete code');
    expect(instruction).toContain('Do not merely inventory unfinished work');
    expect(instruction).toContain('exceptional blocked outcome');
    expect(instruction).toContain('/do:pr --no-merge');
    expect(instruction).toContain('gh pr merge <num> --merge --match-head-commit <verified-head>');
  });

  it('tells NEEDS_PR to finish incomplete work instead of leaving it for another run', () => {
    const instruction = desiredEndState('NEEDS_PR', {});
    expect(instruction).toContain('If it is incomplete, finish it on this branch');
    expect(instruction).toContain('do not merely report it for another run');
    expect(instruction).toContain('genuinely impossible');
  });

  it('stops ABANDONED_WIP at an open PR when autoMerge is off', () => {
    const instruction = desiredEndState('ABANDONED_WIP', { autoMerge: false }, { worktreePath: '/wt/agent-deadbeef' });
    expect(instruction).toContain('Do NOT merge');
    expect(instruction).not.toContain('gh pr merge');
  });

  it('gives NEEDS_PR a completeness gate and CONFLICTED a rebase instruction', () => {
    expect(desiredEndState('NEEDS_PR', {})).toContain('/do:pr');
    expect(desiredEndState('CONFLICTED', {})).toContain('Rebase');
  });

  // CONFLICTED must drive to merge exactly like the other three merge-eligible
  // states — otherwise an agent that resolves conflicts and pushes just stops,
  // leaving a green PR open until the next scheduled run re-classifies it as
  // IN_REVIEW, contradicting driveToMerge's own "opening the PR is NOT the end
  // state" principle.
  it('tells CONFLICTED to merge only when autoMerge is on', () => {
    expect(desiredEndState('CONFLICTED', {})).toContain('gh pr merge <num> --merge --match-head-commit <verified-head>');
    expect(desiredEndState('CONFLICTED', { autoMerge: false })).toContain('Do NOT merge');
    expect(desiredEndState('CONFLICTED', { autoMerge: false })).not.toContain('gh pr merge');
  });

  // The miss this pins: a NEEDS_PR run opened a PR, reported "left open for
  // review", and exited 51s later — while CI was still running on a branch the
  // task was supposed to finish. "PR opened" is a step, not the end state.
  it('drives NEEDS_PR past the PR to a merge when autoMerge is on', () => {
    const instruction = desiredEndState('NEEDS_PR', {});
    expect(instruction).toContain('gh pr checks <num> --required');
    expect(instruction).toContain('gh pr merge <num> --merge --match-head-commit <verified-head>');
    expect(instruction).toContain('NOT the end state');
  });

  it('stops NEEDS_PR at an open PR when autoMerge is off', () => {
    const instruction = desiredEndState('NEEDS_PR', { autoMerge: false });
    expect(instruction).toContain('Do NOT merge');
    expect(instruction).not.toContain('gh pr merge');
  });

  // `/do:pr --merge` hands the merge to slashdo, which tries GitHub-native
  // auto-merge first and reports the PR as "queued" — ending the run with CI
  // still pending, the exact unattended exit this instruction closes. So the PR
  // is always opened with `--no-merge` and the merge gate stays in the Do: line.
  it('always opens the PR with --no-merge so the merge gate stays in-session', () => {
    for (const actions of [{}, { autoMerge: false }]) {
      const instruction = desiredEndState('NEEDS_PR', actions);
      expect(instruction).toContain('/do:pr --no-merge');
      expect(instruction).not.toContain('/do:pr --merge');
    }
  });

  it('keeps delivery in-session unless a measured backlog has a durable successor', () => {
    for (const state of ['NEEDS_PR', 'IN_REVIEW']) {
      const instruction = desiredEndState(state, {});
      expect(instruction).toContain('gh pr checks <num> --required');
      expect(instruction).not.toContain('--auto --merge');
      expect(instruction).not.toContain('mergeHandoffMinQueuedRuns');
      const withThreshold = desiredEndState(state, {}, { mergeHandoff: true });
      expect(withThreshold).toContain('mergeHandoffMinQueuedRuns');
      expect(withThreshold).toContain('Unknown backlog, refused handoff');
    }
  });

  // branch-reconcile runs against ANY managed app; a repo that disallows merge
  // commits would strand the branch on a hardcoded `--merge`.
  it('pins every method fallback and uses the simplified cleanup contract', () => {
    const instruction = desiredEndState('IN_REVIEW', {});
    expect(instruction).toContain('--squash --match-head-commit <verified-head>');
    expect(instruction).toContain('--rebase --match-head-commit <verified-head>');
    expect(instruction).not.toContain('--delete-branch');
    expect(instruction).toContain('hosting provider reports the exact PR as MERGED');
    expect(instruction).toContain('PortOS cleans up the managed worktree and branch automatically after completion');
    expect(instruction).not.toContain('/checkouts/review');
    expect(instruction).not.toContain('/checkouts/retire');
  });

  it('names the real PR number when the branch already has one', () => {
    const instruction = desiredEndState('IN_REVIEW', {}, { prNumber: 42 });
    expect(instruction).toContain('gh pr checks 42 --required');
    expect(instruction).toContain('gh pr merge 42 --merge --match-head-commit <verified-head>');
    expect(instruction).not.toContain('<num>');
  });

  it('does not request or gate an IN_REVIEW branch on Copilot', () => {
    const instruction = desiredEndState('IN_REVIEW', {});
    expect(instruction).toContain('CI is green and the PR is MERGEABLE');
    expect(instruction.toLowerCase()).not.toContain('copilot');
    expect(instruction).not.toContain('request/await');
  });
});

it.each(['MERGEABLE', 'CONFLICTING'])('protects an open draft (%s) from reconcile and cleanup', mergeable => {
  const openPr = { isDraft: true, mergeable };
  expect(classifyBranch({ openPr, isMerged: false, hasUpstream: true })).toBe('WIP');
  expect(classifyBranch({ openPr, isMerged: true, worktreeDirty: true, abandonedAgentWorktree: true })).toBe('WIP');
  expect(filterActionable([{ branch: 'topic', state: 'IN_REVIEW', openPr }], {})).toEqual([]);
});
