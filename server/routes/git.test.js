import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { describe, it, expect, vi, beforeEach, } from 'vitest';
import express from '../lib/http/index.js';
import { ServerError } from '../lib/http/serverError.js';
import { request } from '../lib/testHelper.js';
import gitRoutes from './git.js';

// Mock the git service modules — tests are guard-focused, not service-coverage.
vi.mock('../services/git/status.js', () => ({
  getStatus: vi.fn().mockResolvedValue({ files: [] }),
  getDiff: vi.fn().mockResolvedValue(''),
  stageFiles: vi.fn().mockResolvedValue(undefined),
  unstageFiles: vi.fn().mockResolvedValue(undefined),
  commit: vi.fn().mockResolvedValue({ sha: 'abc123' }),
  getGitInfo: vi.fn().mockResolvedValue({}),
  getBranches: vi.fn().mockResolvedValue([]),
  getBranchComparison: vi.fn().mockResolvedValue({}),
  getDefaultBranch: vi.fn().mockResolvedValue('main'),
}));
vi.mock('../services/git/sync.js', () => ({
  push: vi.fn().mockResolvedValue({ pushed: true }),
  updateBranches: vi.fn().mockResolvedValue({}),
  pushAll: vi.fn().mockResolvedValue({}),
  rebaseAndPushDefaultBranch: vi.fn().mockResolvedValue({ success: true }),
  checkout: vi.fn().mockResolvedValue({}),
  syncBranch: vi.fn().mockResolvedValue({}),
  getRemoteBranches: vi.fn().mockResolvedValue([]),
  mergeBranch: vi.fn().mockResolvedValue({}),
  checkoutRemoteBranch: vi.fn().mockResolvedValue({}),
}));
vi.mock('../services/git/cleanup.js', () => ({
  deleteMergedBranches: vi.fn().mockResolvedValue({}),
  deleteBranch: vi.fn().mockResolvedValue({}),
  resetToDefaultBranch: vi.fn().mockResolvedValue({}),
}));

vi.mock('../services/gitSubmodules.js', () => ({
  getSubmodules: vi.fn().mockResolvedValue([]),
  getSubmoduleOverview: vi.fn().mockResolvedValue({ submodules: [], defaultBranch: 'main' }),
  getSubmodulePaths: vi.fn().mockResolvedValue([]),
  updateSubmodule: vi.fn().mockResolvedValue({ newCommit: 'abc', committed: false }),
  commitSubmodulePointer: vi.fn().mockResolvedValue({ newCommit: 'abc', committed: true, outOfSync: false })
}));

vi.mock('../services/apps.js', () => ({
  getAppById: vi.fn()
}));

vi.mock('../services/cos/cosAgentLifecycle.js', () => ({
  getAgents: vi.fn().mockResolvedValue([])
}));

// Mock file metadata and symlink resolution while exercising the real allowlist.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    existsSync: vi.fn(),
    statSync: vi.fn(),
    realpathSync: vi.fn(path => path)
  };
});

import { existsSync, statSync, realpathSync } from 'node:fs';
import * as cosAgentLifecycleService from '../services/cos/cosAgentLifecycle.js';
import * as gitStatusService from '../services/git/status.js';
import * as gitSyncService from '../services/git/sync.js';
import * as gitCleanupService from '../services/git/cleanup.js';
const gitService = { ...gitStatusService, ...gitSyncService, ...gitCleanupService };
import * as gitSubmoduleService from '../services/gitSubmodules.js';

const OUTSIDE_PATH = process.platform === 'win32'
  ? resolve(`${process.env.SystemDrive || 'C:'}/Windows`)
  : '/etc';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/git', gitRoutes);
  // Minimal error handler so ServerError shapes propagate cleanly.
  app.use((err, _req, res, _next) => {
    res.status(err.status ?? 500).json({ error: err.message, code: err.code });
  });
  return app;
}

