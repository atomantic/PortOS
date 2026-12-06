const recoveryCheck = vi.hoisted(() => vi.fn(async () => null));
vi.mock('./cos/cosMergeHandoff.js', () => ({ validateCleanupReviewTarget: (...args) => recoveryCheck(...args) }));
vi.mock('./branchCompletionPolicy.js', () => ({ recordBranchCompletionPolicy: vi.fn() }));
vi.mock('./cos/cosClaimOwnership.js', () => ({ readClaimOwnershipAgents: vi.fn() }));
import { readClaimOwnershipAgents } from './cos/cosClaimOwnership.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
vi.mock('./publicationValidation.js', () => ({ validatePublication: vi.fn() }));
import { validatePublication } from './publicationValidation.js';

// --- Mock every dependency agentWorktreeCleanup.js pulls in transitively ---

// Cleanup launches this audit without awaiting it. Its own suite covers the
// probes; keep its daemon/provider graph out of these cleanup workflow tests.
vi.mock('./agent/agentRepoStateVerification.js', () => ({
  verifyAgentRepoState: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../lib/childProcess.js', () => ({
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

vi.mock('../lib/uuid.js', () => ({
  v4: vi.fn(() => 'mock-uuid')
}));

vi.mock('./cos/cosAgentLifecycle.js', () => ({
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
vi.mock('./cos/cosState.js', () => ({
  getConfig: vi.fn().mockResolvedValue({})
}));
vi.mock('./cos/cosTaskStore.js', () => ({
  updateTask: vi.fn().mockResolvedValue(undefined),
  addTask: vi.fn().mockResolvedValue(undefined),
  getTaskById: vi.fn().mockResolvedValue(null),
  getAllTasks: vi.fn(async () => ({ user: { tasks: [] }, cos: { tasks: [] } }))
}));
vi.mock('./cos/cos.js', () => ({
  forceSpawnTask: vi.fn().mockResolvedValue({ success: true })
}));

vi.mock('./appActivity.js', () => ({
  startAppCooldown: vi.fn(),
  updateAppActivity: vi.fn()
}));

vi.mock('./cos/cosRunnerClient.js', () => ({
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

vi.mock('./provider/providers.js', () => ({
  getActiveProvider: vi.fn(),
  getProviderById: vi.fn(),
  getAllProviders: vi.fn(() => [])
}));

vi.mock('./usage/usage.js', () => ({
  recordSession: vi.fn()
}));

vi.mock('./provider/providerStatus.js', () => ({
  isProviderAvailable: vi.fn(() => true),
  markProviderUsageLimit: vi.fn(),
  getFallbackProvider: vi.fn(),
  getProviderStatus: vi.fn(),
  initProviderStatus: vi.fn()
}));

vi.mock('./promptService.js', () => ({
  buildPrompt: vi.fn()
}));


vi.mock('./memory/memoryRetriever.js', () => ({
  getMemorySection: vi.fn()
}));

vi.mock('./memory/memoryExtractor.js', () => ({
  extractAndStoreMemories: vi.fn()
}));

vi.mock('./digitalTwin/digital-twin.js', () => ({
  getDigitalTwinForPrompt: vi.fn()
}));

vi.mock('./taskLearning.js', () => ({
  suggestModelTier: vi.fn()
}));

vi.mock('../lib/fileUtils.js', () => ({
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

vi.mock('./apps.js', () => ({
  getAppById: vi.fn()
}));



vi.mock('./taskConflict.js', () => ({
  detectConflicts: vi.fn(() => [])
}));

vi.mock('./worktreeManager.js', async (importOriginal) => ({
  createWorktree: vi.fn(),
  removeWorktree: vi.fn().mockResolvedValue(undefined),
  cleanupOrphanedWorktrees: vi.fn(),
  // Real: the resume path's "is this dirt real work?" answer must be the SAME
  // classifier removeWorktree preserves a tree on, and it's a pure function.
  classifyWorktreeDirt: (await importOriginal()).classifyWorktreeDirt,
  listWorktrees: vi.fn().mockResolvedValue([])
}));

vi.mock('./jira.js', () => ({
  default: {}
}));

vi.mock('./git/status.js', () => ({
  getRepoBranches: vi.fn(),
  getDefaultBranch: vi.fn().mockResolvedValue('main'),
  getBranchComparison: vi.fn().mockResolvedValue({ ahead: 2, commits: [], stats: {} }),
  getBranch: vi.fn().mockResolvedValue(''),
  getStatusPorcelain: vi.fn().mockResolvedValue(''),
}));
vi.mock('./git/sync.js', () => ({
  push: vi.fn(),
}));
vi.mock('./git/prs.js', () => ({
  createPR: vi.fn(),
  generatePRDescription: vi.fn(),
  suggestPRTitle: vi.fn(),
  requestCopilotReview: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock('./git/cleanup.js', () => ({
  deleteBranch: vi.fn().mockResolvedValue(undefined),
  getWorktreeBranches: vi.fn().mockResolvedValue(new Set()),
}));
vi.mock('./git/branchEvidence.js', () => ({
  hasBranchMergeEvidence: vi.fn().mockResolvedValue(false),
}));
vi.mock('./forgeAuth.js', () => ({
  resolveForgeForRepo: vi.fn().mockResolvedValue({ cli: 'gh', env: process.env, host: 'github.com', owner: null, account: null }),
}));
vi.mock('../lib/gitForge.js', async (importOriginal) => ({
  ...(await importOriginal()),
  parsePullRequestUrl: vi.fn((url) => {
    const match = url?.match?.(/^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/(?:pull|merge_requests|-\/merge_requests)\/(\d+)/);
    if (!match) return null;
    return { host: match[1], owner: match[2], repo: match[3], number: Number(match[4]) };
  }),
}));

const queuePendingMergeMock = vi.fn();
vi.mock('./prWatcher.js', () => ({
  queuePendingMerge: (...args) => queuePendingMergeMock(...args)
}));

// The `if-missing` net's OTHER half: a FAILED run may still have opened its PR
// before it died, and cleanup hands that orphan to the same follow-up machinery.
const getPullRequestStateMock = vi.fn();
const findPullRequestForBranchMock = vi.fn().mockResolvedValue({ status: 'unavailable' });
// Reviewer-identity preflight lookups: resolves = the forge knows the login.
const execGhMock = vi.fn().mockResolvedValue('{}');
vi.mock('./github/github.js', () => ({
  execGh: (...args) => execGhMock(...args),
  findPullRequestForBranch: (...args) => findPullRequestForBranchMock(...args),
  getPullRequestState: (...args) => getPullRequestStateMock(...args)
}));

// `deleteMergedRemoteCopy` and the no-commits path read local refs through
// execGit directly. Defaults to a non-zero exit — the answer that leaves
// everything alone.
const execGitMock = vi.fn().mockResolvedValue({ exitCode: 128, stdout: '', stderr: '' });
vi.mock('../lib/execGit.js', () => ({
  execGit: (...args) => execGitMock(...args)
}));
// The leased remote delete itself is exercised against real Git in
// git/remoteBranch.test.js; here only what cleanup hands it matters.
const deleteRemoteBranchAtHeadMock = vi.fn().mockResolvedValue('remote branch state unavailable');
vi.mock('./git/remoteBranch.js', async (importOriginal) => ({
  ...(await importOriginal()),
  deleteRemoteBranchAtHead: (...args) => deleteRemoteBranchAtHeadMock(...args)
}));

// The `if-missing` safety net asks finalize's own PR-claim check whether
// the agent actually opened the PR it was told to open (#3733).
const verifyPrClaimMock = vi.fn();
vi.mock('./agent/agentPrVerification.js', () => ({
  PR_MISSING_CATEGORY: 'pr-missing',
  verifyPrClaim: (...args) => verifyPrClaimMock(...args)
}));

vi.mock('./runner.js', () => ({
  executeApiRun: vi.fn(),
  executeCliRun: vi.fn(),
  createRun: vi.fn()
}));

// --- Import the function under test and the mocked dependencies ---

import { join } from 'path';
import { existsSync as existsSyncMock } from 'fs';
// All five come from `agentWorktreeCleanup.js`, the module that defines them.
// They used to be pulled through the `subAgentSpawner.js` barrel, which was
// retired in #3450.
import { cleanupAgentWorktree, resolveWorktreeDisposition, spawnMergeRecoveryTask, spawnReviewLoopFollowUp, resolveResumePointer, recordTaskResumePointer, releaseRetryHold, resumePointerMetadata } from './agent/agentWorktreeCleanup.js';
import { getAgent, getAgentRecord, getAgents, updateAgent } from './cos/cosAgentLifecycle.js';
import { getAllTasks, getTaskById, addTask, updateTask } from './cos/cosTaskStore.js';
import { forceSpawnTask } from './cos/cos.js';
import { listWorktrees, removeWorktree } from './worktreeManager.js';
import { PATHS } from '../lib/fileUtils.js';
import * as gitStatus from './git/status.js';
import * as gitSync from './git/sync.js';
import * as gitPrs from './git/prs.js';
import * as gitCleanup from './git/cleanup.js';
import * as gitEvidence from './git/branchEvidence.js';
import * as forgeAuth from './forgeAuth.js';
import * as gitForge from '../lib/gitForge.js';
const git = { ...gitStatus, ...gitSync, ...gitPrs, ...gitCleanup, ...gitEvidence, ...forgeAuth, ...gitForge };
import { resolveReviewerConfig } from '../lib/reviewerConfig.js';
import { buildReviewLoopFollowUpSection } from './promptSections/reviewLifecycle.js';

// Helper: build a mock agent state for worktree agents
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

describe('cleanupAgentWorktree - PR-creation path', () => {
  it.each([true, false])('preserves only an accepted runtime prerequisite when accepted=%s', async accepted => {
    getAgent.mockResolvedValue({ ...mockWorktreeAgent(), result: { success: false,
      taskOutcome: { status: 'blocked', recovery: { mode: 'runtime' } } } });
    getTaskById.mockResolvedValue({ id: 'task-runtime', metadata: accepted ? {
      runtimeVerificationId: 'task-runtime:agent-runtime', runtimeVerification: { agentId: 'agent-runtime' },
    } : {} });
    await cleanupAgentWorktree('agent-runtime', false, { originalTask: { id: 'task-runtime', metadata: { discardWorktree: true } } });
    if (accepted) expect(removeWorktree).not.toHaveBeenCalled();
    else expect(removeWorktree).toHaveBeenCalled();
    expect(git.push).not.toHaveBeenCalled();
  });

  it.each([
    ['waiting', 'blocked', true], ['ready', 'pending', true], ['ready', 'in_progress', true],
    ['waiting', 'blocked', false], ['ready', 'completed', true],
  ])('preserves only the exact accepted investigator checkout at %s/%s (bound=%s)', async (phase, status, bound) => {
    const startedAt = '2026-01-01T00:00:00.000Z';
    getAgent.mockResolvedValue({ ...mockWorktreeAgent({ instanceId: 'fixture-local' }), id: 'waiting-agent',
      taskId: 'waiting-task', startedAt, result: { success: false,
        taskOutcome: { status: 'blocked', recovery: { mode: 'dependency-wait' } } } });
    getTaskById.mockResolvedValue({ id: 'waiting-task', taskType: 'internal', status, metadata: {
      blockedSystemRecovery: true, preserveOriginalBudget: true, investigationDependencyWait: {
        version: 1, phase, sourceAgentId: bound ? 'waiting-agent' : 'another-generation', sourceStartedAt: startedAt,
        instanceId: 'fixture-local',
      },
    } });
    // Deliberately stale caller data must not discard a server-accepted wait.
    await cleanupAgentWorktree('waiting-agent', false, { originalTask: { id: 'waiting-task', metadata: { discardWorktree: true } } });
    if (bound && status !== 'completed') expect(removeWorktree).not.toHaveBeenCalled();
    else expect(removeWorktree).toHaveBeenCalled();
    expect(git.push).not.toHaveBeenCalled();
  });

  it('publishes only after PortOS validation succeeds and persists that distinct outcome', async () => {
    validatePublication.mockResolvedValue({ status: 'passed', head: 'verified-head' });
    git.push.mockImplementation(async () => {
      expect(updateAgent).toHaveBeenLastCalledWith('validated-publication', { metadata: { publicationValidation: { status: 'passed', head: 'verified-head' } } });
    });
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/1' });
    await cleanupAgentWorktree('validated-publication', true, {
      prCreation: 'always', prCompletion: 'leave-open', originalTask: { metadata: { app: 'portos-default' } },
    });
    expect(git.push).toHaveBeenCalledOnce();
    expect(git.createPR).toHaveBeenCalledOnce();
    git.push.mockReset();
  });

  it('preserves work in sibling cleanup when recording validation cannot start', async () => {
    updateAgent.mockRejectedValueOnce(new Error('agent store unavailable'));
    const task = { metadata: { app: 'portos-default' } };
    const warnings = await cleanupAgentWorktree('unrecordable-publication', true, { prCreation: 'always', originalTask: task });
    expect(warnings.join(' ')).toContain('could not be recorded');
    await cleanupAgentWorktree('unrecordable-publication', true, { originalTask: { metadata: { discardWorktree: true } } });
    expect(git.push).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('preserves a blocked publication across later cleanup attempts without pushing or removing work', async () => {
    getAgent.mockResolvedValue(mockWorktreeAgent());
    validatePublication.mockResolvedValue({ status: 'blocked', reason: 'pregate-nonzero', exitCode: 1 });
    const warnings = await cleanupAgentWorktree('blocked-publication', true, {
      prCreation: 'always', originalTask: { metadata: { app: 'portos-default' } },
    });
    expect(warnings.join(' ')).toContain('pregate-nonzero');
    expect(updateAgent).toHaveBeenLastCalledWith('blocked-publication', { metadata: { publicationValidation: expect.objectContaining({ status: 'blocked' }) } });
    expect(git.push).not.toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
    getAgent.mockResolvedValue(mockWorktreeAgent({ publicationValidation: { status: 'blocked', reason: 'pregate-nonzero' } }));
    await cleanupAgentWorktree('blocked-publication', true, { originalTask: { metadata: { discardWorktree: true } } });
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(validatePublication).toHaveBeenCalledTimes(1);
  });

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

  it('cleans an already merged exact head after a cleanup-only incomplete result without a cognitive follow-up', async () => {
    findPullRequestForBranchMock.mockResolvedValue({ status: 'found', detail: 'MERGED',
      headRefOid: '1'.repeat(40), url: 'https://github.com/test/repo/pull/78' });
    execGitMock.mockResolvedValue({ exitCode: 0, stdout: `${'1'.repeat(40)}\n`, stderr: '' });
    removeWorktree.mockResolvedValue({ removed: true, merged: false, warnings: [] });
    const warnings = await cleanupAgentWorktree('agent-1', false, { prCreation: 'if-missing',
      originalTask: { id: 'original', metadata: { prCompletion: 'review-then-merge' } } });
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
    expect(addTask).not.toHaveBeenCalled();
    expect(forceSpawnTask).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
    findPullRequestForBranchMock.mockReset().mockResolvedValue({ status: 'unavailable' });
    execGitMock.mockReset().mockResolvedValue({ exitCode: 128, stdout: '', stderr: '' });
  });

  it.each([true, false])('verifies a server-created draft before completing cleanup: %s', async ok => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/1' });
    verifyPrClaimMock.mockResolvedValue({ ok, branch: 'cos/task-abc123', category: ok ? null : 'pr-disposition' });
    const originalTask = { metadata: { prCompletion: 'draft', openPR: true } };
    const warnings = await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', originalTask });
    expect(git.createPR).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ draft: true }));
    expect(verifyPrClaimMock).toHaveBeenCalledWith(expect.objectContaining({ task: originalTask, prExpected: true }));
    expect(addTask).not.toHaveBeenCalled();
    if (ok) expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
    else {
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(warnings.join(' ')).toContain('Draft PR disposition could not be verified');
    }
  });

  it('should run PR flow when prCreation is always and success is true', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/1' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

    expect(git.push).toHaveBeenCalledWith('/mock/root/data/cos/worktrees/agent-1', 'cos/task-abc123');
    expect(git.createPR).toHaveBeenCalledWith('/mock/root/data/cos/worktrees/agent-1', {
      title: 'Test task',
      body: expect.stringContaining('Summary'),
      base: 'main',
      head: 'cos/task-abc123'
    });
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
  });

  it('passes saved scanner observations independently of a truncated successful audit summary', async () => {
    const securityScan = { source: 'runner', sequence: 4, status: 'failed', exitCode: 2 };
    const securityScanControl = { status: 'interrupted', cleanup: 'unconfirmed' };
    getAgent.mockResolvedValue(mockWorktreeAgent({ securityScan, securityScanControl }));
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/1' });
    const agentOutput = 'Summary '.repeat(512) + '\n…[truncated]';
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', agentOutput });
    expect(git.generatePRDescription).toHaveBeenCalledWith(expect.any(String), 'main', 'cos/task-abc123', agentOutput, securityScan, securityScanControl);
  });

  it('should call removeWorktree with merge: false after successful push and PR', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/2' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(removeWorktree).toHaveBeenCalledWith(
      'agent-1',
      '/mock/workspace',
      'cos/task-abc123',
      { merge: false }
    );
  });

  it('should preserve worktree when push fails (no removeWorktree call)', async () => {
    git.push.mockRejectedValue(new Error('push rejected'));

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

    expect(git.push).toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('should preserve worktree when createPR returns { success: false }', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: false, error: 'PR already exists' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

    expect(git.createPR).toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  describe('createPR fails with "No commits between"', () => {
    const PUSHED = '2'.repeat(40);
    const noCommits = () => {
      git.push.mockResolvedValue(undefined);
      git.createPR.mockResolvedValue({ success: false, error: 'GraphQL: No commits between main and cos/task-abc123 (createPullRequest)' });
    };
    const pushedHead = (stdout) => execGitMock.mockResolvedValueOnce({ exitCode: stdout ? 0 : 128, stdout, stderr: '' });
    afterEach(() => execGitMock.mockReset().mockResolvedValue({ exitCode: 128, stdout: '', stderr: '' }));

    it('silently cleans up the worktree and deletes the remote branch at the head it pushed', async () => {
      noCommits();
      pushedHead(`${PUSHED}\n`);
      git.deleteBranch.mockResolvedValueOnce({ branch: 'cos/task-abc123', results: { remote: 'deleted' } });

      const warnings = await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

      expect(git.createPR).toHaveBeenCalled();
      expect(execGitMock).toHaveBeenCalledWith(['rev-parse', '--verify', 'refs/heads/cos/task-abc123^{commit}'],
        '/mock/root/data/cos/worktrees/agent-1', { ignoreExitCode: true });
      // Agent made no changes — delete remote branch and clean up silently without a warning
      expect(git.deleteBranch).toHaveBeenCalledWith('/mock/workspace', 'cos/task-abc123', { remote: true, expectedRemoteHead: PUSHED });
      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
      expect(warnings).toHaveLength(0);
    });

    it('keeps a remote branch that moved after the agent pushed and reports it', async () => {
      noCommits();
      pushedHead(`${PUSHED}\n`);
      git.deleteBranch.mockResolvedValueOnce({ branch: 'cos/task-abc123', results: { remote: 'failed: remote branch head changed' } });

      const warnings = await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

      expect(git.deleteBranch).toHaveBeenCalledWith('/mock/workspace', 'cos/task-abc123', { remote: true, expectedRemoteHead: PUSHED });
      expect(warnings).toEqual(['Remote branch cos/task-abc123 kept: failed: remote branch head changed']);
      // The empty local worktree still goes; only origin's moved branch survives.
      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
    });

    it('never deletes the remote branch without the pushed head to lease on', async () => {
      noCommits();
      pushedHead('');

      const warnings = await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

      expect(git.deleteBranch).not.toHaveBeenCalled();
      expect(warnings).toEqual(['Remote branch cos/task-abc123 kept: pushed head unavailable']);
    });
  });

  it('should use auto-merge path when prCreation is never (success)', async () => {
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'never' });

    expect(git.push).not.toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: true });
  });

  it('should use auto-merge path when prCreation is not provided (defaults to never)', async () => {
    await cleanupAgentWorktree('agent-1', true);

    expect(git.push).not.toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: true });
  });

  it('should skip PR flow when prCreation is always but success is false', async () => {
    await cleanupAgentWorktree('agent-1', false, { prCreation: 'always' });

    expect(git.push).not.toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
    // Falls through to auto-merge path with merge: false (failure cleanup). A
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
  });

  it('should use baseBranch as PR base (not devBranch, since worktrees are created from baseBranch)', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/3' });
    git.getRepoBranches.mockResolvedValue({ baseBranch: 'main', devBranch: 'develop' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test' });

    expect(git.createPR).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      base: 'main'
    }));
  });

  it('should fall back to "main" when getRepoBranches fails', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/4' });
    git.getRepoBranches.mockRejectedValue(new Error('not a git repo'));

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test' });

    expect(git.createPR).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      base: 'main'
    }));
  });

  it('should preserve worktree when createPR throws', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockRejectedValue(new Error('network error'));

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test' });

    // PR creation failed — worktree preserved for manual intervention
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('should truncate long descriptions to 100 chars for PR title', async () => {
    const longDesc = 'A'.repeat(200);
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/5' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: longDesc });

    expect(git.createPR).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      title: 'A'.repeat(100)
    }));
  });

  it('should use only first line of multiline description for PR title', async () => {
    const multilineDesc = '[Improvement: grace] Error Handling\n\nAnalyze the codebase:\n\nRepository: /Users/foo/grace';
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/7' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: multilineDesc });

    expect(git.createPR).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      title: '[Improvement: grace] Error Handling'
    }));
  });

  it('should use default description when none provided', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/6' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(git.createPR).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      title: 'CoS automated task',
      body: expect.stringContaining('Chief of Staff')
    }));
  });

  // --- Early-exit guard tests ---

  it('should no-op when agent is not a worktree agent', async () => {
    getAgent.mockResolvedValue({ metadata: { isWorktree: false } });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(git.push).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('should no-op when agent state is null', async () => {
    getAgent.mockResolvedValue(null);

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(git.push).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('should no-op for persistent worktree agents', async () => {
    getAgent.mockResolvedValue(mockWorktreeAgent({ isPersistentWorktree: true }));

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(git.push).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('should no-op when sourceWorkspace or worktreeBranch is missing', async () => {
    getAgent.mockResolvedValue(mockWorktreeAgent({ sourceWorkspace: null }));

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(git.push).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  // --- requestCopilotReview flag tests (regression for the openPR && !reviewLoop bug) ---

  it('should request a Copilot review after PR creation when requestCopilotReview is true', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/7' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', requestCopilotReview: true, description: 'Test' });

    expect(git.requestCopilotReview).toHaveBeenCalledWith('/mock/root/data/cos/worktrees/agent-1', 'https://github.com/test/repo/pull/7');
  });

  it('should NOT request a Copilot review when requestCopilotReview is false', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/8' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', requestCopilotReview: false, description: 'Test' });

    expect(git.requestCopilotReview).not.toHaveBeenCalled();
  });

  it('should still create PR (not auto-merge) when both prCreation:always and requestCopilotReview are set — regression', async () => {
    // Regression for the bug where `openPR: taskOpenPR && !taskReviewLoop` skipped
    // PR creation when both flags were set, causing auto-merge into main with no PR/review.
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/9' });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', requestCopilotReview: true, description: 'Test' });

    expect(git.createPR).toHaveBeenCalled();
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
  });

  // #3733: a slashdo-free harness now opens its own PR, so cleanup's job flips
  // from "create the PR" to "make sure one exists". Getting this wrong in either
  // direction is expensive — a duplicate PR, or a branch nobody ever reviews.
  describe('prCreation: if-missing safety net', () => {
    const netOpts = { prCreation: 'if-missing', description: 'Test task' };

    it('stands down when the agent already opened its own PR', async () => {
      verifyPrClaimMock.mockResolvedValue({ ok: true, branch: 'cos/task-abc123' });
      git.push.mockResolvedValue(undefined);

      await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(git.push).not.toHaveBeenCalled();
      expect(git.createPR).not.toHaveBeenCalled();
      expect(addTask).not.toHaveBeenCalled();
    });

    it('opens the PR itself when the forge confirms the agent opened none', async () => {
      verifyPrClaimMock.mockResolvedValue({ ok: false, category: 'pr-missing', branch: 'cos/task-abc123' });
      git.push.mockResolvedValue(undefined);
      git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/42' });

      const warnings = await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(git.createPR).toHaveBeenCalled();
      expect(warnings.some(w => w.includes('was told to open its own pull request'))).toBe(true);
    });

    it('stands down on an unreachable forge — a duplicate PR is worse than a flagged one', async () => {
      verifyPrClaimMock.mockResolvedValue({ ok: false, category: 'forge-unreachable', branch: 'cos/task-abc123' });

      const warnings = await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(git.createPR).not.toHaveBeenCalled();
      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123',
        { merge: true });
      expect(warnings.some(w => w.includes('Could not confirm a pull request'))).toBe(true);
    });

    it('continues cleanup without warnings when the agent opened its PR', async () => {
      verifyPrClaimMock.mockResolvedValue({ ok: true, branch: 'cos/task-abc123' });

      const warnings = await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123',
        { merge: true });
      expect(warnings).toEqual([]);
    });

    it('treats the no-branch sentinel as uncertain — it is NOT a confirmed PR', async () => {
      // `verifyPrClaim` returns `{ok:true, branch:null}` when it could not name a
      // branch (detached HEAD — e.g. an agent that left an aborted rebase
      // behind). Reading that third `ok:true` shape as "the agent opened its PR"
      // stood cleanup down AND, because the stand-down was not marked uncertain,
      // let `removeWorktree` force-delete a branch that was never pushed and has
      // no PR — losing the commits outright.
      verifyPrClaimMock.mockResolvedValue({ ok: true, branch: null });

      const warnings = await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(git.createPR).not.toHaveBeenCalled();
      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123',
        { merge: true });
      expect(warnings.some(w => w.includes('Could not confirm a pull request'))).toBe(true);
    });

    it('treats a thrown verification as uncertain, not as "no PR"', async () => {
      // Failing open here would open a duplicate PR on every transient error.
      verifyPrClaimMock.mockRejectedValue(new Error('boom'));

      await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(git.createPR).not.toHaveBeenCalled();
      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123',
        { merge: true });
    });

    it('stands down when the branch holds no commits — there was nothing to open a PR for', async () => {
      verifyPrClaimMock.mockResolvedValue({ ok: true, branchProvenEmpty: true, branch: 'cos/task-abc123' });

      await cleanupAgentWorktree('agent-1', true, netOpts);

      expect(git.createPR).not.toHaveBeenCalled();
    });

    // The failed-run half of the net hands its orphaned PR to the same follow-up,
    // so it needs the same ordering guarantee as the success path: the follow-up
    // checks the branch out, and the teardown below has to release it first.
    it('releases the branch before handing a failed run’s orphaned PR to a follow-up', async () => {
      findPullRequestForBranchMock.mockResolvedValue({ status: 'found', url: 'https://github.com/test/repo/pull/77' });
      addTask.mockResolvedValue({ id: 'sys-rl-orphan' });

      const warnings = await cleanupAgentWorktree('agent-1', false, netOpts);

      expect(addTask).toHaveBeenCalledTimes(1);
      expect(addTask.mock.calls[0][0].metadata.reviewLoopPRUrl).toBe('https://github.com/test/repo/pull/77');
      expect(removeWorktree).toHaveBeenCalledTimes(1);
      expect(removeWorktree.mock.invocationCallOrder[0])
        .toBeLessThan(addTask.mock.invocationCallOrder[0]);
      expect(warnings.some(w => w.includes('a follow-up was queued to land it'))).toBe(true);
    });

    it('still creates the PR outright when the net is off (a lean session hands off)', async () => {
      git.push.mockResolvedValue(undefined);
      git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/43' });

      await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', description: 'Test task' });

      expect(verifyPrClaimMock).not.toHaveBeenCalled();
      expect(git.createPR).toHaveBeenCalled();
    });
  });

  it('should record warning but still complete cleanup when Copilot review request fails', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/10' });
    git.requestCopilotReview.mockResolvedValue({ success: false, error: 'gh exited with code 1' });

    const warnings = await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', requestCopilotReview: true, description: 'Test' });

    expect(warnings.some(w => w.includes('Copilot review request failed'))).toBe(true);
    expect(removeWorktree).toHaveBeenCalled();
  });

  it('should NOT record a warning when Copilot review is skipped on a non-GitHub forge', async () => {
    // Regression: GitLab MRs would previously emit a Copilot review request failure
    // warning since the helper returned { success: false, error: '...GitHub-only' }.
    // The new contract: { success: true, skipped: true } → no warning, info-level log.
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://gitlab.com/group/proj/-/merge_requests/11' });
    git.requestCopilotReview.mockResolvedValue({ success: true, skipped: true });

    const warnings = await cleanupAgentWorktree('agent-1', true, { prCreation: 'always', requestCopilotReview: true, description: 'Test' });

    expect(warnings.some(w => w.includes('Copilot review'))).toBe(false);
    expect(removeWorktree).toHaveBeenCalled();
  });

  // --- Review-loop follow-up spawn tests (the user-reported bug:
  //     "they are only handling one review loop and then finishing,
  //      they are not continuing the loop ... until ready to merge") ---

  it('should spawn a review-loop follow-up task after a successful Copilot review request on a GitHub PR', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/42' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-x' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always',
      requestCopilotReview: true,
      description: 'Build the thing',
      originalTask: { id: 'task-orig', priority: 'HIGH', metadata: { app: 'sparsetree' }, description: 'Build the thing' }
    });

    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp, taskType, opts] = addTask.mock.calls[0];
    expect(taskType).toBe('internal');
    expect(opts).toEqual({ raw: true, suppressDequeue: false });
    expect(followUp.metadata.reviewLoopFollowUp).toBe(true);
    expect(followUp.metadata.reviewLoopPRUrl).toBe('https://github.com/test/repo/pull/42');
    expect(followUp.metadata.reviewLoopPRBranch).toBe('cos/task-abc123');
    expect(followUp.metadata.reviewLoopPRNumber).toBe(42);
    expect(followUp.metadata.reviewLoopPROwner).toBe('test');
    expect(followUp.metadata.reviewLoopPRRepo).toBe('repo');
    expect(followUp.metadata.existingBranch).toBeUndefined();
    expect(followUp.metadata.useWorktree).toBe(true);
    expect(followUp.metadata.openPR).toBe(false); // must not chain another PR
    expect(followUp.metadata.reviewLoop).toBe(false); // must not chain another loop
    expect(followUp.metadata.sourceTaskId).toBe('task-orig');
    expect(followUp.metadata.sourceAgentId).toBe('agent-1');
    expect(followUp.priority).toBe('HIGH');
    expect(followUp.autoApproved).toBe(true);
  });

  // Git allows a branch in exactly one worktree. The follow-up attaches its own
  // worktree to the PR branch and the CoS tick preps it a second or two after
  // this call queues it — so tearing THIS worktree down afterwards lost the race:
  // `git worktree add` failed with "is already used by worktree at …", the
  // follow-up was blocked, and the PR it existed to land was orphaned.
  it('removes the worktree BEFORE queueing the follow-up that must check out its branch', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/44' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-order' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' }
    });

    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(addTask).toHaveBeenCalledTimes(1);
    expect(removeWorktree.mock.invocationCallOrder[0])
      .toBeLessThan(addTask.mock.invocationCallOrder[0]);
    // ...but not so early that the Copilot pre-request loses the checkout it runs in.
    expect(git.requestCopilotReview.mock.invocationCallOrder[0])
      .toBeLessThan(removeWorktree.mock.invocationCallOrder[0]);
  });

  // #9909: the follow-up's `git worktree add` fails while the old checkout still
  // holds the branch. When removal did not actually release it, the PR stays
  // published but the dependent follow-up is withheld and the state is reported.
  describe('when the old worktree could not be released (#9909)', () => {
    const reviewLoopOpts = {
      prCreation: 'always', requestCopilotReview: true, description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' },
    };
    // `clearAllMocks` keeps implementations, so restore what these tests override.
    afterEach(() => {
      removeWorktree.mockReset().mockResolvedValue(undefined);
      findPullRequestForBranchMock.mockReset().mockResolvedValue({ status: 'unavailable' });
    });
    const openPr = () => {
      git.push.mockResolvedValue(undefined);
      git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/45' });
      git.requestCopilotReview.mockResolvedValue({ success: true });
      addTask.mockResolvedValue({ id: 'sys-rl-held' });
    };

    it('keeps the PR published but does not dispatch the follow-up into the occupied branch', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      openPr();
      removeWorktree.mockResolvedValue({
        merged: false, removed: false, cleanupIncomplete: true, uncommittedSaved: false,
        warnings: ['Worktree cleanup incomplete for /wt/agent-1 (directory still present, git registration still registered) — retryable'],
      });

      const warnings = await cleanupAgentWorktree('agent-1', true, reviewLoopOpts);

      expect(git.createPR).toHaveBeenCalledTimes(1);
      expect(addTask).not.toHaveBeenCalled();
      expect(forceSpawnTask).not.toHaveBeenCalled();
      expect(warnings.some(w => /cleanup incomplete/.test(w))).toBe(true);
      expect(warnings.some(w => w.includes('PR follow-up for https://github.com/test/repo/pull/45 deferred'))).toBe(true);
      // The deferral is the handling; the failed removal behind it reported itself, so stderr stays quiet here.
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Deferring follow-up for https://github.com/test/repo/pull/45'));
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Deferring follow-up'));
    });

    it('treats a thrown removal as an unreleased branch too', async () => {
      openPr();
      removeWorktree.mockRejectedValue(new Error('EBUSY'));

      const warnings = await cleanupAgentWorktree('agent-1', true, reviewLoopOpts);

      expect(addTask).not.toHaveBeenCalled();
      expect(warnings.some(w => w.includes('Worktree cleanup failed: EBUSY'))).toBe(true);
      expect(warnings.some(w => w.includes('deferred'))).toBe(true);
    });

    it('still dispatches the follow-up when the tree was merely preserved for uncommitted work', async () => {
      openPr();
      removeWorktree.mockResolvedValue({
        merged: false, removed: false, uncommittedSaved: false,
        warnings: ['Worktree preserved — uncommitted changes detected in /wt/agent-1: src/a.js'],
      });

      await cleanupAgentWorktree('agent-1', true, reviewLoopOpts);

      expect(addTask).toHaveBeenCalledTimes(1);
    });

    it('withholds a failed run’s orphaned-PR follow-up the same way', async () => {
      findPullRequestForBranchMock.mockResolvedValue({ status: 'found', url: 'https://github.com/test/repo/pull/78' });
      removeWorktree.mockResolvedValue({
        merged: false, removed: false, cleanupIncomplete: true, uncommittedSaved: false,
        warnings: ['Worktree cleanup incomplete for /wt/agent-1 (directory still present, git registration removed) — retryable'],
      });

      const warnings = await cleanupAgentWorktree('agent-1', false, { prCreation: 'if-missing', description: 'Test task' });

      expect(addTask).not.toHaveBeenCalled();
      expect(warnings.some(w => w.includes('PR follow-up for https://github.com/test/repo/pull/78 deferred'))).toBe(true);
    });
  });

  it('STILL spawns the review-loop follow-up when the Copilot pre-request fails (follow-up re-requests at its turn)', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/43' });
    git.requestCopilotReview.mockResolvedValue({ success: false, error: 'gh exited 1' });
    addTask.mockResolvedValue({ id: 'sys-rl-q' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' }
    });

    // A failed pre-request is recoverable — the follow-up requests Copilot itself at
    // its turn. Not spawning would leave the PR open with no review loop (the bug).
    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewers).toEqual(['copilot']);
    expect(removeWorktree).toHaveBeenCalled();
  });

  it('inherits the source task provider/model pins so the follow-up can actually run', async () => {
    // A follow-up needs a coding harness. On an install whose ACTIVE provider is
    // api-only, an unpinned follow-up is permanently rejected and the PR it was
    // spawned to land never merges.
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/99' });
    addTask.mockResolvedValue({ id: 'sys-rl-p' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: false, description: 'X',
      originalTask: {
        id: 'task-orig',
        metadata: { provider: 'claude-code', providerId: 'claude-code', model: 'claude-opus-5', effort: 'high' },
        description: 'X'
      }
    });

    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.provider).toBe('claude-code');
    expect(followUp.metadata.providerId).toBe('claude-code');
    expect(followUp.metadata.model).toBe('claude-opus-5');
    expect(followUp.metadata.effort).toBe('high');
  });

  it('does not inherit a model pin without its provider', async () => {
    // A bare model would be honored against whatever provider resolution later
    // picks — handing e.g. a Claude model id to Codex and failing the run.
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/100' });
    addTask.mockResolvedValue({ id: 'sys-rl-q' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: false, description: 'X',
      originalTask: { id: 'task-orig', metadata: { model: 'claude-opus-5', effort: 'high' }, description: 'X' }
    });

    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.model).toBeUndefined();
    expect(followUp.metadata.provider).toBeUndefined();
    // Effort is provider-agnostic, so it still travels.
    expect(followUp.metadata.effort).toBe('high');
  });

  it('leaves a jira-sprint-manager PR open — no follow-up merges behind the board', async () => {
    // That task type transitions its ticket to "In Review" and hands the PR to a
    // human; merging here would land the work while JIRA still shows it in review,
    // and nothing in this path knows the ticket key to move it to Done.
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/77' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: false, description: 'X',
      originalTask: { id: 'task-orig', metadata: { analysisType: 'jira-sprint-manager' }, description: 'X' }
    });

    expect(addTask).not.toHaveBeenCalled();
    expect(removeWorktree).toHaveBeenCalled();
  });

  it('leaves a JIRA-ticketed task PR open regardless of task type', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/78' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: false, description: 'X',
      originalTask: { id: 'task-orig', metadata: { jiraTicketId: 'PROJ-1' }, description: 'X' }
    });

    expect(addTask).not.toHaveBeenCalled();
  });

  it('leaves an explicitly leave-open PR without spawning a follow-up', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/79' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always',
      prCompletion: 'leave-open',
      reviewers: ['copilot'],
      description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' }
    });

    expect(git.requestCopilotReview).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expect(removeWorktree).toHaveBeenCalled();
  });

  it('spawns a merge-only follow-up on non-GitHub forges when copilot was the only reviewer', async () => {
    // Copilot can't review a GitLab MR, so the review loop has nothing to run — but
    // the MR still has to land, so the follow-up degrades to merge-only rather than
    // not spawning (which left the MR open with no owner).
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://gitlab.com/group/proj/-/merge_requests/12' });
    git.requestCopilotReview.mockResolvedValue({ success: true, skipped: true });
    addTask.mockResolvedValue({ id: 'sys-rl-gl' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' }
    });

    expect(addTask).toHaveBeenCalledTimes(1);
    expect(addTask.mock.calls[0][0].metadata.reviewLoopMergeOnly).toBe(true);
    expect(removeWorktree).toHaveBeenCalled();
  });

  it('spawns a MERGE-ONLY follow-up (no reviewers) when requestCopilotReview is false', async () => {
    // Review Loop off: PortOS opened this PR and nothing else would ever merge it,
    // so the follow-up runs in merge-only mode — CI gate, then merge.
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/44' });
    addTask.mockResolvedValue({ id: 'sys-rl-m' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: false, description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' }
    });

    expect(git.requestCopilotReview).not.toHaveBeenCalled();
    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopMergeOnly).toBe(true);
    // Unpinned source task → no provider pins to inherit.
    expect(followUp.metadata.provider).toBeUndefined();
    // No reviewer may be defaulted back in — this PR was never meant to be reviewed.
    expect(followUp.metadata.reviewLoopReviewers).toEqual([]);
    expect(followUp.metadata.reviewLoopReviewerUsernames).toEqual([]);
    expect(followUp.description).toMatch(/^\[Merge\]/);
    // Still attaches to the PR branch so it can fix a failing check before merging.
    expect(followUp.metadata.reviewLoopPRBranch).toBe('cos/task-abc123');
    expect(followUp.metadata.existingBranch).toBeUndefined();
    expect(removeWorktree).toHaveBeenCalled();
  });

  it('queues a managed GitHub merge-only PR for the watcher instead of consuming an agent lane', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/61', cli: 'gh' });
    queuePendingMergeMock.mockResolvedValue(true);

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always',
      requestCopilotReview: false,
      description: 'Build with deterministic merge',
      originalTask: {
        id: 'task-orig',
        priority: 'HIGH',
        metadata: { app: 'managed-app', provider: 'codex', providerId: 'codex', model: 'gpt-5.6', effort: 'high' },
        description: 'Build with deterministic merge'
      }
    });

    expect(queuePendingMergeMock).toHaveBeenCalledWith('managed-app', expect.objectContaining({
      prNumber: 61,
      prBranch: 'cos/task-abc123',
      sourceAgentId: 'agent-1',
      sourceTask: expect.objectContaining({ id: 'task-orig', priority: 'HIGH' })
    }));
    expect(addTask).not.toHaveBeenCalled();
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false });
  });

  // --- non-Copilot reviewer (--review-with claude/antigravity/codex) ---

  it('should NOT call the native GH Copilot reviewer API when the list has no copilot', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/55' });
    addTask.mockResolvedValue({ id: 'sys-rl-y' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['claude'], description: 'X',
      originalTask: { id: 'task-orig', metadata: {}, description: 'X' }
    });

    expect(git.requestCopilotReview).not.toHaveBeenCalled();
  });

  it('should still spawn the review-loop follow-up when a non-Copilot reviewer is selected', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/56' });
    addTask.mockResolvedValue({ id: 'sys-rl-z' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['codex'], description: 'Build with codex review',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewers).toEqual(['codex']);
    expect(followUp.metadata.reviewLoopFollowUp).toBe(true);
  });

  it('pre-requests Copilot only when it LEADS the list and forces public review into non-applying mode', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/57' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-w' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot', 'codex', 'antigravity'],
      reviewStopMode: 'on-findings', reviewerApplies: true,
      reviewerModels: { codex: 'gpt-5.6-sol', claude: 'qwen2.5:7b' }, description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    expect(git.requestCopilotReview).toHaveBeenCalledTimes(1);
    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewers).toEqual(['copilot', 'codex', 'antigravity']);
    expect(followUp.metadata.reviewLoopStopMode).toBe('on-findings');
    expect(followUp.metadata.reviewLoopReviewerApplies).toBe(false);
    // Only the codex entry rides along — codex is in the list, claude is not, so
    // the map is narrowed to the reviewers actually running.
    expect(followUp.metadata.reviewLoopReviewerModels).toEqual({ codex: 'gpt-5.6-sol' });
    // Back-compat mirror of the codex entry for an older prompt builder.
    expect(followUp.metadata.reviewLoopCodexModel).toBe('gpt-5.6-sol');
  });

  it('threads per-reviewer ~max round caps into the follow-up metadata', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/61' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-max' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot', 'ollama'],
      // `nope` is not a reviewer and `codex: -1` is not a cap — both dropped.
      // An explicit 0 (loop until clean) survives.
      reviewerMaxRounds: { ollama: 1, copilot: 0, nope: 2, codex: -1 },
      description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewerMaxRounds).toEqual({ ollama: 1, copilot: 0 });
  });

  it('drops the ~max caps when the run has no review loop', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/62' });
    addTask.mockResolvedValue({ id: 'sys-rl-nomax' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', prCompletion: 'merge-on-green', reviewers: ['copilot', 'ollama'],
      reviewerMaxRounds: { ollama: 1 }, description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewerMaxRounds).toEqual({});
  });

  it('threads the claude model when claude is among the reviewers (Ollama-backed reviewer)', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/60' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-cl' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot', 'claude'],
      reviewerModels: { codex: 'gpt-5.6-sol', claude: 'qwen2.5:7b' }, description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    const [followUp] = addTask.mock.calls[0];
    // claude is in the list, codex is not — map narrows to claude only.
    expect(followUp.metadata.reviewLoopReviewerModels).toEqual({ claude: 'qwen2.5:7b' });
    // No codex reviewer → no legacy codex mirror.
    expect(followUp.metadata.reviewLoopCodexModel).toBeNull();
  });

  // The two maps narrow against SEPARATE rosters (EFFORT_SELECTABLE_REVIEWERS vs
  // MODEL_SELECTABLE_REVIEWERS), and their memberships genuinely differ: `grok`
  // takes `--model` but has no effort flag (#3729), the mirror of `antigravity`,
  // which took an effort but no model until #3728. So this pins that each map is
  // narrowed independently: an effort pin on a reviewer with no model pin (and
  // vice versa) must survive this hop intact, and a pin on the roster the reviewer
  // is absent from is dropped.
  it('narrows each pin map on its own roster', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/61' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-eff' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot', 'antigravity', 'claude', 'grok'],
      reviewerModels: { claude: 'qwen2.5:7b', grok: 'grok-code-fast-1' },
      // `codex` isn't in the reviewer list and `copilot` has no effort control at
      // all, so both drop; `grok` is listed AND effort-capable, so it survives.
      reviewerEfforts: { antigravity: 'high', claude: 'xhigh', codex: 'low', copilot: 'high', grok: 'high' },
      description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    const [followUp] = addTask.mock.calls[0];
    // Only the listed, effort-capable reviewers survive the narrowing…
    expect(followUp.metadata.reviewLoopReviewerEfforts).toEqual({ antigravity: 'high', claude: 'xhigh', grok: 'high' });
    // …and the MODEL map narrows on its own roster, unaffected by the effort pins.
    expect(followUp.metadata.reviewLoopReviewerModels).toEqual({ claude: 'qwen2.5:7b', grok: 'grok-code-fast-1' });
  });

  it('drops the effort map entirely when no effort-capable reviewer is in the list', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/62' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-noeff' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot'],
      reviewerEfforts: { claude: 'high' }, description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    // Empty → null, so the prompt builder's "nothing configured" path is unambiguous.
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewerEfforts).toBeNull();
  });
  it('drops the model map entirely when no model-capable reviewer is in the list', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/59' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-nc' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot', 'antigravity'],
      reviewerModels: { codex: 'gpt-5.6-sol', claude: 'qwen2.5:7b' }, description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewerModels).toBeNull();
    expect(followUp.metadata.reviewLoopCodexModel).toBeNull();
  });

  it('does NOT pre-request Copilot when it trails a CLI reviewer, but keeps it in the follow-up list', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/58' });
    addTask.mockResolvedValue({ id: 'sys-rl-v' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['codex', 'antigravity', 'copilot'], description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    // Copilot is not first → no stale pre-request; the follow-up requests it at its turn.
    expect(git.requestCopilotReview).not.toHaveBeenCalled();
    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewers).toEqual(['codex', 'antigravity', 'copilot']);
  });

  // --- arbitrary GitHub reviewer usernames (gate-merge) ---

  it('stamps reviewLoopReviewerUsernames onto the follow-up (normalized, @-stripped)', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/60' });
    git.requestCopilotReview.mockResolvedValue({ success: true });
    addTask.mockResolvedValue({ id: 'sys-rl-u' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot'],
      usernames: ['@CodeReviewbot', 'bad token', 'codereviewbot'], description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' }
    });

    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewers).toEqual(['copilot']);
    expect(followUp.metadata.reviewLoopReviewerUsernames).toEqual(['CodeReviewbot']);
  });

  describe('reviewer identity preflight (#13115)', () => {
    const missing = (login) => (args) => ((args.includes(`users/${login}`) || args.includes(`users/${encodeURIComponent(`${login}[bot]`)}`))
      ? Promise.reject(Object.assign(new Error('gh: Not Found (HTTP 404)'), { ghNoAccess: true, ghStderr: 'gh: Not Found (HTTP 404)' }))
      : Promise.resolve('{}'));
    const run = (extra) => cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot'], description: 'Build',
      originalTask: { id: 'task-orig', priority: 'MEDIUM', metadata: { app: 'sparsetree' }, description: 'Build' },
      ...extra
    });
    beforeEach(async () => {
      const { __resetReviewerIdentityCache } = await import('./reviewerIdentity.js');
      __resetReviewerIdentityCache();
      git.push.mockResolvedValue(undefined);
      git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/61' });
      git.requestCopilotReview.mockResolvedValue({ success: true });
      addTask.mockResolvedValue({ id: 'sys-rl-id' });
    });

    it('refuses a follow-up whose REQUIRED reviewer verifiably does not exist', async () => {
      execGhMock.mockImplementation((args) => missing('ghost-reviewer')(args));
      const result = await run({ usernames: ['ghost-reviewer'] });
      expect(addTask).not.toHaveBeenCalled();
      expect(result.join(' ')).toMatch(/Required reviewer not found.*ghost-reviewer/);
    });

    it('skips a missing OPTIONAL reviewer for the run, records it, and keeps the others', async () => {
      execGhMock.mockImplementation((args) => missing('ghost-reviewer')(args));
      await run({ usernames: ['ghost-reviewer', 'real-reviewer'], optionalReviewers: ['@ghost-reviewer'] });
      const [followUp] = addTask.mock.calls[0];
      expect(followUp.metadata.reviewLoopReviewerUsernames).toEqual(['real-reviewer']);
      expect(followUp.metadata.reviewLoopOptionalReviewers).toEqual([]);
      expect(followUp.metadata.reviewLoopReviewerIdentityFaults).toEqual([
        expect.objectContaining({ token: 'ghost-reviewer' })
      ]);
    });

    it('treats a failed lookup as inconclusive: the roster goes out untouched', async () => {
      execGhMock.mockRejectedValue(Object.assign(new Error('gh: HTTP 401 Bad credentials'), { ghStderr: 'gh: HTTP 401 Bad credentials' }));
      await run({ usernames: ['ghost-reviewer'] });
      const [followUp] = addTask.mock.calls[0];
      expect(followUp.metadata.reviewLoopReviewerUsernames).toEqual(['ghost-reviewer']);
      expect(followUp.metadata.reviewLoopReviewerIdentityFaults).toBeUndefined();
    });

    it('blocks a required PR author and records an optional author without dropping other reviewers', async () => {
      execGhMock.mockImplementation((args) => Promise.resolve(args.includes('repos/test/repo/pulls/61') ? 'Author\n' : '{}'));
      const blocked = await run({ usernames: ['author'] });
      expect(addTask).not.toHaveBeenCalled();
      expect(blocked.join(' ')).toMatch(/Required reviewer configuration fault.*author/i);

      await run({ usernames: ['AUTHOR', 'other'], optionalReviewers: ['@author'] });
      const [followUp] = addTask.mock.calls[0];
      expect(followUp.metadata.reviewLoopReviewerUsernames).toEqual(['other']);
      expect(followUp.metadata.reviewLoopReviewerIdentityFaults).toEqual([
        expect.objectContaining({ token: 'AUTHOR', reason: expect.stringContaining('PR author') })
      ]);
      const section = buildReviewLoopFollowUpSection(followUp.metadata);
      expect(section).toContain('read back pending requested reviewers and completed reviews');
      expect(section).toContain('treat the request as failed');
    });
  });

  it('spawns a username-only follow-up on a non-GitHub forge (copilot stripped, username drives the loop)', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://gitlab.com/group/proj/-/merge_requests/13' });
    git.requestCopilotReview.mockResolvedValue({ success: true, skipped: true });
    addTask.mockResolvedValue({ id: 'sys-rl-uonly' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always', requestCopilotReview: true, reviewers: ['copilot'],
      usernames: ['CodeReviewbot'], description: 'Build',
      originalTask: { id: 'task-orig', metadata: {}, description: 'Build' }
    });

    // Copilot is GitHub-only and stripped on GitLab, but the username reviewer is
    // forge-agnostic and keeps the follow-up alive with an empty keyed list.
    expect(addTask).toHaveBeenCalledTimes(1);
    const [followUp] = addTask.mock.calls[0];
    expect(followUp.metadata.reviewLoopReviewers).toEqual([]);
    expect(followUp.metadata.reviewLoopReviewerUsernames).toEqual(['CodeReviewbot']);
  });

  // --- skipMerge tests for review-loop follow-up cleanup ---

  it.each(['OPEN', 'MERGED'])('cleans a fork local branch only after its exact PR is %s', async state => {
    getAgent.mockResolvedValue(mockWorktreeAgent({ worktreeBranch: 'fork/contributor/main' }));
    getPullRequestStateMock.mockResolvedValueOnce({ status: 'known', state });
    const originalTask = { metadata: { reviewLoopFollowUp: true, reviewLoopPRNumber: 42, reviewLoopPRBranch: 'main',
      forkHead: { remoteUrl: 'https://github.com/contributor/example.git', ownerLogin: 'contributor' } } };
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'never', skipMerge: true, originalTask });
    expect(getPullRequestStateMock).toHaveBeenCalledWith('42', expect.objectContaining({ cwd: '/mock/workspace' }));
    expect(findPullRequestForBranchMock).not.toHaveBeenCalled();
    if (state === 'MERGED') {
      expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'fork/contributor/main', { merge: false });
    } else expect(removeWorktree).not.toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });

  it('should pass merge: false in the auto-merge fallback when skipMerge is true (review-loop follow-up cleanup)', async () => {
    // The follow-up agent already merged via `gh pr merge`; re-merging the worktree
    // branch into source workspace would duplicate the squashed commits.
    findPullRequestForBranchMock.mockResolvedValueOnce({ status: 'found', detail: 'MERGED' });
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'never', skipMerge: true });

    expect(removeWorktree).toHaveBeenCalledWith(
      'agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false }
    );
  });

  it('should still pass merge: true in the auto-merge fallback when skipMerge is false on success', async () => {
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'never', skipMerge: false });

    expect(removeWorktree).toHaveBeenCalledWith(
      'agent-1', '/mock/workspace', 'cos/task-abc123', { merge: true }
    );
  });


});

