// Shared dependency doubles and PR defaults for worktree cleanup tests.
const recoveryCheck = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../cos/cosMergeHandoff.js', () => ({ validateCleanupReviewTarget: (...args) => recoveryCheck(...args) }));
vi.mock('../branchCompletionPolicy.js', () => ({ recordBranchCompletionPolicy: vi.fn() }));
vi.mock('../cos/cosClaimOwnership.js', () => ({ readClaimOwnershipAgents: vi.fn() }));
import { readClaimOwnershipAgents } from '../cos/cosClaimOwnership.js';
import { vi, beforeEach } from 'vitest';
vi.mock('../publicationValidation.js', () => ({ validatePublication: vi.fn() }));
import { validatePublication } from '../publicationValidation.js';

// Cleanup launches this audit without awaiting it. Its own suite covers the
// probes; keep its daemon/provider graph out of these cleanup workflow tests.
vi.mock('./agentRepoStateVerification.js', () => ({
  verifyAgentRepoState: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../../lib/childProcess.js', () => ({
  spawn: vi.fn(),
  execSync: vi.fn(),
  // `execFile` is pulled in transitively by codeReview.js → lmStudioManager
  // (via `resolveReviewLoopOptions`'s dependency graph), even though this
  // test never exercises it directly.
  execFile: vi.fn()
}));

vi.mock('fs/promises', () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  mkdir: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn().mockResolvedValue(''),
  readdir: vi.fn().mockResolvedValue([]),
  rm: vi.fn().mockResolvedValue(undefined),
  stat: vi.fn().mockResolvedValue({ isDirectory: () => true })
}));

vi.mock('fs', () => ({
  existsSync: vi.fn(() => false)
}));

vi.mock('../../lib/uuid.js', () => ({
  v4: vi.fn(() => 'mock-uuid')
}));

vi.mock('../cos/cosAgentLifecycle.js', () => ({
  recordCleanupOutcome: vi.fn(async () => true),
  recordRepoStateVerification: vi.fn(async () => true),
  registerAgent: vi.fn().mockResolvedValue(undefined),
  updateAgent: vi.fn().mockResolvedValue(undefined),
  completeAgent: vi.fn().mockResolvedValue(undefined),
  appendAgentOutput: vi.fn().mockResolvedValue(undefined),
  getAgent: vi.fn().mockResolvedValue(null),
  getAgentRecord: vi.fn().mockResolvedValue(null),
  getAgents: vi.fn().mockResolvedValue([])
}));
vi.mock('../cos/cosState.js', () => ({
  getConfig: vi.fn().mockResolvedValue({})
}));
vi.mock('../cos/cosTaskStore.js', () => ({
  updateTask: vi.fn().mockResolvedValue(undefined),
  addTask: vi.fn().mockResolvedValue(undefined),
  getTaskById: vi.fn().mockResolvedValue(null),
  getAllTasks: vi.fn(async () => ({ user: { tasks: [] }, cos: { tasks: [] } }))
}));
vi.mock('../cos/cos.js', () => ({
  forceSpawnTask: vi.fn().mockResolvedValue({ success: true })
}));

vi.mock('../appActivity.js', () => ({
  startAppCooldown: vi.fn(),
  updateAppActivity: vi.fn()
}));

vi.mock('../cos/cosRunnerClient.js', () => ({
  isRunnerAvailable: vi.fn(() => false),
  spawnAgentViaRunner: vi.fn(),
  terminateAgentViaRunner: vi.fn(),
  killAgentViaRunner: vi.fn(),
  getAgentStatsFromRunner: vi.fn(),
  initCosRunnerConnection: vi.fn(),
  onCosRunnerEvent: vi.fn(),
  getActiveAgentsFromRunner: vi.fn(() => []),
  getRunnerHealth: vi.fn()
}));

vi.mock('../provider/providers.js', () => ({
  getActiveProvider: vi.fn(),
  getProviderById: vi.fn(),
  getAllProviders: vi.fn(() => [])
}));

vi.mock('../usage/usage.js', () => ({
  recordSession: vi.fn()
}));

vi.mock('../provider/providerStatus.js', () => ({
  isProviderAvailable: vi.fn(() => true),
  markProviderUsageLimit: vi.fn(),
  getFallbackProvider: vi.fn(),
  getProviderStatus: vi.fn(),
  initProviderStatus: vi.fn()
}));

vi.mock('../promptService.js', () => ({
  buildPrompt: vi.fn()
}));


vi.mock('../memory/memoryRetriever.js', () => ({
  getMemorySection: vi.fn()
}));

vi.mock('../memory/memoryExtractor.js', () => ({
  extractAndStoreMemories: vi.fn()
}));

vi.mock('../digitalTwin/digital-twin.js', () => ({
  getDigitalTwinForPrompt: vi.fn()
}));

