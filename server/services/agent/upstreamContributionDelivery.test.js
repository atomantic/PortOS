import { describe, expect, it, vi } from 'vitest';
import { normalizeContributionFollowUp, prepareContributionTask, publishContribution } from './upstreamContributionDelivery.js';

const base = 'a'.repeat(40), head = 'b'.repeat(40);
const origin = { repositoryId: 10, owner: 'forker', fullName: 'forker/repo', repoSpec: 'github.com/forker/repo', webHost: 'github.com', apiHost: 'github.com', branch: 'portos', ref: 'refs/heads/portos' };
const upstream = { repositoryId: 20, owner: 'original', fullName: 'original/repo', repoSpec: 'github.com/original/repo', webHost: 'github.com', apiHost: 'github.com', branch: 'main', ref: 'refs/heads/main' };
const target = { origin, upstream };
const app = { id: 'fork', contributionMode: 'upstream' };
const assignedBranch = 'cos/work/agent-1';
const taskFor = () => ({ description: 'Improve tests', metadata: { app: app.id, autoApprovePR: true, openPR: false, contributionModeAtQueue: 'upstream', contributionTargetAtQueue: { originRepo: origin.repoSpec, upstreamRepo: upstream.repoSpec, originId: 10, upstreamId: 20, baseBranch: 'main' } } });
const receipt = { number: 42, headRepositoryId: 10, baseRepositoryId: 20, baseBranch: 'main', headSha: head, headBranch: assignedBranch, upstreamRepo: upstream.repoSpec, originRepo: origin.repoSpec, url: 'https://github.com/original/repo/pull/42' };
const pin = { ...receipt, baseBranch: 'main', baseSha: base, sourceWorkspace: '/runtime', assignedBranch };
const result = stdout => ({ stdout, exitCode: 0 });

describe('upstream contribution checkout', () => {
  it('fetches the canonical upstream commit without moving the fork-only runtime branch', async () => {
    const task = taskFor();
    const git = vi.fn(async args => result(args[0] === 'ls-remote' ? base + '\trefs/heads/main\n' : args[0] === 'rev-parse' ? base : ''));
    const prepared = await prepareContributionTask({ task, app, sourceWorkspace: '/runtime', git, resolve: async () => target });
    expect(prepared.baseSha).toBe(base);
    expect(git.mock.calls.map(([args]) => args)).toEqual([
      ['ls-remote', '--exit-code', 'https://github.com/original/repo.git', 'refs/heads/main'],
      ['fetch', '--no-tags', '--no-write-fetch-head', 'https://github.com/original/repo.git', base],
      ['rev-parse', '--verify', base + '^{commit}'],
    ]);
    expect(task.metadata).toMatchObject({ useWorktree: true, openPR: true, autoApprovePR: false, prCompletion: 'leave-open' });
  });
  it('retries an exactly proven pristine startup checkout without rewriting the immutable execution pin', async () => {
    const task = { id: 'task-1', ...taskFor() };
    const prior = { upstreamRepo: upstream.repoSpec, originRepo: origin.repoSpec, baseBranch: 'main', baseSha: base,
      sourceWorkspace: '/runtime', originId: 10, upstreamId: 20, assignedBranch };
    task.metadata.contributionExecution = prior;
    const git = vi.fn(async args => result(args[0] === 'symbolic-ref' ? 'portos' : ''));
    const verifyStartupRetry = vi.fn(async () => ({ branch: assignedBranch, baseSha: base, agentId: 'agent-1', worktreePath: '/old-tree' }));
    const prepared = await prepareContributionTask({ task, app, sourceWorkspace: '/runtime', git, resolve: async () => target,
      checkFeature: async () => true, verifyStartupRetry });
    expect(prepared).toEqual(prior);
    expect(task.metadata).toMatchObject({ contributionExecution: prior, existingBranch: assignedBranch, resumeWorktreePath: '/old-tree', resumedFromAgentId: 'agent-1' });
    expect(git.mock.calls.some(([args]) => args[0] === 'fetch')).toBe(false);
    verifyStartupRetry.mockResolvedValue(null);
    await expect(prepareContributionTask({ task, app, sourceWorkspace: '/runtime', git, resolve: async () => target,
      checkFeature: async () => true, verifyStartupRetry })).rejects.toThrow('Old contribution work is preserved');
  });
  it('rejects target changes or missing verified queue authority before any Git write', async () => {
    const task = taskFor();
    const git = vi.fn();
    await expect(prepareContributionTask({ task, app, sourceWorkspace: '/runtime', git,
      resolve: async () => ({ ...target, upstream: { ...upstream, repositoryId: 999 } }) })).rejects.toThrow('changed');
    delete task.metadata.contributionTargetAtQueue;
    await expect(prepareContributionTask({ task, app, sourceWorkspace: '/runtime', git, resolve: async () => target })).rejects.toThrow('queue authority');
    expect(git).not.toHaveBeenCalled();
  });

  it('rejects stale authority and runtime-branch follow-up before checkout', async () => {
    const task = taskFor();
    task.metadata.contributionFollowUp = receipt;
    expect(normalizeContributionFollowUp({ ...receipt, number: -1 })).toBeNull();
    const git = vi.fn(async () => result(assignedBranch));
    const verify = vi.fn();
    await expect(prepareContributionTask({ task, app, sourceWorkspace: '/runtime', git, resolve: async () => target, verify })).rejects.toThrow('runtime checkout');
    expect(verify).not.toHaveBeenCalled();
    await expect(prepareContributionTask({ task, app: {}, sourceWorkspace: '/runtime', git, resolve: async () => target, verify })).rejects.toThrow('no longer enabled');
  });
});