const DEAD_BRANCH = 'cos/task-1/agent-x';
const DEAD_TREE = join(PATHS.worktrees, 'agent-x');

describe('resolveResumePointer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    git.getDefaultBranch.mockResolvedValue('main');
    git.getWorktreeBranches.mockResolvedValue(new Set());
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    existsSyncMock.mockReturnValue(false);
  });

  // The incident shape: PortOS merges with `--rebase` by default, so a landed
  // branch has NEW SHAs and still reads as "ahead" of the default branch. Pointing
  // a retry at it would have it build on already-merged work.
  it('returns null for a rebase/squash-merged branch even though it reads as ahead', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    git.getBranchComparison.mockResolvedValue({ ahead: 6, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toBeNull();
  });

  it('fails OPEN (no resume) when the merged check errors', async () => {
    git.hasBranchMergeEvidence.mockRejectedValue(new Error('git exploded'));

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toBeNull();
  });

  it('returns null when the branch is still checked out in a worktree that is not the dead agent’s', async () => {
    // A dirty tree makes removeWorktree preserve the WORKTREE too, so the branch
    // stays claimed. `git worktree add` would fail "already checked out", which is
    // worse for the retry than starting clean.
    git.getWorktreeBranches.mockResolvedValue(new Set([DEAD_BRANCH]));
    git.getBranchComparison.mockResolvedValue({ ahead: 5, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toBeNull();
  });

  it('still resumes when a DIFFERENT branch is checked out elsewhere', async () => {
    git.getWorktreeBranches.mockResolvedValue(new Set(['main', 'cos/task-9/agent-z']));
    git.getBranchComparison.mockResolvedValue({ ahead: 2, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toEqual({
      branchName: DEAD_BRANCH, worktreePath: null
    });
  });

  it('returns the branch when it holds commits the default branch does not', async () => {
    git.getBranchComparison.mockResolvedValue({ ahead: 3, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toEqual({
      branchName: DEAD_BRANCH, worktreePath: null
    });
    expect(git.getBranchComparison).toHaveBeenCalledWith('/repo', 'main', DEAD_BRANCH);
  });

  it('returns null when the branch holds nothing to resume', async () => {
    git.getBranchComparison.mockResolvedValue({ ahead: 0, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toBeNull();
  });

  it('returns null for an absent branch (empty comparison), not a phantom resume', async () => {
    // An absent branch makes the rev-range invalid, so getBranchComparison comes
    // back with ahead: 0 rather than throwing.
    git.getBranchComparison.mockResolvedValue({ ahead: 0, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', 'cos/gone')).resolves.toBeNull();
  });

  it('returns null when git errors — never claims a resume it cannot substantiate', async () => {
    git.getBranchComparison.mockRejectedValue(new Error('not a git repository'));

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toBeNull();
  });

  it('returns null without touching git when the workspace or branch is missing', async () => {
    await expect(resolveResumePointer(null, DEAD_BRANCH)).resolves.toBeNull();
    await expect(resolveResumePointer('/repo', null)).resolves.toBeNull();
    expect(git.getBranchComparison).not.toHaveBeenCalled();
  });

  it('falls back to main when the default branch cannot be detected', async () => {
    git.getDefaultBranch.mockRejectedValue(new Error('no remote'));
    git.getBranchComparison.mockResolvedValue({ ahead: 1, commits: [], stats: {} });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH)).resolves.toEqual({
      branchName: DEAD_BRANCH, worktreePath: null
    });
    expect(git.getBranchComparison).toHaveBeenCalledWith('/repo', 'main', DEAD_BRANCH);
  });

  // --- Worktree adoption (the server-restart shape) ---

  // Each adoption case varies exactly one of these; the rest is the shape of "a
  // worktree survived on this branch".
  function scriptSurvivingTree({ merged = false, ahead = 0, branch = DEAD_BRANCH, porcelain = ' M a.js\n' } = {}) {
    existsSyncMock.mockReturnValue(true);
    git.hasBranchMergeEvidence.mockResolvedValue(merged);
    git.getBranchComparison.mockResolvedValue({ ahead, commits: [], stats: {} });
    git.getBranch.mockResolvedValue(branch);
    git.getStatusPorcelain.mockResolvedValue(porcelain);
  }

  // The restart case: the run is killed mid-edit, so it has ZERO commits (the
  // branch reads as merged) and everything it did is uncommitted. Discarding that
  // tree is exactly the "redo the work" bug — adopt it instead.
  it('adopts the dead agent’s surviving worktree when it holds uncommitted work, even with no commits', async () => {
    scriptSurvivingTree({ merged: true, ahead: 0 });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toEqual({
      branchName: DEAD_BRANCH, worktreePath: DEAD_TREE
    });
  });

  it('adopts a surviving worktree whose branch holds unmerged commits even when the tree is clean', async () => {
    scriptSurvivingTree({ merged: false, ahead: 2, porcelain: '' });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toEqual({
      branchName: DEAD_BRANCH, worktreePath: DEAD_TREE
    });
  });

  // The landed-work guard has to survive the adopt path too, or a run reaped just
  // after its PR merged would hand its replacement the merged tree to build on.
  it('does NOT adopt when the branch’s commits already landed', async () => {
    scriptSurvivingTree({ merged: true, ahead: 4 });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toBeNull();
  });

  it('does NOT adopt a directory that has been repurposed onto another branch', async () => {
    scriptSurvivingTree({ ahead: 3, branch: 'some/other-branch' });
    git.getWorktreeBranches.mockResolvedValue(new Set());

    // Falls through to the branch-attach shape rather than handing over the tree.
    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toEqual({
      branchName: DEAD_BRANCH, worktreePath: null
    });
  });

  it('returns null for a clean surviving worktree with nothing to contribute', async () => {
    scriptSurvivingTree({ merged: true, ahead: 0, porcelain: '' });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toBeNull();
  });

  // Same classifier removeWorktree uses to decide a tree is safe to delete — the
  // two must agree, or a tree it would have discarded reads as resumable work.
  it('treats lockfile-only churn as nothing to resume', async () => {
    scriptSurvivingTree({ merged: true, ahead: 0, porcelain: ' M package-lock.json\n' });

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toBeNull();
  });

  // The ordinary shape — run finished, branch landed, tree already reaped — must
  // not pay for the branch comparison (two git subprocesses, one a whole-branch diff).
  it('bails before the branch comparison when nothing survived and the branch is merged', async () => {
    git.hasBranchMergeEvidence.mockResolvedValue(true);

    await expect(resolveResumePointer('/repo', DEAD_BRANCH, DEAD_TREE)).resolves.toBeNull();
    expect(git.getBranchComparison).not.toHaveBeenCalled();
  });
});

describe('resolveTaskResumePatch / recordTaskResumePointer', () => {
  const agentMetadata = {
    isWorktree: true, sourceWorkspace: '/repo',
    worktreeBranch: DEAD_BRANCH, workspacePath: DEAD_TREE
  };

  beforeEach(() => {
    vi.clearAllMocks();
    git.getDefaultBranch.mockResolvedValue('main');
    git.getWorktreeBranches.mockResolvedValue(new Set());
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    git.getBranchComparison.mockResolvedValue({ ahead: 2, commits: [], stats: {} });
    existsSyncMock.mockReturnValue(false);
  });

  it('stamps the branch, the prior agent, and a null worktree path for a branch-only resume', async () => {
    const task = { id: 'task-1', taskType: 'user', metadata: {} };

    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata });

    expect(updateTask).toHaveBeenCalledWith('task-1', {
      metadata: {
        existingBranch: DEAD_BRANCH,
        resumedFromAgentId: 'agent-x',
        resumeWorktreePath: null
      }
    }, 'user');
  });

  it('stamps the worktree path when the dead agent’s tree survived', async () => {
    existsSyncMock.mockReturnValue(true);
    git.getBranch.mockResolvedValue(DEAD_BRANCH);
    git.getStatusPorcelain.mockResolvedValue(' M a.js\n');
    const task = { id: 'task-1', taskType: 'user', metadata: {} };

    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata });

    expect(updateTask).toHaveBeenCalledWith('task-1', {
      metadata: expect.objectContaining({ resumeWorktreePath: DEAD_TREE })
    }, 'user');
  });

  // The agent's own recorded path wins over the <worktrees>/<agentId> convention,
  // so an app-repo agent whose tree lives elsewhere is still found.
  it('looks for the tree at the path the agent recorded', async () => {
    existsSyncMock.mockReturnValue(true);
    git.getBranch.mockResolvedValue(DEAD_BRANCH);
    git.getStatusPorcelain.mockResolvedValue(' M a.js\n');

    await recordTaskResumePointer({
      task: { id: 'task-1', metadata: {} }, agentId: 'agent-x',
      agentMetadata: { ...agentMetadata, workspacePath: '/elsewhere/tree' }
    });

    expect(git.getBranch).toHaveBeenCalledWith('/elsewhere/tree');
  });

  it('records nothing when there is no leftover work', async () => {
    git.getBranchComparison.mockResolvedValue({ ahead: 0, commits: [], stats: {} });

    await recordTaskResumePointer({ task: { id: 'task-1', metadata: {} }, agentId: 'agent-x', agentMetadata });

    expect(updateTask).not.toHaveBeenCalled();
  });

  // Attempt 1 left a resumable branch; attempt 2 landed it and then died. Leaving
  // the spent pointer would attach attempt 3 to the merged branch.
  it('CLEARS a spent pointer when a resuming task has nothing left to resume', async () => {
    git.getBranchComparison.mockResolvedValue({ ahead: 0, commits: [], stats: {} });
    const task = { id: 'task-1', taskType: 'user', metadata: { resumedFromAgentId: 'agent-w', existingBranch: 'cos/old' } };

    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata });

    expect(updateTask).toHaveBeenCalledWith('task-1', {
      metadata: { existingBranch: undefined, resumedFromAgentId: undefined, resumeWorktreePath: undefined, claimResumeInPlace: undefined }
    }, 'user');
  });

  // ...but a run that was never EVALUATED must not clear it. A resuming task whose
  // retry couldn't get a worktree (agentWorkspacePrep's degrade path) still has its
  // predecessor's tree sitting on disk for the attempt after this one.
  it('leaves the pointer alone when the run had no worktree to evaluate', async () => {
    const task = { id: 'task-1', taskType: 'user', metadata: { resumedFromAgentId: 'agent-w', existingBranch: 'cos/old' } };

    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata: { isWorktree: false } });

    expect(updateTask).not.toHaveBeenCalled();
  });

  it('skips agents that never had a worktree, and persistent feature-agent worktrees', async () => {
    const task = { id: 'task-1', metadata: {} };

    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata: { isWorktree: false } });
    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata: { ...agentMetadata, isPersistentWorktree: true } });

    expect(updateTask).not.toHaveBeenCalled();
  });

  // Reasoning agents run in a worktree whose edits are deliberately thrown away —
  // resuming one would resurrect code the discard guarantee exists to drop.
  it('points a relaunched claim at the claim worktree the previous run already cut', async () => {
    const claimPath = '/mock/root/data/cos/worktrees/claim-portos-issue-42';
    listWorktrees.mockResolvedValue([
      { path: claimPath, branch: 'refs/heads/claim/issue-42' },
    ]);
    getAgents.mockResolvedValue([{ id: 'agent-old', status: 'paused', metadata: { workspacePath: '/repo' } }]);
    const task = {
      id: 'task-1', taskType: 'user',
      metadata: { claimFlow: true, claimTarget: '42' },
    };

    await recordTaskResumePointer({
      task, agentId: 'agent-old',
      agentMetadata: { isWorktree: false, workspacePath: '/repo' },
    });

    expect(updateTask).toHaveBeenCalledWith('task-1', {
      metadata: {
        existingBranch: 'claim/issue-42',
        resumedFromAgentId: 'agent-old',
        resumeWorktreePath: claimPath,
        claimResumeInPlace: true,
      },
    }, 'user');
  });

  it('leaves a claim relaunch clean when another paused agent is already in that worktree', async () => {
    const claimPath = '/mock/root/data/cos/worktrees/claim-portos-issue-42';
    listWorktrees.mockResolvedValue([{ path: claimPath, branch: 'refs/heads/claim/issue-42' }]);
    getAgents.mockResolvedValue([{ id: 'agent-other', status: 'paused', metadata: { workspacePath: claimPath } }]);

    await recordTaskResumePointer({
      task: { id: 'task-1', metadata: { claimFlow: true, claimTarget: '42' } },
      agentId: 'agent-old',
      agentMetadata: { isWorktree: false, workspacePath: '/repo' },
    });

    expect(updateTask).not.toHaveBeenCalled();
  });

  it('skips throwaway (discardWorktree) tasks', async () => {
    const task = { id: 'task-1', metadata: { discardWorktree: true } };

    await recordTaskResumePointer({ task, agentId: 'agent-x', agentMetadata });

    expect(updateTask).not.toHaveBeenCalled();
  });
});

