// Shared Git and forge doubles, checkout inventories, and per-case defaults for branch reconciliation.

vi.mock('../completedCheckoutEvidence.js', () => ({
  hasCompletedCheckoutEvidence: vi.fn(async records => records.some(agent => agent.result?.success === true)),
  readMergedClaimEvidence: vi.fn(async () => null),
}));
vi.mock('../branchCompletionPolicy.js', async () => ({
  ...await vi.importActual('../branchCompletionPolicy.js'),
  readBranchCompletionPolicies: vi.fn(async () => (await wt.listWorktrees()).map(tree => ({ id: 'completed-owner', status: 'completed', result: { success: true }, metadata: { sourceWorkspace: '/repo', worktreeBranch: tree.branch?.replace('refs/heads/', '') } }))),
  readBranchCompletionHold: vi.fn(async () => null),
}));
vi.mock('../heldCheckoutRecovery.js', () => ({}));
const getAppByIdMock = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../apps.js', () => ({ getAppById: getAppByIdMock }));
import { beforeEach, vi } from 'vitest';
import { join } from 'node:path';
import { dashboardEvents } from '../dashboardEvents.js';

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
vi.mock('../git/status.js', () => ({ getBranches: gitMocks.getBranches, getDefaultBranch: gitMocks.getDefaultBranch }));
vi.mock('../git/branchEvidence.js', () => ({
  hasBranchMergeEvidence: gitMocks.hasBranchMergeEvidence,
  readBranchLineage: gitMocks.readBranchLineage,
  readBranchPublished: gitMocks.readBranchPublished,
}));
vi.mock('../git/cleanup.js', () => ({
  deleteMergedRemoteBranches: gitMocks.deleteMergedRemoteBranches,
  deleteBranch: gitMocks.deleteBranch,
}));
vi.mock('../forgeAuth.js', () => ({ resolveForgeForRepo: gitMocks.resolveForgeForRepo }));
vi.mock('../../lib/execGit.js', () => ({
  execGit: vi.fn(async () => ({ stdout: '', exitCode: 0 }))
}));
vi.mock('../cos/cosClaimOwnership.js', async (importOriginal) => ({
  ...await importOriginal(), readClaimOwnershipAgents: async () => [],
}));
// These repositories are synthetic, so nobody works in their checkouts. What
// counts as activity is proven against real Git in branchReconcile.inUse.test.js.
vi.mock('../branchReconcile/checkoutActivity.js', async (importOriginal) => ({
  ...await importOriginal(), readBranchHandoverHold: async () => null,
}));
vi.mock('../worktreeManager.js', async () => {
  const { AGENT_SCRATCH_PATHS, matchesScratchRoot } = await import('../../lib/agent/agentScratchPaths.js');
  return {
    listWorktrees: vi.fn(async () => []),
    deleteCompletedLocalBranch: vi.fn(async () => true),
    readCheckoutPresence: vi.fn(async () => true),
    forceRemoveWorktreeDir: vi.fn(async () => ({ removed: true, warning: null })),
    reapMergedWorktrees: vi.fn(async () => ({ reaped: [], skipped: [] })),
    readWorktreeStatus: async (path) => {
      const { execGit } = await import('../../lib/execGit.js');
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
// don't care about age behave as before; call setWorktreeMtime to pin an age.
let worktreeMtimeMs = 0;
const setWorktreeMtime = (mtimeMs) => { worktreeMtimeMs = mtimeMs; };
vi.mock('node:fs/promises', () => ({
  realpath: vi.fn(async path => path),
  lstat: vi.fn(async () => ({ isFile: () => true, dev: 1n, ino: 2n, birthtimeNs: 3n })),
  stat: vi.fn(async () => ({ mtimeMs: worktreeMtimeMs })),
}));
const ensureForgeReachableMock = vi.fn(async () => ({ ok: true, status: 'ok', detail: null, remedy: null }));
const getIssueDispatchHintMock = vi.fn(async () => ({ status: 'unavailable', model: null, effort: null }));
vi.mock('../github/github.js', () => ({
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
vi.mock('../forgeExecOptions.js', () => ({
  resolveForgeExecOptions: (...args) => resolveForgeExecOptionsMock(...args),
}));
vi.mock('../../lib/gitRemote.js', () => ({
  getOriginInfo: vi.fn(async () => ({
    hasOrigin: true, isGithub: true, host: 'github.com', fullName: 'atomantic/PortOS'
  }))
}));
// `tryReadFile`/`atomicWrite` are reached through supersededLedger.js (the
// SUPERSEDED verdict cache); the default `tryReadFile` returns null = no ledger,
// which is the fail-open "analyze everything" path the pre-#3842 suite assumes.
const tryReadFileMock = vi.fn(async () => null);
vi.mock('../../lib/fileUtils.js', async () => {
  // Keep native separator, resolution and platform case-folding semantics while
  // file I/O stays mocked. A raw startsWith(`${dir}/`) rejects Windows roots.
  const { isPathInsideDir } = await vi.importActual('../../lib/pathSafety.js');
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
vi.mock('../prProbe.js', () => ({
  isMergedPrHead: (...args) => isMergedPrHeadMock(...args),
}));

vi.mock('../branchReconcileOutcome.js', () => ({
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
} from '../branchReconcile.js';
const git = gitMocks;
import * as wt from '../worktreeManager.js';
import { recordHeldCheckoutRetirement, recordWorkspaceCheckoutRetirement } from '../branchReconcileOutcome.js';
import { hasCompletedCheckoutEvidence, readMergedClaimEvidence } from '../completedCheckoutEvidence.js';
import { execGit } from '../../lib/execGit.js';
import { execGh } from '../github/github.js';
import { markHostShuttingDown, resetHostShutdownFlagForTests } from '../../lib/hostShutdown.js';
import { getOriginInfo } from '../../lib/gitRemote.js';
import { __resetForgeNoAccessLog } from '../../lib/forgeAccessErrors.js';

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
  getAppByIdMock.mockReset().mockResolvedValue(null);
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

export {
  __resetForgeNoAccessLog,
  actionableSignature,
  actionOn,
  branchPriorityRank,
  buildActiveOwnerIds,
  classifyBranch,
  classifyBranches,
  cleanupMerged,
  dashboardEvents,
  describeIdleReconcilePark,
  desiredEndState,
  ensureForgeReachableMock,
  execGh,
  execGit,
  filterActionable,
  formatInFlightForPrompt,
  gatherBranchState,
  gatherDivergence,
  getIssueDispatchHintMock,
  getOriginInfo,
  getAppByIdMock,
  git,
  gitFixtureResult,
  hasCompletedCheckoutEvidence,
  isAbandonedAgentWorktree,
  isAbandonedClaimWorktree,
  isMergedPrHeadMock,
  join,
  limitBranchesForAgent,
  listRemoteHeads,
  markHostShuttingDown,
  parseRemoteHeads,
  partitionRemoteOrphans,
  PINNED_ENV,
  pinnedRef,
  prioritizeBranches,
  readBranchUnshipped,
  readMergedClaimEvidence,
  reapOrphanedRemotes,
  reapSupersededBranches,
  reconcile,
  recordHeldCheckoutRetirement,
  recordWorkspaceCheckoutRetirement,
  resetHostShutdownFlagForTests,
  resolveForgeExecOptionsMock,
  resolveLiveOwnerReason,
  RETIRE_HEAD,
  retireMergedCheckouts,
  setWorktreeMtime,
  SHIPPED_CLAIM_IDLE_MS,
  STALE_CLAIM_IDLE_MS,
  SUPERSEDED_UNMANAGED_IDLE_MS,
  tryReadFileMock,
  upstreamBranchName,
  worktreeProtectionReason,
  wt,
};
