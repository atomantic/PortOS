// Shared dependency doubles, checkout fixtures, and per-case defaults for repository verification.

import { createHash } from 'node:crypto';
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: vi.fn(async () => 'fixture-local'), UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../../lib/gitRepositoryIdentity.js', () => ({ readGitCommonDirectory: vi.fn(async () => '/repo/.git') }));
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { readGitCommonDirectory } from '../../lib/gitRepositoryIdentity.js';
// Legacy receipts (frozen migration 443 input) carry this fingerprint; current code only reads it as an opaque digest.
const retirementCheckoutIdentityFromPointer = pointer => createHash('sha256').update(JSON.stringify([pointer.dev, pointer.ino, pointer.birthtimeNs])).digest('hex');
vi.mock('../branchCompletionPolicy.js', async () => ({
  ...await vi.importActual('../branchCompletionPolicy.js'),
  readBranchCompletionPolicies: vi.fn(async () => []),
  readBranchCompletionHold: vi.fn(async () => null),
}));
import { beforeEach, vi } from 'vitest';
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { currentGitMutationLifetime, withGitMutationLifetime } from '../../lib/gitMutationLifetime.js';

vi.mock('./agentWorktreeCleanup.js', () => ({ releaseRetryHold: vi.fn(async () => ({})) }));
vi.mock('../claimDisposition.js', () => ({ verifyCleanupClaimDisposition: vi.fn(async () => null) }));
vi.mock('../repoCleanupRecovery.js', () => ({ inspectOrQueueCompletedReview: vi.fn(async () => ({ disposition: 'held', reason: 'delivery-ci-or-review-pending' })) }));
vi.mock('../repoCleanupObservation.js', async original => ({ ...await original(), readCheckoutPathPresence: vi.fn(async () => false), readLocalBranchPresence: vi.fn(async () => false) }));
vi.mock('../../lib/gitRemote.js', () => ({ getOriginInfo: vi.fn(async () => ({ host: 'github.com', fullName: 'example/repo', isGithub: true })) }));
vi.mock('../forgeExecOptions.js', () => ({ resolveForgeExecOptions: vi.fn(async () => ({})) }));
vi.mock('../mergedPrEvidence.js', () => ({ readMergedPrDelivery: vi.fn(async () => ({ prHead: '1'.repeat(40), mergeCommit: '3'.repeat(40), defaultHead: '2'.repeat(40) })) }));
vi.mock('../completedCheckoutEvidence.js', async original => ({ ...await original(), readCompletedCheckoutIdentity: vi.fn() }));
vi.mock('../cos/cos.js', () => ({}));
vi.mock('./agentCompletionData.js', () => ({ readCompletionData: vi.fn() }));
vi.mock('./agentCompletionCleanup.js', () => ({ replayAgentCompletionCleanup: vi.fn(async () => {}) }));
vi.mock('../cos/cosAgentLifecycle.js', async original => ({ recordAbsentCheckoutRetirement: vi.fn(async () => true), isSettleableCompletionReceipt: (await original()).isSettleableCompletionReceipt, settleAbsentTaskCompletion: vi.fn(async () => true), retryCompletionCheckoutCapture: vi.fn(async () => false), reserveRepoCleanupRecovery: vi.fn(async () => ({ admitted: true, attempt: 1 })), recordRepoCleanupRecovery: vi.fn(async () => true), recordCleanupOutcome: vi.fn(async () => true), recordSwarmCleanupDelivery: vi.fn(async () => true), recordSwarmCleanupContinuationAttempt: vi.fn(async () => true), updateAgent: vi.fn().mockResolvedValue({}), recordRepoStateVerification: vi.fn().mockResolvedValue(true), getAgentRecord: vi.fn(async () => null), recordCompletionCleanup: vi.fn(async () => true), recordCompletionAuditState: vi.fn(async () => true) }));
vi.mock('../cos/cosClaimOwnership.js', () => ({ readClaimOwnershipAgents: vi.fn().mockResolvedValue([]), withClaimOwnershipLock: fn => fn() }));
vi.mock('../branchReconcileOutcome.js', () => ({ recordBranchReconcileCheckout: vi.fn(async (_app, release) => ({ remaining: [release] })), recordBranchReconcileOutcome: vi.fn().mockResolvedValue({}) }));
vi.mock('../taskScheduleStore.js', () => ({ loadSchedule: vi.fn(async () => ({})) }));
vi.mock('../taskSchedule.js', () => ({ acknowledgeSwarmCleanupRefill: vi.fn(async () => true) }));
vi.mock('node:fs/promises', async original => { const actual = await original(); return { ...actual, lstat: vi.fn(actual.lstat) }; });
vi.mock('../heldCheckoutRecovery.js', () => ({
  retireInventoriedCheckout: vi.fn(async () => ({ ok: true, archiveDir: '/private/archive', branchDeleted: true })),
  readMergedDelivery: vi.fn().mockResolvedValue(true),
  assertAutomaticRetirementAllowed: vi.fn(async () => {}),
}));
vi.mock('../cos/cosEvents.js', async original => ({ ...await original(), emitLog: vi.fn() }));
vi.mock('../cos/cosTaskStore.js', () => ({
  addTask: vi.fn().mockResolvedValue({ id: 'task-recovery-1' }),
  getAllTasks: vi.fn().mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } }),
  getTaskById: vi.fn().mockResolvedValue(null),
  updateTask: vi.fn().mockResolvedValue({ status: 'completed' }),
}));
vi.mock('../prWatcher.js', () => ({ readPendingMergePrs: vi.fn().mockReturnValue([]) }));
vi.mock('../worktreeManager.js', () => ({ listWorktrees: vi.fn().mockResolvedValue([]) }));
vi.mock('../branchReconcile.js', () => ({
  listRemoteHeads: vi.fn().mockResolvedValue(new Map()),
  hasDirtySupersededCheckout: vi.fn().mockResolvedValue(false),
  cleanupMerged: vi.fn().mockResolvedValue({ cleaned: [] }),
  driveToMerge: (pr, { mergeHandoff = false } = {}) => `merge ${pr} from the repo root once CI is green (handoff ${mergeHandoff ? 'on' : 'off'})`,
}));
vi.mock('../git/status.js', () => ({
  getDefaultBranch: vi.fn().mockResolvedValue('main'),
}));
// The ancestry-only helper stays real: it drives the mocked execGit below.
vi.mock('../git/branchEvidence.js', async importActual => ({
  isAncestorOfOriginDefault: (await importActual()).isAncestorOfOriginDefault,
  hasBranchMergeEvidence: vi.fn().mockResolvedValue(true),
}));
vi.mock('../forgeAuth.js', () => ({
  resolveForgeForRepo: vi.fn().mockResolvedValue({ cli: 'gh', env: null }),
}));
vi.mock('../github/github.js', () => ({
  execGh: vi.fn(), getPullRequestState: vi.fn(async () => ({ status: 'known', state: 'MERGED' })),
  findPullRequestForBranch: vi.fn().mockResolvedValue({ status: 'none', url: null, detail: null }),
}));
vi.mock('../gitlab.js', () => ({
  findMergeRequestForBranch: vi.fn().mockResolvedValue({ status: 'none', url: null, detail: null }),
}));
vi.mock('../apps.js', () => ({ getAppById: vi.fn().mockResolvedValue({ id: 'demo-app', name: 'Demo App' }) }));
vi.mock('../retirementAppScope.js', () => ({ resolveRetirementApp: vi.fn() }));
vi.mock('../notifications.js', () => ({
  addNotification: vi.fn().mockResolvedValue({}),
  exists: vi.fn().mockResolvedValue(false),
  NOTIFICATION_TYPES: { AGENT_WARNING: 'agent_warning' },
  PRIORITY_LEVELS: { HIGH: 'high' },
}));
vi.mock('../brain/brainTaskThreads.js', () => ({ reconcileCleanupThreads: vi.fn(async () => ({ candidates: 0, archived: 0 })) }));
vi.mock('../../lib/execGit.js', () => ({ execGit: vi.fn() }));
vi.mock('fs', async (original) => ({ ...await original(), existsSync: vi.fn().mockReturnValue(false) }));
vi.mock('../cos/cosState.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadState: vi.fn(async () => ({ config: { autoApproveInvestigations: true } })),
  };
});