vi.mock('../taskLearning.js', () => ({
  suggestModelTier: vi.fn()
}));

vi.mock('../../lib/fileUtils.js', () => ({
tryReadFile: vi.fn().mockResolvedValue(null),
  ensureDir: vi.fn().mockResolvedValue(undefined),
  readJSONFile: vi.fn().mockResolvedValue({}),
  // instances.js (now pulled in via agentLifecycle's identity stamping, #1563)
  // resolves `dataPath('instances.json')` at module load and writes via
  // atomicWrite — both must be present on the mock or the import graph throws.
  dataPath: vi.fn((p) => `/mock/root/data/${p}`),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  PATHS: {
    root: '/mock/root',
    cosAgents: '/mock/root/data/cos/agents',
    runs: '/mock/root/data/runs',
    worktrees: '/mock/root/data/cos/worktrees',
    data: '/mock/root/data',
    cos: '/mock/root/data/cos'
  }
}));

vi.mock('../apps.js', () => ({
  getAppById: vi.fn()
}));



vi.mock('../taskConflict.js', () => ({
  detectConflicts: vi.fn(() => [])
}));

vi.mock('../worktreeManager.js', async (importOriginal) => ({
  createWorktree: vi.fn(),
  removeWorktree: vi.fn().mockResolvedValue(undefined),
  cleanupOrphanedWorktrees: vi.fn(),
  // Real: the resume path's "is this dirt real work?" answer must be the SAME
  // classifier removeWorktree preserves a tree on, and it's a pure function.
  classifyWorktreeDirt: (await importOriginal()).classifyWorktreeDirt,
  listWorktrees: vi.fn().mockResolvedValue([])
}));

vi.mock('../jira.js', () => ({
  default: {}
}));