describe('git routes — workspace root validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('path outside allowed roots → 403', () => {
    it.each([
      ['POST /status', '/status', { path: '/etc/passwd' }],
      ['POST /diff', '/diff', { path: '/etc' }],
      ['POST /push', '/push', { path: '/etc' }],
      ['POST /rebase-push', '/rebase-push', { path: '/etc' }],
      ['POST /info', '/info', { path: '/etc' }],
      ['POST /branches', '/branches', { path: '/etc' }]
    ])('%s', async (_label, route, body) => {
      existsSync.mockReturnValue(true);
      statSync.mockReturnValue({ isDirectory: () => true });
      realpathSync.mockReturnValue(OUTSIDE_PATH);

      const app = makeApp();
      const res = await request(app).post(`/api/git${route}`).send(body);

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(res.body.error).toBe('path is outside allowed directories');
    });
  });

  describe('path outside allowed roots → 403 and no service call', () => {
    it.each([
      ['/stage', { path: '/etc', files: ['a.txt'] }, gitStatusService.stageFiles],
      ['/unstage', { path: '/etc', files: ['a.txt'] }, gitStatusService.unstageFiles],
      ['/commit', { path: '/etc', message: 'msg' }, gitStatusService.commit],
      ['/update-branches', { path: '/etc' }, gitSyncService.updateBranches],
      ['/branch-comparison', { path: '/etc', base: 'main', head: 'dev' }, gitStatusService.getBranchComparison],
      ['/push-all', { path: '/etc' }, gitSyncService.pushAll],
      ['/checkout', { path: '/etc', branch: 'main' }, gitSyncService.checkout],
      ['/sync', { path: '/etc' }, gitSyncService.syncBranch],
      ['/remote-branches', { path: '/etc' }, gitSyncService.getRemoteBranches],
      ['/merge', { path: '/etc', branch: 'feature' }, gitSyncService.mergeBranch],
      ['/checkout-remote', { path: '/etc', branch: 'feature' }, gitSyncService.checkoutRemoteBranch],
      ['/reset-to-default', { path: '/etc' }, gitCleanupService.resetToDefaultBranch],
      ['/cleanup-merged', { path: '/etc' }, gitCleanupService.deleteMergedBranches],
      ['/delete-branch', { path: '/etc', branch: 'feature/x', local: true }, gitCleanupService.deleteBranch]
    ])('POST %s', async (route, body, service) => {
      existsSync.mockReturnValue(true);
      statSync.mockReturnValue({ isDirectory: () => true });
      realpathSync.mockReturnValue(OUTSIDE_PATH);

      const res = await request(makeApp()).post(`/api/git${route}`).send(body);

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(service).not.toHaveBeenCalled();
    });
  });

  describe('path within allowed roots → handler reached (200)', () => {
    it.each([
      ['POST /status', '/status', { path: '/Users/me/project' }],
      ['POST /diff', '/diff', { path: '/Users/me/project' }],
      ['POST /push', '/push', { path: '/Users/me/project' }],
      ['POST /rebase-push', '/rebase-push', { path: '/Users/me/project' }],
      ['POST /info', '/info', { path: '/Users/me/project' }],
      ['POST /branches', '/branches', { path: '/Users/me/project' }]
    ])('%s', async (_label, route, body) => {
      existsSync.mockReturnValue(true);
      statSync.mockReturnValue({ isDirectory: () => true });
      realpathSync.mockReturnValue(join(homedir(), 'example-project'));

      const app = makeApp();
      const res = await request(app).post(`/api/git${route}`).send(body);

      expect(res.status).toBe(200);
    });
  });

  describe('missing / null path → 400', () => {
    it.each([
      ['POST /status', '/status'],
      ['POST /diff', '/diff'],
      ['POST /push', '/push']
    ])('%s', async (_label, route) => {
      const app = makeApp();
      const res = await request(app).post(`/api/git${route}`).send({});

      expect(res.status).toBe(400);
    });
  });

  it('path that does not exist → 400', async () => {
    existsSync.mockReturnValue(false);

    const app = makeApp();
    const res = await request(app)
      .post('/api/git/status')
      .send({ path: '/nonexistent/path' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_PATH');
  });
});

// Helper: configure the workspace mocks to allow a path through
function allowWorkspace() {
  existsSync.mockReturnValue(true);
  statSync.mockReturnValue({ isDirectory: () => true });
  realpathSync.mockReturnValue(join(homedir(), 'example-project'));
}