import { inspectOrQueueCompletedReview } from '../repoCleanupRecovery.js';
import { readLocalBranchPresence, readCheckoutPathPresence } from '../repoCleanupObservation.js';
import { readMergedPrDelivery } from '../mergedPrEvidence.js';
import { readCompletedCheckoutIdentity } from '../completedCheckoutEvidence.js';
import { readClaimOwnershipAgents } from '../cos/cosClaimOwnership.js';
import { recordSwarmCleanupContinuationAttempt, retryCompletionCheckoutCapture, getAgentRecord, recordCleanupOutcome, recordSwarmCleanupDelivery, reserveRepoCleanupRecovery, recordRepoStateVerification } from '../cos/cosAgentLifecycle.js';
import { readCompletionData } from './agentCompletionData.js';
import { recordCompletionCleanup, recordCompletionAuditState, recordAbsentCheckoutRetirement, settleAbsentTaskCompletion } from '../cos/cosAgentLifecycle.js';
import { replayAgentCompletionCleanup } from './agentCompletionCleanup.js';
import { recheckAgentCleanup, resumeAgentCompletionRetirement, resumeDeferredRepoStateVerifications, verifyAgentRepoState, sweepRepoStateVerifications, bindCompletionRetirementEvents, REPO_STATE_REMEDIATIONS } from './agentRepoStateVerification.js';
import { readBranchCompletionPolicies } from '../branchCompletionPolicy.js';
import { releaseRetryHold } from './agentWorktreeCleanup.js';
import { verifyCleanupClaimDisposition } from '../claimDisposition.js';
import { getTaskById, updateTask } from '../cos/cosTaskStore.js';
import { recordBranchReconcileCheckout, recordBranchReconcileOutcome } from '../branchReconcileOutcome.js';
import { loadSchedule } from '../taskScheduleStore.js';
import { loadState } from '../cos/cosState.js';
import { acknowledgeSwarmCleanupRefill } from '../taskSchedule.js';
import { lstat } from 'node:fs/promises';
import { assertAutomaticRetirementAllowed, readMergedDelivery, retireInventoriedCheckout } from '../heldCheckoutRecovery.js';
import { addTask, getAllTasks } from '../cos/cosTaskStore.js';
import { listWorktrees } from '../worktreeManager.js';
import { listRemoteHeads, cleanupMerged, hasDirtySupersededCheckout } from '../branchReconcile.js';
import { hasBranchMergeEvidence } from '../git/branchEvidence.js';
import { resolveForgeForRepo } from '../forgeAuth.js';
import { findPullRequestForBranch, execGh, getPullRequestState } from '../github/github.js';
import { findMergeRequestForBranch } from '../gitlab.js';
import { getAppById } from '../apps.js';
import { resolveRetirementApp } from '../retirementAppScope.js';
import { addNotification, exists as notificationExists } from '../notifications.js';
import { cosEvents, emitLog } from '../cos/cosEvents.js';
import { readPendingMergePrs } from '../prWatcher.js';
import { execGit } from '../../lib/execGit.js';
import { existsSync } from 'fs';
import { REPO_STATE_ISSUES, REPO_STATE_SKIPS } from '../../lib/repoStateExpectations.js';
import { isCleanupOnlyRecovery, repositoryCleanupRecoveryMetadata } from '../cleanupOnlyCompletion.js';

