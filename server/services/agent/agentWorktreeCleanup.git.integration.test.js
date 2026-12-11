// test-memo: git-fixture
import { execFileSync } from 'node:child_process';
import { on } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { execGit } from '../../lib/execGit.js';
import { registerGitAgent, useAgentGitSandbox } from './agentGit.testFixtures.js';

const fixture = useAgentGitSandbox();

async function cleanUpRun(agentId, task, success = false, options = {}) {
  const { completeAgent } = await import('../cos/cosAgentLifecycle.js');
  const { cosEvents } = await import('../cos/cosEvents.js');
  const { cleanupAgentWorktree } = await import('./agentWorktreeCleanup.js');
  await completeAgent(agentId, { success });
  // The public cleanup returns before its detached verification. Join that
  // audit's lifecycle so teardown cannot remove a repository still in use.
  const updates = on(cosEvents, 'agent:updated', { signal: AbortSignal.timeout(20_000) });
  try {
    const warnings = await cleanupAgentWorktree(agentId, success, { originalTask: task, ...options });
    for await (const [update] of updates) {
      if (update.id === agentId && update.deliveryActivity === null) break;
    }
    return warnings;
  } finally {
    await updates.return();
  }
}

async function addFixtureTask(description) {
  const { addTask } = await import('../cos/cosTaskStore.js');
  return addTask({ description }, 'user', { suppressDequeue: true });
}

it('retains a dirty checkout with both tracked and untracked edits', async () => {
  const { repo } = fixture;
  const agentId = 'agent-dirty';
  const task = await addFixtureTask('Keep unfinished edits');
  const { worktreePath, branchName } = await registerGitAgent(repo, agentId, task);
  await writeFile(join(worktreePath, 'initial.txt'), 'tracked edit');
  await writeFile(join(worktreePath, 'scratch.txt'), 'untracked edit');

  expect(await cleanUpRun(agentId, task)).toEqual([
    expect.stringContaining('uncommitted changes detected'),
  ]);

  const { listWorktrees } = await import('../worktreeManager.js');
  expect(await listWorktrees(repo)).toContainEqual(expect.objectContaining({ branch: `refs/heads/${branchName}` }));
  expect(await readFile(join(worktreePath, 'initial.txt'), 'utf8')).toBe('tracked edit');
  expect(await readFile(join(worktreePath, 'scratch.txt'), 'utf8')).toBe('untracked edit');
});

