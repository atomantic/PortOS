import { beforeEach, describe, expect, it, vi } from 'vitest';

// The pending-owner gate is private, so these drive it through `verifyRunBranches`.
vi.mock('../../lib/gitRepositoryIdentity.js', () => ({ readGitCommonDirectory: vi.fn() }));
vi.mock('../investigationTaskProducer.js', () => ({ readAllTasksFlat: vi.fn() }));
vi.mock('../apps.js', () => ({ getAppById: vi.fn() }));
vi.mock('../mergeQueue.js', () => ({ readPendingMergePrs: vi.fn() }));
// An unreadable inventory stops an unowned run at the very next gate.
vi.mock('../worktreeManager.js', () => ({ listWorktrees: vi.fn(async () => { throw new Error('unreadable'); }) }));
vi.mock('../cos/cosTaskStore.js', () => ({ getTaskById: vi.fn() }));
vi.mock('../cos/cosEvents.js', () => ({ emitLog: vi.fn() }));
vi.mock('../cos/cosClaimOwnership.js', () => ({ readClaimOwnershipAgents: vi.fn() }));
vi.mock('../branchReconcile.js', () => ({ listRemoteHeads: vi.fn() }));
vi.mock('./agentRepoStateRecoveryTask.js', () => ({ fileDivergenceRecovery: vi.fn() }));

import { verifyRunBranches } from './agentBranchVerification.js';
import { readGitCommonDirectory } from '../../lib/gitRepositoryIdentity.js';
import { readAllTasksFlat } from '../investigationTaskProducer.js';
import { getAppById } from '../apps.js';
import { readPendingMergePrs } from '../mergeQueue.js';

const BRANCH = 'claim/issue-1';
const apps = {
  'app-a': { id: 'app-a', repoPath: '/repos/a' },
  'app-alias': { id: 'app-alias', repoPath: '/repos/a-linked' },
  'app-b': { id: 'app-b', repoPath: '/repos/b' },
};
const commons = { '/repos/a': '/repos/a/.git', '/repos/a-linked': '/repos/a/.git', '/repos/b': '/repos/b/.git' };
const owner = (overrides = {}, metadata = {}) => ({ id: 'task-owner', status: 'pending', ...overrides,
  metadata: { app: 'app-a', existingBranch: BRANCH, ...metadata } });

const recordCleanup = vi.fn();
const verify = ({ result, taskApp = 'app-a' } = {}) => verifyRunBranches({
  agentId: 'agent-1', success: true, recordCleanup,
  task: { id: 'task-1', metadata: { app: taskApp } },
  agentState: { result, metadata: { isWorktree: true, worktreeBranch: BRANCH, sourceWorkspace: '/repos/a', workspacePath: '/trees/1' } },
});

const expectUnreadable = async () => {
  expect(await verify()).toMatchObject({ verified: false, skipReason: 'gate-unreadable' });
  expect(recordCleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'blocked', reason: 'ownership-unreadable' }));
};
const expectOwned = async options => {
  expect(await verify(options)).toMatchObject({ skipReason: 'follow-up-pending' });
  expect(recordCleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'pending', reason: 'existing-completion-owner' }));
};
const expectUnowned = async options => {
  expect(await verify(options)).toMatchObject({ skipReason: 'checkout-inventory-unavailable' });
};

beforeEach(() => {
  vi.clearAllMocks();
  readAllTasksFlat.mockResolvedValue([]);
  readGitCommonDirectory.mockImplementation(async path => commons[path] ?? null);
  getAppById.mockImplementation(async id => apps[id] ?? null);
  readPendingMergePrs.mockReturnValue([]);
});

describe('pending-owner gate fails closed', () => {
  it('holds the branch when the task store is unreadable', async () => {
    readAllTasksFlat.mockRejectedValue(new Error('unreadable'));
    await expectUnreadable();
  });

  it.each([
    ['the source repository has no git common directory', () => readGitCommonDirectory.mockResolvedValue(null), owner()],
    ['the owning task names no app', () => {}, owner({}, { app: undefined })],
    ['the owning app is unknown', () => {}, owner({}, { app: 'app-gone' })],
    ['the owning app cannot be read', () => getAppById.mockImplementation(async id => {
      if (id === 'app-b') throw new Error('unreadable');
      return apps[id];
    }), owner({}, { app: 'app-b' })],
  ])('holds the branch when %s', async (_name, arrange, candidate) => {
    readAllTasksFlat.mockResolvedValue([candidate]);
    arrange();
    await expectUnreadable();
  });

  it('holds the branch when pending merges are not a list', async () => {
    readPendingMergePrs.mockReturnValue(null);
    await expectUnreadable();
  });
});

describe('pending-owner matching', () => {
  it.each(['pending', 'in_progress', 'blocked', 'challenged'])('counts a %s task targeting the branch', async status => {
    readAllTasksFlat.mockResolvedValue([owner({ status })]);
    await expectOwned();
  });

  it.each([
    ['finished', owner({ status: 'completed' })],
    ['on another branch', owner({}, { existingBranch: 'claim/issue-2' })],
    ['in another repository', owner({}, { app: 'app-b' })],
  ])('ignores a task that is %s', async (_name, candidate) => {
    readAllTasksFlat.mockResolvedValue([candidate]);
    await expectUnowned();
  });

  it('matches a different app ID that shares the repository', async () => {
    readAllTasksFlat.mockResolvedValue([owner({ id: 'task-other' }, { app: 'app-b' }), owner({}, { app: 'app-alias' })]);
    await expectOwned();
  });

  it.each([
    [[{ prBranch: BRANCH }], expectOwned],
    [[{ prBranch: 'claim/issue-2' }, null], expectUnowned],
  ])('reads pending merges %j', async (pending, expectation) => {
    readPendingMergePrs.mockReturnValue(pending);
    await expectation();
  });

  it('needs no pending merges for a task without an app', async () => {
    readPendingMergePrs.mockReturnValue(null);
    await expectUnowned({ taskApp: null });
  });
});

describe('cleanup owner self-exclusion', () => {
  const self = (metadata = {}) => owner({ id: 'task-1' },
    { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-1', ...metadata });

  it('does not let the pending cleanup own its own branch', async () => {
    readAllTasksFlat.mockResolvedValue([self()]);
    await expectUnowned({ result: { cleanupPending: true } });
  });

  it.each([
    ['no cleanup is pending', self(), undefined],
    ['another run holds the recovery', self({ deliveryRecoveryAgentId: 'agent-2' }), { cleanupPending: true }],
    ['the task is no longer cleanup-only', self({ deliveryRecovery: undefined }), { cleanupPending: true }],
    ['another task targets the branch', owner({ id: 'task-2' }, self().metadata), { cleanupPending: true }],
  ])('still counts it when %s', async (_name, candidate, result) => {
    readAllTasksFlat.mockResolvedValue([candidate]);
    await expectOwned({ result });
  });
});