const BRANCH = 'cos/task-x/agent-1';
const WORKTREE = '/repo/data/cos/worktrees/agent-1';
const HEAD = '1'.repeat(40);
const RELEASE = { branch: BRANCH, path: WORKTREE, head: HEAD, locked: false, lockReason: null };
const CREATED_AT = '2026-01-01T00:00:00.000Z';

const agentState = (overrides = {}) => ({
  startedAt: CREATED_AT,
  metadata: {
    isWorktree: true,
    sourceWorkspace: '/repo',
    worktreeBranch: BRANCH,
    workspacePath: WORKTREE,
    ...overrides,
  },
});

const task = (metadata = {}) => ({
  id: 'task-1',
  description: 'Do the thing',
  metadata: { app: 'demo-app', appName: 'Demo App', openPR: true, prCompletion: 'merge-on-green', ...metadata },
});

/** `git show-ref --verify refs/heads/<branch>` — exit 0 means the branch is present. */
const localBranch = present => {
  readLocalBranchPresence.mockResolvedValue(present);
  execGit.mockImplementation(async args => ({ exitCode: args[0] === 'merge-base' || present ? 0 : 1, stdout: args[0] === 'rev-parse' ? `${HEAD}\n` : '', stderr: '' }));
};
const completedCleanup = () => ({ version: 1, status: 'completed', stages: Object.fromEntries(
  ['sentinel', 'jira', 'notification', 'pipeline', 'creative', 'worktree', 'report'].map(key => [key, { status: 'done' }])) });
