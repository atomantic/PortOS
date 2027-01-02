/**
 * Aggregated git checkout inspection for managed apps with short per-app caching.
 *
 * Combines local git status/branches with managed repository topology so the
 * cross-app Git Checkouts view can render every app card in one batch request
 * while keeping local status visible if branch or remote topology reads fail.
 */

import { getGitInfo, getBranches } from './git/status.js';
import { getManagedAppRepositorySources } from './managedAppRepositories.js';
import { createForgeListCache } from '../lib/github/forgeListCache.js';

const GIT_CHECKOUT_CACHE_TTL_MS = 15_000;
const GIT_CHECKOUT_CACHE_SWR_MS = 60_000;

const checkoutCache = createForgeListCache({
  ttlMs: GIT_CHECKOUT_CACHE_TTL_MS,
  staleWhileRevalidateMs: GIT_CHECKOUT_CACHE_SWR_MS,
});

const cacheKeyFor = (app) => `${app.id}:${app.repoPath || ''}`;

export async function getAppGitCheckout(app) {
  const canRecoverWorldSave = Boolean(app?.pm2ProcessNames?.includes('eidoverse-worlds'));
  if (!app?.repoPath || typeof app.repoPath !== 'string' || !app.repoPath.trim()) {
    return {
      appId: app.id,
      appName: app.name,
      repoPath: null,
      reason: 'no-repo-path',
      isRepo: false,
      gitInfo: null,
      branches: [],
      branchesError: null,
      repositorySources: null,
      repositorySourcesError: null,
      canRecoverWorldSave,
    };
  }

  let branchesError = null;
  let repositorySourcesError = null;

  const [gitInfo, branches, repositorySources] = await Promise.all([
    getGitInfo(app.repoPath),
    getBranches(app.repoPath).catch((err) => {
      branchesError = err?.message || 'Could not load branches';
      return [];
    }),
    getManagedAppRepositorySources(app).catch((err) => {
      repositorySourcesError = err?.message || 'Could not inspect repository sources';
      return null;
    }),
  ]);

  if (!gitInfo?.isRepo) {
    return {
      appId: app.id,
      appName: app.name,
      repoPath: app.repoPath,
      reason: 'not-a-git-repo',
      isRepo: false,
      gitInfo,
      branches: [],
      branchesError: null,
      repositorySources,
      repositorySourcesError,
      canRecoverWorldSave,
    };
  }

  return {
    appId: app.id,
    appName: app.name,
    repoPath: app.repoPath,
    reason: 'ok',
    isRepo: true,
    gitInfo,
    branches: Array.isArray(branches) ? branches : [],
    branchesError,
    repositorySources,
    repositorySourcesError,
    canRecoverWorldSave,
  };
}

export async function getAppGitCheckoutCached(app, { refresh = false } = {}) {
  return checkoutCache.get(cacheKeyFor(app), () => getAppGitCheckout(app), { refresh });
}

export function invalidateAppGitCheckoutCache(app) {
  if (!app?.id) return;
  checkoutCache.invalidate(cacheKeyFor(app));
}

export function clearAppGitCheckoutCache() {
  checkoutCache.clear();
}