describe('git route refusals', () => {
  it.each([
    ['/merge', gitSyncService.mergeBranch, { branch: 'feature' }, 'GIT_MERGE_CONFLICT', { conflicted: ['example.txt'] }],
    ['/commit', gitStatusService.commit, { message: 'empty' }, 'GIT_COMMIT_FAILED'],
    ['/push', gitSyncService.push, {}, 'GIT_PUSH_FAILED'],
    ['/checkout', gitSyncService.checkout, { branch: 'missing' }, 'GIT_CHECKOUT_FAILED'],
    ['/checkout-remote', gitSyncService.checkoutRemoteBranch, { branch: 'missing' }, 'GIT_CHECKOUT_FAILED'],
    ['/stage', gitStatusService.stageFiles, { files: ['missing.txt'] }, 'GIT_STAGE_FAILED'],
    ['/unstage', gitStatusService.unstageFiles, { files: ['missing.txt'] }, 'GIT_UNSTAGE_FAILED'],
    ['/reset-to-default', gitCleanupService.resetToDefaultBranch, {}, 'GIT_RESET_FAILED'],
    ['/submodules/update', gitSubmoduleService.updateSubmodule, { path: 'lib/dep' }, 'GIT_SUBMODULE_UPDATE_FAILED'],
    ['/delete-branch', gitCleanupService.deleteBranch, { branch: 'feature/x', local: true }, 'PROTECTED_BRANCH'],
    ['/delete-branch', gitCleanupService.deleteBranch, { branch: 'feature/x', local: true }, 'CURRENT_BRANCH'],
    ['/delete-branch', gitCleanupService.deleteBranch, { branch: 'feature/x', local: true }, 'WORKTREE_BRANCH'],
    ['/delete-branch', gitCleanupService.deleteBranch, { branch: 'feature/x', local: true }, 'AGENT_BRANCH']
  ])('returns 409 without logging a route crash for %s', async (route, service, data, code, context) => {
    allowWorkspace();
    const logError = vi.spyOn(console, 'error');
    const message = 'Git refused the operation';
    service.mockRejectedValueOnce(new ServerError(message, { status: 409, code, context }));
    try {
      const res = await request(makeApp()).post(`/api/git${route}`).send({ path: '/example/project', ...data });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: message, code, ...(context && { context }) });
      expect(logError).not.toHaveBeenCalled();
    } finally {
      logError.mockRestore();
    }
  });

  it.each([
    ['/push', gitSyncService.push, {}],
    ['/push-all', gitSyncService.pushAll, {}],
    ['/sync', gitSyncService.syncBranch, {}],
    ['/submodules/update', gitSubmoduleService.updateSubmodule, { path: 'lib/dep' }],
  ])('answers 504 GIT_TIMEOUT when %s runs out of time', async (route, service, data) => {
    allowWorkspace();
    service.mockRejectedValueOnce(Object.assign(new Error('git command timed out after 30s'), { code: 'GIT_TIMEOUT' }));

    const res = await request(makeApp()).post(`/api/git${route}`).send({ path: '/example/project', ...data });

    expect(res.status).toBe(504);
    expect(res.body).toMatchObject({ error: 'git command timed out after 30s', code: 'GIT_TIMEOUT' });
  });
});

