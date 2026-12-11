vi.mock('./completedCheckoutEvidence.js', () => ({
  hasCompletedCheckoutEvidence: vi.fn(async records => records.some(agent => agent.result?.success === true)),
  readMergedClaimEvidence: vi.fn(async () => null),
}));
vi.mock('./branchCompletionPolicy.js', async () => ({
  ...await vi.importActual('./branchCompletionPolicy.js'),
  readBranchCompletionPolicies: vi.fn(async () => (await wt.listWorktrees()).map(tree => ({ id: 'completed-owner', status: 'completed', result: { success: true }, metadata: { sourceWorkspace: '/repo', worktreeBranch: tree.branch?.replace('refs/heads/', '') } }))),
  readBranchCompletionHold: vi.fn(async () => null),
}));
/**
 * Unit tests for the Branch & PR Reconciler deterministic core.
 *
 * - classifyBranch / classifyBranches — the pure state machine (no mocks).
 * - cleanupMerged — the safety gates: only delete a branch when it re-verifies
 *   merged AND its worktree is clean; a failed gate skips with a reason.
 * - reconcile — end-to-end wiring over a mocked gather (partitions cleaned /
 *   inFlight / wip correctly).
 */

vi.mock('./heldCheckoutRecovery.js', () => ({}));
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { dashboardEvents } from './dashboardEvents.js';

