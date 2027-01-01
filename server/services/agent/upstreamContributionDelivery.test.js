import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execGit } from '../../lib/execGit.js';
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
  it('pins issue-only audits to the same canonical base without granting PR authority', async () => {
    const task = taskFor();
    task.metadata = { ...task.metadata, analysisType: 'security', fileIssues: true, noCodeOutput: true };
    const git = vi.fn(async args => result(args[0] === 'ls-remote' ? base + '\trefs/heads/main\n' : args[0] === 'rev-parse' ? base : ''));
    const prepared = await prepareContributionTask({ task, app, sourceWorkspace: '/runtime', issueOnlyAudit: true, git, resolve: async () => target });
    expect(prepared).toMatchObject({ baseSha: base, issueOnlyAudit: true, upstreamRepo: upstream.repoSpec });
    expect(task.metadata).toMatchObject({ useWorktree: true, openPR: false, noCodeOutput: true, auditDispositionVersion: 1 });
    expect(git.mock.calls.map(([args]) => args[0])).toEqual(['ls-remote', 'fetch', 'rev-parse']);
  });
  it.each([true, false])('audits a real diverged fork fixture from upstream source, not runtime-only changes (issueOnly=%s)', async issueOnlyAudit => {
    const root = await mkdtemp(join(tmpdir(), 'contribution-audit-'));
    const runtime = join(root, 'runtime'), canonical = join(root, 'upstream.git'), audit = join(root, 'audit');
    try {
      await execGit(['init', '-b', 'main', runtime], root);
      await execGit(['config', 'user.name', 'Synthetic Test'], runtime);
      await execGit(['config', 'user.email', 'synthetic@example.invalid'], runtime);
      await writeFile(join(runtime, 'common.txt'), 'upstream content');
      await execGit(['add', 'common.txt'], runtime);
      await execGit(['commit', '-m', 'Canonical source'], runtime);
      const canonicalSha = (await execGit(['rev-parse', 'HEAD'], runtime)).stdout.trim();
      await execGit(['clone', '--bare', runtime, canonical], root);
      await execGit(['switch', '-c', 'runtime'], runtime);
      await writeFile(join(runtime, 'common.txt'), 'fork deployment change');
      await writeFile(join(runtime, 'fork-only.txt'), 'private fork work');
      await execGit(['add', '.'], runtime);
      await execGit(['commit', '-m', 'Fork runtime only'], runtime);
      const runtimeHead = (await execGit(['rev-parse', 'HEAD'], runtime)).stdout.trim();
      const task = taskFor();
      task.metadata = { ...task.metadata, analysisType: 'security', fileIssues: issueOnlyAudit, noCodeOutput: issueOnlyAudit, auditDispositionVersion: 1 };
      const git = async (args, cwd) => execGit(args.map(arg => arg === 'https://github.com/original/repo.git' ? canonical : arg), cwd);
      const prepared = await prepareContributionTask({ task, app, sourceWorkspace: runtime, issueOnlyAudit, git, resolve: async () => target });
      expect(prepared.baseSha).toBe(canonicalSha);
      // Same baseCommit used by the actual workspace-admission test.
      await execGit(['worktree', 'add', '-b', 'cos/test-audit', audit, prepared.baseSha], runtime);
      expect(await readFile(join(audit, 'common.txt'), 'utf8')).toBe('upstream content');
      await expect(readFile(join(audit, 'fork-only.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await execGit(['rev-parse', 'HEAD'], runtime)).stdout.trim()).toBe(runtimeHead);
      expect((await execGit(['status', '--porcelain'], runtime)).stdout).toBe('');
    } finally { await rm(root, { recursive: true, force: true }); }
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
  function gitMock({ dirt = '', remote = '', changes = 'M\0src/example.js\0', log = '[Resume] Add staged traversal\0Support stable transitions and preserve saves.\n\0' } = {}) {
    return vi.fn(async (args, cwd) => result(args[0] === 'symbolic-ref' ? cwd === '/runtime' ? 'portos' : assignedBranch
      : args[0] === 'rev-parse' ? head : args[0] === 'status' ? dirt : args[0] === 'remote' ? 'git@github.com:forker/repo.git' : args[0] === 'ls-remote' ? remote : args[0] === 'log' ? (args.includes('--format=%H') ? '' : log) : args.includes('--name-status') ? changes : args.includes('--shortstat') ? ' 1 file changed, 2 insertions(+), 1 deletion(-)\n' : ''));
  }
  it('pushes only exact SHA to the fork feature branch and verifies the exact upstream PR', async () => {
    const deps = dependencies({ git: gitMock() });
    const task = taskFor();
    task.description = '[Resume] Private task text should never be published';
    task.metadata.claimTarget = '17';
    task.metadata.model = 'queued-model';
    task.metadata.effort = 'max';
    task.metadata.reviewLoopReviewerModels = { claude: 'unused-reviewer' };
    const result = await publishContribution({ task, pin, workspacePath: '/isolated', agentId: 'agent-1', codingRun: { model: 'actual-model', effort: 'low' }, ...deps });
    expect(result).toMatchObject(receipt);
    expect(deps.git.mock.calls.find(([a]) => a[0] === 'push')[0]).toEqual([
      'push', '--no-follow-tags', '--recurse-submodules=no', 'origin', head + ':refs/heads/' + assignedBranch,
    ]);
    const createArgs = deps.gh.mock.calls[1][0];
    expect(createArgs).toEqual(expect.arrayContaining(['--repo', upstream.repoSpec, '--head', 'forker:' + assignedBranch, '--base', 'main', '--title', 'Add staged traversal']));
    const body = createArgs[createArgs.indexOf('--body') + 1];
    expect(body).toContain('Support stable transitions and preserve saves.');
    expect(body).toContain('Modified `src/example.js`');
    expect(body).toContain('Refs #17');
    expect(body).toContain('`git diff --check`: passed.');
    expect(body).toContain('not independently verified');
    expect(body).toContain('- Coding: `actual-model` (effort: `low`).');
    expect(body).not.toContain('queued-model');
    expect(body).not.toContain('unused-reviewer');
    expect(body).not.toContain('left open for upstream maintainer review');
    expect(body).not.toContain('Private task text');
    expect(body).not.toContain('[Resume]');
    expect(deps.git.mock.calls.findIndex(([a]) => a[0] === 'log')).toBeLessThan(deps.git.mock.calls.findIndex(([a]) => a[0] === 'push'));
    expect(deps.verify).toHaveBeenCalledWith(app, 42, expect.objectContaining({ expectedHeadSha: head, expectedHeadBranch: assignedBranch }));
  });
  it.each([{ dirt: ' M source.js' }, { remote: 'c'.repeat(40) + '\trefs/heads/' + assignedBranch }])('holds changed or dirty work without pushing', async (args) => {
    const deps = dependencies({ git: gitMock(args) });
    await expect(publishContribution({ task: taskFor(), pin, workspacePath: '/isolated', agentId: 'agent-1', ...deps })).rejects.toThrow();
    expect(deps.git.mock.calls.some(([a]) => a[0] === 'push')).toBe(false);
    expect(deps.gh.mock.calls.some(([a]) => a[0] === 'pr')).toBe(false);
  });
  it('accepts only the honest unchanged issue-only audit and its own checkpoint; never pushes or opens any PR', async () => {
    const task = taskFor();
    task.metadata.auditDispositionVersion = 1;
    const git = gitMock({ dirt: '?? .agent-audit-findings-agent-1.json' });
    const deps = dependencies({ git });
    const unchangedGit = vi.fn(async (args, cwd) => args[0] === 'rev-parse' ? result(base) : git(args, cwd));
    expect(await publishContribution({ task, pin: { ...pin, issueOnlyAudit: true }, workspacePath: '/isolated', agentId: 'agent-1', ...deps, git: unchangedGit })).toEqual({ empty: true, branch: assignedBranch });
    await expect(publishContribution({ task, pin: { ...pin, issueOnlyAudit: true }, workspacePath: '/isolated', agentId: 'agent-1', ...deps })).rejects.toThrow('Issue-only audit changed');
    await expect(publishContribution({ task, pin, workspacePath: '/isolated', agentId: 'agent-other', ...deps })).rejects.toThrow('uncommitted');
    expect([...git.mock.calls, ...unchangedGit.mock.calls].some(([args]) => args[0] === 'push')).toBe(false);
    expect(deps.gh).not.toHaveBeenCalled();
  });

  it('publishes fix-mode audits with their own untracked evidence checkpoint to upstream, never the fork PR base', async () => {
    const task = taskFor();
    task.metadata = { ...task.metadata, analysisType: 'security', auditDispositionVersion: 1 };
    const deps = dependencies({ git: gitMock({ dirt: '?? .agent-audit-findings-agent-1.json' }) });
    expect(await publishContribution({ task, pin, workspacePath: '/isolated', agentId: 'agent-1', ...deps })).toMatchObject(receipt);
    expect(deps.gh.mock.calls[1][0]).toEqual(expect.arrayContaining(['--repo', upstream.repoSpec, '--head', 'forker:' + assignedBranch, '--base', 'main']));
  });
  it('holds a committed local audit register before any push or PR mutation', async () => {
    const task = taskFor();
    task.metadata.auditDispositionVersion = 1;
    const baseGit = gitMock();
    const git = vi.fn(async (args, cwd) => args[0] === 'log' && args.includes('--format=%H') ? result(head) : baseGit(args, cwd));
    const deps = dependencies({ git });
    await expect(publishContribution({ task, pin, workspacePath: '/isolated', agentId: 'agent-1', ...deps })).rejects.toThrow('local evidence file');
    expect(git.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(deps.gh).not.toHaveBeenCalled();
  });
  it('revalidates current configuration before publishing fork head and before opening upstream PR', async () => {
    const deps = dependencies({ git: gitMock() });
    deps.getApp.mockResolvedValueOnce(app).mockResolvedValueOnce(app).mockResolvedValueOnce({ ...app, contributionMode: 'origin' });
    await expect(publishContribution({ task: taskFor(), pin, workspacePath: '/isolated', agentId: 'agent-1', ...deps })).rejects.toThrow('configuration changed');
    expect(deps.git.mock.calls.some(([args]) => args[0] === 'push')).toBe(true);
    expect(deps.gh.mock.calls.some(([args]) => args[0] === 'pr')).toBe(false);
  });
  it('holds a commit without any file changes before pushing or opening a PR', async () => {
    const deps = dependencies({ git: gitMock({ changes: '' }) });
    await expect(publishContribution({ task: taskFor(), pin, workspacePath: '/isolated', agentId: 'agent-1', ...deps })).rejects.toThrow('no committed file changes');
    expect(deps.git.mock.calls.some(([a]) => a[0] === 'push')).toBe(false);
    expect(deps.gh.mock.calls.some(([a]) => a[0] === 'pr')).toBe(false);
  });
  it('keeps the maintainer’s existing title and body when adding an exact follow-up', async () => {
    const previousHead = 'c'.repeat(40);
    const followUp = { ...receipt, headSha: previousHead };
    const deps = dependencies({
      git: gitMock({ remote: previousHead + '\trefs/heads/' + assignedBranch }),
      gh: vi.fn(async () => JSON.stringify([{ number: 42, head: { sha: previousHead }, title: 'Maintainer edit', body: 'Maintainer notes' }])),
    });
    await publishContribution({ task: taskFor(), pin: { ...pin, followUp }, workspacePath: '/isolated', agentId: 'agent-1', ...deps });
    expect(deps.gh).toHaveBeenCalledTimes(1);
    expect(deps.git.mock.calls.some(([a]) => a[0] === 'log')).toBe(false);
    expect(deps.git.mock.calls.some(([a]) => a[0] === 'push')).toBe(true);
  });
  it('recovers exact already-open PR without duplicate push/create', async () => {
    const deps = dependencies({ git: gitMock(), gh: vi.fn(async () => JSON.stringify([{ number: 42, head: { sha: head } }])) });
    await publishContribution({ task: taskFor(), pin, workspacePath: '/isolated', agentId: 'agent-1', ...deps });
    expect(deps.gh).toHaveBeenCalledTimes(1);
    expect(deps.git.mock.calls.some(([a]) => a[0] === 'push')).toBe(false);
    expect(deps.git.mock.calls.some(([a]) => a[0] === 'log')).toBe(false);
  });
});