describe('git routes — active agent branch exclusion', () => {
  const WORKSPACE = '/Users/me/project';

  beforeEach(() => {
    vi.clearAllMocks();
    allowWorkspace();
  });

  describe('POST /api/git/cleanup-merged — active agent branches are passed to service', () => {
    it('passes the active agent worktreeBranch as an excludeBranches Set to deleteMergedBranches', async () => {
      cosAgentLifecycleService.getAgents.mockResolvedValue([
        { status: 'running', metadata: { worktreeBranch: 'feature/agent-work' } },
        { status: 'stopped', metadata: { worktreeBranch: 'feature/done-work' } },
      ]);
      gitService.deleteMergedBranches.mockResolvedValue({ deleted: [], protected: ['feature/agent-work'] });

      const app = makeApp();
      const res = await request(app)
        .post('/api/git/cleanup-merged')
        .send({ path: WORKSPACE });

      expect(res.status).toBe(200);
      expect(gitService.deleteMergedBranches).toHaveBeenCalledWith(
        WORKSPACE,
        expect.objectContaining({
          excludeBranches: expect.any(Set),
        })
      );
      const { excludeBranches } = gitService.deleteMergedBranches.mock.calls[0][1];
      // Running agent branch is excluded
      expect(excludeBranches.has('feature/agent-work')).toBe(true);
      // Stopped agent branch is NOT excluded (only running agents protect branches)
      expect(excludeBranches.has('feature/done-work')).toBe(false);
    });

    it('returns the worktree removal marker from the service unchanged', async () => {
      cosAgentLifecycleService.getAgents.mockResolvedValue([]);
      const deleted = [
        { name: 'feature/a', local: 'deleted', remote: null, worktree: 'removed' },
        { name: 'feature/b', local: 'deleted', remote: null }
      ];
      gitService.deleteMergedBranches.mockResolvedValue({ deleted });
      const res = await request(makeApp()).post('/api/git/cleanup-merged').send({ path: WORKSPACE });
      expect(res.status).toBe(200);
      expect(res.body.deleted).toEqual(deleted);
    });

    it('validates and forwards an explicit branch selection while retaining active-owner protection', async () => {
      cosAgentLifecycleService.getAgents.mockResolvedValue([{ status: 'running', metadata: { worktreeBranch: 'feature/live' } }]);
      gitService.deleteMergedBranches.mockResolvedValue({ deleted: [] });
      const res = await request(makeApp()).post('/api/git/cleanup-merged').send({ path: WORKSPACE, branches: ['feature/done'] });
      expect(res.status).toBe(200);
      expect(gitService.deleteMergedBranches).toHaveBeenCalledWith(WORKSPACE, expect.objectContaining({
        onlyBranches: new Set(['feature/done']), excludeBranches: new Set(['feature/live']), activeAgentIds: expect.any(Set),
      }));
    });
    it('rejects an unknown scope key instead of falling back to global cleanup', async () => {
      const res = await request(makeApp()).post('/api/git/cleanup-merged').send({ path: WORKSPACE, branch: 'feature/done' });
      expect(res.status).toBe(400);
      expect(gitService.deleteMergedBranches).not.toHaveBeenCalled();
    });
    it.each([[], ['--unsafe'], 'feature/done'])('refuses malformed or empty scope without calling cleanup: %j', async branches => {
      const res = await request(makeApp()).post('/api/git/cleanup-merged').send({ path: WORKSPACE, branches });
      expect(res.status).toBe(400);
      expect(gitService.deleteMergedBranches).not.toHaveBeenCalled();
    });
    it('passes an empty Set when no agents are running', async () => {
      cosAgentLifecycleService.getAgents.mockResolvedValue([]);
      gitService.deleteMergedBranches.mockResolvedValue({ deleted: [] });

      const app = makeApp();
      await request(app)
        .post('/api/git/cleanup-merged')
        .send({ path: WORKSPACE });

      const { excludeBranches } = gitService.deleteMergedBranches.mock.calls[0][1];
      expect(excludeBranches.size).toBe(0);
    });

    it('still passes an empty Set when getAgents rejects (catch guard)', async () => {
      cosAgentLifecycleService.getAgents.mockRejectedValue(new Error('service down'));
      gitService.deleteMergedBranches.mockResolvedValue({ deleted: [] });

      const app = makeApp();
      const res = await request(app)
        .post('/api/git/cleanup-merged')
        .send({ path: WORKSPACE });

      // Should not 500 — getAgents failure is swallowed via .catch(() => [])
      expect(res.status).toBe(200);
      const { excludeBranches, activeAgentIds } = gitService.deleteMergedBranches.mock.calls[0][1];
      expect(excludeBranches.size).toBe(0);
      // Cleanup now tears worktrees down, so an unreadable agent list must NOT
      // read as "nothing is running" — null makes the reaper hold every agent tree.
      expect(activeAgentIds).toBeNull();
    });

    it('protects running AND paused agent worktrees via activeAgentIds', async () => {
      cosAgentLifecycleService.getAgents.mockResolvedValue([
        { id: 'agent-running', status: 'running', metadata: { worktreeBranch: 'feature/agent-work' } },
        { id: 'agent-paused', status: 'paused' },
        { id: 'agent-done', status: 'completed' },
      ]);
      gitService.deleteMergedBranches.mockResolvedValue({ deleted: [] });

      const app = makeApp();
      await request(app)
        .post('/api/git/cleanup-merged')
        .send({ path: WORKSPACE });

      const { activeAgentIds } = gitService.deleteMergedBranches.mock.calls[0][1];
      expect(activeAgentIds.has('agent-running')).toBe(true);
      // A paused agent keeps its worktree as resume context.
      expect(activeAgentIds.has('agent-paused')).toBe(true);
      expect(activeAgentIds.has('agent-done')).toBe(false);
    });
  });

  describe('POST /api/git/delete-branch — active agent branches are excluded', () => {
    it.each([
      { local: 'false', remote: 'false' },
      { local: 1, remote: false },
      { local: false, remote: 1 },
    ])('rejects non-boolean deletion flags: %j', async (flags) => {
      const res = await request(makeApp()).post('/api/git/delete-branch')
        .send({ path: WORKSPACE, branch: 'feature/x', ...flags });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(gitService.deleteBranch).not.toHaveBeenCalled();
    });

    it.each([
      { local: true, remote: false },
      { local: false, remote: true },
      { local: true, remote: true },
    ])('passes boolean deletion flags: %j', async (flags) => {
      const res = await request(makeApp()).post('/api/git/delete-branch')
        .send({ path: WORKSPACE, branch: 'feature/x', ...flags });
      expect(res.status).toBe(200);
      expect(gitService.deleteBranch).toHaveBeenCalledWith(
        WORKSPACE, 'feature/x', expect.objectContaining(flags)
      );
    });

    it('passes an exact local ref pin and refuses malformed or remote pins', async () => {
      const expectedHead = 'a'.repeat(40);
      const response = await request(makeApp()).post('/api/git/delete-branch')
        .send({ path: WORKSPACE, branch: 'finished', local: true, expectedHead });
      expect(response.status).toBe(200);
      expect(gitService.deleteBranch).toHaveBeenCalledWith(WORKSPACE, 'finished',
        expect.objectContaining({ local: true, remote: false, expectedHead }));
      gitService.deleteBranch.mockClear();
      for (const flags of [{ local: true, expectedHead: 'short' }, { remote: true, expectedHead }]) {
        const rejected = await request(makeApp()).post('/api/git/delete-branch')
          .send({ path: WORKSPACE, branch: 'finished', ...flags });
        expect(rejected.status).toBe(400);
      }
      expect(gitService.deleteBranch).not.toHaveBeenCalled();
    });

    it('passes the active agent branches as excludeBranches to deleteBranch', async () => {
      cosAgentLifecycleService.getAgents.mockResolvedValue([
        { status: 'running', metadata: { worktreeBranch: 'feature/agent-active' } },
      ]);
      gitService.deleteBranch.mockResolvedValue({ branch: 'feature/other', results: { local: 'deleted' } });

      const app = makeApp();
      const res = await request(app)
        .post('/api/git/delete-branch')
        .send({ path: WORKSPACE, branch: 'feature/other', local: true });

      expect(res.status).toBe(200);
      expect(gitService.deleteBranch).toHaveBeenCalledWith(
        WORKSPACE,
        'feature/other',
        expect.objectContaining({
          excludeBranches: expect.any(Set),
        })
      );
      const { excludeBranches } = gitService.deleteBranch.mock.calls[0][2];
      expect(excludeBranches.has('feature/agent-active')).toBe(true);
    });

    it('returns 400 when branch param is missing', async () => {
      const app = makeApp();
      const res = await request(app)
        .post('/api/git/delete-branch')
        .send({ path: WORKSPACE, local: true });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(gitService.deleteBranch).not.toHaveBeenCalled();
    });

    it('returns 400 when neither local nor remote is true', async () => {
      const app = makeApp();
      const res = await request(app)
        .post('/api/git/delete-branch')
        .send({ path: WORKSPACE, branch: 'feature/x' });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(gitService.deleteBranch).not.toHaveBeenCalled();
    });
  });
});