// The shared post-cleanup gate every spawn mode calls (#3368, #3373). Direct-CLI
// and TUI runs used to skip this entirely, so a failed run's preserved branch was
// never pointed at and its retry redid the work from scratch. It now also RELEASES
// the retry hold the failure verdict armed, so the task becomes spawnable and
// pointed in one write.
describe('releaseRetryHold', () => {
  const agentMetadata = {
    isWorktree: true, sourceWorkspace: '/repo',
    worktreeBranch: DEAD_BRANCH, workspacePath: DEAD_TREE
  };
  const task = () => ({ id: 'task-1', taskType: 'user', metadata: {} });

  beforeEach(() => {
    vi.clearAllMocks();
    git.getDefaultBranch.mockResolvedValue('main');
    git.getWorktreeBranches.mockResolvedValue(new Set());
    git.getBranch.mockResolvedValue(DEAD_BRANCH);
    git.hasBranchMergeEvidence.mockResolvedValue(false);
    git.getBranchComparison.mockResolvedValue({ ahead: 2, commits: [], stats: {} });
    existsSyncMock.mockReturnValue(false);
    getTaskById.mockResolvedValue({ id: 'task-1', status: 'pending' });
    getAgentRecord.mockResolvedValue({ metadata: agentMetadata });
  });

  it.each([true, false])('retains a Deep checkpoint pointer after cleanup even when success=%s, without auto-resuming', async success => {
    const selected = { ...task(), metadata: { auditDepth: 'deep' } };
    getTaskById.mockResolvedValue({ id: selected.id, status: 'in_progress', metadata: {
      auditDepth: 'deep', retryPendingCleanup: 'agent-x',
    } });
    await releaseRetryHold({ agentId: 'agent-x', task: selected, success, agentMetadata });
    expect(updateTask).toHaveBeenCalledWith('task-1', {
      status: 'blocked', metadata: expect.objectContaining({ existingBranch: DEAD_BRANCH, resumedFromAgentId: 'agent-x', resumeWorktreePath: null, retryPendingCleanup: undefined, blockedCategory: 'deep-audit-partial' }),
    }, 'user', { expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-x' } });
    updateTask.mockClear();
    getTaskById.mockResolvedValue({ id: selected.id, status: 'in_progress', metadata: {
      retryPendingCleanup: 'agent-new',
    } });
    await releaseRetryHold({ agentId: 'agent-x', task: selected, success, agentMetadata });
    expect(updateTask).not.toHaveBeenCalled();
  });

  // The direct-CLI / TUI shape: neither spawn path holds the agent record, so the
  // helper has to read it for the worktree fields — via the transcript-free
  // `getAgentRecord`, since a long TUI run's output.txt is megabytes.
  it('never lets an older completion replace the current decision owner resume pointer', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', status: 'blocked', metadata: {
      blockedCategory: 'task-approval', blockedAt: 'now', deliveryDecisionAgentId: 'agent-new',
    } });
    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('fences runtime pointer preparation to the caller’s observed task and inactive owner', async () => {
    const observed = { ...task(), description: 'Original', priority: 'HIGH', status: 'blocked', metadata: {
      blockedCategory: 'runtime-verification', blockedAt: 'now', deliveryDecisionAgentId: 'agent-x', totalSpawnCount: '1',
    } };
    getTaskById.mockResolvedValue({ ...observed, description: 'Concurrent edit' });
    const recoveryOwner = { id: 'agent-x', startedAt: 'start', requireInactive: true };
    await releaseRetryHold({ agentId: 'agent-x', task: observed, success: false, agentMetadata: {}, recoveryOwner });
    expect(updateTask).toHaveBeenCalledWith('task-1', expect.anything(), 'user', expect.objectContaining({
      recoveryOwner, expectedTask: { description: observed.description, priority: observed.priority, metadata: observed.metadata },
    }));
  });

  it.each(['task-approval', 'task-recovery-exhausted', 'task-blocked-wait'])('records a first attempt resume pointer for %s without dispatching it', async blockedCategory => {
    getTaskById.mockResolvedValue({ id: 'task-1', status: 'blocked', metadata: { blockedCategory, blockedAt: 'now', deliveryDecisionAgentId: 'agent-x' } });
    git.getWorktreeBranches.mockResolvedValue(new Set([DEAD_BRANCH]));
    existsSyncMock.mockReturnValue(true);
    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });
    expect(updateTask).toHaveBeenCalledWith('task-1', { metadata: expect.objectContaining({
      existingBranch: DEAD_BRANCH, resumedFromAgentId: 'agent-x', resumeWorktreePath: DEAD_TREE,
    }) }, 'user', { expectedStatus: 'blocked', expectedMetadata: { blockedCategory, blockedAt: 'now', deliveryDecisionAgentId: 'agent-x' } });
  });

  it.each(['internal-dependency', 'internal-dependency-unverified'])('records a resume pointer for %s when deliveryDecisionAgentId matches', async blockedCategory => {
    getTaskById.mockResolvedValue({ id: 'task-1', status: 'blocked', metadata: { blockedCategory, blockedAt: 'now', deliveryDecisionAgentId: 'agent-x' } });
    git.getWorktreeBranches.mockResolvedValue(new Set([DEAD_BRANCH]));
    existsSyncMock.mockReturnValue(true);
    const patch = await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });
    expect(patch).toEqual({
      existingBranch: DEAD_BRANCH, resumedFromAgentId: 'agent-x', resumeWorktreePath: DEAD_TREE,
    });
    expect(updateTask).toHaveBeenCalledWith('task-1', { metadata: patch }, 'user', {
      expectedStatus: 'blocked', expectedMetadata: { blockedCategory, blockedAt: 'now', deliveryDecisionAgentId: 'agent-x' },
    });
  });

  it('retains an already-merged checkout for runtime verification and never makes it pending', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', status: 'blocked', metadata: {
      blockedCategory: 'runtime-verification', blockedAt: 'now', deliveryDecisionAgentId: 'agent-x',
    } });
    git.hasBranchMergeEvidence.mockResolvedValue(true);
    git.getBranch.mockResolvedValue(DEAD_BRANCH);
    existsSyncMock.mockReturnValue(true);
    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });
    expect(updateTask).toHaveBeenCalledWith('task-1', { metadata: {
      existingBranch: DEAD_BRANCH, resumedFromAgentId: 'agent-x', resumeWorktreePath: DEAD_TREE,
      runtimeVerificationReadyAgentId: 'agent-x',
    } }, 'user', expect.objectContaining({ expectedStatus: 'blocked' }));
    updateTask.mockClear();
    git.getBranch.mockResolvedValue('another-owner');
    await expect(releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata }))
      .rejects.toThrow('checkout identity');
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('records the pointer for a failed run whose task is still pending', async () => {
    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false });

    expect(getAgentRecord).toHaveBeenCalledWith('agent-x');
    expect(getAgent).not.toHaveBeenCalled();
    expect(updateTask).toHaveBeenCalledWith('task-1', {
      metadata: { existingBranch: DEAD_BRANCH, resumedFromAgentId: 'agent-x', resumeWorktreePath: null }
    }, 'user');
  });

  // A task that exhausted its retry budget is waiting on a human — a pointer there
  // is dead metadata `updateTask` has to strip again on the next terminal write.
  it('records nothing when the task is already blocked', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', status: 'blocked' });

    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false });

    expect(updateTask).not.toHaveBeenCalled();
  });

  it('records nothing on a successful run', async () => {
    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: true });

    expect(getTaskById).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  // "I couldn't read the status" is not "the status is pending" — guessing would
  // stamp a pointer on a blocked task, which a later reviveBlockedTask would then
  // resurrect as a live pointer to a branch nobody vetted.
  it('records nothing when the task status is unreadable', async () => {
    getTaskById.mockRejectedValue(new Error('read failed'));

    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false });

    expect(updateTask).not.toHaveBeenCalled();
  });

  it('records nothing when the task was deleted mid-run', async () => {
    getTaskById.mockResolvedValue(null);

    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false });

    expect(updateTask).not.toHaveBeenCalled();
  });

  // Records written before the status field existed read as pending.
  it('treats a status-less legacy task record as pending', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1' });

    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false });

    expect(updateTask).toHaveBeenCalled();
  });

  // The runner path already holds the agent record; passing it spares a re-read.
  it('uses caller-supplied agent metadata instead of re-reading the record', async () => {
    await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

    expect(getAgentRecord).not.toHaveBeenCalled();
    expect(updateTask).toHaveBeenCalled();
  });

  it('is a no-op without an agent id or a task id', async () => {
    await releaseRetryHold({ agentId: '', task: task(), success: false });
    await releaseRetryHold({ agentId: 'agent-x', task: { metadata: {} }, success: false });

    expect(getTaskById).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  // The #3373 shape. The failure verdict left the task `in_progress` + held; the
  // flip to `pending` and the pointer MUST be the same write, or a dequeue between
  // them claims the retry with no pointer and restarts from scratch.
  describe('a held task (#3373)', () => {
    const heldTask = { id: 'task-1', status: 'in_progress', metadata: { retryPendingCleanup: 'agent-x', retryPendingSince: new Date().toISOString() } };

    it('joins the exact existing merge coordinator instead of starting a competing original-task retry', async () => {
      const original = { ...heldTask, description: 'Deliver the change', priority: 'MEDIUM',
        metadata: { ...heldTask.metadata, app: 'demo', failureCount: 1, totalSpawnCount: 1 } };
      getTaskById.mockResolvedValue(original);
      getAllTasks.mockResolvedValueOnce({ cos: { tasks: [{ id: 'follow-up', status: 'in_progress', metadata: {
        reviewLoopFollowUp: 'true', sourceAgentId: 'agent-x', sourceTaskId: original.id,
        reviewLoopPRBranch: DEAD_BRANCH, reviewLoopPRUrl: 'https://github.com/example/repo/pull/7', app: 'demo', prCompletion: 'merge-on-green',
      } }] } });
      getAgentRecord.mockResolvedValue({ id: 'agent-x', taskId: original.id, status: 'completed',
        result: { success: false, executionSuccess: true }, metadata: agentMetadata });
      await releaseRetryHold({ agentId: 'agent-x', task: original, success: false, agentMetadata });
      expect(updateTask).toHaveBeenCalledOnce();
      expect(updateTask).toHaveBeenCalledWith(original.id, { status: 'in_progress', metadata: expect.objectContaining({
        deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-x', deliveryFollowUpTaskId: 'follow-up',
        retryPendingCleanup: undefined,
      }) }, 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.objectContaining({ metadata: original.metadata }) }));
      expect(updateAgent).toHaveBeenCalledWith('agent-x', { result: { success: false, executionSuccess: true, cleanupPending: true } });
      expect(addTask).not.toHaveBeenCalled();
      expect(forceSpawnTask).not.toHaveBeenCalled();
    });

    it('refuses ambiguous same-deliverable follow-up ownership without releasing another retry', async () => {
      getTaskById.mockResolvedValue({ ...heldTask, metadata: { ...heldTask.metadata, app: 'demo' } });
      const metadata = { reviewLoopFollowUp: true, sourceAgentId: 'agent-x', sourceTaskId: heldTask.id,
        reviewLoopPRBranch: DEAD_BRANCH, reviewLoopPRUrl: 'https://github.com/example/repo/pull/7', app: 'demo' };
      getAllTasks.mockResolvedValueOnce({ cos: { tasks: [
        { id: 'one', status: 'pending', metadata }, { id: 'two', status: 'in_progress', metadata },
      ] } });
      await expect(releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata }))
        .rejects.toThrow('Multiple delivery follow-up owners');
      expect(updateTask).not.toHaveBeenCalled();
      expect(updateAgent).not.toHaveBeenCalled();
    });

    it('does not join a different source generation or app merely because the branch matches', async () => {
      getTaskById.mockResolvedValue({ ...heldTask, metadata: { ...heldTask.metadata, app: 'demo' } });
      getAllTasks.mockResolvedValueOnce({ cos: { tasks: [{ id: 'other', status: 'in_progress', metadata: {
        reviewLoopFollowUp: true, sourceAgentId: 'other-agent', sourceTaskId: heldTask.id,
        reviewLoopPRBranch: DEAD_BRANCH, reviewLoopPRUrl: 'https://github.com/example/repo/pull/7', app: 'other-app',
      } }] } });
      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });
      expect(updateTask).toHaveBeenCalledWith(heldTask.id, expect.objectContaining({ status: 'pending' }), 'user', expect.any(Object));
      expect(updateAgent).not.toHaveBeenCalled();
    });

    it('flips to pending WITH the pointer and the cleared marker in one updateTask', async () => {
      getTaskById.mockResolvedValue(heldTask);

      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      expect(updateTask).toHaveBeenCalledTimes(1);
      expect(updateTask).toHaveBeenCalledWith('task-1', {
        status: 'pending',
        metadata: {
          existingBranch: DEAD_BRANCH,
          resumedFromAgentId: 'agent-x',
          resumeWorktreePath: null,
          retryPendingCleanup: undefined,
          retryPendingSince: undefined,
        }
      }, 'user', { expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-x' } });
    });

    // Nothing survived cleanup — the task still has to become spawnable, it just
    // starts clean. Releasing the hold is NOT conditional on having a pointer.
    it('still releases the hold when there is nothing left to resume', async () => {
      getTaskById.mockResolvedValue(heldTask);
      git.getBranchComparison.mockResolvedValue({ ahead: 0, commits: [], stats: {} });

      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      expect(updateTask).toHaveBeenCalledWith('task-1', {
        status: 'pending',
        metadata: { retryPendingCleanup: undefined, retryPendingSince: undefined }
      }, 'user', { expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-x' } });
    });

    // A hold armed before the marker carried an id (legacy shape) is releasable by
    // whoever finds it, and the markdown round-trip stores booleans as strings.
    it('recognizes an unattributed hold after a markdown round-trip', async () => {
      getTaskById.mockResolvedValue({ ...heldTask, metadata: { retryPendingCleanup: 'true' } });

      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'pending' }), 'user', { expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'true' } });
    });

    // The whole point of stamping the owner: attempt A's slow cleanup lands after
    // attempt B failed and armed ITS hold. Releasing here would make the task
    // spawnable while B's cleanup is still resolving B's pointer.
    it('does not release a hold armed by a later attempt', async () => {
      getTaskById.mockResolvedValue({ ...heldTask, metadata: { retryPendingCleanup: 'agent-later' } });

      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      expect(updateTask).not.toHaveBeenCalled();
    });

    // The orphan sweep got there first and already requeued + cleared the hold, or
    // the retry has since spawned. Either way this run no longer owns the task.
    it('writes nothing when the hold is gone and the task is in_progress again', async () => {
      getTaskById.mockResolvedValue({ id: 'task-1', status: 'in_progress', metadata: {} });

      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      expect(updateTask).not.toHaveBeenCalled();
    });

    // A late release must never REOPEN a task that has since gone terminal —
    // user-terminated, budget-exhausted, or completed by a recovery path.
    it('never flips a blocked or completed task, even one carrying a stale marker', async () => {
      getTaskById.mockResolvedValue({ id: 'task-1', status: 'blocked', metadata: { retryPendingCleanup: 'agent-x' } });
      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      getTaskById.mockResolvedValue({ id: 'task-1', status: 'completed', metadata: { retryPendingCleanup: 'agent-x' } });
      await releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata });

      expect(updateTask).not.toHaveBeenCalled();
    });

    // The hold stays on disk, so the orphan sweep can finish the transition.
    it('leaves the task held when the release write fails', async () => {
      getTaskById.mockResolvedValue(heldTask);
      updateTask.mockResolvedValueOnce({ error: 'Task file not found' });

      await expect(releaseRetryHold({ agentId: 'agent-x', task: task(), success: false, agentMetadata }))
        .resolves.toEqual({});
    });
  });
});

