import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { materializeGitRepo } from '../../lib/gitTestRepo.js';
import { execGit } from '../../lib/execGit.js';

const fixture = vi.hoisted(() => ({ recordPath: null, runRoot: null, failWrite: false, indexReady: true }));
vi.mock('../cos/cosAgentIndex.js', () => ({
  loadAgentIndex: async () => { fixture.indexReady = true; return new Map(); },
  getAgentDir: id => join(fixture.runRoot, ...(fixture.indexReady ? [] : ['unindexed']), id),
}));
vi.mock('../cos/cos.js', () => ({}));
vi.mock('../cos/cosEvents.js', async original => ({ ...await original(), emitLog: vi.fn() }));
vi.mock('../cos/cosTaskStore.js', () => ({ updateTask: vi.fn(async () => ({})), addTask: vi.fn(), reviveBlockedTask: vi.fn(), getTaskById: vi.fn(async () => null) }));
vi.mock('../cos/cosImprovementTasks.js', () => ({ checkStagePrecondition: () => ({ passed: true }) }));
vi.mock('../cos/cosAgentLifecycle.js', () => ({
  getAgent: async () => JSON.parse(await readFile(fixture.recordPath, 'utf8')),
  getAgentRecord: async () => JSON.parse(await readFile(fixture.recordPath, 'utf8')),
  updateAgent: vi.fn(),
  recordCompletionCleanup: async (_id, startedAt, patch) => {
    if (fixture.failWrite) throw new Error('synthetic durable write failure');
    const agent = JSON.parse(await readFile(fixture.recordPath, 'utf8'));
    if (agent.status !== 'completed' || agent.startedAt !== startedAt) return false;
    const prior = agent.metadata.completionCleanup || {};
    agent.metadata.completionCleanup = { ...prior, ...patch, stages: { ...prior.stages, ...patch.stages } };
    if (['completed', 'failed', 'abandoned'].includes(agent.metadata.completionCleanup.status)) {
      delete agent.metadata.completionCleanup.context; delete agent.metadata.completionCleanup.replay;
    }
    await writeFile(fixture.recordPath, JSON.stringify(agent));
    return true;
  },
}));
vi.mock('../jira.js', () => ({}));
vi.mock('../git/status.js', () => ({ getRepoBranches: async () => ({ baseBranch: 'main' }) }));
vi.mock('../git/sync.js', () => ({ push: async () => {} }));
vi.mock('../git/prs.js', () => ({
  createPR: vi.fn(), suggestPRTitle: async () => 'Delivery', generatePRDescription: async () => 'Work delivered',
}));
vi.mock('../forgeAuth.js', () => ({ resolveForgeForRepo: vi.fn() }));
vi.mock('../github/github.js', () => ({ findPullRequestForBranch: vi.fn() }));
vi.mock('../gitlab.js', () => ({ findMergeRequestForBranch: vi.fn() }));
vi.mock('../worktreeManager.js', () => ({ removeWorktree: vi.fn() }));
vi.mock('./agentRepoStateVerification.js', () => ({ verifyAgentRepoState: async () => ({ verified: true }) }));
vi.mock('../codeReview.js', () => ({ resolveReviewLoopOptions: async () => ({}) }));
vi.mock('./agentWorktreeCleanup.js', () => ({ cleanupAgentWorktree: vi.fn(async () => []), releaseRetryHold: vi.fn(async () => ({})), spawnMergeRecoveryTask: vi.fn(async () => ({ id: 'existing-recovery' })) }));
vi.mock('../creativeDirector/completionHook.js', () => ({ handleCreativeDirectorCompletion: vi.fn() }));
vi.mock('../auditFindings.js', () => ({ settleAuditFindings: vi.fn() }));

import { runAgentCompletionCleanup, replayAgentCompletionCleanup } from './agentCompletionCleanup.js';
import { storeCompletionData, readCompletionData, completionReplayInput } from './agentCompletionData.js';
import { cleanupAgentWorktree } from './agentWorktreeCleanup.js';
import { handleCreativeDirectorCompletion } from '../creativeDirector/completionHook.js';
import { updateTask, addTask, getTaskById } from '../cos/cosTaskStore.js';
import { updateAgent } from '../cos/cosAgentLifecycle.js';
import { settleAuditFindings } from '../auditFindings.js';
import { emitLog } from '../cos/cosEvents.js';
import { createPR } from '../git/prs.js';
import { resolveForgeForRepo } from '../forgeAuth.js';
import { findPullRequestForBranch } from '../github/github.js';
import { findMergeRequestForBranch } from '../gitlab.js';
import { removeWorktree } from '../worktreeManager.js';

