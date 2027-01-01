import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../apps.js', async (original) => ({ ...(await original()), getActiveApps: vi.fn(async () => []) }));
vi.mock('./cosTaskStore.js', async (original) => ({
  ...(await original()), updateTask: vi.fn(async (_id, updates) => updates),
}));
vi.mock('./cosAgentHistory.js', () => ({ getAgentsWithArchive: vi.fn(async () => []) }));
vi.mock('./blockedClaimRetirementEvidence.js', () => ({ verifyRetiredBlockedClaim: vi.fn(async () => false) }));

import { settleClosedBlockedClaims, settleClosedBlockedUserClaims, settleClosedWithheldReviews } from './cosBlockedImprovementTasks.js';
import { getActiveApps } from '../apps.js';
import { verifyRetiredBlockedClaim } from './blockedClaimRetirementEvidence.js';
import { updateTask } from './cosTaskStore.js';
import * as workTracker from '../../lib/workTracker.js';
import * as github from '../github/github.js';
import * as forgeExecOptions from '../forgeExecOptions.js';

const app = { id: 'example-app', name: 'Example App', repoPath: '/example/repo' };
const repo = 'github.com/example/repo';
let issueStates;
let readIssue;
let nextId = 0;

// A pinned claim from the Issues page: a user task with no improvement type.
const userClaim = (metadata = {}) => ({
  id: `task-user-claim-${++nextId}`,
  status: 'blocked',
  description: 'Next for Example App — claim GitHub Issues item 123 and ship it',
  metadata: { app: app.id, claimFlow: true, claimTarget: '123', blockedCategory: 'task-recovery-exhausted',
    blockedIssues: [{ number: 123, repo }], ...metadata },
});
const run = (...tasks) => settleClosedBlockedUserClaims({ grouped: { blocked: tasks } }, Date.now());

beforeEach(() => {
  vi.clearAllMocks();
  getActiveApps.mockResolvedValue([app]);
  issueStates = { 123: 'CLOSED' };
  vi.spyOn(workTracker, 'resolveAppForgeTarget').mockResolvedValue({ tracker: 'github',
    target: { forge: 'github', webHost: 'github.com', fullName: 'example/repo', repoSpec: repo } });
  vi.spyOn(forgeExecOptions, 'resolveForgeExecOptions').mockResolvedValue({ cwd: app.repoPath });
  readIssue = vi.spyOn(github, 'execGh').mockImplementation(async ([, , issue]) =>
    JSON.stringify({ number: Number(issue), state: issueStates[issue] }));
});

afterEach(() => vi.restoreAllMocks());