describe('resumePointerMetadata', () => {
  it('sets the three keys a retry needs to resume', () => {
    expect(resumePointerMetadata({ branchName: 'cos/b', worktreePath: '/t' }, 'agent-x', { metadata: {} })).toEqual({
      existingBranch: 'cos/b', resumedFromAgentId: 'agent-x', resumeWorktreePath: '/t'
    });
  });

  // Attempt 1 left a resumable branch; attempt 2 landed it. Leaving the stale
  // pointer would attach attempt 3 to already-merged work.
  it('clears a pointer this mechanism wrote once there is nothing left to resume', () => {
    expect(resumePointerMetadata(null, 'agent-y', { metadata: { resumedFromAgentId: 'agent-x' } })).toEqual({
      existingBranch: undefined, resumedFromAgentId: undefined, resumeWorktreePath: undefined, claimResumeInPlace: undefined
    });
  });

  // The review-loop follow-up sets existingBranch itself and has no resumedFrom
  // marker — clearing it would strand the follow-up off its own PR branch.
  it('leaves a foreign existingBranch alone', () => {
    expect(resumePointerMetadata(null, 'agent-y', { metadata: { existingBranch: 'cos/pr-branch' } })).toEqual({});
  });
});

describe('spawnReviewLoopFollowUp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    addTask.mockResolvedValue({ id: 'sys-rl-x' });
    forceSpawnTask.mockResolvedValue({ success: true });
    readClaimOwnershipAgents.mockResolvedValue([]);
  });

  it('pins a missing-review followup to its inspected owner and head without resetting the task budget', async () => {
    const originalTask = { id: 'task-owner', metadata: { app: 'example' } };
    const reviewTarget = { ownerId: 'owner', ownerTaskId: originalTask.id, prUrl: 'https://github.com/o/r/pull/7', branch: 'feature', headSha: 'a'.repeat(40), worktreePath: '/worktree' };
    const request = { originalAgentId: 'owner', originalTask, prUrl: reviewTarget.prUrl, prBranch: 'feature', sourceWorkspace: '/repo', reviewTarget, reviewers: ['codex'] };
    const task = await spawnReviewLoopFollowUp(request);
    expect(task.metadata).toMatchObject({ cleanupReviewTarget: reviewTarget, resumeWorktreePath: '/worktree', reviewLoopMergeOnly: false });
    recoveryCheck.mockResolvedValueOnce('review-head-moved');
    expect(await spawnReviewLoopFollowUp(request)).toEqual({ blocked: 'review-head-moved' });
    expect(addTask).toHaveBeenCalledOnce();
  });

  it('resumes a persisted coordinator without resetting its budget or creating a descendant', async () => {
    const task = { id: 'sys-rl-original', taskType: 'internal', status: 'completed', metadata: {
      reviewLoopFollowUp: 'true', reviewLoopPRUrl: 'https://github.com/o/r/pull/7',
      reviewLoopPRBranch: 'feature', totalSpawnCount: '2',
    } };
    getTaskById.mockResolvedValue(task);
    getAgents.mockResolvedValue([]);
    updateTask.mockImplementationOnce(async (_id, patch) => Object.assign(task, { status: patch.status }));
    // Old persisted receipts omitted the marker; the live task is authoritative.
    const request = { originalTask: { id: task.id }, prUrl: task.metadata.reviewLoopPRUrl, prBranch: 'feature' };
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ id: task.id, resumed: true });
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ id: task.id, duplicate: true });
    expect(task.metadata.totalSpawnCount).toBe('2');
    expect(updateTask).toHaveBeenCalledTimes(1);
    expect(updateTask.mock.calls[0][3]).toMatchObject({ expectedStatus: 'completed', expectedMetadata: { totalSpawnCount: '2', reviewLoopPRBranch: 'feature' } });
    expect(addTask).not.toHaveBeenCalled();
  });

  it('waits for the live owner and refuses exhausted, mismatched or manually blocked coordinators', async () => {
    const task = { id: 'sys-rl-original', taskType: 'internal', status: 'completed', metadata: {
      reviewLoopFollowUp: true, reviewLoopPRUrl: 'https://github.com/o/r/pull/7',
      reviewLoopPRBranch: 'feature', totalSpawnCount: '1',
    } };
    getTaskById.mockResolvedValue(task);
    const request = { originalTask: { id: task.id }, prUrl: task.metadata.reviewLoopPRUrl, prBranch: 'feature' };
    readClaimOwnershipAgents.mockResolvedValue([{ taskId: task.id, status: 'running' }]);
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ deferred: true });
    readClaimOwnershipAgents.mockResolvedValue(null);
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ deferred: true });
    readClaimOwnershipAgents.mockResolvedValue([]);
    task.metadata.totalSpawnCount = '5';
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ blocked: expect.stringContaining('budget') });
    task.metadata.totalSpawnCount = '1';
    task.status = 'blocked';
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ blocked: expect.stringContaining('blocked') });
    expect(await spawnReviewLoopFollowUp({ ...request, prBranch: 'other' })).toMatchObject({ blocked: expect.stringContaining('identity') });
    task.status = 'completed';
    task.metadata.prCompletion = 'leave-open';
    expect(await spawnReviewLoopFollowUp(request)).toMatchObject({ blocked: expect.stringContaining('human owner') });
    expect(addTask).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('preserves resolved provider pins and explicit clears in the queued review procedure', async () => {
    const backend = 'provider:example-reviewer';
    const defaults = {
      reviewers: [backend, 'codex'],
      providerModels: { [backend]: 'example-model', 'provider:unused': 'unused-model' },
      providerEfforts: { [backend]: 'high', 'provider:unused': 'low' },
      codexModel: 'gpt-5.6-sol', codexEffort: 'low',
    };
    const spawn = async metadata => spawnReviewLoopFollowUp({
      originalAgentId: 'agent-example', originalTask: { id: 'task-example' },
      prUrl: 'https://github.com/example-owner/example-repo/pull/9',
      prBranch: 'example-branch', sourceWorkspace: '/example-workspace',
      ...resolveReviewerConfig(metadata, defaults, defaults.reviewers),
    });
    const followUp = await spawn({});
    expect(followUp.metadata.reviewLoopReviewerModels).toEqual({ [backend]: 'example-model', codex: 'gpt-5.6-sol' });
    expect(followUp.metadata.reviewLoopReviewerEfforts).toEqual({ [backend]: 'high', codex: 'low' });
    const section = buildReviewLoopFollowUpSection(followUp.metadata);
    expect(section).toContain('"backend":"provider:example-reviewer","inheritDefaults":false,"model":"example-model","effort":"high"');
    const cleared = await spawn({ reviewerModels: {}, reviewerEfforts: {} });
    expect(cleared.metadata.reviewLoopReviewerModels).toBeNull();
    expect(cleared.metadata.reviewLoopReviewerEfforts).toBeNull();
    const clearedSection = buildReviewLoopFollowUpSection(cleared.metadata);
    expect(clearedSection).toContain('"backend":"provider:example-reviewer","inheritDefaults":false,"timeoutMs":');
    expect(clearedSection).not.toContain('"model":"example-model"');
    expect(clearedSection).not.toContain('"effort":"high"');
  });

  it('should not spawn when prUrl is missing', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1' },
      prUrl: null, prBranch: 'cos/x/agent-1', sourceWorkspace: '/ws'
    });
    expect(result).toBeNull();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('should not spawn when prBranch is missing', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1' },
      prUrl: 'https://github.com/o/r/pull/1', prBranch: null, sourceWorkspace: '/ws'
    });
    expect(result).toBeNull();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('falls back to a merge-only follow-up for GitLab MRs when copilot was the only reviewer', async () => {
    // Copilot is GitHub-only, so nothing survives reviewer resolution here. Spawning
    // nothing used to leave the MR open forever — the follow-up now just lands it.
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1' },
      prUrl: 'https://gitlab.com/group/proj/-/merge_requests/5', prBranch: 'feat/x', sourceWorkspace: '/ws'
    });
    expect(result.metadata.reviewLoopMergeOnly).toBe(true);
    expect(result.metadata.reviewLoopReviewers).toEqual([]);
    expect(addTask).toHaveBeenCalledTimes(1);
  });

  // The invariant lives here, not at the callers: "the agent reviews it itself"
  // and "these reviewers review it" are mutually exclusive, and the non-obvious
  // half is the usernames — one inherited `@login` keeps the roster non-empty
  // and quietly puts the run back on the delegated path.
  it('empties the whole roster under self-review and marks the run self-reviewing', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws',
      reviewers: ['codex', 'claude'], usernames: ['octocat'], optionalReviewers: ['claude'],
      selfReview: true,
    });

    expect(result.metadata.reviewLoopReviewers).toEqual([]);
    expect(result.metadata.reviewLoopReviewerUsernames).toEqual([]);
    expect(result.metadata.reviewLoopOptionalReviewers).toEqual([]);
    expect(result.metadata.reviewLoopMergeOnly).toBe(true);
    expect(result.metadata.reviewLoopSelfReview).toBe(true);
  });

  // An empty roster has always meant "nothing reviews this, land it on green
  // CI". Only the flag distinguishes that from "I am the reviewer" — collapsing
  // the two would land a self-review run's change unread.
  it('leaves a plain no-roster follow-up unmarked', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws',
      reviewers: [], usernames: [],
    });

    expect(result.metadata.reviewLoopMergeOnly).toBe(true);
    expect(result.metadata.reviewLoopSelfReview).toBe(false);
  });

  // `merge-on-green` is a request for NO review, not for an undelegated one.
  it('ignores the self-review flag on a merge-on-green run', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws',
      prCompletion: 'merge-on-green', selfReview: true,
    });

    expect(result.metadata.reviewLoopMergeOnly).toBe(true);
    expect(result.metadata.reviewLoopSelfReview).toBe(false);
  });

  // The title prefix is how the queue and recovery tooling tell the three
  // follow-up modes apart (migration 262 matches `[Review Loop]`).
  it.each([
    [{ reviewers: ['codex'], usernames: ['octocat'] }, '[Review Loop] Build widget'],
    [{ reviewers: [], selfReview: true }, '[Self-Review & Merge] Build widget'],
    [{ prCompletion: 'merge-on-green' }, '[Merge] Build widget'],
  ])('titles the follow-up by its mode (%o)', async (options, prefix) => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1', originalTask: { id: 'task-1', description: 'Build widget\nDetails' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws',
      ...options,
    });
    expect(result.description).toBe(`${prefix} (https://github.com/o/r/pull/9)`);
  });

  it('inherits execution options and effort alone without inventing a provider pin', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1',
      originalTask: { id: 'task-1', description: 'X', metadata: { model: 'orphan-model', effort: 'max', executionOptions: { serviceTier: 'fast' } } },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws',
    });
    expect(result.metadata.executionOptions).toEqual({ serviceTier: 'fast' });
    expect(result.metadata.effort).toBe('max');
    expect(result.metadata).not.toHaveProperty('provider');
    expect(result.metadata).not.toHaveProperty('model');
  });

  it('should default priority to MEDIUM when originalTask omits it', async () => {
    await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1',
      originalTask: { id: 'task-1', metadata: {}, description: 'X' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws'
    });
    expect(addTask.mock.calls[0][0].priority).toBe('MEDIUM');
  });

  it('leaves `app` nullish for a PortOS-local source task so it never reaches the task file', async () => {
    // `app: null` used to serialize into the task file as the bare word `null`
    // and re-parse as the app id 'null', which prepareAgentWorkspace blocks with
    // `app-unresolved` — so the PR this follow-up exists to merge sat open
    // forever. Most visible on slashdo-free providers (grok/opencode), where the
    // follow-up IS the entire merge path. generateTasksMarkdown drops nullish
    // metadata, so what matters is that nothing truthy lands here.
    await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1',
      originalTask: { id: 'task-1', metadata: {}, description: 'X' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws'
    });
    expect(addTask.mock.calls[0][0].metadata.app).toBeUndefined();
  });

  it('carries `app` through when the source task is routed to a managed app', async () => {
    await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1',
      originalTask: { id: 'task-1', metadata: { app: 'example-app' }, description: 'X' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws'
    });
    expect(addTask.mock.calls[0][0].metadata.app).toBe('example-app');
  });

  it('stores null fork coordinates for a same-repo PR branch', async () => {
    await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1',
      originalTask: { id: 'task-1', metadata: {}, description: 'X' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws',
    });
    expect(addTask.mock.calls[0][0].metadata.forkHead).toBeNull();
  });

  // Dispatch ownership: an autonomous follow-up belongs to the auto-run-gated
  // dequeue, while an explicitly requested one must not wait for it.
  it('leaves the spawn to the dequeue by default', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: 'agent-1',
      originalTask: { id: 'task-1', metadata: {}, description: 'X' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'cos/task-1/agent-1', sourceWorkspace: '/ws'
    });
    expect(addTask.mock.calls[0][2]).toMatchObject({ raw: true, suppressDequeue: false });
    expect(forceSpawnTask).not.toHaveBeenCalled();
    expect(result.dispatch).toBeUndefined();
  });

  it('force-spawns an immediate dispatch and suppresses the racing dequeue', async () => {
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: null,
      appResolve: true,
      originalTask: { id: 'app-pr-widget-9', metadata: { app: 'widget' }, description: 'Resolve and merge PR #9 for Widget' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'fix/save', sourceWorkspace: '/ws',
      dispatch: 'immediate'
    });
    const [followUp, taskType, opts] = addTask.mock.calls[0];
    expect(taskType).toBe('internal');
    expect(followUp.metadata).toMatchObject({ reviewLoopAppResolve: true, sourceAgentId: null });
    expect(buildReviewLoopFollowUpSection(followUp.metadata)).toContain('The user selected Resolve in App Pull Requests');
    expect(opts).toMatchObject({ raw: true, suppressDequeue: true });
    expect(forceSpawnTask).toHaveBeenCalledWith(followUp.id);
    expect(result.dispatch).toEqual({ started: true, reason: null });
  });

  it('reports why an immediate dispatch did not start, leaving the task queued', async () => {
    forceSpawnTask.mockResolvedValue({ error: 'No available agent slots (3/3)' });
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: null,
      originalTask: { id: 'app-pr-widget-9', metadata: { app: 'widget' }, description: 'Resolve and merge PR #9 for Widget' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'fix/save', sourceWorkspace: '/ws',
      dispatch: 'immediate'
    });
    expect(result.dispatch).toEqual({ started: false, reason: 'No available agent slots (3/3)' });
  });

  // A duplicate rejection persists nothing under the id we just minted, so
  // force-spawning it would answer 'Task not found' for a follow-up that is in
  // fact already queued. Report the record that exists instead.
  it('returns the already-queued task on a duplicate rejection instead of force-spawning a phantom id', async () => {
    addTask.mockResolvedValue({ id: 'sys-rl-existing', status: 'pending', duplicate: true });
    const result = await spawnReviewLoopFollowUp({
      originalAgentId: null,
      originalTask: { id: 'app-pr-widget-9', metadata: { app: 'widget' }, description: 'Resolve and merge PR #9 for Widget' },
      prUrl: 'https://github.com/o/r/pull/9', prBranch: 'fix/save', sourceWorkspace: '/ws',
      dispatch: 'immediate'
    });
    expect(result).toMatchObject({ id: 'sys-rl-existing', duplicate: true });
    expect(forceSpawnTask).not.toHaveBeenCalled();
  });
});