const gitMocks = vi.hoisted(() => ({
  getBranches: vi.fn(),
  deleteMergedRemoteBranches: vi.fn(async (_repo, names) => ({ deleted: names, skipped: [] })),
  getDefaultBranch: vi.fn(async () => 'main'),
  resolveForgeForRepo: vi.fn(async () => null),
  hasBranchMergeEvidence: vi.fn(),
  // Merged work with commits of its own, replayed onto main and unpublished:
  // what merged retirement retires (#16625). Cases that need another answer set it.
  readBranchLineage: vi.fn(async () => 'patch'),
  readBranchPublished: vi.fn(async () => false),
  deleteBranch: vi.fn(async () => ({ branch: 'x', results: { local: 'deleted' } }))
}));
vi.mock('./git/status.js', () => ({ getBranches: gitMocks.getBranches, getDefaultBranch: gitMocks.getDefaultBranch }));
vi.mock('./git/branchEvidence.js', () => ({
  hasBranchMergeEvidence: gitMocks.hasBranchMergeEvidence,
  readBranchLineage: gitMocks.readBranchLineage,
  readBranchPublished: gitMocks.readBranchPublished,
}));
vi.mock('./git/cleanup.js', () => ({
  deleteMergedRemoteBranches: gitMocks.deleteMergedRemoteBranches,
  deleteBranch: gitMocks.deleteBranch,
}));
vi.mock('./forgeAuth.js', () => ({ resolveForgeForRepo: gitMocks.resolveForgeForRepo }));
vi.mock('../lib/execGit.js', () => ({
  execGit: vi.fn(async () => ({ stdout: '', exitCode: 0 }))
}));
vi.mock('./cos/cosClaimOwnership.js', async (importOriginal) => ({
  ...await importOriginal(), readClaimOwnershipAgents: async () => [],
}));
vi.mock('./worktreeManager.js', async () => {
  const { AGENT_SCRATCH_PATHS, matchesScratchRoot } = await import('../lib/agent/agentScratchPaths.js');
  return {
    listWorktrees: vi.fn(async () => []),
    deleteCompletedLocalBranch: vi.fn(async () => true),
    readCheckoutPresence: vi.fn(async () => true),
    forceRemoveWorktreeDir: vi.fn(async () => ({ removed: true, warning: null })),
    reapMergedWorktrees: vi.fn(async () => ({ reaped: [], skipped: [] })),
    readWorktreeStatus: async (path) => {
      const { execGit } = await import('../lib/execGit.js');
      const result = await execGit(['status', '--porcelain'], path, { ignoreExitCode: true }).catch(() => null);
      return result?.exitCode === 0 ? result.stdout : null;
    },
    // Real pure classifier semantics: empty porcelain = clean, and every non-empty
    // line is a real change path (the suite never feeds it lockfile churn) EXCEPT
    // PortOS's own runtime scratch, which the real classifier subtracts for every
    // caller. Mocking that away would hide the case this suite exists to cover.
    // The paths matter — gatherDivergence intersects them with the default
    // branch's changes to find work that may have been superseded.
    classifyWorktreeDirt: vi.fn((p) => {
      const paths = (p || '').split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => l.replace(/^\s*\S+\s+/, ''))
        .filter((path) => !matchesScratchRoot(path, AGENT_SCRATCH_PATHS));
      return { hasRealChanges: paths.length > 0, realChangePaths: paths };
    }),
  };
});
// Worktree age drives the claim windows (STALE_CLAIM_IDLE_MS / SHIPPED_CLAIM_IDLE_MS),
// and gatherBranchState reads it via stat(). Default to "ancient" so tests that
// don't care about age behave as before; set worktreeMtimeMs to pin a specific age.
let worktreeMtimeMs = 0;
vi.mock('node:fs/promises', () => ({
  lstat: vi.fn(async () => ({ isFile: () => true, dev: 1n, ino: 2n, birthtimeNs: 3n })),
  stat: vi.fn(async () => ({ mtimeMs: worktreeMtimeMs })),
}));
const ensureForgeReachableMock = vi.fn(async () => ({ ok: true, status: 'ok', detail: null, remedy: null }));
const getIssueDispatchHintMock = vi.fn(async () => ({ status: 'unavailable', model: null, effort: null }));
vi.mock('./github/github.js', () => ({
  execGh: vi.fn(async () => '[]'),
  ensureForgeReachable: (...args) => ensureForgeReachableMock(...args),
  getIssueDispatchHint: (...args) => getIssueDispatchHintMock(...args),
}));
// The per-repo gh credential overlay (#7540). Mocked rather than real so the
// suite asserts what execGh RECEIVED without spawning git/gh probes.
const PINNED_ENV = { GH_TOKEN: 'token-for-other-account' };
const resolveForgeExecOptionsMock = vi.fn(async (repoPath) => ({
  cwd: repoPath || undefined,
  env: PINNED_ENV,
  customEnv: PINNED_ENV,
}));
vi.mock('./forgeExecOptions.js', () => ({
  resolveForgeExecOptions: (...args) => resolveForgeExecOptionsMock(...args),
}));
vi.mock('../lib/gitRemote.js', () => ({
  getOriginInfo: vi.fn(async () => ({
    hasOrigin: true, isGithub: true, host: 'github.com', fullName: 'atomantic/PortOS'
  }))
}));
// `tryReadFile`/`atomicWrite` are reached through supersededLedger.js (the
// SUPERSEDED verdict cache); the default `tryReadFile` returns null = no ledger,
// which is the fail-open "analyze everything" path the pre-#3842 suite assumes.
const tryReadFileMock = vi.fn(async () => null);
vi.mock('../lib/fileUtils.js', async () => {
  // Keep native separator, resolution and platform case-folding semantics while
  // file I/O stays mocked. A raw startsWith(`${dir}/`) rejects Windows roots.
  const { isPathInsideDir } = await vi.importActual('../lib/pathSafety.js');
  return {
    // `data` added alongside `root`/`cos` because `formatInFlightForPrompt`'s
    // dispatch-hint lookup now reaches `issueNumberFromRef` from
    // `issueReconcile.js`, whose module graph (via jira.js) reads `PATHS.data`
    // at import time — an incomplete PATHS here crashed with a raw TypeError
    // rather than a test failure.
    PATHS: { root: '/repo', cos: '/repo/data/cos', data: '/repo/data', worktrees: '/repo/data/cos/worktrees' },
    safeJSONParse: (raw, fallback) => { try { return JSON.parse(raw); } catch { return fallback; } },
    isPathInsideDir,
    tryReadFile: (...args) => tryReadFileMock(...args),
    atomicWrite: vi.fn(async () => {})
  };
});