describe('settleClosedBlockedUserClaims', () => {
  it('completes a blocked user claim as moot in the user store once its issue closes', async () => {
    const task = userClaim();
    const settled = await run(task);
    expect(settled).toEqual(new Set([task.id]));
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, { status: 'completed', metadata: {
      taskOutcome: 'moot', taskOutcomeNote: 'Issue #123 is closed.',
    } }, 'user', expect.objectContaining({ expectedStatus: 'blocked', expectedTask: { metadata: task.metadata },
      recoveryOwner: { requireInactive: true } }));
  });

  it('settles a claim that blocked before any agent ran (checkout provisioning refused)', async () => {
    const task = userClaim({ blockedCategory: 'worktree-failed' });
    await run(task);
    expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'completed' }), 'user', expect.any(Object));
  });

  it('keeps the claim blocked while its issue is open', async () => {
    issueStates[123] = 'OPEN';
    await run(userClaim());
    expect(readIssue).toHaveBeenCalledTimes(1);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it.each([
    ['a user stop', { blockedCategory: 'user-terminated' }],
    ['a GitHub CI wait', { blockedCategory: 'task-blocked-wait' }],
    ['a named blocker', { blocker: 'Waiting on credentials' }],
    ['an agent pause', { blockedCategory: 'agent-paused' }],
  ])('leaves %s alone', async (_label, metadata) => {
    await run(userClaim(metadata));
    expect(readIssue).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('ignores user tasks that are not claims', async () => {
    const task = userClaim();
    delete task.metadata.claimFlow;
    await run(task);
    expect(getActiveApps).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });
});

describe('settleClosedBlockedClaims timed internal coordinator', () => {
  const runTimed = task => settleClosedBlockedClaims([task], new Map([[app.id, app]]), Date.now());
  it('settles a closed claim after verified checkout/ref retirement rather than waiting for a retry', async () => {
    const task = userClaim({ blockedCategory: 'task-blocked-wait' });
    verifyRetiredBlockedClaim.mockResolvedValueOnce(true);
    expect(await runTimed(task)).toEqual(new Set([task.id]));
    expect(updateTask).toHaveBeenCalledWith(task.id, { status: 'completed', metadata: { taskOutcome: 'moot',
      taskOutcomeNote: expect.stringContaining('Historical claims were merged') } }, 'internal',
    expect.objectContaining({ expectedStatus: 'blocked', recoveryOwner: { requireInactive: true } }));
  });
  it('settles an exhausted auto-claim after its complete work was independently delivered and retired', async () => {
    const task = userClaim({ deliveryDecisionAgentId: 'agent-original', taskOutcome: { status: 'blocked' } });
    verifyRetiredBlockedClaim.mockResolvedValueOnce(true);
    expect(await runTimed(task)).toEqual(new Set([task.id]));
    expect(verifyRetiredBlockedClaim).toHaveBeenCalledExactlyOnceWith(task, app, task.metadata.blockedIssues);
    expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'completed' }), 'internal', expect.anything());
  });
  it('settles a generic approval-held claim only after independently verified delivery and retirement', async () => {
    const task = userClaim({ blockedCategory: 'task-approval', deliveryDecisionAgentId: 'agent-original',
      taskOutcome: { status: 'blocked', recovery: { mode: 'approval' } } });
    verifyRetiredBlockedClaim.mockResolvedValueOnce(true);
    expect(await runTimed(task)).toEqual(new Set([task.id]));
    expect(verifyRetiredBlockedClaim).toHaveBeenCalledExactlyOnceWith(task, app, task.metadata.blockedIssues);
    expect(updateTask).toHaveBeenCalledWith(task.id, { status: 'completed', metadata: { taskOutcome: 'moot',
      taskOutcomeNote: expect.stringContaining('no permission was granted') } }, 'internal', expect.anything());
  });
  it('does not settle an open approval-held claim or one with retained work', async () => {
    const meta = { blockedCategory: 'task-approval', deliveryDecisionAgentId: 'agent-original',
      taskOutcome: { status: 'blocked', recovery: { mode: 'approval' } } };
    issueStates[123] = 'OPEN';
    expect(await runTimed(userClaim(meta))).toEqual(new Set());
    expect(verifyRetiredBlockedClaim).not.toHaveBeenCalled();
    issueStates[123] = 'CLOSED';
    verifyRetiredBlockedClaim.mockResolvedValueOnce(false);
    expect(await runTimed(userClaim(meta))).toEqual(new Set());
    expect(updateTask).not.toHaveBeenCalled();
  });
  it('does not settle a coded approval prerequisite or an explicit operator hold', async () => {
    const base = { blockedCategory: 'task-approval', deliveryDecisionAgentId: 'agent-original' };
    await runTimed(userClaim({ ...base, taskOutcome: { status: 'blocked', recovery: { mode: 'approval', code: 'example-credential' } } }));
    await runTimed(userClaim({ ...base, blocker: 'Operator stopped the task',
      taskOutcome: { status: 'blocked', recovery: { mode: 'approval' } } }));
    expect(readIssue).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });
  it('does not settle a timed claim whose checkout or delivery has not been verified', async () => {
    const task = userClaim({ blockedCategory: 'task-blocked-wait' });
    verifyRetiredBlockedClaim.mockResolvedValueOnce(false);
    expect(await runTimed(task)).toEqual(new Set());
    expect(updateTask).not.toHaveBeenCalled();
  });
  it.each([{ githubCiWait: { sourceAgentId: 'owner' } }, { taskOutcome: { recovery: { mode: 'approval' } } }, { prCompletion: 'leave-open' }])('preserves an existing delivery or human hold %o', async metadata => {
    await runTimed(userClaim({ blockedCategory: 'task-blocked-wait', ...metadata }));
    await runTimed(userClaim({ blockedCategory: 'task-recovery-exhausted', deliveryDecisionAgentId: 'agent-original',
      taskOutcome: { status: 'blocked' }, ...metadata }));
    expect(readIssue).not.toHaveBeenCalled();
    expect(verifyRetiredBlockedClaim).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });
});

