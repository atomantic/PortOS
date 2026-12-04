import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../apps.js', async (original) => ({ ...(await original()), getActiveApps: vi.fn(async () => []) }));
vi.mock('./cosTaskStore.js', async (original) => ({
  ...(await original()), updateTask: vi.fn(async (_id, updates) => updates),
}));
vi.mock('./cosAgentHistory.js', () => ({ getAgentsWithArchive: vi.fn(async () => []) }));

import { settleClosedBlockedUserClaims } from './cosBlockedImprovementTasks.js';
import { getActiveApps } from '../apps.js';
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
