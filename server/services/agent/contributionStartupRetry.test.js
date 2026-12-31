import { describe, expect, it, vi } from 'vitest';
import { verifyContributionStartupRetry } from './contributionStartupRetry.js';

const base = 'a'.repeat(40);
const id = 'agent-0012abcd';
const taskId = 'task-1';
const sourceWorkspace = '/repo';
const worktreePath = '/worktrees/' + id;
const branch = 'cos/task-1/' + id;
const target = { origin: { owner: 'forker', webHost: 'github.com', fullName: 'forker/repo' }, upstream: {
  apiHost: 'github.com', webHost: 'github.com', fullName: 'original/repo', ref: 'refs/heads/main',
} };
const startedAt = '2026-12-31T01:41:10Z';
const pin = { assignedBranch: branch, baseSha: base, sourceWorkspace, upstreamRepo: 'github.com/original/repo', originRepo: 'github.com/forker/repo', baseBranch: 'main', originId: 1, upstreamId: 2 };

function setup() {
  const agent = { id, taskId, startedAt, status: 'completed',
    result: { success: false, executionSuccess: false, completionReason: 'paste-not-rendered', errorAnalysis: { category: 'startup-failure', origin: 'runner', completionReason: 'paste-not-rendered' } },
    metadata: { instanceId: 'local', executionMode: 'runner-tui', isWorktree: true, contributionExecution: pin, workspacePath: worktreePath, worktreeBranch: branch,
      checkoutCapture: { status: 'captured' },
      completionCleanup: { status: 'completed', startedAt, taskHandoff: { taskId } },
      completedCheckouts: [{ agentId: id, startedAt, path: worktreePath, repoPath: sourceWorkspace, branch, head: base }],
    },
  };
  const git = vi.fn(async args => ({ stdout: args[0] === 'symbolic-ref' ? 'refs/heads/' + branch
    : args[0] === 'rev-parse' ? base : args.includes(target.upstream.ref) ? base + '\t' + target.upstream.ref : '', exitCode: 0 }));
  const gh = vi.fn(async () => '[]');
  const live = { trusted: true, agents: {} };
  const holders = [{ path: worktreePath, branch: 'refs/heads/' + branch, head: base }];
  const deps = { task: { id: taskId }, pin, target, sourceWorkspace, git, gh, forgeEnv: async () => ({}),
    readHistory: async () => [agent], readLiveState: async () => live, readWorktrees: async () => holders, readInstanceId: async () => 'local', worktreesDir: '/worktrees' };
  return { agent, deps, git, gh, live, holders };
}

describe('pristine startup contribution recovery', () => {
  it('proves finalized local owner, exact clean base, absent fork ref and no PR without mutating anything', async () => {
    const { deps, git, gh } = setup();
    expect(await verifyContributionStartupRetry(deps)).toEqual({ agentId: id, worktreePath, branch, baseSha: base });
    expect(git.mock.calls.map(([a]) => a[0])).toEqual(['symbolic-ref','rev-parse','status','ls-remote','ls-remote']);
    expect(gh.mock.calls[0][0]).toContain('state=all');
    expect(gh.mock.calls[0][0]).toContain('head=forker:' + branch);
  });
  it.each([
    ['ambiguous post-Enter failure', ({ agent }) => {
      agent.result.completionReason = 'prompt-not-submitted';
      agent.result.errorAnalysis.completionReason = 'prompt-not-submitted';
    }],
    ['non-TUI source', ({ agent }) => { agent.metadata.executionMode = 'runner-cli'; }],
    ['untrusted error origin', ({ agent }) => { agent.result.errorAnalysis.origin = 'provider'; }],
    ['mismatched completion evidence', ({ agent }) => { agent.result.errorAnalysis.completionReason = 'tui-not-ready'; }],
    ['normal failure', ({ agent }) => { agent.result.completionReason = 'process-exited'; }],
    ['cleanup unfinished', ({ agent }) => { agent.metadata.completionCleanup.status = 'running'; }],
    ['different task', ({ agent }) => { agent.taskId = 'other'; }],
    ['published PR receipt', ({ agent }) => { agent.metadata.contributionPullRequest = {}; }],
    ['untrusted state', ({ live }) => { live.trusted = false; }],
    ['concurrent owner', ({ live }) => { live.agents.other = { status: 'running', taskId }; }],
    ['committed work', ({ holders }) => { holders[0].head = 'b'.repeat(40); }],
    ['foreign holder', ({ holders }) => { holders[0].path = '/other'; }],
    ['upstream issue claim', ({ deps }) => { deps.task.metadata = { claimTarget: '42' }; }],
  ])('preserves work for %s', async (_label, mutate) => {
    const fixture = setup();
    mutate(fixture);
    expect(await verifyContributionStartupRetry(fixture.deps)).toBeNull();
    expect(fixture.gh).not.toHaveBeenCalled();
    expect(fixture.git).not.toHaveBeenCalled();
  });
  it.each([['dirty', 'status', ' M changes'], ['published ref', 'ls-remote', base + '\trefs/heads/' + branch]])('refuses %s', async (_label, verb, stdout) => {
    const { deps, git, gh } = setup();
    const original = git.getMockImplementation();
    git.mockImplementation(async args => args[0] === verb && !args.includes(target.upstream.ref) ? { stdout, exitCode: 0 } : original(args));
    expect(await verifyContributionStartupRetry(deps)).toBeNull();
    expect(gh).not.toHaveBeenCalled();
  });
  it('refuses an existing upstream PR even if closed', async () => {
    const { deps, gh } = setup();
    gh.mockResolvedValue('[{"number":1,"state":"closed"}]');
    expect(await verifyContributionStartupRetry(deps)).toBeNull();
  });
});