it('keeps a clean checkout with an unpublished commit until the commit is merged', async () => {
  const { repo } = fixture;
  const agentId = 'agent-unpublished';
  const task = await addFixtureTask('Keep an unpublished commit');
  const { worktreePath, branchName } = await registerGitAgent(repo, agentId, task);
  await writeFile(join(worktreePath, 'change.txt'), 'agent delivery');
  await execGit(['add', 'change.txt'], worktreePath);
  await execGit(['commit', '-m', 'Agent delivery'], worktreePath);
  const { stdout: head } = await execGit(['rev-parse', 'HEAD'], worktreePath);

  expect(await cleanUpRun(agentId, task)).toEqual([
    expect.stringContaining('merge-evidence-unavailable'),
  ]);

  const { listWorktrees } = await import('../worktreeManager.js');
  expect(await listWorktrees(repo)).toContainEqual(expect.objectContaining({ branch: `refs/heads/${branchName}` }));
  expect(await readFile(join(worktreePath, 'change.txt'), 'utf8')).toBe('agent delivery');
  expect((await execGit(['rev-parse', `refs/heads/${branchName}`], repo)).stdout).toBe(head);
  expect((await execGit(['ls-remote', '--heads', 'origin', branchName], repo)).stdout).toBe('');

  await execGit(['merge', '--ff-only', branchName], repo);
  await execGit(['push', 'origin', 'main'], repo);
  expect(await cleanUpRun(agentId, task)).toEqual([]);

  expect(existsSync(worktreePath)).toBe(false);
  expect(await listWorktrees(repo)).not.toContainEqual(expect.objectContaining({ branch: `refs/heads/${branchName}` }));
  const local = await execGit(['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], repo, { ignoreExitCode: true });
  expect(local.exitCode).toBe(1);
  expect(execFileSync('git', ['ls-remote', '--heads', 'origin', 'main'], { cwd: repo, encoding: 'utf8' }).trim())
    .toBe(`${head.trim()}\trefs/heads/main`);
});

it.each(['duplicate', 'created', 'dirty', 'advanced', 'active-owner'])('preserves the PR branch and releases only a clean checkout after a %s delivery', async mode => {
  const { repo } = fixture;
  const agentId = `agent-${mode}-pr`;
  const { addTask } = await import('../cos/cosTaskStore.js');
  const task = await addTask({ description: `Open ${mode} PR fixture for human review`,
    metadata: { openPR: true, prCompletion: 'leave-open' } }, 'user', { suppressDequeue: true });
  const { worktreePath, branchName } = await registerGitAgent(repo, agentId, task);
  const { updateAgent, registerAgent } = await import('../cos/cosAgentLifecycle.js');
  await updateAgent(agentId, { metadata: { prCompletionPolicy: 'leave-open' } });
  await writeFile(join(worktreePath, 'delivery.txt'), 'published delivery');
  await execGit(['add', 'delivery.txt'], worktreePath);
  await execGit(['commit', '-m', 'Published agent delivery'], worktreePath);
  const head = (await execGit(['rev-parse', 'HEAD'], worktreePath)).stdout.trim();
  if (mode === 'dirty') {
    await writeFile(join(worktreePath, 'delivery.txt'), 'tracked edit');
    await writeFile(join(worktreePath, 'scratch.txt'), 'untracked edit');
  }
  if (mode === 'active-owner') {
    await registerAgent('agent-still-owns-checkout', task.id, { workspacePath: worktreePath, sourceWorkspace: repo, isWorktree: true });
  }

  const url = 'https://example.com/team/repo/pull/1';
  const meta = { cli: 'gh', account: null, owner: 'team', host: 'example.com' };
  const mocks = [
    vi.spyOn(await import('../../lib/gitRemote.js'), 'readOriginRemoteUrl').mockResolvedValue('https://example.com/team/repo.git'),
    vi.spyOn(await import('../forgeAuth.js'), 'resolveForgeForRepo').mockResolvedValue({ ...meta, env: null }),
    vi.spyOn(await import('../git/prs.js'), 'createPR').mockResolvedValue(mode === 'created'
      ? { success: true, url, ...meta }
      : { success: false, error: `a pull request for branch "${branchName}" already exists`, ...meta }),
    vi.spyOn(await import('../github/github.js'), 'findPullRequestForBranch').mockResolvedValue({
      status: 'found', detail: 'OPEN', url, headRefOid: head,
      headBranch: branchName, baseBranch: 'main', sameRepository: true, isDraft: false,
    }),
  ];
  if (mode === 'advanced') {
    const policy = await import('../branchCompletionPolicy.js');
    const { recordBranchCompletionPolicy } = policy;
    mocks.push(vi.spyOn(policy, 'recordBranchCompletionPolicy').mockImplementation(async input => {
      await recordBranchCompletionPolicy(input);
      await execGit(['commit', '--allow-empty', '-m', 'Unpublished local follow-up'], worktreePath);
    }));
  }
  try {
    const warnings = await cleanUpRun(agentId, task, true, { prCreation: 'always', prCompletion: 'leave-open' });
    const hold = {
      dirty: 'uncommitted changes detected', advanced: 'published-pr-head-changed', 'active-owner': 'claim-owner-active',
    }[mode];
    if (hold) {
      expect(warnings).toEqual([expect.stringContaining(hold)]);
      expect(existsSync(worktreePath)).toBe(true);
    } else {
      expect(warnings).toEqual([]);
      expect(existsSync(worktreePath)).toBe(false);
      expect((await execGit(['worktree', 'list', '--porcelain'], repo)).stdout).not.toContain(`refs/heads/${branchName}`);
      const { readBranchCompletionHold } = await import('../branchCompletionPolicy.js');
      await expect(readBranchCompletionHold({ repoPath: repo, branch: branchName }))
        .resolves.toBe('pr-completion-human-handoff');
    }
    if (mode === 'dirty') {
      await expect(readFile(join(worktreePath, 'delivery.txt'), 'utf8')).resolves.toBe('tracked edit');
      await expect(readFile(join(worktreePath, 'scratch.txt'), 'utf8')).resolves.toBe('untracked edit');
    }
    const local = (await execGit(['rev-parse', `refs/heads/${branchName}`], repo)).stdout.trim();
    if (mode === 'advanced') {
      expect((await execGit(['rev-parse', `${local}^`], repo)).stdout.trim()).toBe(head);
    } else {
      expect(local).toBe(head);
    }
    expect((await execGit(['ls-remote', '--heads', 'origin', branchName], repo)).stdout.trim()).toBe(`${head}\trefs/heads/${branchName}`);
  } finally {
    for (const mock of mocks) mock.mockRestore();
  }
});
