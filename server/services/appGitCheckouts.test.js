import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./git/status.js', () => ({
  getGitInfo: vi.fn(),
  getBranches: vi.fn(),
}));
vi.mock('./managedAppRepositories.js', () => ({
  getManagedAppRepositorySources: vi.fn(),
}));

import { getGitInfo, getBranches } from './git/status.js';
import { getManagedAppRepositorySources } from './managedAppRepositories.js';
import {
  getAppGitCheckout,
  getAppGitCheckoutCached,
  invalidateAppGitCheckoutCache,
  clearAppGitCheckoutCache,
} from './appGitCheckouts.js';

const APP = {
  id: 'app-alpha',
  name: 'Alpha',
  repoPath: '/repos/alpha',
  pm2ProcessNames: ['alpha-web'],
};

const GIT_INFO = {
  isRepo: true,
  branch: 'main',
  baseBranch: 'main',
  status: { clean: true, files: [], staged: 0, unstaged: 0 },
  recentCommits: [{ hash: 'abc1234', message: 'initial', author: 'dev', date: '2026-01-01T00:00:00Z' }],
  pendingOperations: [],
};

const BRANCHES = [{ name: 'main', current: true, isDefault: true, tracking: 'origin/main', ahead: 0, behind: 0 }];
const REPO_SOURCES = { kind: 'managed-app', updateAvailable: false, updatePullsAll: true, sources: [{ id: 'primary', present: true }] };

beforeEach(() => {
  vi.clearAllMocks();
  clearAppGitCheckoutCache();
  getGitInfo.mockResolvedValue(GIT_INFO);
  getBranches.mockResolvedValue(BRANCHES);
  getManagedAppRepositorySources.mockResolvedValue(REPO_SOURCES);
});

describe('appGitCheckouts', () => {
  it('returns no-repo-path when the app has no configured repoPath', async () => {
    const result = await getAppGitCheckout({ id: 'app-empty', name: 'Empty', repoPath: '' });

    expect(result).toEqual({
      appId: 'app-empty',
      appName: 'Empty',
      repoPath: null,
      reason: 'no-repo-path',
      isRepo: false,
      gitInfo: null,
      branches: [],
      branchesError: null,
      repositorySources: null,
      repositorySourcesError: null,
      canRecoverWorldSave: false,
    });
    expect(getGitInfo).not.toHaveBeenCalled();
  });

  it('returns not-a-git-repo when gitInfo reports isRepo false', async () => {
    getGitInfo.mockResolvedValue({ isRepo: false });

    const result = await getAppGitCheckout(APP);

    expect(result).toMatchObject({
      appId: 'app-alpha',
      appName: 'Alpha',
      repoPath: '/repos/alpha',
      reason: 'not-a-git-repo',
      isRepo: false,
      branches: [],
      branchesError: null,
      canRecoverWorldSave: false,
    });
  });

  it('returns combined checkout info and sets canRecoverWorldSave for eidoverse-worlds', async () => {
    const eidoverse = { ...APP, pm2ProcessNames: ['eidoverse-worlds'] };

    const result = await getAppGitCheckout(eidoverse);

    expect(result).toEqual({
      appId: 'app-alpha',
      appName: 'Alpha',
      repoPath: '/repos/alpha',
      reason: 'ok',
      isRepo: true,
      gitInfo: GIT_INFO,
      branches: BRANCHES,
      branchesError: null,
      repositorySources: REPO_SOURCES,
      repositorySourcesError: null,
      canRecoverWorldSave: true,
    });
  });

  it('keeps local git status when branches or repository sources fail', async () => {
    getBranches.mockRejectedValue(new Error('branch read failed'));
    getManagedAppRepositorySources.mockRejectedValue(new Error('topology unavailable'));

    const result = await getAppGitCheckout(APP);

    expect(result).toMatchObject({
      reason: 'ok',
      isRepo: true,
      gitInfo: GIT_INFO,
      branches: [],
      branchesError: 'branch read failed',
      repositorySources: null,
      repositorySourcesError: 'topology unavailable',
    });
  });

  it('caches reads and bypasses cache on refresh or invalidation', async () => {
    await getAppGitCheckoutCached(APP);
    await getAppGitCheckoutCached(APP);
    expect(getGitInfo).toHaveBeenCalledTimes(1);

    await getAppGitCheckoutCached(APP, { refresh: true });
    expect(getGitInfo).toHaveBeenCalledTimes(2);

    invalidateAppGitCheckoutCache(APP);
    await getAppGitCheckoutCached(APP);
    expect(getGitInfo).toHaveBeenCalledTimes(3);
  });
});