describe('cleanup warning recovery', () => {
  it('leaves failed persistence unresolved instead of claiming recovery was recorded', async () => {
    const { recordRepoStateVerification } = await import('./cos/cosAgentLifecycle.js');
    vi.mocked(recordRepoStateVerification).mockResolvedValueOnce(false);
    await expect(spawnMergeRecoveryTask(['cleanup unavailable'], 'agent-1', { id: 'original' }, 'Example', '/mock/workspace'))
      .rejects.toThrow('cleanup-warning-replay-unavailable');
  });

  it('keeps repeated failures on the original durable receipt without successor tasks', async () => {
    const { recordCleanupOutcome, recordRepoStateVerification } = await import('./cos/cosAgentLifecycle.js');
    vi.clearAllMocks();
    for (let i = 0; i < 3; i++) {
      await spawnMergeRecoveryTask(['PR creation failed for branch claim/example: unavailable forge'], 'agent-1',
        { id: 'original', metadata: { isRecovery: true } }, 'Example', '/mock/workspace');
    }
    expect(addTask).not.toHaveBeenCalled();
    expect(recordCleanupOutcome).toHaveBeenCalledWith('agent-1', expect.objectContaining({
      status: 'pending', reason: 'cleanup-warning-pending', taskId: 'original',
    }));
    expect(recordRepoStateVerification).toHaveBeenCalledWith('agent-1', { status: 'pending', reasons: ['cleanup-warning-pending'] });
  });

  it('passes the registered worktree workspacePath to recordCleanupOutcome', async () => {
    const { recordCleanupOutcome } = await import('./cos/cosAgentLifecycle.js');
    vi.clearAllMocks();
    getAgentRecord.mockResolvedValueOnce({
      metadata: { isWorktree: true, worktreeBranch: 'claim/example', workspacePath: '/mock/worktrees/agent-1' },
    });
    await spawnMergeRecoveryTask(['PR creation failed for branch claim/example: unavailable forge'], 'agent-1',
      { id: 'original' }, 'Example', '/mock/workspace');
    expect(recordCleanupOutcome).toHaveBeenCalledWith('agent-1', expect.objectContaining({
      status: 'pending', reason: 'cleanup-warning-pending', branch: 'claim/example', path: '/mock/worktrees/agent-1', taskId: 'original',
    }));
  });
});

