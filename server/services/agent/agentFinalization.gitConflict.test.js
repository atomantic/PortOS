import { afterEach, describe, expect, it as vitestIt, vi } from 'vitest';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  committedDuringRun, execGit, getAgentRecord, getTaskById,
  resolveUndeliveredTaskUpdate, updateAgent,
} from './agentFinalization.test.fixture.js';
import { ownTestBodies } from '../../lib/mockPathsDataRoot.js';
import { makeGitSandbox, destroyGitSandbox, SKIP_HEAVY_INTEGRATION } from '../../lib/gitTestRepo.js';
import { doneSentinelName } from '../../lib/agent/agentSentinel.js';
import { ensureLatest } from '../git/sync.js';
import { bindCompletionTaskDispatch } from './agentCompletionTaskHandoff.js';
import { captureGitConflictTarget } from './gitConflictCompletion.js';
import { applyDeliverySettlement, createCompletionContext } from './agentFinalization.js';

const INSTANCE = 'instance-example';
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => INSTANCE, UNKNOWN_INSTANCE_ID: 'unknown' }));

describe.skipIf(SKIP_HEAVY_INTEGRATION)('shared checkout conflict delivery', () => {
  const owned = ownTestBodies(vitestIt);
  const it = owned.it;
  let sandbox;
  afterEach(async () => {
    try { await owned.drain(); }
    finally { if (sandbox) await destroyGitSandbox(sandbox.scratch); }
  });

  it('settles a skipped already-published patch against the bound checkout and refuses unsettled states', async () => {
    const actual = await vi.importActual('../../lib/execGit.js');
    execGit.mockImplementation(actual.execGit);
    resolveUndeliveredTaskUpdate.mockResolvedValue({ status: 'pending', metadata: {} });
    sandbox = await makeGitSandbox({ origin: true });
    const { repo, scratch, origin } = sandbox;
    const git = async (...args) => (await execGit(args, repo)).stdout.trim();
    const base = await git('rev-parse', 'HEAD');

    await writeFile(join(repo, 'initial.txt'), 'Published change with follow-up\n');
    await git('commit', '-am', 'Publish the change and its follow-up');
    await git('push', 'origin', 'main');
    const published = await git('rev-parse', 'HEAD');
    await git('reset', '--hard', base);
    await writeFile(join(repo, 'initial.txt'), 'Published change\n');
    await git('commit', '-am', 'Local copy of the published change');
    const worktree = join(scratch, 'resolver');
    await git('worktree', 'add', '-b', 'resolver', worktree, 'origin/main');
    await writeFile(join(worktree, 'scratch.txt'), 'Keep this worktree intact');

    const rebase = await execGit(['rebase', '--merge', 'origin/main'], repo, { ignoreExitCode: true });
    expect(rebase.exitCode).toBe(1);
    const pull = await ensureLatest(repo);
    expect(pull).toMatchObject({ conflict: true, branch: 'HEAD' });
    const target = await captureGitConflictTarget(repo, pull.branch);
    expect(target.branch).toBe('main');

    const task = { id: 'sys-conflict', status: 'in_progress', taskType: 'internal', metadata: {
      gitConflictResolution: true, gitConflictTarget: { ...target, taskId: 'sys-conflict' },
      claimedBy: INSTANCE, claimedAt: 'claimed-at', lastSpawnedAt: 'spawned-at', totalSpawnCount: 1,
    } };
    const agent = { id: 'agent-conflict', taskId: task.id, status: 'running',
      metadata: { instanceId: INSTANCE, isWorktree: true, workspacePath: worktree } };
    updateAgent.mockImplementation(async (_id, updates) => {
      Object.assign(agent.metadata, updates.metadata);
      return agent;
    });
    expect(await bindCompletionTaskDispatch(agent.id, task)).toBe(true);
    getTaskById.mockResolvedValue(task);
    getAgentRecord.mockResolvedValue(agent);
    const ctx = createCompletionContext({ agentId: agent.id, task, workspacePath: worktree, success: true, exitCode: 0, startedAt: Date.now() });
    const prEvidence = { completionOk: true };
    const settle = (status = 'completed') => applyDeliverySettlement(ctx, {
      reportedTaskOutcome: status ? { status, reason: 'Resolver report' } : null,
      prEvidence, verdictEvidence: { reportedSuccess: true, prEvidence }, judgedVerdict: { success: true },
    });
    const expectUnfinished = async (status) => {
      expect(await settle(status)).toMatchObject({ validationPassed: false, deliverySuccess: false,
        taskOutcome: { status: 'incomplete' }, taskUpdate: { status: 'pending' } });
    };

    await expectUnfinished();
    await git('rebase', '--skip');
    expect(await git('rev-parse', 'HEAD')).toBe(published);
    for (const status of ['completed', 'no-action-needed']) {
      expect(await settle(status)).toMatchObject({ validationPassed: true, deliverySuccess: true,
        taskOutcome: { status }, taskUpdate: { status: 'completed' } });
    }

    const sentinel = doneSentinelName(agent.id);
    await writeFile(join(repo, sentinel), 'Resolver report');
    // A similarly named file in the target is only the resolver's signal if
    // the server registered that workspace for this run.
    await expectUnfinished();
    agent.metadata = { ...agent.metadata, isWorktree: false, workspacePath: repo };
    ctx.workspacePath = repo;
    expect(await settle()).toMatchObject({ validationPassed: true, deliverySuccess: true });
    await git('add', '--', sentinel);
    await expectUnfinished();
    await git('restore', '--staged', '--', sentinel);
    await unlink(join(repo, sentinel));
    agent.metadata = { ...agent.metadata, isWorktree: true, workspacePath: worktree };
    ctx.workspacePath = worktree;

    getTaskById.mockResolvedValueOnce({ ...task, metadata: { ...task.metadata, lastSpawnedAt: 'new-owner' } });
    await expectUnfinished('no-action-needed');
    await git('switch', '--detach');
    await expectUnfinished('no-action-needed');
    await git('switch', '-c', 'wrong-branch');
    await expectUnfinished();
    await git('switch', 'main');
    await git('remote', 'set-url', 'origin', '.');
    await expectUnfinished();
    await git('remote', 'set-url', 'origin', origin);
    await writeFile(join(repo, 'initial.txt'), 'Unpublished change\n');
    await expectUnfinished(null);
    await git('commit', '-am', 'Keep unpublished work');
    await expectUnfinished();
    await git('push', 'origin', 'main');
    await git('reset', '--hard', published);
    // Pin an older tracking tip regardless of whether this Git updated it on push.
    await git('update-ref', 'refs/remotes/origin/main', published);
    expect(await git('rev-parse', 'origin/main')).toBe(published);
    await expectUnfinished('no-action-needed');
    await rename(repo, join(scratch, 'moved-primary'));
    await expectUnfinished();

    expect(committedDuringRun).not.toHaveBeenCalled();
    expect(await readFile(join(worktree, 'scratch.txt'), 'utf8')).toBe('Keep this worktree intact');
  }, 45000);
});