describe('durable post-ingestion cleanup replay', () => {
  let root;
  let workspace;
  let marker;
  const task = { id: 'task-one', taskType: 'user', metadata: {} };
  const saved = async () => JSON.parse(await readFile(fixture.recordPath, 'utf8'));
  const finish = (ownedTask = task) => runAgentCompletionCleanup({ agentId: 'agent-one', task: ownedTask,
    agent: {}, effectiveSuccess: true, outputBuffer: 'Delivered summary' });

  beforeEach(async () => {
    vi.clearAllMocks();
    fixture.failWrite = false;
    root = await mkdtemp(join(tmpdir(), 'portos-completion-replay-'));
    fixture.runRoot = join(root, 'runs');
    workspace = join(root, 'repo');
    await materializeGitRepo(workspace);
    marker = join(workspace, '.agent-done-agent-one');
    const contents = JSON.stringify({ summary: 'Delivered summary', payload: { result: 'original payload' } });
    await writeFile(marker, contents);
    fixture.recordPath = join(root, 'agent.json');
    await writeFile(fixture.recordPath, JSON.stringify({ id: 'agent-one', taskId: task.id, status: 'completed',
      startedAt: '2026-01-01T00:00:00Z', result: { success: true }, metadata: { workspacePath: workspace,
        completionCleanup: { version: 1, status: 'pending', stages: {} } } }));
    cleanupAgentWorktree.mockReset().mockResolvedValue([]);
    updateTask.mockReset().mockResolvedValue({});
    getTaskById.mockReset().mockResolvedValue(null);
    handleCreativeDirectorCompletion.mockReset().mockResolvedValue({});
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true, maxRetries: 3 }); });

  it('acknowledges durable ingestion and runs eligible Git cleanup despite pipeline failure, preserving its failed stage', async () => {
    const head = (await execGit(['rev-parse', 'HEAD'], workspace)).stdout;
    updateTask.mockResolvedValueOnce({ error: 'pipeline unavailable' });
    cleanupAgentWorktree.mockImplementationOnce(async () => {
      expect((await execGit(['status', '--porcelain'], workspace)).stdout).toBe('');
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      return [];
    });
    const pipelineTask = { ...task, metadata: { pipeline: { id: 'pipeline-one', status: 'running', currentStage: 0,
      stageResults: [], stages: [{ name: 'Only stage' }] } } };
    await expect(finish(pipelineTask)).rejects.toThrow('pipeline unavailable');
    expect(cleanupAgentWorktree).toHaveBeenCalledTimes(1);
    const record = await saved();
    expect(record.metadata.completionCleanup).toMatchObject({ status: 'failed', stages: {
      sentinel: { status: 'done' }, pipeline: { status: 'failed', retryable: false }, worktree: { status: 'done' },
    } });
    expect(record.result.success).toBe(true);
    expect(record.metadata.completionCleanup).not.toHaveProperty('context');
    expect(record.metadata.completionCleanup).not.toHaveProperty('replay');
    await replayAgentCompletionCleanup(record);
    expect(updateTask).toHaveBeenCalledTimes(1); // Unknown external hand-off is not republished.
    expect(cleanupAgentWorktree).toHaveBeenCalledTimes(1);
    expect((await execGit(['rev-parse', 'HEAD'], workspace)).stdout).toBe(head);
  });

  it.each(['repository-preservation-receipt', 'repository-state-verification'])('holds pending repository delivery and advances configured chains once after %s', async verifiedBy => {
    const record = await saved();
    record.result = { success: false, cleanupPending: true, executionSuccess: true };
    record.metadata.repoStateVerification = { status: 'pending' };
    await writeFile(fixture.recordPath, JSON.stringify(record));
    const pipelineTask = { ...task, metadata: { creativeDirector: { projectId: 'synthetic-project' },
      pipeline: { id: 'pipeline-one', status: 'running', currentStage: 0, stageResults: [], stages: [{ name: 'Only stage' }] } } };
    await finish(pipelineTask); // A designed hold must not create an unsettled maintenance failure.
    expect(updateTask).not.toHaveBeenCalled();
    expect(handleCreativeDirectorCompletion).not.toHaveBeenCalled();
    expect((await saved()).metadata.completionCleanup.stages).toMatchObject({
      pipeline: { status: 'held', retryable: true, reason: 'checkout-retirement-pending' },
      creative: { status: 'held', retryable: true, reason: 'checkout-retirement-pending' } });
    const transferred = await saved();
    transferred.metadata.repoStateVerification = { status: 'completed', reasons: ['cleanup-transferred-to-recovery'] };
    await writeFile(fixture.recordPath, JSON.stringify(transferred));
    await replayAgentCompletionCleanup(await saved());
    expect(updateTask).not.toHaveBeenCalled();
    expect(handleCreativeDirectorCompletion).not.toHaveBeenCalled();
    const verified = await saved();
    verified.metadata.repoStateVerification = { status: 'completed' };
    verified.metadata.completionCleanup.stages.worktree.verifiedBy = verifiedBy;
    await writeFile(fixture.recordPath, JSON.stringify(verified));
    await Promise.all([replayAgentCompletionCleanup(await saved()), replayAgentCompletionCleanup(await saved())]);
    expect(updateTask).toHaveBeenCalledTimes(1);
    expect(handleCreativeDirectorCompletion).toHaveBeenCalledTimes(1);
    expect(handleCreativeDirectorCompletion).toHaveBeenCalledWith(pipelineTask, 'agent-one', true);
    expect((await saved()).metadata.completionCleanup.status).toBe('completed');
  });

  it('advances held chains once from a cleanup recheck receipt that defers task settlement', async () => {
    const record = await saved();
    record.result = { success: false, cleanupPending: true, executionSuccess: true };
    record.metadata.repoStateVerification = { status: 'pending' };
    await writeFile(fixture.recordPath, JSON.stringify(record));
    const pipelineTask = { ...task, metadata: { creativeDirector: { projectId: 'synthetic-project' },
      pipeline: { id: 'pipeline-one', status: 'running', currentStage: 0, stageResults: [], stages: [{ name: 'Only stage' }] } } };
    await finish(pipelineTask);
    // A worktree receipt alone, without the deferred settlement, is not the recheck's receipt.
    const receipt = await saved();
    receipt.metadata.completionCleanup.stages.worktree.verifiedBy = 'repository-state-verification';
    await writeFile(fixture.recordPath, JSON.stringify(receipt));
    await replayAgentCompletionCleanup(await saved());
    expect(updateTask).not.toHaveBeenCalled();
    expect(handleCreativeDirectorCompletion).not.toHaveBeenCalled();
    const deferred = await saved();
    deferred.metadata.completionCleanup.stages.worktree.taskSettlement = 'after-completion-stages';
    await writeFile(fixture.recordPath, JSON.stringify(deferred));
    await Promise.all([replayAgentCompletionCleanup(await saved()), replayAgentCompletionCleanup(await saved())]);
    await replayAgentCompletionCleanup(await saved());
    expect(updateTask).toHaveBeenCalledTimes(1);
    expect(handleCreativeDirectorCompletion).toHaveBeenCalledTimes(1);
    const settled = await saved();
    expect(settled.metadata.completionCleanup.status).toBe('completed');
    expect(settled.metadata.repoStateVerification).toEqual({ status: 'pending' });
    expect(settled.result).toEqual(record.result);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('re-verifies a received audit register on replay and releases preserved evidence only once it is complete', async () => {
    const auditTask = { ...task, metadata: { auditDispositionVersion: '1' } };
    const record = await saved();
    record.metadata.auditFindings = { version: 1, status: 'incomplete', finalReportReceived: true };
    await writeFile(fixture.recordPath, JSON.stringify(record));
    settleAuditFindings.mockResolvedValue({ status: 'incomplete' });
    await finish(auditTask);
    expect(settleAuditFindings).not.toHaveBeenCalled(); // The output hook already settled this pass.
    expect(cleanupAgentWorktree).not.toHaveBeenCalled();
    await replayAgentCompletionCleanup(await saved());
    expect(settleAuditFindings).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent-one', workspacePath: workspace }));
    expect(cleanupAgentWorktree).not.toHaveBeenCalled();
    expect((await saved()).metadata.completionCleanup.status).toBe('pending');
    settleAuditFindings.mockResolvedValue({ status: 'complete' });
    await replayAgentCompletionCleanup(await saved());
    expect(cleanupAgentWorktree).toHaveBeenCalledTimes(1);
    expect((await saved()).metadata.completionCleanup.status).toBe('completed');
  });

  it.each(['gone', 'checkout', 'registration', 'branch', 'unreadable inventory', 'unreadable path'])(
    'preserves incomplete audit evidence until its absence can be verified (%s)', async mode => {
      const checkout = join(root, 'audit-checkout');
      const branch = 'audit-evidence';
      await execGit(['worktree', 'add', '-b', branch, checkout], workspace);
      const auditFindings = { version: 1, status: 'incomplete', finalReportReceived: false };
      const auditTask = { ...task, status: 'completed', metadata: { auditDispositionVersion: '1' } };
      const record = await saved();
      Object.assign(record.metadata, {
        auditFindings, workspacePath: checkout, sourceWorkspace: workspace, worktreeBranch: branch, isWorktree: true,
      });
      record.metadata.completionCleanup.replay = await storeCompletionData(record, 'replay',
        completionReplayInput({ task: auditTask, effectiveSuccess: true }));
      await writeFile(fixture.recordPath, JSON.stringify(record));
      await finish(auditTask);
      expect((await saved()).metadata.completionCleanup.status).toBe('pending');
      expect(emitLog).toHaveBeenCalledWith('warn', expect.stringMatching(/^Audit disposition incomplete/), { agentId: 'agent-one' });

      if (mode === 'registration') await rm(checkout, { recursive: true });
      else if (mode !== 'checkout') await execGit(['worktree', 'remove', checkout], workspace);
      if (['gone', 'unreadable inventory', 'unreadable path'].includes(mode)) await execGit(['branch', '-D', branch], workspace);
      if (mode === 'unreadable inventory') await rm(join(workspace, '.git'), { recursive: true });
      if (mode === 'unreadable path') {
        const pending = await saved();
        pending.metadata.workspacePath = `${checkout}\0`; // Node rejects a null byte before reaching the filesystem.
        await writeFile(fixture.recordPath, JSON.stringify(pending));
      }

      await replayAgentCompletionCleanup(await saved());
      const after = await saved();
      expect(after.metadata.auditFindings).toEqual(auditFindings);
      if (mode === 'gone') {
        const abandoned = { status: 'abandoned', retryable: false, reason: 'audit-evidence-absent' };
        expect(after.metadata.completionCleanup).toMatchObject({
          status: 'failed', stages: { worktree: abandoned, sentinel: abandoned },
        });
      } else {
        expect(after.metadata.completionCleanup).toMatchObject({
          status: 'pending', stages: { sentinel: { status: 'held' } },
        });
        expect(after.metadata.completionCleanup.stages).not.toHaveProperty('worktree');
      }
      await replayAgentCompletionCleanup(after);
      if (mode === 'gone') expect(await saved()).toEqual(after);
      expect(cleanupAgentWorktree).not.toHaveBeenCalled();
      expect(emitLog.mock.calls.filter(([level, message]) => level === 'warn' && message.startsWith('Audit disposition incomplete'))).toHaveLength(1);
    },
  );

  it('settles a blocked audit task when replay verifies its findings, and leaves a moved task alone', async () => {
    const claim = {
      claimedBy: 'fixture-owner', claimedAt: '2026-01-01T00:00:00.000Z', lastSpawnedAt: '2026-01-01T00:00:00.000Z',
    };
    const blocked = () => ({
      id: 'task-one', taskType: 'user', status: 'blocked',
      metadata: {
        ...claim, totalSpawnCount: '2', auditDispositionVersion: '1',
        blockedCategory: 'audit-disposition-incomplete',
        blockedReason: 'Audit findings are not fully disposed: 1 finding disposition(s) could not be verified',
        blockedAt: '2026-01-01T00:05:00.000Z', failureCount: 1, lastErrorCategory: 'audit-disposition-incomplete',
        taskOutcome: { status: 'incomplete', reason: 'Delivery checks did not pass.' },
      },
    });
    const handoff = {
      version: 1, taskId: 'task-one', taskType: 'user', startedAt: '2026-01-01T00:00:00Z',
      expected: [['claimedBy', claim.claimedBy], ['claimedAt', claim.claimedAt], ['lastSpawnedAt', claim.lastSpawnedAt],
        ['totalSpawnCount', 2], ['updatedAt', '2026-01-01T00:00:01.000Z'], ['deliveryRecovery', null], ['deliveryRecoveryAgentId', null]],
    };
    const verdict = { success: false, executionSuccess: true, completionReason: 'audit-disposition-incomplete' };
    const blockKeys = ['blocker', 'blockedReason', 'blockedCategory', 'blockedAt', 'deliveryDecisionAgentId', 'failureCount', 'lastErrorCategory', 'lastFailureAt'];
    let live = blocked();
    let present = true;
    const sentinelText = await readFile(marker, 'utf8');
    const initialRecord = await readFile(fixture.recordPath, 'utf8');
    getTaskById.mockImplementation(async id => present && id === live.id ? live : null);
    updateTask.mockImplementation(async (id, updates, _taskType, options) => {
      if (!present || id !== live.id) return { error: 'Task not found' };
      if (options?.expectedStatus && live.status !== options.expectedStatus) return { statusChanged: true, task: live };
      if (options?.expectedMetadata && Object.entries(options.expectedMetadata).some(([key, value]) => live.metadata?.[key] !== value)) {
        return { statusChanged: true, task: live };
      }
      const metadata = { ...live.metadata, ...updates.metadata };
      if (live.status === 'blocked' && updates.status && updates.status !== 'blocked') {
        for (const key of blockKeys) delete metadata[key];
      }
      live = { ...live, ...updates, metadata };
      return live;
    });
    const replayVerified = async () => {
      await writeFile(marker, sentinelText);
      const record = JSON.parse(initialRecord);
      record.result = verdict;
      record.metadata.auditFindings = { version: 1, status: 'incomplete', finalReportReceived: true };
      record.metadata.completionCleanup.taskHandoff = handoff;
      await writeFile(fixture.recordPath, JSON.stringify(record));
      settleAuditFindings.mockResolvedValue({ status: 'complete' });
      updateAgent.mockClear();
      updateTask.mockClear();
      await finish({ id: 'task-one', taskType: 'user', metadata: { auditDispositionVersion: '1' } });
      const before = await saved();
      await replayAgentCompletionCleanup(before);
      return { before, after: await saved() };
    };

    const settled = await replayVerified();
    expect(live).toMatchObject({
      status: 'completed',
      metadata: { taskOutcome: { status: 'completed', reason: 'Audit findings were verified by completion replay.' } },
    });
    expect(live.metadata.blockedCategory).toBeUndefined();
    expect(live.metadata.blockedReason).toBeUndefined();
    expect(live.metadata.blockedAt).toBeUndefined();
    expect(live.metadata.failureCount).toBeUndefined();
    expect(updateTask).toHaveBeenCalledWith('task-one', {
      status: 'completed',
      metadata: { taskOutcome: { status: 'completed', reason: 'Audit findings were verified by completion replay.' } },
    }, 'user', {
      expectedStatus: 'blocked',
      expectedMetadata: {
        blockedCategory: 'audit-disposition-incomplete',
        claimedBy: claim.claimedBy,
        claimedAt: claim.claimedAt,
        lastSpawnedAt: claim.lastSpawnedAt,
        totalSpawnCount: '2',
      },
    });
    expect(settled.after.result).toEqual(verdict);
    expect(settled.after.result).toEqual(settled.before.result);
    expect(updateAgent).not.toHaveBeenCalled();

    for (const mode of ['unblocked', 'edited', 'reclaimed', 'deleted']) {
      live = blocked();
      present = mode !== 'deleted';
      if (mode === 'unblocked') live.status = 'pending';
      if (mode === 'edited') live.metadata = { ...live.metadata, blockedCategory: 'operator-note' };
      if (mode === 'reclaimed') live.metadata = { ...live.metadata, claimedBy: 'another-owner' };
      const snapshot = JSON.parse(JSON.stringify(live));
      const moved = await replayVerified();
      expect(live).toEqual(mode === 'deleted' ? blocked() : snapshot);
      expect(updateTask).toHaveBeenCalledWith('task-one', expect.objectContaining({ status: 'completed' }), 'user', expect.objectContaining({
        expectedStatus: 'blocked',
        expectedMetadata: expect.objectContaining({ blockedCategory: 'audit-disposition-incomplete', claimedBy: claim.claimedBy }),
      }));
      expect(updateTask.mock.calls.filter(call => !call[3]?.expectedStatus)).toEqual([]);
      expect(moved.after.result).toEqual(verdict);
      expect(updateAgent).not.toHaveBeenCalled();
    }
  });

  it('persists an asynchronous chain failure without suppressing acknowledged cleanup or blindly publishing again', async () => {
    handleCreativeDirectorCompletion.mockRejectedValueOnce(new Error('chain write unavailable'));
    await expect(finish({ ...task, metadata: { creativeDirector: { projectId: 'synthetic-project' } } })).rejects.toThrow('chain write unavailable');
    expect(cleanupAgentWorktree).toHaveBeenCalledTimes(1);
    expect((await saved()).metadata.completionCleanup.stages.creative).toMatchObject({ status: 'failed', retryable: false });
    await replayAgentCompletionCleanup(await saved());
    expect(handleCreativeDirectorCompletion).toHaveBeenCalledTimes(1);
    expect(cleanupAgentWorktree).toHaveBeenCalledTimes(1);
  });

  it('replays only the failed worktree stage after restart and preserves a newer marker across duplicate callbacks', async () => {
    cleanupAgentWorktree.mockRejectedValueOnce(new Error('transient Git read'));
    await expect(finish()).rejects.toThrow('transient Git read');
    expect((await saved()).metadata.completionCleanup.stages.worktree).toMatchObject({ status: 'failed', retryable: true });
    // Reloading the JSON record models the completed-record callback after restart.
    await Promise.all([replayAgentCompletionCleanup(await saved()), replayAgentCompletionCleanup(await saved())]);
    expect(cleanupAgentWorktree).toHaveBeenCalledTimes(2);
    expect((await saved()).metadata.completionCleanup.status).toBe('completed');
    await writeFile(marker, 'new generation must survive');
    await Promise.all([replayAgentCompletionCleanup(await saved()), replayAgentCompletionCleanup(await saved())]);
    expect(cleanupAgentWorktree).toHaveBeenCalledTimes(2);
    expect(await readFile(marker, 'utf8')).toBe('new generation must survive');
    await replayAgentCompletionCleanup(await saved());
    expect(cleanupAgentWorktree).toHaveBeenCalledTimes(2);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('publishes replay bytes in the canonical run directory after cold index initialization', async () => {
    fixture.indexReady = false;
    const record = await saved();
    const value = { task: { id: task.id }, effectiveSuccess: true };
    const reference = await storeCompletionData(record, 'replay', value);
    const persisted = JSON.parse(await readFile(join(fixture.runRoot, record.id, 'completion', `replay-${reference.sha256}.json`), 'utf8'));
    expect(persisted).toMatchObject({ agentId: record.id, kind: 'replay', value });
    expect(await readCompletionData(record, reference)).toEqual(value);
  });

  const creativeTask = { ...task, metadata: { creativeDirector: { projectId: 'synthetic-project' } } };

  it('retries a held checkout without repeating a failed external hand-off', async () => {
    handleCreativeDirectorCompletion.mockRejectedValueOnce(new Error('chain write unavailable'));
    cleanupAgentWorktree.mockResolvedValueOnce(['Original execution still owns the checkout']);
    await expect(finish(creativeTask)).rejects.toThrow('chain write unavailable');
    await replayAgentCompletionCleanup(await saved());
    expect(cleanupAgentWorktree).toHaveBeenCalledTimes(2);
    expect(handleCreativeDirectorCompletion).toHaveBeenCalledTimes(1);
    expect((await saved()).metadata.completionCleanup.stages).toMatchObject({
      creative: { status: 'failed' }, worktree: { status: 'done' } });
  });

  it('abandons an interrupted external hand-off instead of repeating it', async () => {
    const record = await saved();
    Object.assign(record.metadata.completionCleanup, {
      startedAt: record.startedAt,
      context: completionReplayInput({ task: creativeTask, effectiveSuccess: true }),
      stages: { creative: { status: 'running', retryable: false } },
    });
    await writeFile(fixture.recordPath, JSON.stringify(record));
    await replayAgentCompletionCleanup(await saved());
    expect(handleCreativeDirectorCompletion).not.toHaveBeenCalled();
    expect((await saved()).metadata.completionCleanup.stages.creative).toMatchObject({
      status: 'abandoned', reason: 'external-handoff-unverified' });
  });

  it('does not clean the worktree while its checkout capture is pending', async () => {
    const record = await saved();
    record.metadata.checkoutCapture = { status: 'pending' };
    await writeFile(fixture.recordPath, JSON.stringify(record));
    await finish();
    expect(cleanupAgentWorktree).not.toHaveBeenCalled();
    expect((await saved()).metadata.completionCleanup.stages.worktree).toMatchObject({ status: 'held' });
  });

  it('abandons saved cleanup data that belongs to a different task', async () => {
    cleanupAgentWorktree.mockResolvedValueOnce(['Original execution still owns the checkout']);
    await finish();
    const record = await saved();
    record.taskId = 'task-two';
    await writeFile(fixture.recordPath, JSON.stringify(record));
    await replayAgentCompletionCleanup(await saved());
    expect(cleanupAgentWorktree).toHaveBeenCalledTimes(1);
    expect((await saved()).metadata.completionCleanup).toMatchObject({
      status: 'abandoned', reason: 'completion-context-unavailable' });
  });

  it('retains the marker if durable continuation persistence fails', async () => {
    fixture.failWrite = true;
    await expect(finish()).rejects.toThrow('synthetic durable write failure');
    expect(await readFile(marker, 'utf8')).toContain('original payload');
    expect(cleanupAgentWorktree).not.toHaveBeenCalled();
  });

  it('keeps a service cleanup warning pending rather than treating a queued recovery as retirement', async () => {
    cleanupAgentWorktree.mockResolvedValue(['CI failed; original branch and checkout retained']);
    await finish();
    expect((await saved()).metadata.completionCleanup).toMatchObject({ status: 'pending', stages: { worktree: { status: 'held' } } });
  });

  describe('duplicate PR creation', () => {
    const branch = 'cos/task-one/agent-one';
    const deliveryTask = { ...task, metadata: { openPR: true, prCompletion: 'leave-open' } };
    const heldWarning = 'PR creation failed: a pull request for branch already exists. Worktree preserved for manual PR creation.';
    let checkout;
    let head;

    beforeEach(async () => {
      checkout = join(root, 'checkout');
      await execGit(['worktree', 'add', '-b', branch, checkout], workspace);
      head = (await execGit(['rev-parse', `refs/heads/${branch}`], checkout)).stdout.trim();
      const record = await saved();
      Object.assign(record.metadata, {
        workspacePath: checkout, sourceWorkspace: workspace, worktreeBranch: branch,
        isWorktree: true, prOpenedBy: 'portos',
      });
      Object.assign(record.metadata.completionCleanup, {
        startedAt: record.startedAt,
        context: completionReplayInput({ task: deliveryTask, effectiveSuccess: true }),
        stages: { worktree: { status: 'held', retryable: false, value: [heldWarning] } },
      });
      await writeFile(fixture.recordPath, JSON.stringify(record));
      const actual = await vi.importActual('./agentWorktreeCleanup.js');
      cleanupAgentWorktree.mockImplementation(actual.cleanupAgentWorktree);
      removeWorktree.mockImplementation(async () => {
        await execGit(['worktree', 'remove', checkout], workspace);
        return { removed: true, warnings: [] };
      });
    });

    it.each([
      ['gh', 'OPEN', 'a pull request for branch "cos/task-one/agent-one" into branch "main" already exists', 'https://example.com/team/repo/pull/1', findPullRequestForBranch],
      ['glab', 'opened', 'Another open merge request already exists for this source branch: !1', 'https://gitlab.example.com/team/group/repo/-/merge_requests/1', findMergeRequestForBranch],
    ])('adopts an exact open %s request and settles the held receipt once', async (cli, detail, error, url, lookup) => {
      const meta = { cli, account: null, owner: 'team', host: new URL(url).hostname };
      createPR.mockResolvedValue({ success: false, error, ...meta });
      resolveForgeForRepo.mockResolvedValue({ ...meta, env: null });
      const repoPath = cli === 'gh' ? 'team/repo' : 'team/group/repo';
      await execGit(['remote', 'add', 'origin', `git@${meta.host}:${repoPath}.git`], workspace);
      lookup.mockResolvedValue({ status: 'found', detail, url, headRefOid: head, headBranch: branch, baseBranch: 'main', sameRepository: true, isDraft: false });

      const held = await saved();
      await Promise.all([replayAgentCompletionCleanup(held), replayAgentCompletionCleanup(held)]);
      expect((await saved()).metadata.completionCleanup).toMatchObject({ status: 'completed', stages: { worktree: { status: 'done', value: [] } } });
      await replayAgentCompletionCleanup(await saved());
      expect(createPR).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(removeWorktree).toHaveBeenCalledTimes(1);
      await expect(readFile(join(checkout, 'initial.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(emitLog.mock.calls.filter(([level, message]) => level === 'info' && message.includes('open by task completion policy')))
        .toEqual([['info', expect.stringContaining(url), expect.objectContaining({ agentId: 'agent-one' })]]);
      expect(emitLog.mock.calls.filter(([level]) => level === 'warn' || level === 'error')).toEqual([]);
    });

    it.each(['head mismatch', 'fork', 'different project', 'different base', 'different draft status', 'lookup unavailable', 'duplicate link only'])('preserves the checkout on %s', async reason => {
      const url = 'https://example.com/team/repo/pull/1';
      const meta = { cli: 'gh', account: null, owner: 'team', host: 'example.com' };
      const duplicate = 'a pull request for branch "cos/task-one/agent-one" already exists';
      const error = reason === 'duplicate link only' ? `${duplicate}:\n${url}` : duplicate;
      createPR.mockResolvedValue({ success: false, error, ...meta });
      resolveForgeForRepo.mockResolvedValue({ ...meta, env: null });
      await execGit(['remote', 'add', 'origin', reason === 'different project'
        ? 'https://example.com/team/another-repo.git' : 'https://example.com/team/repo.git'], workspace);
      const unreachable = reason === 'lookup unavailable' || reason === 'duplicate link only';
      findPullRequestForBranch.mockResolvedValue(unreachable ? { status: 'unavailable' } : {
        status: 'found', detail: 'OPEN', url, headRefOid: reason === 'head mismatch' ? '0'.repeat(40) : head,
        headBranch: branch, baseBranch: reason === 'different base' ? 'dev' : 'main', sameRepository: reason !== 'fork',
        isDraft: reason === 'different draft status',
      });

      const warnings = await cleanupAgentWorktree('agent-one', true, {
        prCreation: 'always', prCompletion: 'leave-open', originalTask: deliveryTask,
      });
      expect(warnings).toEqual([expect.stringContaining(reason === 'lookup unavailable' ? 'URL unavailable' : url)]);
      expect(warnings[0]).toContain('blocks creation');
      expect(warnings[0]).not.toContain('manual PR creation');
      expect(removeWorktree).not.toHaveBeenCalled();
      await expect(readFile(join(checkout, 'initial.txt'), 'utf8')).resolves.toEqual(expect.any(String));
    });
  });

  it('rechecks a held checkout immediately after release without replaying completed handoffs', async () => {
    cleanupAgentWorktree.mockResolvedValueOnce(['Original execution still owns the checkout']).mockResolvedValue([]);
    await finish();
    const held = await saved();
    expect(held.metadata.completionCleanup.stages.worktree).toMatchObject({ status: 'held', retryable: false });
    const handoffs = updateTask.mock.calls.length;
    await Promise.all([replayAgentCompletionCleanup(held), replayAgentCompletionCleanup(held)]);
    expect(cleanupAgentWorktree).toHaveBeenCalledTimes(2);
    expect(updateTask).toHaveBeenCalledTimes(handoffs);
    expect((await saved()).metadata.completionCleanup).toMatchObject({ status: 'completed', stages: { worktree: { status: 'done' } } });
    await replayAgentCompletionCleanup(await saved());
    expect(cleanupAgentWorktree).toHaveBeenCalledTimes(2);
  });
});