// The throwaway-worktree posture (programmatic-I/O reasoning agents, e.g.
// layered-intelligence) is the "reasoner can't land code" safety guarantee:
// the worktree is discarded with NO merge and NO PR even when openPR is set, so
// a reasoning agent that touched code can never push it. Derived inside the sink
// from originalTask.metadata.discardWorktree. These lock the behavior, not just
// the config default (taskSchedule.test.js pins the default).
describe('cleanupAgentWorktree - discardWorktree (throwaway reasoning worktree)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAgent.mockResolvedValue(mockWorktreeAgent());
    git.getRepoBranches.mockResolvedValue({ baseBranch: 'main', devBranch: null });
  });

  it('removes the worktree with merge:false and never pushes/opens a PR — even with openPR:true', async () => {
    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always',
      originalTask: { metadata: { discardWorktree: true } }
    });

    expect(removeWorktree).toHaveBeenCalledTimes(1);
    // `discardDirt` is part of the posture, not an optimization: the discard
    // prompt invites scratch edits, and removeWorktree otherwise ABORTS on dirt
    // — stranding one full checkout per run.
    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false, discardDirt: true });
    // Discard wins over openPR — no code is ever pushed or PR'd.
    expect(git.push).not.toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
  });

  it('treats the re-parsed string "true" as discard (metadata round-trips through the task store)', async () => {
    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always',
      originalTask: { metadata: { discardWorktree: 'true' } }
    });

    expect(removeWorktree).toHaveBeenCalledWith('agent-1', '/mock/workspace', 'cos/task-abc123', { merge: false, discardDirt: true });
    expect(git.push).not.toHaveBeenCalled();
    expect(git.createPR).not.toHaveBeenCalled();
  });

  it('does NOT discard when the flag is absent — the normal openPR path still runs', async () => {
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/9' });

    await cleanupAgentWorktree('agent-1', true, {
      prCreation: 'always',
      originalTask: { metadata: {} }
    });

    // No discard → the standard openPR flow pushes + creates a PR.
    expect(git.push).toHaveBeenCalled();
    expect(git.createPR).toHaveBeenCalled();
  });
});