describe('git routes — submodules', () => {
  const WORKSPACE = '/Users/me/project';

  beforeEach(() => {
    vi.clearAllMocks();
    allowWorkspace();
  });

  it('GET /submodules/status without repoPath reads the PortOS checkout', async () => {
    gitSubmoduleService.getSubmoduleOverview.mockResolvedValue({
      submodules: [{ path: 'lib/dep', name: 'dep' }],
      defaultBranch: 'main'
    });

    const app = makeApp();
    const res = await request(app).get('/api/git/submodules/status');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ submodules: [{ path: 'lib/dep', name: 'dep' }], defaultBranch: 'main' });
    // Undefined, not a string — the service falls back to the PortOS checkout.
    expect(gitSubmoduleService.getSubmoduleOverview).toHaveBeenCalledWith(undefined);
  });

  it('GET /submodules/status?repoPath scopes the read to that repo', async () => {
    const app = makeApp();
    const res = await request(app)
      .get(`/api/git/submodules/status?repoPath=${encodeURIComponent(WORKSPACE)}`);

    expect(res.status).toBe(200);
    expect(gitSubmoduleService.getSubmoduleOverview).toHaveBeenCalledWith(WORKSPACE);
  });

  it('GET /submodules/status rejects a repoPath outside allowed roots', async () => {
    realpathSync.mockReturnValue(OUTSIDE_PATH);

    const app = makeApp();
    const res = await request(app)
      .get('/api/git/submodules/status?repoPath=%2Fetc');

    expect(res.status).toBe(403);
    expect(gitSubmoduleService.getSubmoduleOverview).not.toHaveBeenCalled();
  });

  it('POST /submodules/update with commitOnly records the checkout pointer and does not update', async () => {
    gitSubmoduleService.commitSubmodulePointer.mockResolvedValue({ newCommit: 'def4567', committed: true, commitNote: 'committed on main', outOfSync: false });

    const res = await request(makeApp())
      .post('/api/git/submodules/update')
      .send({ path: 'lib/dep', repoPath: WORKSPACE, commitOnly: true });

    expect(res.status).toBe(200);
    expect(gitSubmoduleService.commitSubmodulePointer).toHaveBeenCalledWith('lib/dep', { repoPath: WORKSPACE });
    expect(gitSubmoduleService.updateSubmodule).not.toHaveBeenCalled();
  });

  it('POST /submodules/update forwards repoPath + commit and echoes the commit result', async () => {
    gitSubmoduleService.updateSubmodule.mockResolvedValue({
      newCommit: 'def4567',
      committed: true,
      commitSha: 'aaa1111',
      commitNote: 'committed on main',
      defaultBranch: 'main',
      currentBranch: 'main'
    });

    const app = makeApp();
    const res = await request(app)
      .post('/api/git/submodules/update')
      .send({ path: 'lib/dep', repoPath: WORKSPACE, commit: true });

    expect(res.status).toBe(200);
    expect(gitSubmoduleService.updateSubmodule).toHaveBeenCalledWith('lib/dep', { repoPath: WORKSPACE, commit: true });
    expect(res.body).toEqual({
      success: true,
      newCommit: 'def4567',
      committed: true,
      commitSha: 'aaa1111',
      commitNote: 'committed on main',
      defaultBranch: 'main',
      currentBranch: 'main'
    });
    // The service owns the known-submodule check; the route must not re-list.
    expect(gitSubmoduleService.getSubmodulePaths).not.toHaveBeenCalled();
  });

  it('POST /submodules/update defaults commit to false when the flag is absent', async () => {
    const app = makeApp();
    const res = await request(app)
      .post('/api/git/submodules/update')
      .send({ path: 'lib/dep' });

    expect(res.status).toBe(200);
    expect(gitSubmoduleService.updateSubmodule).toHaveBeenCalledWith('lib/dep', { repoPath: undefined, commit: false });
  });

  it('POST /submodules/update rejects a missing path with a 400', async () => {
    const app = makeApp();
    const res = await request(app).post('/api/git/submodules/update').send({});

    expect(res.status).toBe(400);
    expect(gitSubmoduleService.updateSubmodule).not.toHaveBeenCalled();
  });

  it('POST /submodules/update surfaces the service 400 for an unknown submodule path', async () => {
    gitSubmoduleService.updateSubmodule.mockRejectedValue(
      Object.assign(new Error('Unknown submodule path: lib/other'), { status: 400, code: 'VALIDATION_ERROR' })
    );

    const app = makeApp();
    const res = await request(app)
      .post('/api/git/submodules/update')
      .send({ path: 'lib/other', repoPath: WORKSPACE });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('POST /submodules/update rejects a repoPath outside allowed roots', async () => {
    realpathSync.mockReturnValue(OUTSIDE_PATH);

    const app = makeApp();
    const res = await request(app)
      .post('/api/git/submodules/update')
      .send({ path: 'lib/dep', repoPath: '/etc' });

    expect(res.status).toBe(403);
    expect(gitSubmoduleService.updateSubmodule).not.toHaveBeenCalled();
  });
});