const isMergedPrHeadMock = vi.fn(async () => false);
vi.mock('./prProbe.js', () => ({
  isMergedPrHead: (...args) => isMergedPrHeadMock(...args),
}));

vi.mock('./branchReconcileOutcome.js', () => ({
  recordWorkspaceCheckoutRetirement: vi.fn(async () => null),
  recordHeldCheckoutRetirement: vi.fn(async (_appId, receipt) => ({ retired: [{ ...receipt, archiveDir: null }] })),
}));

import {
  classifyBranch, classifyBranches, cleanupMerged as retireMerged, reconcile, gatherBranchState, worktreeProtectionReason,
  isAbandonedAgentWorktree, isAbandonedClaimWorktree, resolveLiveOwnerReason, gatherDivergence,
  actionOn, filterActionable, desiredEndState, formatInFlightForPrompt, actionableSignature,
  limitBranchesForAgent,
  branchPriorityRank, prioritizeBranches, describeIdleReconcilePark,
  SHIPPED_CLAIM_IDLE_MS, STALE_CLAIM_IDLE_MS, SUPERSEDED_UNMANAGED_IDLE_MS,
  listRemoteHeads, upstreamBranchName, parseRemoteHeads, partitionRemoteOrphans, reapOrphanedRemotes,
  reapSupersededBranches, buildActiveOwnerIds, readBranchUnshipped, retireMergedCheckouts
} from './branchReconcile.js';
const git = gitMocks;
import * as wt from './worktreeManager.js';
import { recordHeldCheckoutRetirement, recordWorkspaceCheckoutRetirement } from './branchReconcileOutcome.js';
import { hasCompletedCheckoutEvidence, readMergedClaimEvidence } from './completedCheckoutEvidence.js';
import { execGit } from '../lib/execGit.js';
import { execGh } from './github/github.js';
import { markHostShuttingDown, resetHostShutdownFlagForTests } from '../lib/hostShutdown.js';
import { getOriginInfo } from '../lib/gitRemote.js';
import { __resetForgeNoAccessLog } from '../lib/forgeAccessErrors.js';

const RETIRE_HEAD = 'a'.repeat(40);
const pinnedRef = args => args[0] === 'rev-parse' && args[1] === '--verify' && /^refs\/heads\/[^{}]+$/.test(args[2]);
const gitFixtureResult = (stdout = '', exitCode = 0) => async args => ({ stdout: pinnedRef(args) ? RETIRE_HEAD : stdout, exitCode });
let retirementTrees = [];
async function cleanupMerged(repo, target, branches, options) {
  retirementTrees = branches.filter(branch => branch.worktreePath).map(branch => ({
    path: branch.worktreePath, branch: `refs/heads/${branch.branch}`, head: RETIRE_HEAD, locked: branch.worktreeLocked,
  }));
  wt.listWorktrees.mockImplementation(async () => retirementTrees);
  return retireMerged(repo, target, branches, options);
}

