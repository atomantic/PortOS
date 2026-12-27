/** Manage the cached GitHub repository list, flags and secret assignments. */

import { join } from 'node:path';
import { PATHS, safeJSONParse, createCachedStore } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { createMutex } from '../../lib/asyncMutex.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { execGh, DEFAULT_EXEC_GH_TIMEOUT_MS, ghReadQueueStatus, ghQuotaError } from './ghCli.js';
import { getGitHubAuthStatus, getPinnedGitHubAuth } from './ghHealth.js';

const REPOS_FILE = join(PATHS.data, 'github-repos.json');
const CONCURRENCY = 3;
const REPO_SYNC_LIMIT = 200;
const SECRET_SYNC_TIMEOUT_MS = 30000;

function createKeyedMutex() {
  const locks = new Map();
  return async function withKeyedLock(key, fn) {
    let entry = locks.get(key);
    if (!entry) {
      entry = { withLock: createMutex(), pending: 0 };
      locks.set(key, entry);
    }
    entry.pending += 1;
    try {
      return await entry.withLock(fn);
    } finally {
      entry.pending -= 1;
      if (entry.pending === 0 && locks.get(key) === entry) {
        locks.delete(key);
      }
    }
  };
}

function createSemaphore(limit) {
  let active = 0;
  const waiters = [];
  return async function withPermit(fn) {
    if (active < limit) {
      active += 1;
    } else {
      await new Promise((resolve) => { waiters.push(resolve); });
    }
    try {
      return await fn();
    } finally {
      const next = waiters.shift();
      if (next) {
        next();
      } else {
        active -= 1;
      }
    }
  };
}

const repoSyncFlight = createSingleFlight();
const withRepoArchiveLock = createKeyedMutex();
const withSecretLock = createKeyedMutex();
const withSecretStateLock = createKeyedMutex();
const withSecretPushSlot = createSemaphore(CONCURRENCY);

let repoSyncSeq = 0;
let lastPublishedSyncSeq = 0;
let repoMutationRev = 0;
const repoArchiveRevisions = new Map();
const secretDeletionGenerations = new Map();

const defaultData = () => ({
  repos: {},
  secrets: {},
  lastRepoSync: null,
  lastRepoSyncTruncated: false,
  githubUser: null
});

// Holds user flags and secret assignments, not just remote repo data. The
// store's serialized `mutate` owns every read-modify-write.
const store = createCachedStore(REPOS_FILE, defaultData(), { context: 'github' });
const load = () => store.load();

/** Test seam — drops the short-lived persisted-data cache. */
export const __resetGitHubDataCache = () => {
  repoArchiveRevisions.clear();
  secretDeletionGenerations.clear();
  store.invalidateCache();
};

const repoOwner = (fullName) => typeof fullName === 'string' ? fullName.split('/')[0] : null;
const repoBelongsToAccount = (repo, login) => (
  typeof login === 'string'
  && repoOwner(repo?.fullName)?.toLowerCase() === login.toLowerCase()
);
const reposForAccount = (data, login = data.githubUser) => Object.fromEntries(
  Object.entries(data.repos || {}).filter(([, repo]) => repoBelongsToAccount(repo, login))
);

/**
 * Run tasks with limited concurrency
 */