vi.mock('../git/status.js', () => ({
  getRepoBranches: vi.fn(),
  getDefaultBranch: vi.fn().mockResolvedValue('main'),
  getBranchComparison: vi.fn().mockResolvedValue({ ahead: 2, commits: [], stats: {} }),
  getBranch: vi.fn().mockResolvedValue(''),
  getStatusPorcelain: vi.fn().mockResolvedValue(''),
}));
vi.mock('../git/sync.js', () => ({
  push: vi.fn(),
}));
vi.mock('../git/prs.js', () => ({
  createPR: vi.fn(),
  generatePRDescription: vi.fn(),
  suggestPRTitle: vi.fn(),
  requestCopilotReview: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock('../git/cleanup.js', () => ({
  deleteBranch: vi.fn().mockResolvedValue(undefined),
  getWorktreeBranches: vi.fn().mockResolvedValue(new Set()),
}));
vi.mock('../git/branchEvidence.js', () => ({
  hasBranchMergeEvidence: vi.fn().mockResolvedValue(false),
}));
vi.mock('../forgeAuth.js', () => ({
  resolveForgeForRepo: vi.fn().mockResolvedValue({ cli: 'gh', env: process.env, host: 'github.com', owner: null, account: null }),
}));
vi.mock('../../lib/gitForge.js', async (importOriginal) => ({
  ...(await importOriginal()),
  parsePullRequestUrl: vi.fn((url) => {
    const match = url?.match?.(/^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/(?:pull|merge_requests|-\/merge_requests)\/(\d+)/);
    if (!match) return null;
    return { host: match[1], owner: match[2], repo: match[3], number: Number(match[4]) };
  }),
}));

const queuePendingMergeMock = vi.fn();
vi.mock('../prWatcher.js', () => ({
  queuePendingMerge: (...args) => queuePendingMergeMock(...args)
}));

// The `if-missing` net's OTHER half: a FAILED run may still have opened its PR
// before it died, and cleanup hands that orphan to the same follow-up machinery.
const getPullRequestStateMock = vi.fn();
const findPullRequestForBranchMock = vi.fn().mockResolvedValue({ status: 'unavailable' });
// Reviewer-identity preflight lookups: resolves = the forge knows the login.
const execGhMock = vi.fn().mockResolvedValue('{}');
vi.mock('../github/github.js', () => ({
  execGh: (...args) => execGhMock(...args),
  findPullRequestForBranch: (...args) => findPullRequestForBranchMock(...args),
  getPullRequestState: (...args) => getPullRequestStateMock(...args)
}));

// `deleteMergedRemoteCopy` and the no-commits path read local refs through
// execGit directly. Defaults to a non-zero exit — the answer that leaves
// everything alone.
const execGitMock = vi.fn().mockResolvedValue({ exitCode: 128, stdout: '', stderr: '' });
vi.mock('../../lib/execGit.js', () => ({
  execGit: (...args) => execGitMock(...args)
}));
// The leased remote delete itself is exercised against real Git in
// git/remoteBranch.test.js; here only what cleanup hands it matters.
const deleteRemoteBranchAtHeadMock = vi.fn().mockResolvedValue('remote branch state unavailable');
vi.mock('../git/remoteBranch.js', async (importOriginal) => ({
  ...(await importOriginal()),
  deleteRemoteBranchAtHead: (...args) => deleteRemoteBranchAtHeadMock(...args)
}));

// The `if-missing` safety net asks finalize's own PR-claim check whether
// the agent actually opened the PR it was told to open (#3733).
const verifyPrClaimMock = vi.fn();
vi.mock('./agentPrVerification.js', () => ({
  PR_MISSING_CATEGORY: 'pr-missing',
  verifyPrClaim: (...args) => verifyPrClaimMock(...args)
}));

vi.mock('../runner.js', () => ({
  executeApiRun: vi.fn(),
  executeCliRun: vi.fn(),
  createRun: vi.fn()
}));

import { join } from 'path';
import { existsSync as existsSyncMock } from 'fs';
import { cleanupAgentWorktree, resolveWorktreeDisposition, spawnMergeRecoveryTask, spawnReviewLoopFollowUp, resolveResumePointer, recordTaskResumePointer, releaseRetryHold, resumePointerMetadata } from './agentWorktreeCleanup.js';
import { getAgent, getAgentRecord, getAgents, updateAgent } from '../cos/cosAgentLifecycle.js';
import { getAllTasks, getTaskById, addTask, updateTask } from '../cos/cosTaskStore.js';
import { forceSpawnTask } from '../cos/cos.js';
import { listWorktrees, removeWorktree } from '../worktreeManager.js';
import { PATHS } from '../../lib/fileUtils.js';
import * as gitStatus from '../git/status.js';
import * as gitSync from '../git/sync.js';
import * as gitPrs from '../git/prs.js';
import * as gitCleanup from '../git/cleanup.js';
import * as gitEvidence from '../git/branchEvidence.js';
import * as forgeAuth from '../forgeAuth.js';
import * as gitForge from '../../lib/gitForge.js';
const git = { ...gitStatus, ...gitSync, ...gitPrs, ...gitCleanup, ...gitEvidence, ...forgeAuth, ...gitForge };
import { resolveReviewerConfig } from '../../lib/reviewerConfig.js';
import { buildReviewLoopFollowUpSection } from '../promptSections/reviewLifecycle.js';

function mockWorktreeAgent(overrides = {}) {
  return {
    metadata: {
      isWorktree: true,
      isPersistentWorktree: false,
      sourceWorkspace: '/mock/workspace',
      worktreeBranch: 'cos/task-abc123',
      workspacePath: '/mock/root/data/cos/worktrees/agent-1',
      ...overrides
    }
  };
}

function usePrCreationDefaults() {
  beforeEach(() => {
    vi.clearAllMocks();
    queuePendingMergeMock.mockResolvedValue(false);
    // Default: agent is a worktree agent with valid metadata
    getAgent.mockResolvedValue(mockWorktreeAgent());
    git.getRepoBranches.mockResolvedValue({ baseBranch: 'main', devBranch: null });
    // generatePRDescription returns a rich body from agent output summary
    git.generatePRDescription.mockImplementation(() =>
      Promise.resolve('Automated PR created by PortOS Chief of Staff.\n\n## Summary\n\nImplemented the requested feature with new API endpoints and UI components.')
    );
    // suggestPRTitle echoes the fallback (task description) by default; specific
    // tests can override to simulate a real commit-derived title.
    git.suggestPRTitle.mockImplementation((_dir, _base, _head, fallback) =>
      Promise.resolve((fallback || 'CoS automated task').split(/[\r\n]/)[0].trim().substring(0, 100) || 'CoS automated task')
    );
  });
}

export {
  PATHS,
  addTask,
  buildReviewLoopFollowUpSection,
  cleanupAgentWorktree,
  deleteRemoteBranchAtHeadMock,
  execGhMock,
  execGitMock,
  existsSyncMock,
  findPullRequestForBranchMock,
  forceSpawnTask,
  getAgent,
  getAgentRecord,
  getAgents,
  getAllTasks,
  getPullRequestStateMock,
  getTaskById,
  git,
  join,
  listWorktrees,
  mockWorktreeAgent,
  queuePendingMergeMock,
  readClaimOwnershipAgents,
  recordTaskResumePointer,
  recoveryCheck,
  releaseRetryHold,
  removeWorktree,
  resolveResumePointer,
  resolveReviewerConfig,
  resolveWorktreeDisposition,
  resumePointerMetadata,
  spawnMergeRecoveryTask,
  spawnReviewLoopFollowUp,
  updateAgent,
  updateTask,
  usePrCreationDefaults,
  validatePublication,
  verifyPrClaimMock,
};