const manualCleanupResult = () => ({ success: false, cleanupPending: true, deliveryRecoveryOwned: true,
  executionSuccess: true, validationPassed: null, taskOutcome: { status: 'incomplete', recovery: { mode: 'cleanup' } } });
const openView = (patch = {}) => JSON.stringify({ number: 9, state: 'OPEN', isDraft: false, isCrossRepository: false, headRefName: BRANCH, headRefOid: HEAD, mergeable: 'MERGEABLE', reviewDecision: '', statusCheckRollup: [{ name: 'CI', status: 'QUEUED' }], ...patch });

/** The `{user, cos}` shape `getAllTasks` really returns. Follow-ups land in `cos`. */
const queuedTasks = (tasks) => getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks } });

const observeCompletedTask = async task => {
  const events = new EventEmitter();
  const unbind = bindCompletionRetirementEvents(events);
  try { return await events.listeners('tasks:changed')[0]({ task }); }
  finally { unbind(); }
};

const run = (overrides = {}) => verifyAgentRepoState({
  agentId: 'agent-1',
  task: task(),
  agentState: agentState(),
  success: true,
  ...overrides,
});


beforeEach(() => {
  vi.clearAllMocks();
  lstat.mockImplementation(async (...args) => (await vi.importActual('node:fs/promises')).lstat(...args));
  loadSchedule.mockReset().mockResolvedValue({});
  readGitCommonDirectory.mockReset().mockResolvedValue('/repo/.git');
  retryCompletionCheckoutCapture.mockReset().mockResolvedValue(false);
  getAgentRecord.mockReset().mockResolvedValue(null);
  recordCleanupOutcome.mockReset().mockResolvedValue(true);
  recordCompletionCleanup.mockReset().mockResolvedValue(true);
  recordCompletionAuditState.mockReset().mockResolvedValue(true);
  recordRepoStateVerification.mockReset().mockResolvedValue(true);
  replayAgentCompletionCleanup.mockReset().mockResolvedValue(undefined);
  readMergedPrDelivery.mockReset().mockResolvedValue({ prHead: HEAD, mergeCommit: '3'.repeat(40), defaultHead: '2'.repeat(40) });
  inspectOrQueueCompletedReview.mockResolvedValue({ disposition: 'held', reason: 'delivery-ci-or-review-pending' });
  readBranchCompletionPolicies.mockResolvedValue([]);
  updateTask.mockReset().mockResolvedValue({ status: 'completed' });
  getTaskById.mockResolvedValue({ ...task(), status: 'in_progress', metadata: { ...task().metadata,
    deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1' } });
  recordBranchReconcileCheckout.mockReset().mockImplementation(async (_app, release) => ({ remaining: [release] }));
  recordBranchReconcileOutcome.mockReset().mockResolvedValue({});
  readMergedDelivery.mockReset().mockResolvedValue(false);
  retireInventoriedCheckout.mockReset().mockResolvedValue({ ok: true, archiveDir: '/private/archive', branchDeleted: true });
  execGh.mockResolvedValue(openView());
  readClaimOwnershipAgents.mockResolvedValue([]);
  reserveRepoCleanupRecovery.mockResolvedValue({ admitted: true, attempt: 1 });
  listWorktrees.mockResolvedValue([]);
  listRemoteHeads.mockResolvedValue(new Map());
  cleanupMerged.mockResolvedValue({ cleaned: [] });
  existsSync.mockReturnValue(false);
  readCheckoutPathPresence.mockImplementation(async () => existsSync());
  hasBranchMergeEvidence.mockResolvedValue(true);
  queuedTasks([]);
  getAppById.mockResolvedValue({ id: 'demo-app', name: 'Demo App', repoPath: '/repo' });
  readPendingMergePrs.mockReturnValue([]);
  resolveForgeForRepo.mockResolvedValue({ cli: 'gh', env: null });
  findPullRequestForBranch.mockResolvedValue({ status: 'none', url: null, detail: null });
  findMergeRequestForBranch.mockResolvedValue({ status: 'none', url: null, detail: null });
  notificationExists.mockResolvedValue(false);
  addTask.mockImplementation(async payload => {
    const created = { ...payload, id: 'task-recovery-1', metadata: payload.metadata };
    const existing = getTaskById.getMockImplementation();
    getTaskById.mockImplementation(async id => id === created.id ? created : existing?.(id));
    return created;
  });
  localBranch(false);
});

export {
  acknowledgeSwarmCleanupRefill,
  addNotification,
  addTask,
  agentState,
  assertAutomaticRetirementAllowed,
  AsyncLocalStorage,
  AsyncResource,
  bindCompletionRetirementEvents,
  BRANCH,
  cleanupMerged,
  completedCleanup,
  cosEvents,
  CREATED_AT,
  currentGitMutationLifetime,
  emitLog,
  EventEmitter,
  execGh,
  execGit,
  existsSync,
  findMergeRequestForBranch,
  findPullRequestForBranch,
  getAgentRecord,
  getAllTasks,
  getAppById,
  getPullRequestState,
  getTaskById,
  hasBranchMergeEvidence,
  hasDirtySupersededCheckout,
  HEAD,
  inspectOrQueueCompletedReview,
  isCleanupOnlyRecovery,
  join,
  listRemoteHeads,
  listWorktrees,
  loadSchedule,
  loadState,
  localBranch,
  manualCleanupResult,
  mkdir,
  mkdtemp,
  observeCompletedTask,
  openView,
  queuedTasks,
  readBranchCompletionPolicies,
  readCheckoutPathPresence,
  readClaimOwnershipAgents,
  readCompletedCheckoutIdentity,
  readCompletionData,
  readGitCommonDirectory,
  readLocalBranchPresence,
  readMergedDelivery,
  readMergedPrDelivery,
  readPendingMergePrs,
  realpath,
  recheckAgentCleanup,
  recordAbsentCheckoutRetirement,
  recordBranchReconcileCheckout,
  recordBranchReconcileOutcome,
  recordCleanupOutcome,
  recordCompletionAuditState,
  recordCompletionCleanup,
  recordRepoStateVerification,
  recordSwarmCleanupContinuationAttempt,
  recordSwarmCleanupDelivery,
  RELEASE,
  releaseRetryHold,
  replayAgentCompletionCleanup,
  REPO_STATE_ISSUES,
  REPO_STATE_REMEDIATIONS,
  REPO_STATE_SKIPS,
  repositoryCleanupRecoveryMetadata,
  reserveRepoCleanupRecovery,
  resolveForgeForRepo,
  resolveRetirementApp,
  resumeAgentCompletionRetirement,
  resumeDeferredRepoStateVerifications,
  retireInventoriedCheckout,
  retirementCheckoutIdentityFromPointer,
  retryCompletionCheckoutCapture,
  rm,
  run,
  settleAbsentTaskCompletion,
  sweepRepoStateVerifications,
  symlink,
  task,
  tmpdir,
  updateTask,
  verifyAgentRepoState,
  verifyCleanupClaimDisposition,
  withGitMutationLifetime,
  WORKTREE,
};