// A completing agent reaches cleanup TWICE by design — the runner path
// (`handleAgentCompletion` → `runAgentCompletionCleanup`) and the spawner's
// unconditional `finally` safety net. Driven by independent events, the two
// overlapped: the loser read `git status --porcelain` while the winner was
// mid-`git worktree remove --force`, saw the in-progress deletions as dirt, and
// reported "Worktree preserved — uncommitted changes detected" for a worktree
// that removed cleanly (observed on agent-ce67bb09, whose PR had already merged).
describe('cleanupAgentWorktree — re-entrancy (duplicate completion paths)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queuePendingMergeMock.mockResolvedValue(false);
    getAgent.mockResolvedValue(mockWorktreeAgent());
    git.getRepoBranches.mockResolvedValue({ baseBranch: 'main', devBranch: null });
    git.push.mockResolvedValue(undefined);
    git.createPR.mockResolvedValue({ success: true, url: 'https://github.com/test/repo/pull/1' });
    git.generatePRDescription.mockResolvedValue('body');
    git.suggestPRTitle.mockResolvedValue('title');
  });

  it('coalesces two overlapping cleanups of the SAME agent into one pass', async () => {
    // Park the first pass INSIDE removeWorktree so the second call provably
    // lands mid-flight — the exact interleaving that produced the false warning.
    // `removeCalled` is what makes it provable: releasing on a bare microtask
    // tick would fire before the pass had even reached removeWorktree.
    let releaseRemove;
    const removeCalled = new Promise((signalCalled) => {
      removeWorktree.mockImplementation(() => new Promise((res) => {
        releaseRemove = () => res({ merged: false, removed: true, warnings: [] });
        signalCalled();
      }));
    });

    const first = cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });
    await removeCalled;
    const second = cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    releaseRemove();
    const [firstWarnings, secondWarnings] = await Promise.all([first, second]);

    // ONE removal, ONE push, ONE PR — the duplicate caller joined the pass.
    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(git.push).toHaveBeenCalledTimes(1);
    expect(git.createPR).toHaveBeenCalledTimes(1);
    // ...and both callers observe the same verdict, so neither can report a
    // "preserved" warning the other's run never produced.
    expect(secondWarnings).toEqual(firstWarnings);
  });

  // The guard is keyed per agent — two agents finishing together must NOT be
  // collapsed into one cleanup. `prCreation: 'never'` keeps this on the plain merge
  // path so it asserts the keying and nothing else.
  it('does NOT coalesce across different agents', async () => {
    // Park each pass inside removeWorktree so both are in flight at once, and
    // parking keeps the post-removal follow-up machinery out of the test.
    const reached = [];
    const arrivals = [];
    removeWorktree.mockImplementation((agentId) => new Promise(() => {
      reached.push(agentId);
      arrivals.shift()?.();
    }));
    const nextArrival = () => new Promise((res) => { arrivals.push(res); });

    // B starts only once A is parked. A is still in flight, so this is the
    // overlap the guard has to distinguish — started sequentially so the two
    // passes don't race the lazy module graph and make the test flaky.
    const aParked = nextArrival();
    cleanupAgentWorktree('agent-A', true, { prCreation: 'never' });
    await aParked;
    const bParked = nextArrival();
    cleanupAgentWorktree('agent-B', true, { prCreation: 'never' });
    await bParked;

    expect(reached).toEqual(['agent-A', 'agent-B']);
  });

  it('releases the guard so a LATER cleanup of the same agent still runs', async () => {
    removeWorktree.mockResolvedValue({ merged: false, removed: true, warnings: [] });

    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'always' });

    expect(removeWorktree).toHaveBeenCalledTimes(2);
  });

  // A failing removal is reported as a warning, not a throw — so the joiner must
  // receive that SAME warning rather than re-deriving its own verdict from a
  // worktree the failed pass may have left half-removed.
  it('gives the joiner the same warnings when the pass FAILS, and still releases the guard', async () => {
    let releaseRemove;
    const removeCalled = new Promise((signalCalled) => {
      removeWorktree.mockImplementation(() => new Promise((_res, rej) => {
        releaseRemove = () => rej(new Error('git exploded'));
        signalCalled();
      }));
    });

    const first = cleanupAgentWorktree('agent-1', true, { prCreation: 'never' });
    await removeCalled;
    const second = cleanupAgentWorktree('agent-1', true, { prCreation: 'never' });
    releaseRemove();

    const [firstWarnings, secondWarnings] = await Promise.all([first, second]);
    expect(firstWarnings.join(' ')).toContain('git exploded');
    expect(secondWarnings).toEqual(firstWarnings);
    expect(removeWorktree).toHaveBeenCalledTimes(1);

    // Guard cleared → a later cleanup is not wedged on the failed pass.
    removeWorktree.mockResolvedValue({ merged: false, removed: true, warnings: [] });
    await cleanupAgentWorktree('agent-1', true, { prCreation: 'never' });
    expect(removeWorktree).toHaveBeenCalledTimes(2);
  });
});

