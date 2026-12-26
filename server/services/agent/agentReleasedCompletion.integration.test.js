/** A completed run's cleanup against real Git: what it may remove, and when it is tried again. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { destroyGitSandbox, makeGitSandbox } from '../../lib/gitTestRepo.js';
import { execGit } from '../../lib/execGit.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const fixture = vi.hoisted(() => ({ agents: {}, tasks: {}, pull: null, archived: [] }));
vi.mock('../../lib/paths.js', async original => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('portos-released-completion-') }));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'fixture-instance', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../cos/cos.js', () => ({ forceSpawnTask: vi.fn() }));
vi.mock('../domainUsage.js', () => ({ recordDomainUsage: async () => {} }));
vi.mock('../apps.js', () => ({ getAppById: async () => null, getActiveApps: async () => [] }));
vi.mock('../cos/cosEvents.js', async original => ({ ...await original(), emitLog: vi.fn(), cosEvents: { emit: vi.fn(), on: vi.fn() } }));
vi.mock('../cos/cosTaskStore.js', () => ({
  addTask: vi.fn(), updateTask: vi.fn(async () => ({})), reviveBlockedTask: vi.fn(),
  getTaskById: async id => fixture.tasks[id] || null, getAllTasks: async () => ({ user: { tasks: [] }, cos: { tasks: [] } }),
}));
vi.mock('../cos/cosState.js', async original => ({
  ...await original(), getConfig: async () => ({ archiveCompletedCodexChats: true }),
  loadState: async () => ({ agents: fixture.agents, stats: {} }), saveState: async state => { fixture.agents = state.agents; },
  withStateLock: work => work(), readAgentsStateForSafetyCheck: async () => ({ trusted: true, agents: fixture.agents }),
}));
vi.mock('../prProbe.js', async original => ({ ...await original(), readMergedPrTip: async () => fixture.pull?.prState === 'MERGED' ? fixture.pull.prHead : null,
  probePrForBranch: async () => fixture.pull || { readable: true, prState: null } }));
vi.mock('../forgeAuth.js', async original => ({ ...await original(), resolveForgeForRepo: async () => ({ cli: 'gh', env: null }) }));
vi.mock('../github/github.js', async original => ({ ...await original(), findPullRequestForBranch: async () => fixture.pull
  ? { status: 'found', url: fixture.pull.prUrl, number: fixture.pull.prNumber, detail: fixture.pull.prState, headRefOid: fixture.pull.prHead,
      headBranch: 'claim/issue-42', baseBranch: 'main', sameRepository: true, isDraft: false } : { status: 'unavailable' } }));
vi.mock('../../lib/gitRemote.js', async original => ({ ...await original(), readOriginRemoteUrl: async () => 'https://github.com/example/repo.git' }));
vi.mock('../git/sync.js', async original => {
  const sync = await original();
  return { ...sync, push: vi.fn(sync.push) };
});
vi.mock('../git/prs.js', async original => ({ ...await original(), suggestPRTitle: async () => 'Title', generatePRDescription: async () => 'Body', createPR: vi.fn() }));
vi.mock('../codexAppServer.js', () => ({ archivePortosCodexChat: async ({ binding }) => { fixture.archived.push(binding.token); return 'thread-example'; } }));

const { runAgentCompletionCleanup } = await import('./agentCompletionCleanup.js');
const { finishFollowUpSource, finishPendingCompletions, finishReleasedCompletion } = await import('./agentReleasedCompletion.js');
const { captureCompletedCheckouts } = await import('../completedCheckoutEvidence.js');
const { PATHS } = await import('../../lib/paths.js');
const { createPR } = await import('../git/prs.js');
const { push } = await import('../git/sync.js');
const { addTask } = await import('../cos/cosTaskStore.js');

describe('a completed run after its process released the checkout', () => {
  const id = 'agent-released';
  const branch = 'claim/issue-42';
  let sandbox, checkout, head;
  const git = async (args, cwd = sandbox.repo) => (await execGit(args, cwd)).stdout.trim();
  const refExists = async () => (await execGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], sandbox.repo, { ignoreExitCode: true })).exitCode === 0;
  const locked = async () => /^locked/m.test(await git(['worktree', 'list', '--porcelain']));
  const run = () => fixture.agents[id];

  /** The run ends: its record is stored, and cleanup makes its first attempt. */
  async function complete(kind, { success = true, metadata = {}, before } = {}) {
    checkout = kind === 'claim' ? join(sandbox.scratch, 'claim') : join(PATHS.worktrees, id);
    await mkdir(PATHS.worktrees, { recursive: true });
    await git(['worktree', 'add', '-b', branch, checkout, 'main']);
    await writeFile(join(checkout, 'work.txt'), 'the work\n');
    await git(['add', 'work.txt'], checkout);
    await git(['commit', '-m', 'The work'], checkout);
    head = await git(['rev-parse', 'HEAD'], checkout);
    await before?.();
    const task = { id: 'task-released', taskType: 'user', status: 'completed', metadata: { claimFlow: kind === 'claim', openPR: kind !== 'claim' } };
    fixture.tasks = { [task.id]: task };
    const agent = { id, taskId: task.id, status: 'running', startedAt: new Date(Date.now() - 60_000).toISOString(), output: [],
      metadata: { ...(kind === 'claim' ? { isWorktree: false, workspacePath: sandbox.repo, claimBranches: [branch] }
        : { isWorktree: true, workspacePath: checkout, sourceWorkspace: sandbox.repo, worktreeBranch: branch, prOpenedBy: 'agent-cli' }), ...metadata } };
    agent.metadata.completedCheckouts = await captureCompletedCheckouts(agent, { success: true, strict: true });
    fixture.agents = { [id]: { ...agent, status: 'completed', completedAt: new Date().toISOString(),
      result: { success, executionSuccess: success }, metadata: { ...agent.metadata, completionCleanup: { version: 1, status: 'pending', stages: {} } } } };
    const { storeCompletionData, completionReplayInput } = await import('./agentCompletionData.js');
    const stored = run();
    stored.metadata.completionCleanup.startedAt = stored.startedAt;
    stored.metadata.completionCleanup.replay = await storeCompletionData(stored, 'replay', completionReplayInput({ task, effectiveSuccess: success }));
    await runAgentCompletionCleanup({ agentId: id, task, agent: {}, effectiveSuccess: success, outputBuffer: '' });
  }
  const merge = async () => {
    await git(['push', 'origin', `${head}:refs/heads/main`]);
    fixture.pull = { readable: true, prState: 'MERGED', prHead: head, prUrl: 'https://github.com/example/repo/pull/42', prNumber: 42, mergedAt: new Date().toISOString() };
  };

  const pullRequest = (prState, prHead = head) => ({ readable: true, prState, prHead, prUrl: 'https://github.com/example/repo/pull/42', prNumber: 42 });
  /** Every event that replays a cleanup, twice, with the queued follow-up finishing each time. */
  const replayEverything = async () => {
    for (let round = 0; round < 2; round++) {
      await finishReleasedCompletion(id);
      for (const [task] of [...addTask.mock.calls]) await finishFollowUpSource(task);
      await finishPendingCompletions(async () => null, { mergedOnly: true });
      await finishPendingCompletions(async () => null);
    }
  };

  beforeEach(async () => {
    addTask.mockReset().mockResolvedValue(undefined);
    push.mockClear();
    createPR.mockReset().mockImplementation(async () => { fixture.pull = pullRequest('OPEN'); return { success: true, url: fixture.pull.prUrl, cli: 'gh' }; });
    Object.assign(fixture, { agents: {}, tasks: {}, pull: null, archived: [] });
    sandbox = await makeGitSandbox({ origin: true });
  });
  afterEach(async () => {
    if (existsSync(checkout)) await execGit(['worktree', 'remove', '--force', '--force', checkout], sandbox.repo, { ignoreExitCode: true });
    await destroyGitSandbox(sandbox?.scratch);
  });
  afterAll(cleanupTempDataRoots);

  it.each([['claim', true], ['claim', false], ['worktree', true], ['worktree', false]])(
    'keeps the branch, checkout and lock of a %s run that ends with unpushed commits (succeeded=%s)', async (kind, success) => {
      await complete(kind, { success });
      for (const lock of [false, true]) {
        if (lock) await git(['worktree', 'lock', checkout]);
        await finishReleasedCompletion(id);
        await finishPendingCompletions(async () => null);
        expect(await git(['rev-parse', `refs/heads/${branch}`])).toBe(head);
        expect(existsSync(join(checkout, 'work.txt'))).toBe(true);
        expect(await locked()).toBe(lock);
      }
      expect(await git(['ls-remote', '--heads', 'origin', branch])).toBe('');
      expect(run().metadata.mergedPullRequests).toBeUndefined();
    });

  it('keeps uncommitted work beside unpushed commits', async () => {
    await complete('worktree', { success: false });
    await writeFile(join(checkout, 'unfinished.txt'), 'keep me\n');
    await finishReleasedCompletion(id);
    await finishPendingCompletions(async () => null);
    expect(await git(['status', '--porcelain'], checkout)).toContain('?? unfinished.txt');
    expect(await refExists()).toBe(true);
  });

  it.each(['its process exits', 'PortOS restarts', 'its review follow-up completes'])('cleans a merged run whose checkout was still busy once %s', async when => {
    await complete('claim', { metadata: { instanceId: 'fixture-instance', codexArchiveBinding: { token: 'example-token' } } });
    await git(['worktree', 'lock', '--reason', 'process running', checkout]);
    await merge();
    await finishReleasedCompletion(id);
    expect(existsSync(checkout)).toBe(true);
    expect(run().metadata.completionCleanup.status).toBe('pending');
    expect(run().result.warnings).toEqual([expect.stringContaining(branch)]);
    expect(fixture.archived).toEqual([]);

    await git(['worktree', 'unlock', checkout]);
    if (when === 'its process exits') await finishReleasedCompletion(id);
    else if (when === 'its review follow-up completes') {
      await finishFollowUpSource({ metadata: { sourceAgentId: id } });
      expect(existsSync(checkout)).toBe(true);
      await finishFollowUpSource({ metadata: { reviewLoopFollowUp: true, sourceAgentId: id } });
    } else expect(await finishPendingCompletions(async () => null)).toEqual({ checked: 1 });
    expect(existsSync(checkout)).toBe(false);
    expect(await refExists()).toBe(false);
    expect(run().metadata.completionCleanup.status).toBe('completed');
    expect(run().result.warnings).toEqual([]);
    expect(run().metadata.mergedPullRequests).toEqual([expect.objectContaining({ branch, url: fixture.pull.prUrl, head })]);
    expect(fixture.archived).toEqual(['example-token']);
    expect(run().metadata.codexArchivedThreadId).toBe('thread-example');

    await finishReleasedCompletion(id);
    expect(fixture.archived).toEqual(['example-token']);
  });

  it('opens one pull request and queues one follow-up, however often the cleanup is replayed', async () => {
    await complete('worktree', { metadata: { prOpenedBy: 'portos' }, before: () => writeFile(join(checkout, 'unfinished.txt'), 'keep me\n') });
    await replayEverything();
    expect(await git(['status', '--porcelain'], checkout)).toContain('?? unfinished.txt');
    expect(run().result.warnings).toEqual([expect.stringContaining('is still open')]);

    await git(['push', 'origin', '--delete', branch]);
    await merge();
    await replayEverything();
    expect(createPR).toHaveBeenCalledTimes(1);
    expect(addTask).toHaveBeenCalledTimes(1);
    expect(await git(['ls-remote', '--heads', 'origin', branch])).toBe('');
    expect(existsSync(checkout)).toBe(false);
    expect(run().metadata.completionCleanup.status).toBe('completed');
  });

  it.each(['open PR', 'unreadable forge'])('retries a failed handoff after checkout removal with %s', async forge => {
    addTask.mockRejectedValueOnce(new Error('task store unavailable'));
    await complete('worktree', { metadata: { prOpenedBy: 'portos' } });
    const published = fixture.pull;
    expect(existsSync(checkout)).toBe(false);
    expect(run().metadata.publishedPrUrl).toBe(published.prUrl);
    expect(run().metadata.handedOffPrUrl).toBeUndefined();
    expect(run().metadata.completionCleanup.status).toBe('pending');
    expect(addTask).toHaveBeenCalledTimes(1);

    if (forge === 'unreadable forge') {
      fixture.pull = { readable: false };
      await finishReleasedCompletion(id);
      expect(run().metadata.completionCleanup.status).toBe('pending');
      expect(run().result.warnings).toEqual([expect.stringContaining('could not be read to finish handoff')]);
      expect(addTask).toHaveBeenCalledTimes(1);
      fixture.pull = published;
    }

    await replayEverything();
    expect(run().metadata.handedOffPrUrl).toBe(published.prUrl);
    expect(run().metadata.completionCleanup.status).toBe('completed');
    expect(addTask).toHaveBeenCalledTimes(2);
    expect(push).toHaveBeenCalledTimes(1);
    expect(createPR).toHaveBeenCalledTimes(1);
  });

  it.each([['OPEN', 1], ['MERGED', 0], ['CLOSED', 0]])('hands the %s pull request of a failed run to %i follow-up', async (prState, followUps) => {
    await complete('worktree', { success: false, before: () => { fixture.pull = pullRequest(prState, 'b'.repeat(40)); } });
    await replayEverything();
    expect(addTask).toHaveBeenCalledTimes(followUps);
    expect(await git(['rev-parse', `refs/heads/${branch}`])).toBe(head);
    expect(run().result.warnings).not.toEqual([]);
  });

  it('finishes a run in the periodic pass only once its pull request has merged', async () => {
    await complete('claim', { before: () => { fixture.pull = pullRequest('OPEN'); } });
    expect(await finishPendingCompletions(async () => null, { mergedOnly: true })).toEqual({ checked: 0 });
    expect(run().result.warnings).toEqual([expect.stringContaining(`${fixture.pull.prUrl} is still open`)]);
    await merge();
    expect(await finishPendingCompletions(async () => null, { mergedOnly: true })).toEqual({ checked: 1 });
    expect(existsSync(checkout)).toBe(false);
    expect(run().metadata.mergedPullRequests).toEqual([expect.objectContaining({ branch, head })]);
  });

  it('starts no cleanup while the daemon is paused', async () => {
    await complete('claim');
    await merge();
    expect(await finishPendingCompletions(async () => 'daemon paused')).toEqual({ checked: 0, skipReason: 'daemon paused' });
    expect(existsSync(checkout)).toBe(true);
  });

  it('does not credit a run with the earlier pull request of a reused branch', async () => {
    await complete('claim');
    fixture.pull = { readable: true, prState: 'MERGED', prHead: 'a'.repeat(40), prUrl: 'https://github.com/example/repo/pull/7', mergedAt: '2020-01-01T00:00:00Z' };
    await finishReleasedCompletion(id);
    expect(run().metadata.mergedPullRequests).toBeUndefined();
    expect(await refExists()).toBe(true);
  });
});