describe('settleClosedWithheldReviews', () => {
  let nextNumber = 1001;
  const headRefOid = 'a'.repeat(40);
  function review() {
    const number = nextNumber++;
    const url = `https://github.com/example/repo/pull/${number}`;
    const report = { number, url, headRefOid, safe: false, passed: false };
    return { id: `sys-review-${number}`, status: 'blocked', metadata: {
      app: app.id, analysisType: 'pr-reviewer', blockedCategory: 'public-review-no-cleared-prs',
      pipeline: { currentStage: 1, sweepPullRequest: number, securityScan: {
        completed: true, status: 'findings', noActionsTaken: true, safePrCount: 0,
        repoFullName: 'example/repo', defaultBranch: 'main', reports: [report],
      } },
    } };
  }

  function forge(task, state, overrides = {}) {
    const report = task.metadata.pipeline.securityScan.reports[0];
    const { number, url } = report;
    readIssue.mockResolvedValueOnce(JSON.stringify({ number, url, headRefOid, state, baseRefName: 'main', ...overrides }));
  }

  const settle = (...tasks) => settleClosedWithheldReviews(tasks, new Map([[app.id, app]]), Date.now());

  it.each(['MERGED', 'CLOSED'])('settles an unchanged %s head without writing over the guard receipt', async state => {
    const task = review();
    forge(task, state);
    expect(await settle(task, { ...task, id: 'old-duplicate-review' })).toEqual(new Set([task.id, 'old-duplicate-review']));
    expect(readIssue).toHaveBeenCalledTimes(1);
    expect(readIssue).toHaveBeenCalledWith([
      'pr', 'view', String(task.metadata.pipeline.sweepPullRequest), '--repo', repo, '--json', 'number,state,url,headRefOid,baseRefName',
    ], 10_000, { cwd: app.repoPath });
    expect(updateTask).toHaveBeenCalledWith(task.id, {
      status: 'completed', metadata: { taskOutcome: 'withheld', taskOutcomeNote: expect.stringContaining('no review was posted') },
    }, 'internal', expect.objectContaining({ expectedStatus: 'blocked', expectedTask: { metadata: task.metadata },
      recoveryOwner: { requireInactive: true }, suppressCompletionWake: true }));
  });

  it.each([
    ['open', 'OPEN', {}],
    ['changed head', 'MERGED', { headRefOid: 'b'.repeat(40) }],
    ['changed target', 'MERGED', { url: 'https://github.com/other/repo/pull/1' }],
    ['changed base', 'CLOSED', { baseRefName: 'release' }],
  ])('does not settle a record with %s evidence or immediately reread it', async (_label, state, overrides) => {
    const task = review();
    forge(task, state, overrides);
    expect(await settle(task)).toEqual(new Set());
    expect(await settle(task)).toEqual(new Set());
    expect(readIssue).toHaveBeenCalledTimes(1);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('leaves a task alone if its version changed or an owner appeared before completion', async () => {
    const task = review();
    forge(task, 'MERGED');
    updateTask.mockResolvedValueOnce({ status: 'blocked', statusChanged: true });
    expect(await settle(task)).toEqual(new Set());
  });

  it('retains one failed write without aborting settlement of another record', async () => {
    const task = review();
    forge(task, 'MERGED');
    updateTask.mockRejectedValueOnce(new Error('fixture persistence failure'));
    expect(await settle(task, { ...task, id: 'second-review' })).toEqual(new Set(['second-review']));
  });

  it('does not make a forge call for an inconsistent scan binding', async () => {
    const task = review();
    task.metadata.targetPullRequest = task.metadata.pipeline.sweepPullRequest + 1;
    expect(await settle(task)).toEqual(new Set());
    expect(readIssue).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('does not settle on a forge outage or a changed app repository', async () => {
    const task = review();
    readIssue.mockRejectedValueOnce(new Error('unavailable'));
    expect(await settle(task)).toEqual(new Set());
    workTracker.resolveAppForgeTarget.mockResolvedValueOnce({ tracker: 'github', target: { forge: 'github',
      webHost: 'github.com', fullName: 'other/repo', repoSpec: 'github.com/other/repo' } });
    expect(await settle(review())).toEqual(new Set());
    expect(readIssue).toHaveBeenCalledTimes(1);
    expect(updateTask).not.toHaveBeenCalled();
  });
});
