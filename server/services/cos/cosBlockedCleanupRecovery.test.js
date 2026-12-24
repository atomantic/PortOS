import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('./cosTaskStore.js', () => ({ updateTask: vi.fn(async (_id, updates) => updates) }));

import { execGit } from '../../lib/execGit.js';
import { settleGoneCleanupRecoveries } from './cosBlockedCleanupRecovery.js';
import { updateTask } from './cosTaskStore.js';

const IDENTITY = ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false'];
const app = { id: 'example-app' };
let scratch;
let nextId = 0;

const recovery = (release, metadata = {}) => ({
  id: `sys-cleanup-${++nextId}`,
  status: 'blocked',
  metadata: {
    isRecovery: true,
    blockedCategory: 'task-recovery-exhausted',
    recoveryOrigin: { subsystem: 'repository-cleanup', parentAgentId: 'agent-parent', attempt: 1 },
    retirementReview: { appId: app.id, release },
    ...metadata,
  },
});
const getApp = async id => (id === app.id ? app : null);

beforeEach(async () => {
  vi.clearAllMocks();
  scratch = realpathSync(await mkdtemp(join(tmpdir(), 'portos-cleanup-recovery-')));
  app.repoPath = join(scratch, 'repo');
  await execGit(['init', '-b', 'main', app.repoPath], scratch);
  await writeFile(join(app.repoPath, 'README.md'), 'fixture\n');
  await execGit([...IDENTITY, 'add', 'README.md'], app.repoPath);
  await execGit([...IDENTITY, 'commit', '-m', 'init'], app.repoPath);
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('settleGoneCleanupRecoveries', () => {
  it('completes a recovery as moot once its checkout and branch are gone', async () => {
    const task = recovery({ branch: 'claim/issue-1', path: join(scratch, 'worktrees', 'gone'), head: 'a'.repeat(40) });
    const settled = await settleGoneCleanupRecoveries([task], getApp, Date.now());
    expect(settled).toEqual(new Set([task.id]));
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, { status: 'completed', metadata: {
      taskOutcome: 'moot', taskOutcomeNote: 'Checkout and branch claim/issue-1 are already gone.',
    } }, 'internal', expect.objectContaining({ expectedStatus: 'blocked', expectedTask: { metadata: task.metadata },
      recoveryOwner: { requireInactive: true } }));
  });

  it('keeps a recovery whose checkout is still present', async () => {
    const path = join(scratch, 'worktrees', 'held');
    await execGit(['worktree', 'add', '-b', 'claim/issue-2', path], app.repoPath);
    await settleGoneCleanupRecoveries([recovery({ branch: 'claim/issue-2', path, head: 'b'.repeat(40) })], getApp, Date.now());
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('keeps a recovery whose checkout is gone but whose branch remains', async () => {
    await execGit(['branch', 'claim/issue-3'], app.repoPath);
    const task = recovery({ branch: 'claim/issue-3', path: join(scratch, 'worktrees', 'gone'), head: 'c'.repeat(40) });
    await settleGoneCleanupRecoveries([task], getApp, Date.now());
    expect(updateTask).not.toHaveBeenCalled();
  });

  it.each([
    ['a user stop', { blockedCategory: 'user-terminated' }],
    ['a named blocker', { blocker: 'Keep this checkout' }],
    ['a task without a cleanup target', { retirementReview: undefined }],
    ['another recovery subsystem', { recoveryOrigin: { subsystem: 'delivery' } }],
  ])('leaves %s alone', async (_label, metadata) => {
    const task = recovery({ branch: 'claim/issue-4', path: join(scratch, 'worktrees', 'gone'), head: 'd'.repeat(40) }, metadata);
    await settleGoneCleanupRecoveries([task], getApp, Date.now());
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('rechecks a still-present target only after the interval', async () => {
    const path = join(scratch, 'worktrees', 'later');
    await execGit(['worktree', 'add', '-b', 'claim/issue-5', path], app.repoPath);
    const task = recovery({ branch: 'claim/issue-5', path, head: 'e'.repeat(40) });
    const start = Date.now();
    await settleGoneCleanupRecoveries([task], getApp, start);
    await execGit(['worktree', 'remove', path], app.repoPath);
    await execGit(['branch', '-D', 'claim/issue-5'], app.repoPath);
    await settleGoneCleanupRecoveries([task], getApp, start + 60_000);
    expect(updateTask).not.toHaveBeenCalled();
    await settleGoneCleanupRecoveries([task], getApp, start + 15 * 60_000);
    expect(updateTask).toHaveBeenCalledTimes(1);
  });
});