async function runWithConcurrency(tasks, limit) {
  const results = [];
  let index = 0;

  async function worker() {
    while (index < tasks.length) {
      const i = index++;
      results[i] = await tasks[i]();
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
  return results;
}

function requireAuthenticated(auth, fallback) {
  if (auth.authenticated && auth.login) return;
  // The fresh credential probe could not run; this does not mean GitHub
  // rejected the credential. Both sync and cached writes remain fail-closed.
  if (auth.status === 'rate-limited' && Number.isFinite(auth.retryAt)) throw ghQuotaError(auth.retryAt);
  throw new ServerError(auth.remedy || fallback, { status: 401, code: 'GITHUB_NOT_AUTHENTICATED' });
}

/**
 * Sync repos from GitHub using gh CLI
 */
export async function syncRepos() {
  const syncSeq = ++repoSyncSeq;
  const auth = await getPinnedGitHubAuth();
  requireAuthenticated(auth, 'Sign in to GitHub before syncing repositories.');
  const owner = auth.login;
  return repoSyncFlight.run(`${owner.toLowerCase()}:${lastPublishedSyncSeq}`, async () => {
    if (syncSeq < lastPublishedSyncSeq) {
      const current = await load();
      if (current.githubUser?.toLowerCase() !== owner.toLowerCase()) {
        throw new ServerError('The repository cache changed accounts during this action. Sync repositories to refresh.', {
          status: 409,
          code: 'GITHUB_ACCOUNT_MISMATCH'
        });
      }
      return {
        ...current,
        repos: reposForAccount(current, owner),
        truncated: current.lastRepoSyncTruncated === true,
      };
    }
    const snapshotRev = repoMutationRev;
    const raw = await execGh([
      // Ask for one more than REPO_SYNC_LIMIT so the boundary case (the
      // account owns exactly REPO_SYNC_LIMIT repos) is distinguishable from
      // an actually-truncated listing: the extra row, if present, IS the
      // truncation signal.
      'repo', 'list', owner, '--limit', String(REPO_SYNC_LIMIT + 1),
      '--json', 'name,nameWithOwner,description,pushedAt,isArchived,isPrivate,isFork,parent,licenseInfo'
    ], DEFAULT_EXEC_GH_TIMEOUT_MS, { env: auth.env });
    const parsedRepos = safeJSONParse(raw, null);
    if (!Array.isArray(parsedRepos)) {
      throw new ServerError('GitHub returned an unreadable repository listing. Try syncing again.', {
        status: 502,
        code: 'GITHUB_LISTING_UNPARSEABLE'
      });
    }
    const listingMayBeTruncated = parsedRepos.length > REPO_SYNC_LIMIT;
    const remoteRepos = listingMayBeTruncated ? parsedRepos.slice(0, REPO_SYNC_LIMIT) : parsedRepos;
    const removed = [];
    const missingFromRemote = [];
    let supersededSameAccount = false;
    // mutate persists whatever fn returns, so the outcome lists are captured by closure.
    const data = await store.mutate((current) => {
      if (syncSeq < lastPublishedSyncSeq) {
        if (current.githubUser?.toLowerCase() !== owner.toLowerCase()) {
          throw new ServerError('The repository cache changed accounts during this action. Sync repositories to refresh.', {
            status: 409,
            code: 'GITHUB_ACCOUNT_MISMATCH'
          });
        }
        supersededSameAccount = true;
        return;
      }
      const remoteNames = new Set();

      for (const repo of remoteRepos) {
        const fullName = repo.nameWithOwner;
        remoteNames.add(fullName);
        const existing = current.repos[fullName] || {};
        const archiveRev = repoArchiveRevisions.get(fullName.toLowerCase()) || 0;
        const isArchived = archiveRev > snapshotRev && typeof existing.isArchived === 'boolean'
          ? existing.isArchived
          : repo.isArchived;
        current.repos[fullName] = {
          name: repo.name,
          fullName,
          description: repo.description || '',
          isArchived,
          isPrivate: repo.isPrivate,
          isFork: repo.isFork,
          forkSource: repo.parent ? `${repo.parent.owner.login}/${repo.parent.name}` : null,
          pushedAt: repo.pushedAt,
          license: repo.licenseInfo?.name || null,
          flags: existing.flags || {},
          managedSecrets: existing.managedSecrets || [],
          lastSecretSync: existing.lastSecretSync || null
        };
      }

      // A zero-exit `gh repo list` is only authoritative for what THIS
      // credential can see — a token that lost `repo` scope still exits 0
      // with a valid (non-truncated) listing of public repos only. Deleting
      // on that answer would destroy a private repo's flags/managedSecrets
      // for no reason but a scope change. Only drop cached rows with no setting
      // turned on; anything else is stamped, and the user can remove it
      // (`removeMissingRepo`). A later listing that has it rebuilds the row
      // without the stamp.
      const candidates = listingMayBeTruncated
        ? []
        : Object.entries(current.repos)
          .filter(([, repo]) => repoBelongsToAccount(repo, owner) && !remoteNames.has(repo.fullName));
      for (const [fullName, repo] of candidates) {
        const hasUserState = repo.managedSecrets?.length > 0 || Object.values(repo.flags || {}).some(Boolean);
        if (hasUserState) {
          repo.missingFromRemote = new Date().toISOString();
          missingFromRemote.push(fullName);
        } else {
          delete current.repos[fullName];
          removed.push(fullName);
        }
      }

      current.lastRepoSync = new Date().toISOString();
      current.lastRepoSyncTruncated = listingMayBeTruncated;
      current.githubUser = owner;
      lastPublishedSyncSeq = syncSeq;
    });
    if (supersededSameAccount) {
      return {
        ...data,
        repos: reposForAccount(data, owner),
        truncated: data.lastRepoSyncTruncated === true,
      };
    }
    const removedMsg = removed.length ? `, removed ${removed.length} deleted` : '';
    const missingMsg = missingFromRemote.length ? `, flagged ${missingFromRemote.length} missing-with-config` : '';
    console.log(`🔄 Synced ${remoteRepos.length} repos from GitHub${removedMsg}${missingMsg}`);
    if (listingMayBeTruncated) {
      console.log(`⚠️ GitHub repo list reached ${REPO_SYNC_LIMIT}; unmatched cached repos were preserved`);
    }
    return {
      ...data,
      repos: reposForAccount(data, owner),
      truncated: listingMayBeTruncated,
    };
  });
}

async function requireActiveCachedAccount(data) {
  const auth = await getPinnedGitHubAuth();
  requireAuthenticated(auth, 'Sign in to GitHub before changing repositories.');
  if (!data.githubUser || data.githubUser.toLowerCase() !== auth.login.toLowerCase()) {
    throw new ServerError('The cached repositories belong to a different GitHub account. Sync repositories before making changes.', {
      status: 409,
      code: 'GITHUB_ACCOUNT_MISMATCH'
    });
  }
  return auth;
}

/**
 * Get cached repo list
 */
export async function getRepos() {
  const data = await load();
  return reposForAccount(data);
}

/**
 * Update repo flags and managed secrets
 */
export async function updateRepoFlags(fullName, updates) {
  await requireActiveCachedAccount(await load());
  let updated;
  await store.mutate((data) => {
    const repo = data.repos[fullName];
    if (!repo || !repoBelongsToAccount(repo, data.githubUser)) {
      throw new ServerError(`Repo not found: ${fullName}`, { status: 404, code: 'REPO_NOT_FOUND' });
    }

    if (updates.flags) {
      repo.flags = { ...repo.flags, ...updates.flags };

      // Auto-manage NPM_TOKEN based on npmProject flag
      if (updates.flags.npmProject === true && !repo.managedSecrets.includes('NPM_TOKEN')) {
        repo.managedSecrets.push('NPM_TOKEN');
      } else if (updates.flags.npmProject === false) {
        repo.managedSecrets = repo.managedSecrets.filter(s => s !== 'NPM_TOKEN');
      }
    }

    if (updates.managedSecrets) {
      repo.managedSecrets = updates.managedSecrets;
    }

    updated = repo;
  });
  return updated;
}

/**
 * Drop a cached repository that the last sync could not find. Local only:
 * nothing changes on GitHub.
 */
export async function removeMissingRepo(fullName) {
  await store.mutate((data) => {
    const repo = data.repos[fullName];
    if (!repo || !repoBelongsToAccount(repo, data.githubUser)) {
      throw new ServerError(`Repo not found: ${fullName}`, { status: 404, code: 'REPO_NOT_FOUND' });
    }
    if (!repo.missingFromRemote) {
      throw new ServerError('Only a repository that the last sync could not find can be removed.', {
        status: 409,
        code: 'REPO_NOT_MISSING'
      });
    }
    delete data.repos[fullName];
    repoArchiveRevisions.delete(fullName.toLowerCase());
  });
  console.log(`🗑️ Removed missing repo ${fullName} from the cached list`);
  return { fullName };
}

/**
 * Set a secret value and sync to all repos with it in managedSecrets
 */
export async function setSecret(name, value) {
  return withSecretLock(name, async () => {
    const accountData = await load();
    const auth = await requireActiveCachedAccount(accountData);

    // Secret operations alone need settings; repo reads and sync keep this subtree lazy.
    const { updateSettingsWith } = await import('../settings.js');
    // Serialize the same key's local settings + metadata writes against deleteSecret(name)
    // so overlapping set/delete never leave a hidden value or a hasValue record without a value.
    await withSecretStateLock(name, async () => {
      const latestData = await load();
      if (!latestData.githubUser || latestData.githubUser.toLowerCase() !== auth.login.toLowerCase()) {
        throw new ServerError('The repository cache changed accounts during this action. Sync repositories to refresh.', {
          status: 409,
          code: 'GITHUB_ACCOUNT_MISMATCH'
        });
      }

      // Store value in settings.json (never returned to client)
      await updateSettingsWith((current) => ({
        ...current,
        secrets: {
          ...current.secrets,
          [name]: value
        }
      }));

      // Update metadata in github-repos.json
      await store.mutate((data) => {
        data.secrets[name] = {
          hasValue: true,
          updatedAt: new Date().toISOString()
        };
      });
    });

    // Call the unwrapped `*Now` form with the original pinned auth — `setSecret` is
    // already inside `withSecretLock(name)`, and re-pinning here could send this
    // secret to a different account if a concurrent `syncRepos` switched the cache.
    return syncSecretToReposNow(name, { pinnedAuth: auth });
  });
}

/**
 * Delete a saved secret from PortOS. Local only: copies already pushed to GitHub
 * stay there, so no `gh` call (and no signed-in account) is needed. Every cached
 * account's repos are unassigned, not just the active one's.
 */
export async function deleteSecret(name) {
  return withSecretStateLock(name, async () => {
    const { getSettings, updateSettingsWith } = await import('../settings.js');
    const [settings, cached] = await Promise.all([getSettings(), load()]);
    if (!Object.hasOwn(settings.secrets || {}, name) && !Object.hasOwn(cached.secrets, name)) {
      throw new ServerError(`Secret not found: ${name}`, { status: 404, code: 'SECRET_NOT_FOUND' });
    }

    // Value first: a failure part-way leaves a visible name, never a hidden value.
    await updateSettingsWith((current) => {
      const secrets = { ...current.secrets };
      delete secrets[name];
      return { ...current, secrets };
    });

    // Advance the same-name deletion generation once the stored value is removed so
    // queued secret-push tasks waiting for a semaphore permit cancel before spawning
    // new `gh secret set` subprocesses with the deleted value.
    secretDeletionGenerations.set(name, (secretDeletionGenerations.get(name) || 0) + 1);

    const data = await store.mutate((current) => {
      delete current.secrets[name];
      for (const repo of Object.values(current.repos)) {
        if (repo.managedSecrets) repo.managedSecrets = repo.managedSecrets.filter(s => s !== name);
        // The npmProject flag owns the NPM_TOKEN assignment.
        if (name === 'NPM_TOKEN' && repo.flags?.npmProject) repo.flags.npmProject = false;
      }
    });

    console.log(`🗑️ Deleted saved secret ${name}`);
    return { name, repos: reposForAccount(data) };
  });
}

/**
 * Sync a secret to all repos that have it in managedSecrets
 */
export async function syncSecretToRepos(name) {
  return withSecretLock(name, () => syncSecretToReposNow(name));
}

async function syncSecretToReposNow(name, { pinnedAuth = null } = {}) {
  const auth = pinnedAuth || await requireActiveCachedAccount(await load());
  const deletionGen = secretDeletionGenerations.get(name) || 0;
  const isCanceled = () => (secretDeletionGenerations.get(name) || 0) !== deletionGen;
  const { getSettings } = await import('../settings.js');
  const settings = await getSettings();
  const data = await load();
  if (!data.githubUser || data.githubUser.toLowerCase() !== auth.login.toLowerCase()) {
    throw new ServerError('The repository cache changed accounts during this action. Sync repositories to refresh.', {
      status: 409,
      code: 'GITHUB_ACCOUNT_MISMATCH'
    });
  }
  const value = settings.secrets?.[name];
  if (!value) throw new ServerError(`No value stored for secret: ${name}`, { status: 400, code: 'SECRET_NOT_CONFIGURED' });

  const assignedRepos = Object.values(data.repos).filter(
    r => repoBelongsToAccount(r, auth.login) && r.managedSecrets?.includes(name) && !r.isArchived
  );
  const targetRepos = assignedRepos.filter(r => !r.missingFromRemote);
  const skipped = assignedRepos.filter(r => r.missingFromRemote).map(r => r.fullName);

  if (targetRepos.length === 0) {
    return { synced: 0, failed: 0, errors: [], skipped };
  }

  let synced = 0;
  let failed = 0;
  const errors = [];
  const canceled = [];
  const succeeded = new Set();

  const tasks = targetRepos.map(repo => async () => {
    if (isCanceled()) {
      canceled.push(repo.fullName);
      return;
    }
    const result = await withSecretPushSlot(() => {
      if (isCanceled()) return { canceled: true };
      return syncOneSecret(name, value, repo.fullName, auth.env);
    });
    if (result.canceled) {
      canceled.push(repo.fullName);
      return;
    }
    if (result.success) {
      synced++;
      succeeded.add(repo.fullName);
    } else {
      failed++;
      errors.push({ repo: repo.fullName, error: result.error });
    }
  });

  await runWithConcurrency(tasks, CONCURRENCY);

  await store.mutate((current) => {
    if (current.githubUser?.toLowerCase() !== auth.login.toLowerCase()) return;
    if (isCanceled() || !Object.hasOwn(current.secrets || {}, name)) return;
    for (const fullName of succeeded) {
      if (current.repos[fullName]) {
        current.repos[fullName].lastSecretSync = new Date().toISOString();
      }
    }
  });

  const canceledMsg = canceled.length ? `, ${canceled.length} canceled` : '';
  console.log(`🔑 Secret ${name} synced to ${synced} repos (${failed} failed, ${skipped.length} skipped${canceledMsg})`);
  const summary = { synced, failed, errors, skipped };
  if (canceled.length > 0) summary.canceled = canceled;
  return summary;
}

/**
 * Sync a single secret to a single repo via stdin pipe
 */
async function syncOneSecret(name, value, fullName, env) {
  return execGh(
    ['secret', 'set', name, '--repo', fullName],
    SECRET_SYNC_TIMEOUT_MS,
    { env, input: value },
  ).then(
    () => ({ success: true }),
    (error) => ({ success: false, error: error.message }),
  );
}

/**
 * Archive or unarchive a repo on GitHub
 */
export async function setRepoArchived(fullName, archived) {
  return withRepoArchiveLock(fullName.toLowerCase(), async () => {
    const data = await load();
    if (!data.repos[fullName] || !repoBelongsToAccount(data.repos[fullName], data.githubUser)) {
      throw new ServerError(`Repo not found: ${fullName}`, { status: 404, code: 'REPO_NOT_FOUND' });
    }
    const auth = await requireActiveCachedAccount(data);
    const cmd = archived ? 'archive' : 'unarchive';
    await execGh(['repo', cmd, fullName, '--yes'], DEFAULT_EXEC_GH_TIMEOUT_MS, { env: auth.env });

    let updated;
    await store.mutate((current) => {
      if (!current.repos[fullName] || current.githubUser?.toLowerCase() !== auth.login.toLowerCase()) {
        // The archive/unarchive call above already ran against GitHub, but the
        // account changed underneath us before we could persist it — report
        // the mismatch rather than returning an unpersisted "success" that
        // would silently drift from the cache on the next load.
        throw new ServerError('The repository cache changed accounts during this action. Sync repositories to refresh.', {
          status: 409,
          code: 'GITHUB_ACCOUNT_MISMATCH'
        });
      }
      current.repos[fullName].isArchived = archived;
      repoArchiveRevisions.set(fullName.toLowerCase(), ++repoMutationRev);
      updated = current.repos[fullName];
    });

    console.log(`📦 ${archived ? 'Archived' : 'Unarchived'} ${fullName}`);
    return updated;
  });
}

/**
 * Get secret metadata (no values)
 */
export async function getSecrets() {
  const data = await load();
  return data.secrets;
}

/**
 * Get sync status summary
 */
export async function getStatus() {
  const [data, auth] = await Promise.all([load(), getGitHubAuthStatus()]);
  const repos = Object.values(reposForAccount(data));
  return {
    ...auth,
    requestQueue: ghReadQueueStatus(),
    githubUser: data.githubUser || null,
    lastRepoSync: data.lastRepoSync,
    lastRepoSyncTruncated: data.lastRepoSyncTruncated === true,
    totalRepos: repos.length,
    activeRepos: repos.filter(r => !r.isArchived).length,
    npmProjects: repos.filter(r => r.flags?.npmProject).length,
    reposWithSecrets: repos.filter(r => r.managedSecrets?.length > 0).length,
    secretCount: Object.keys(data.secrets).length
  };
}
