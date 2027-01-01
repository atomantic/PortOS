import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';

vi.mock('../../../../services/apiGit.js', () => ({
  getGitInfo: vi.fn(),
  getBranches: vi.fn(),
  getRemoteBranches: vi.fn(),
  getBranchComparison: vi.fn(),
}));

import {
  getGitInfo,
  getBranches,
  getRemoteBranches,
  getBranchComparison,
} from '../../../../services/apiGit.js';
import useGitRepoData from './useGitRepoData';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  getGitInfo.mockResolvedValue({ isRepo: true, branch: 'main' });
  getBranches.mockResolvedValue({ branches: [{ name: 'main', current: true }] });
  getRemoteBranches.mockResolvedValue({ branches: [{ name: 'origin/main' }] });
  getBranchComparison.mockResolvedValue(null);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('useGitRepoData request-generation guards', () => {
  it('ignores stale initial git state when a faster local loadGitInfo completes first, while keeping un-superseded remote results', async () => {
    const staleGitInfo = deferred();
    const staleBranches = deferred();
    const slowRemote = deferred();

    getGitInfo.mockReturnValueOnce(staleGitInfo.promise);
    getBranches.mockReturnValueOnce(staleBranches.promise);
    getRemoteBranches.mockReturnValueOnce(slowRemote.promise);

    const { result } = renderHook(() => useGitRepoData('/srv/example-app'));
    expect(result.current.loading).toBe(true);
    expect(result.current.loadingRemote).toBe(true);

    const freshInfo = { isRepo: true, branch: 'main', originComparison: { ahead: 0, behind: 0 } };
    const freshBranches = [{ name: 'main', current: true }, { name: 'feat/fresh', current: false }];
    getGitInfo.mockResolvedValueOnce(freshInfo);
    getBranches.mockResolvedValueOnce({ branches: freshBranches });

    await act(async () => {
      await result.current.loadGitInfo();
    });

    expect(result.current.gitInfo).toEqual(freshInfo);
    expect(result.current.branches).toEqual(freshBranches);
    expect(result.current.loading).toBe(false);
    expect(result.current.loadingRemote).toBe(true);
    expect(result.current.sourceRefreshKey).toBe(1);

    await act(async () => {
      staleGitInfo.resolve({ isRepo: true, branch: 'stale-branch', baseBranch: 'main', devBranch: 'dev' });
      staleBranches.reject(new Error('stale branch read failed'));
      slowRemote.resolve({ branches: [{ name: 'origin/main' }] });
    });

    // Stale git info and branch error must not overwrite fresher post-mutation state.
    expect(result.current.gitInfo).toEqual(freshInfo);
    expect(result.current.branches).toEqual(freshBranches);
    expect(result.current.branchesError).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(getBranchComparison).not.toHaveBeenCalled();

    // The remote read was not superseded by includeRemote: false, so it settles cleanly.
    expect(result.current.remoteBranches).toEqual([{ name: 'origin/main' }]);
    expect(result.current.remoteBranchesError).toBeNull();
    expect(result.current.loadingRemote).toBe(false);
  });

  it('does not prematurely clear loading flags or surface errors when a superseded loadGitData settles first', async () => {
    const req1Info = deferred();
    const req1Branches = deferred();
    const req1Remote = deferred();
    const req2Info = deferred();
    const req2Branches = deferred();
    const req2Remote = deferred();

    getGitInfo
      .mockReturnValueOnce(req1Info.promise)
      .mockReturnValueOnce(req2Info.promise);
    getBranches
      .mockReturnValueOnce(req1Branches.promise)
      .mockReturnValueOnce(req2Branches.promise);
    getRemoteBranches
      .mockReturnValueOnce(req1Remote.promise)
      .mockReturnValueOnce(req2Remote.promise);

    const { result } = renderHook(() => useGitRepoData('/srv/example-app'));

    let req2Promise;
    await act(async () => {
      req2Promise = result.current.loadGitData({ includeRemote: true });
    });
    expect(result.current.loading).toBe(true);
    expect(result.current.loadingRemote).toBe(true);

    // Superseded req 1 finishes first with errors and stale info while req 2 is still in flight.
    await act(async () => {
      req1Info.resolve({ isRepo: true, branch: 'stale', baseBranch: 'main', devBranch: 'dev' });
      req1Branches.reject(new Error('stale branches error'));
      req1Remote.reject(new Error('stale remote error'));
    });

    expect(result.current.loading).toBe(true);
    expect(result.current.loadingRemote).toBe(true);
    expect(result.current.gitInfo).toBeNull();
    expect(result.current.branchesError).toBeNull();
    expect(result.current.remoteBranchesError).toBeNull();
    expect(getBranchComparison).not.toHaveBeenCalled();

    // Now req 2 resolves and applies cleanly.
    const freshInfo = { isRepo: true, branch: 'dev' };
    await act(async () => {
      req2Info.resolve(freshInfo);
      req2Branches.resolve({ branches: [{ name: 'dev', current: true }] });
      req2Remote.resolve({ branches: [{ name: 'origin/dev' }] });
      await req2Promise;
    });

    expect(result.current.loading).toBe(false);
    expect(result.current.loadingRemote).toBe(false);
    expect(result.current.gitInfo).toEqual(freshInfo);
    expect(result.current.branches).toEqual([{ name: 'dev', current: true }]);
    expect(result.current.remoteBranches).toEqual([{ name: 'origin/dev' }]);
    expect(result.current.branchesError).toBeNull();
    expect(result.current.remoteBranchesError).toBeNull();
  });

  it('ignores out-of-order loadRemoteBranches responses, errors, and loading clears', async () => {
    const { result } = renderHook(() => useGitRepoData('/srv/example-app'));
    await act(async () => {});
    expect(result.current.loadingRemote).toBe(false);

    const slowRemote = deferred();
    const fastRemote = deferred();
    getRemoteBranches
      .mockReturnValueOnce(slowRemote.promise)
      .mockReturnValueOnce(fastRemote.promise);

    let req1;
    let req2;
    await act(async () => {
      req1 = result.current.loadRemoteBranches({ force: true });
      req2 = result.current.loadRemoteBranches({ force: true });
    });
    expect(result.current.loadingRemote).toBe(true);

    // Newer req 2 resolves first with fresh branches.
    await act(async () => {
      fastRemote.resolve({ branches: [{ name: 'origin/fresh' }] });
      await req2;
    });
    expect(result.current.loadingRemote).toBe(false);
    expect(result.current.remoteBranches).toEqual([{ name: 'origin/fresh' }]);
    expect(result.current.remoteBranchesError).toBeNull();

    // Older req 1 fails later and must be ignored.
    await act(async () => {
      slowRemote.reject(new Error('stale remote failure'));
      await req1;
    });
    expect(result.current.loadingRemote).toBe(false);
    expect(result.current.remoteBranches).toEqual([{ name: 'origin/fresh' }]);
    expect(result.current.remoteBranchesError).toBeNull();

    // Also verify older req resolving while a newer req is still pending does not clear loadingRemote.
    const olderPending = deferred();
    const newerPending = deferred();
    getRemoteBranches
      .mockReturnValueOnce(olderPending.promise)
      .mockReturnValueOnce(newerPending.promise);

    let req3;
    let req4;
    await act(async () => {
      req3 = result.current.loadRemoteBranches({ force: true });
      req4 = result.current.loadRemoteBranches({ force: true });
    });
    expect(result.current.loadingRemote).toBe(true);

    await act(async () => {
      olderPending.resolve({ branches: [{ name: 'origin/stale' }] });
      await req3;
    });
    expect(result.current.loadingRemote).toBe(true);
    expect(result.current.remoteBranches).toEqual([{ name: 'origin/fresh' }]);

    await act(async () => {
      newerPending.resolve({ branches: [{ name: 'origin/newest' }] });
      await req4;
    });
    expect(result.current.loadingRemote).toBe(false);
    expect(result.current.remoteBranches).toEqual([{ name: 'origin/newest' }]);
  });

  it('drops a slow getBranchComparison when superseded before comparison resolves', async () => {
    const staleComparison = deferred();
    const freshComparison = { ahead: 0, commits: [] };

    getGitInfo
      .mockResolvedValueOnce({ isRepo: true, branch: 'stale-dev', baseBranch: 'main', devBranch: 'dev' })
      .mockResolvedValueOnce({ isRepo: true, branch: 'fresh-dev', baseBranch: 'main', devBranch: 'dev' });
    getBranchComparison
      .mockReturnValueOnce(staleComparison.promise)
      .mockResolvedValueOnce(freshComparison);

    const { result } = renderHook(() => useGitRepoData('/srv/example-app'));
    await act(async () => {});
    expect(getBranchComparison).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.loadGitData({ includeRemote: false });
    });
    expect(result.current.gitInfo).toMatchObject({ branch: 'fresh-dev' });
    expect(result.current.branchComparison).toEqual(freshComparison);
    expect(result.current.loading).toBe(false);

    await act(async () => {
      staleComparison.resolve({ ahead: 9, commits: [{ hash: '1111111' }] });
    });
    expect(result.current.gitInfo).toMatchObject({ branch: 'fresh-dev' });
    expect(result.current.branchComparison).toEqual(freshComparison);
  });

  it('invalidates in-flight requests when repoPath changes or the hook unmounts', async () => {
    const repoAInfo = deferred();
    const repoABranches = deferred();
    const repoARemote = deferred();

    getGitInfo.mockReturnValueOnce(repoAInfo.promise);
    getBranches.mockReturnValueOnce(repoABranches.promise);
    getRemoteBranches.mockReturnValueOnce(repoARemote.promise);

    const { result, rerender, unmount } = renderHook(
      ({ repoPath }) => useGitRepoData(repoPath),
      { initialProps: { repoPath: '/srv/repo-a' } },
    );

    const repoBInfo = { isRepo: true, branch: 'repo-b-main' };
    getGitInfo.mockResolvedValueOnce(repoBInfo);
    getBranches.mockResolvedValueOnce({ branches: [{ name: 'repo-b-main', current: true }] });
    getRemoteBranches.mockResolvedValueOnce({ branches: [{ name: 'origin/repo-b-main' }] });

    await act(async () => {
      rerender({ repoPath: '/srv/repo-b' });
    });

    expect(result.current.gitInfo).toEqual(repoBInfo);
    expect(result.current.branches).toEqual([{ name: 'repo-b-main', current: true }]);
    expect(result.current.remoteBranches).toEqual([{ name: 'origin/repo-b-main' }]);
    expect(result.current.loading).toBe(false);
    expect(result.current.loadingRemote).toBe(false);

    // Late responses for /srv/repo-a must not overwrite /srv/repo-b.
    await act(async () => {
      repoAInfo.resolve({ isRepo: true, branch: 'repo-a-stale' });
      repoABranches.resolve({ branches: [{ name: 'repo-a-stale', current: true }] });
      repoARemote.resolve({ branches: [{ name: 'origin/repo-a-stale' }] });
    });

    expect(result.current.gitInfo).toEqual(repoBInfo);
    expect(result.current.branches).toEqual([{ name: 'repo-b-main', current: true }]);
    expect(result.current.remoteBranches).toEqual([{ name: 'origin/repo-b-main' }]);

    // Unmount bumps generation counters so settling requests are ignored.
    const unmountInfo = deferred();
    getGitInfo.mockReturnValueOnce(unmountInfo.promise);
    act(() => {
      void result.current.loadGitInfo();
    });
    unmount();
    await act(async () => {
      unmountInfo.resolve({ isRepo: true, branch: 'after-unmount' });
    });
  });
});