describe('git routes — body validation (#9154)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    allowWorkspace();
  });

  const P = '/Users/me/project';

  it.each(['checkout', 'merge', 'checkout-remote', 'push', 'sync'])(
    'POST /%s rejects option-shaped, malformed, and non-string branches with 400 and no git call',
    async (route) => {
      for (const branch of ['-f', '--force', '--abort', '-B x', 'a..b', 'a b', {}, 5]) {
        const res = await request(makeApp()).post(`/api/git/${route}`).send({ path: P, branch });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('VALIDATION_ERROR');
      }
      expect(gitService[route === 'checkout-remote' ? 'checkoutRemoteBranch' : route === 'merge' ? 'mergeBranch' : route === 'sync' ? 'syncBranch' : route]).not.toHaveBeenCalled();
    }
  );

  it('POST /sync returns the checkout refusal for a non-current branch', async () => {
    const refusal = { success: false, pulled: false, pushed: false, error: 'Check out feature before syncing it.' };
    gitSyncService.syncBranch.mockResolvedValueOnce(refusal);

    const res = await request(makeApp()).post('/api/git/sync').send({ path: P, branch: 'feature' });

    expect(gitSyncService.syncBranch).toHaveBeenCalledWith(P, 'feature');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(refusal);
  });

  it('POST /branch-comparison rejects option-shaped base/head', async () => {
    for (const body of [{ base: '-f' }, { head: '--force' }, { base: 'a..b' }]) {
      const res = await request(makeApp()).post('/api/git/branch-comparison').send({ path: P, ...body });
      expect(res.status).toBe(400);
    }
    expect(gitService.getBranchComparison).not.toHaveBeenCalled();
  });

  it('accepts ordinary branch names', async () => {
    for (const branch of ['main', 'feature/foo-1', 'release/1.2.3']) {
      const res = await request(makeApp()).post('/api/git/checkout').send({ path: P, branch });
      expect(res.status).toBe(200);
      expect(gitService.checkout).toHaveBeenCalledWith(P, branch);
    }
  });

  it.each(['stage', 'unstage'])('POST /%s rejects non-array files with 400', async (route) => {
    for (const files of [5, 'a.js', [], [1], {}]) {
      const res = await request(makeApp()).post(`/api/git/${route}`).send({ path: P, files });
      expect(res.status).toBe(400);
    }
  });

  it('validateFilePaths failures surface as 400, not 500', async () => {
    const { validateFilePaths } = await import('../lib/gitArgs.js');
    gitService.stageFiles.mockImplementation(async (_d, files) => validateFilePaths(files));
    for (const files of [['../x'], ['/etc/passwd']]) {
      const res = await request(makeApp()).post('/api/git/stage').send({ path: P, files });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }
  });

  it.each([
    ['/diff', { staged: 'true' }],
    ['/diff', { staged: 1 }],
    ['/remote-branches', { force: 'false' }],
    ['/commit', { message: ['a'] }],
  ])('POST %s rejects wrongly typed %j', async (route, extra) => {
    const res = await request(makeApp()).post(`/api/git${route}`).send({ path: P, ...extra });
    expect(res.status).toBe(400);
  });
});