beforeEach(() => {
  vi.clearAllMocks();
  isMergedPrHeadMock.mockReset().mockResolvedValue(false);
  git.readBranchLineage.mockReset().mockResolvedValue('patch');
  git.readBranchPublished.mockReset().mockResolvedValue(false);
  hasCompletedCheckoutEvidence.mockReset().mockImplementation(async records => records.some(agent => agent.result?.success === true));
  readMergedClaimEvidence.mockReset().mockResolvedValue(null);
  // Ancient by default, so age-indifferent tests keep their pre-window behavior;
  // a test that pins a specific age must not leak it into the next one.
  worktreeMtimeMs = 0;
  // clearAllMocks keeps implementations, so restore the default GitHub origin —
  // a case that swaps in a GitLab/origin-less remote would otherwise leak into
  // every test after it.
  // mockReset, not just the clearAllMocks above: a case that queued an unused
  // mockResolvedValueOnce/mockRejectedValueOnce leaves it at the head of the
  // queue, where it outranks this default and leaks into the NEXT test.
  getOriginInfo.mockReset();
  getOriginInfo.mockResolvedValue({
    hasOrigin: true, isGithub: true, host: 'github.com', fullName: 'atomantic/PortOS'
  });
  git.getDefaultBranch.mockResolvedValue('main');
  git.deleteMergedRemoteBranches.mockImplementation(async (_repo, names) => ({ deleted: names, skipped: [] }));
  git.deleteBranch.mockResolvedValue({ branch: 'x', results: { local: 'deleted' } });
  wt.forceRemoveWorktreeDir.mockImplementation(async (_repo, path) => { retirementTrees = (await wt.listWorktrees()).filter(tree => tree.path !== path); wt.listWorktrees.mockResolvedValue(retirementTrees); return { removed: true, warning: null }; });
  wt.reapMergedWorktrees.mockResolvedValue({ reaped: [], skipped: [] });
  wt.deleteCompletedLocalBranch.mockResolvedValue(true);
  execGit.mockImplementation(gitFixtureResult('', 0));
  tryReadFileMock.mockResolvedValue(null);
});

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
    retirementTrees = [{ path: worktreePath, branch: `refs/heads/${branch}`, head: RETIRE_HEAD }];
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
    worktreeMtimeMs = Date.now() - 4 * 60 * 60 * 1000;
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
    execGit.mockImplementation(async (args) => pinnedRef(args) ? { stdout: RETIRE_HEAD, exitCode: 0 }
      : args[0] === 'rev-parse' && args[1] === '--absolute-git-dir' ? { stdout: gitDir, exitCode: 0 }
      : args[0] === 'ls-remote' ? { stdout: 'abc123\trefs/heads/main\n', exitCode: 0 }
      : { stdout: '', exitCode: 0 });
    worktreeMtimeMs = mtime;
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
    worktreeMtimeMs = Date.now() - 4 * 60 * 60 * 1000;
    git.hasBranchMergeEvidence.mockResolvedValue(true);

    // A snapshot-only caller cannot substitute missing remote or ownership
    // data for exact successful completion evidence.
    const res = await reconcile('/repo', { claimOwners: { agents: [] } });
    expect(res.cleaned).toEqual([]);
    expect(res.skipped[0]).toMatchObject({ branch: 'claim/issue-4348', reason: 'claim-completion-unverified' });
    expect(wt.forceRemoveWorktreeDir).not.toHaveBeenCalled();
  });

  // The daily agent-data-cleanup job retires shipped claims through this entry
  // point (#17377). It is reconcile itself, so every hold a manual
  // branch-reconcile run applies applies here too.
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
      worktreeMtimeMs = Date.now() - idleMs;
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
      worktreeMtimeMs = Date.now();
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
    worktreeMtimeMs = Date.now();  // claimed minutes ago, not abandoned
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
    expect(block).toContain('Ownership recheck: immediately before the FIRST edit');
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
      expect(git.hasBranchMergeEvidence).toHaveBeenCalledWith('/repo', 'sha-from-ls-remote', 'main');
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
          nameWithOwner: 'atomantic/PortOS',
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

it.each(['MERGEABLE', 'CONFLICTING'])('protects an open draft (%s) from reconcile and cleanup', mergeable => {
  const openPr = { isDraft: true, mergeable };
  expect(classifyBranch({ openPr, isMerged: false, hasUpstream: true })).toBe('WIP');
  expect(classifyBranch({ openPr, isMerged: true, worktreeDirty: true, abandonedAgentWorktree: true })).toBe('WIP');
  expect(filterActionable([{ branch: 'topic', state: 'IN_REVIEW', openPr }], {})).toEqual([]);
});