describe('useGitRepoData failed and repository-switching reads', () => {
  const INFO = { isRepo: true, branch: 'dev', baseBranch: 'main', devBranch: 'dev' };
  const COMPARISON = { ahead: 2, stats: { insertions: 1, deletions: 0, files: 1 }, commits: [] };

  it('keeps the last good info and comparison when a re-read fails, and clears the error on recovery', async () => {
    getGitInfo.mockResolvedValue(INFO);
    getBranchComparison.mockResolvedValue(COMPARISON);
    const { result } = renderHook(() => useGitRepoData('/srv/example-app'));
    await waitFor(() => expect(result.current.gitInfo).toEqual(INFO));

    getGitInfo.mockRejectedValueOnce(new Error('git status timed out'));
    getBranches.mockResolvedValueOnce({ branches: [{ name: 'feat/new' }] });
    await act(async () => {
      await result.current.loadGitInfo();
    });

    expect(result.current.gitInfo).toEqual(INFO);
    expect(result.current.branchComparison).toEqual(COMPARISON);
    expect(result.current.gitInfoError).toEqual(new Error('git status timed out'));
    expect(result.current.branches).toEqual([{ name: 'feat/new' }]);
    expect(result.current.sourceRefreshKey).toBe(1);
    expect(result.current.loading).toBe(false);

    const recovered = { ...INFO, branch: 'recovered' };
    getGitInfo.mockResolvedValueOnce(recovered);
    await act(async () => {
      await result.current.loadGitInfo();
    });
    expect(result.current.gitInfo).toEqual(recovered);
    expect(result.current.gitInfoError).toBeNull();
  });

  it('reports a failed first read with no info, then loads it on retry', async () => {
    getGitInfo.mockRejectedValueOnce(new Error('boom'));
    const { result } = renderHook(() => useGitRepoData('/srv/example-app'));
    await waitFor(() => expect(result.current.gitInfoError).not.toBeNull());
    expect(result.current.gitInfo).toBeNull();
    expect(result.current.loading).toBe(false);

    getGitInfo.mockResolvedValueOnce(INFO);
    await act(async () => {
      await result.current.loadGitInfo();
    });
    expect(result.current.gitInfo).toEqual(INFO);
    expect(result.current.gitInfoError).toBeNull();
  });

  it('never commits the previous repository data on the render where repoPath changes, or when it is cleared', async () => {
    const committed = [];
    getGitInfo.mockResolvedValueOnce({ ...INFO, branch: 'repo-a' });
    getBranches.mockResolvedValueOnce({ branches: [{ name: 'repo-a-branch' }] });
    const { result, rerender } = renderHook(({ path }) => {
      const repo = useGitRepoData(path);
      useLayoutEffect(() => {
        committed.push({ path, gitInfo: repo.gitInfo, branches: repo.branches });
      });
      return repo;
    }, { initialProps: { path: '/srv/repo-a' } });
    await waitFor(() => expect(result.current.gitInfo?.branch).toBe('repo-a'));

    const repoB = deferred();
    getGitInfo.mockReturnValueOnce(repoB.promise);
    committed.length = 0;
    rerender({ path: '/srv/repo-b' });
    const bCommits = committed.filter((c) => c.path === '/srv/repo-b');
    expect(bCommits.length).toBeGreaterThan(0);
    for (const c of bCommits) {
      expect(c.gitInfo).toBeNull();
      expect(c.branches).toEqual([]);
    }
    expect(result.current.loading).toBe(true);

    rerender({ path: '' });
    expect(result.current.gitInfo).toBeNull();
    expect(result.current.branches).toEqual([]);
    expect(result.current.loading).toBe(false);
  });

  it('drops a read that was in flight for the previous repository when it settles after the switch', async () => {
    const staleInfo = deferred();
    getGitInfo.mockReturnValueOnce(staleInfo.promise);
    const { result, rerender } = renderHook(({ path }) => useGitRepoData(path), { initialProps: { path: '/srv/repo-a' } });

    getGitInfo.mockResolvedValueOnce({ ...INFO, branch: 'repo-b' });
    rerender({ path: '/srv/repo-b' });
    await waitFor(() => expect(result.current.gitInfo?.branch).toBe('repo-b'));

    await act(async () => {
      staleInfo.resolve({ ...INFO, branch: 'repo-a' });
    });
    expect(result.current.gitInfo?.branch).toBe('repo-b');
  });
});