describe('cleanupAgentWorktree - remote copy of a locally merged branch', () => {
  // The auto-merge posture (worktree, no PR) lands the branch by local merge and
  // deletes it. An agent that pushed the branch anyway leaves origin a copy
  // nothing reads, which the repo-state audit then reports and files a recovery
  // agent for. Cleanup deletes that copy itself — off the shared clone's
  // remote-tracking ref (a worktree push updates it, so the common no-push case
  // never touches the network), only when the pushed tip is already merged, and
  // lease-protected so a copy origin moved past is refused rather than deleted.
  const BRANCH = 'cos/task-abc123';
  const SHA = 'a'.repeat(40);
  const mergedLocally = () => removeWorktree.mockResolvedValue({ merged: true, removed: true, uncommittedSaved: false, warnings: [] });
  const tracking = (sha) => ({ exitCode: sha ? 0 : 1, stdout: sha ? `${sha}\n` : '', stderr: '' });

  beforeEach(() => {
    vi.clearAllMocks();
    // `clearAllMocks` drains calls, not once-queues — reset both mocks so a test
    // that stops early can never hand its leftover answers to the next one.
    execGitMock.mockReset().mockResolvedValue({ exitCode: 128, stdout: '', stderr: '' });
    deleteRemoteBranchAtHeadMock.mockReset().mockResolvedValue(null);
    git.hasBranchMergeEvidence.mockReset().mockResolvedValue(false);
    getAgent.mockResolvedValue(mockWorktreeAgent());
  });
  afterEach(() => removeWorktree.mockResolvedValue(undefined));

  it('deletes origin\'s copy, lease-protected, when the pushed tip is already merged', async () => {
    mergedLocally();
    execGitMock.mockResolvedValueOnce(tracking(SHA));
    git.hasBranchMergeEvidence.mockResolvedValueOnce(true);
    const warnings = await cleanupAgentWorktree('agent-1', true, {});
    expect(execGitMock).toHaveBeenNthCalledWith(1, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${BRANCH}`], '/mock/workspace', { ignoreExitCode: true });
    expect(git.hasBranchMergeEvidence).toHaveBeenCalledWith('/mock/workspace', SHA, 'HEAD');
    // The tracking-ref SHA is the lease: a stale ref is refused as a moved head.
    expect(deleteRemoteBranchAtHeadMock).toHaveBeenCalledTimes(1);
    expect(deleteRemoteBranchAtHeadMock).toHaveBeenCalledWith('/mock/workspace', BRANCH, SHA);
    // A clean finish, not a cleanup issue — no warning, so no recovery task.
    expect(warnings).toEqual([]);
  });

  it('never touches the network when this clone never pushed the branch', async () => {
    mergedLocally();
    execGitMock.mockResolvedValueOnce(tracking(null));
    await cleanupAgentWorktree('agent-1', true, {});
    expect(execGitMock).toHaveBeenCalledTimes(1);
    expect(git.hasBranchMergeEvidence).not.toHaveBeenCalled();
    expect(deleteRemoteBranchAtHeadMock).not.toHaveBeenCalled();
  });

  it('leaves the copy alone when the pushed tip is not merged into the checkout', async () => {
    mergedLocally();
    execGitMock.mockResolvedValueOnce(tracking(SHA));
    git.hasBranchMergeEvidence.mockResolvedValueOnce(false);
    const warnings = await cleanupAgentWorktree('agent-1', true, {});
    expect(execGitMock).toHaveBeenCalledTimes(1);
    expect(deleteRemoteBranchAtHeadMock).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it('never asks about the remote unless cleanup actually merged the branch', async () => {
    removeWorktree.mockResolvedValue({ merged: false, removed: true, uncommittedSaved: false, warnings: [] });
    await cleanupAgentWorktree('agent-1', true, { skipMerge: true });
    expect(execGitMock).not.toHaveBeenCalled();
    expect(deleteRemoteBranchAtHeadMock).not.toHaveBeenCalled();
  });

  it('a refused delete is not a cleanup warning — the repo-state audit reports what is left', async () => {
    mergedLocally();
    execGitMock.mockResolvedValueOnce(tracking(SHA));
    deleteRemoteBranchAtHeadMock.mockResolvedValueOnce('remote branch head changed');
    git.hasBranchMergeEvidence.mockResolvedValueOnce(true);
    const warnings = await cleanupAgentWorktree('agent-1', true, {});
    // The delete was attempted and refused — the silence is deliberate, not a skip.
    expect(deleteRemoteBranchAtHeadMock).toHaveBeenCalledTimes(1);
    expect(warnings).toEqual([]);
  });

  it('a git call that throws is swallowed — cleanup still returns its warnings and finishes', async () => {
    // Every await in the helper carries its own catch; drop one and a spawn
    // failure rejects the whole cleanup, losing its warnings and the follow-up.
    mergedLocally();
    execGitMock.mockResolvedValueOnce(tracking(SHA));
    deleteRemoteBranchAtHeadMock.mockRejectedValueOnce(new Error('spawn git ENOENT'));
    git.hasBranchMergeEvidence.mockResolvedValueOnce(true);
    await expect(cleanupAgentWorktree('agent-1', true, {})).resolves.toEqual([]);
  });
});

// The names are the policy contract; lifecycle behavior remains covered above.
// In particular, no branch identity is uncertainty even when ok is true.
describe('resolveWorktreeDisposition', () => {
  it.each([
    [true, 'always', null, {}, 'open-pr', false],
    [false, 'always', null, {}, 'merge-or-preserve', false],
    [true, 'never', null, {}, 'merge-or-preserve', true],
    [false, 'never', null, {}, 'merge-or-preserve', false],
    [true, 'if-missing', { category: 'pr-missing' }, {}, 'open-pr', false],
    [true, 'if-missing', { ok: true, branch: 'example' }, {}, 'stand-down', true],
    [true, 'if-missing', { ok: true, branch: 'example', branchProvenEmpty: true }, {}, 'stand-down', true],
    [true, 'if-missing', { ok: true, branch: null }, {}, 'stand-down-uncertain', true],
    [true, 'if-missing', { category: 'forge-unreachable' }, {}, 'stand-down-uncertain', true],
    [true, 'if-missing', null, {}, 'stand-down-uncertain', true],
    [false, 'if-missing', { status: 'found', url: 'https://github.com/test/repo/pull/1' }, {}, 'stranded-pr-handoff', false],
    [false, 'if-missing', { status: 'found' }, {}, 'merge-or-preserve', false],
    [false, 'if-missing', { status: 'unavailable' }, {}, 'merge-or-preserve', false],
    [false, 'if-missing', { status: 'none' }, {}, 'merge-or-preserve', false],
    [true, 'always', null, { discardWorktree: true }, 'discard', false],
    [false, 'if-missing', { status: 'found', url: 'https://github.com/test/repo/pull/1' }, { discardWorktree: true }, 'discard', false],
    [true, 'always', null, { isWorktree: false, discardWorktree: true }, 'not-a-worktree', false],
    [true, 'never', null, { skipMerge: true }, 'merge-or-preserve', false],
  ])('success=%s creation=%s verdict=%j overrides=%j → %s', (success, prCreation, prClaimVerdict, overrides, disposition, merge) => {
    expect(resolveWorktreeDisposition({ success, prCreation, prClaimVerdict, ...overrides }))
      .toEqual({ disposition, merge });
  });
});