describe('upstream contribution publication', () => {
  const dependencies = (overrides = {}) => ({
    git: vi.fn(async args => result(args[0] === 'symbolic-ref' ? (args.includes('HEAD') ? assignedBranch : '') : args[0] === 'rev-parse' ? head : '')),
    resolve: vi.fn(async () => target),
    verify: vi.fn(async () => receipt),
    gh: vi.fn(async args => args[0] === 'api' ? '[]' : receipt.url),
    getApp: vi.fn(async () => app),
    getForgeEnv: vi.fn(async () => ({})),
    checkFeature: vi.fn(async () => true),
    ...overrides,
  });
  function gitMock({ dirt = '', remote = '' } = {}) {
    return vi.fn(async (args, cwd) => result(args[0] === 'symbolic-ref' ? cwd === '/runtime' ? 'portos' : assignedBranch
      : args[0] === 'rev-parse' ? head : args[0] === 'status' ? dirt : args[0] === 'remote' ? 'git@github.com:forker/repo.git' : args[0] === 'ls-remote' ? remote : ''));
  }
  it('pushes only exact SHA to the fork feature branch and verifies the exact upstream PR', async () => {
    const deps = dependencies({ git: gitMock() });
    const result = await publishContribution({ task: taskFor(), pin, workspacePath: '/isolated', agentId: 'agent-1', ...deps });
    expect(result).toMatchObject(receipt);
    expect(deps.git.mock.calls.find(([a]) => a[0] === 'push')[0]).toEqual([
      'push', '--no-follow-tags', '--recurse-submodules=no', 'origin', head + ':refs/heads/' + assignedBranch,
    ]);
    expect(deps.gh.mock.calls[1][0]).toEqual(expect.arrayContaining(['--repo', upstream.repoSpec, '--head', 'forker:' + assignedBranch, '--base', 'main']));
    expect(deps.verify).toHaveBeenCalledWith(app, 42, expect.objectContaining({ expectedHeadSha: head, expectedHeadBranch: assignedBranch }));
  });
  it.each([{ dirt: ' M source.js' }, { remote: 'c'.repeat(40) + '\trefs/heads/' + assignedBranch }])('holds changed or dirty work without pushing', async (args) => {
    const deps = dependencies({ git: gitMock(args) });
    await expect(publishContribution({ task: taskFor(), pin, workspacePath: '/isolated', agentId: 'agent-1', ...deps })).rejects.toThrow();
    expect(deps.git.mock.calls.some(([a]) => a[0] === 'push')).toBe(false);
    expect(deps.gh.mock.calls.some(([a]) => a[0] === 'pr')).toBe(false);
  });
  it('recovers exact already-open PR without duplicate push/create', async () => {
    const deps = dependencies({ git: gitMock(), gh: vi.fn(async () => JSON.stringify([{ number: 42, head: { sha: head } }])) });
    await publishContribution({ task: taskFor(), pin, workspacePath: '/isolated', agentId: 'agent-1', ...deps });
    expect(deps.gh).toHaveBeenCalledTimes(1);
    expect(deps.git.mock.calls.some(([a]) => a[0] === 'push')).toBe(false);
  });
});
