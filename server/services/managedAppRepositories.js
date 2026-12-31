import { basename, join } from 'node:path';
import { createBoundedStateMap } from '../lib/boundedStateMap.js';
import { createSingleFlight } from '../lib/singleFlight.js';
import { ServerError } from '../lib/errorHandler.js';
import { pathExists, safeJSONParse } from '../lib/fileUtils.js';
import { getOriginInfo, parseGitRemoteUrl, readRemoteUrl } from '../lib/gitRemote.js';
import { githubApiHost, hostToWorkTracker, isGithubHost } from '../lib/workTracker.js';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { isSafeGitRef } from '../lib/gitArgs.js';
import { execGitSafe } from '../lib/execGit.js';
import { withoutServerSecretsEnv } from '../lib/serverSecretEnv.js';
import { fetchOrigin, isFetchFresh } from './git/fetch.js';
import { resolveForgeForRepo } from './forgeAuth.js';
import { execGh } from './github/github.js';
import { forgeMissingScopesOf } from '../lib/forgeAccessErrors.js';
import { forgeScopeMissingError } from './forgeScopeRefresh.js';
import { inspectPinnedSubmoduleDrift } from './gitPinnedSubmodules.js';
import { usesAppLifecycle } from './appProcessTypes.js';
import { readAppLifecycleStatus } from './appRuntime/lifecycleStatus.js';

const GH_TIMEOUT_MS = 60_000;

const comparisonState = (ahead, behind) => {
  if (ahead > 0 && behind > 0) return 'diverged';
  if (behind > 0) return 'behind';
  if (ahead > 0) return 'ahead';
  return 'current';
};

function parseRevisionCounts(result) {
  if (result?.exitCode !== 0) return null;
  const [aheadText, behindText] = result.stdout.trim().split(/\s+/);
  const ahead = Number.parseInt(aheadText, 10);
  const behind = Number.parseInt(behindText, 10);
  if (!Number.isInteger(ahead) || !Number.isInteger(behind)) return null;
  return { ahead, behind, state: comparisonState(ahead, behind) };
}

const repositoryIdentity = (fullName, host = 'github.com') => {
  if (typeof fullName !== 'string' || !fullName.trim()) return null;
  const parts = fullName.trim().split('/');
  if (parts.length !== 2 || parts.some((part) => !part)) return null;
  return {
    host: githubApiHost(host),
    owner: parts[0],
    repo: parts[1],
    fullName: `${parts[0]}/${parts[1]}`,
  };
};

function remoteIdentity(url) {
  const parsed = parseGitRemoteUrl(url);
  if (!parsed) return null;
  return {
    host: githubApiHost(parsed.host),
    owner: parsed.owner,
    repo: parsed.repo,
    fullName: `${parsed.owner}/${parsed.repo}`,
  };
}

// A repository's fork topology almost never changes, yet every Git tab view
// asked GitHub again, and a throttled or offline forge then blanked the
// upstream identity the page had already shown. Successful answers are reused
// inside the fresh window and kept as the last-known answer after it, so a
// failed lookup can still use that answer within the retention window.
const METADATA_FRESH_MS = 10 * 60_000;
const COMPARE_FRESH_MS = 3 * 60_000;
const METADATA_RETENTION_MS = 24 * 60 * 60_000;
const MAX_CACHE_ENTRIES = 256;
const metadataCache = createBoundedStateMap({ maxSize: MAX_CACHE_ENTRIES, ttlMs: METADATA_RETENTION_MS });
const compareCache = createBoundedStateMap({ maxSize: MAX_CACHE_ENTRIES, ttlMs: COMPARE_FRESH_MS });
const metadataInFlight = createSingleFlight();
const compareInFlight = createSingleFlight();

export function resetRepositoryMetadataCache() {
  metadataCache.clear();
  compareCache.clear();
}

const metadataLookupError = (error) => (/rate limit/i.test(error?.ghStderr || error?.message || '')
  ? 'GitHub API rate limit reached, so the canonical upstream repository is not known yet'
  : 'GitHub did not answer, so the canonical upstream repository is not known yet');

async function githubRepositoryMetadata(repoPath, origin, { verifyWriteAccess = false } = {}) {
  if (!origin?.fullName || !isGithubHost(origin.host)) return { metadata: null, error: null };
  const host = githubApiHost(origin.host);
  // Checkouts of the same repository can pin different forge accounts.
  const key = JSON.stringify([repoPath, host, origin.fullName.toLowerCase()]);
  const cached = metadataCache.get(key);
  const age = cached ? Date.now() - cached.at : Infinity;
  if (!verifyWriteAccess && age < METADATA_FRESH_MS) return { metadata: cached.metadata, error: null };
  const retained = !verifyWriteAccess && age < METADATA_RETENTION_MS ? cached : null;
  if (cached && age >= METADATA_RETENTION_MS) metadataCache.delete(key);
  return metadataInFlight.run(JSON.stringify([key, verifyWriteAccess]), async () => {
    let forge;
    try {
      forge = await resolveForgeForRepo(repoPath);
    } catch (error) {
      if (verifyWriteAccess) throw error;
      return { metadata: retained ? { ...retained.metadata, canPush: null } : null, error: metadataLookupError(error) };
    }
    let failure = null;
    const raw = await execGh([
      'api', ...(host === 'github.com' ? [] : ['--hostname', host]),
      `repos/${origin.fullName}`, '--jq',
      '{fullName: .full_name, defaultBranch: .default_branch, isFork: .fork, '
        + 'canPush: .permissions.push, '
        + 'parentFullName: .parent.full_name, parentDefaultBranch: .parent.default_branch, '
        + 'sourceFullName: .source.full_name, sourceDefaultBranch: .source.default_branch}',
    ], GH_TIMEOUT_MS, {
      cwd: repoPath,
      env: withoutServerSecretsEnv(forge?.env),
    }).catch((error) => {
      failure = error;
      return null;
    });
    const parsed = safeJSONParse(raw, null);
    if (parsed && typeof parsed.fullName === 'string') {
      metadataCache.set(key, { metadata: parsed, at: Date.now() });
      return { metadata: parsed, error: null };
    }
    if (retained) return { metadata: { ...retained.metadata, canPush: null }, error: null };
    console.log(`⏭️ GitHub repository lookup for ${origin.fullName} unavailable: ${(failure?.ghStderr || failure?.message || 'unparseable response').split('\n')[0]}`);
    return { metadata: null, error: metadataLookupError(failure) };
  });
}

/**
 * Resolve one checkout's origin → canonical-upstream topology. GitHub's own
 * fork metadata is authoritative, so renamed forks work too. An explicit
 * `upstream` remote is the offline/cross-forge fallback; otherwise a repository
 * that GitHub confirms is not a fork is its own canonical source.
 */
export async function resolveRepositoryTopology(repoPath, { verifyWriteAccess = false } = {}) {
  const origin = await getOriginInfo(repoPath);
  if (!origin.hasOrigin) {
    return {
      origin: { ...origin, canPush: null },
      upstream: null,
      isFork: false,
      available: false,
      error: 'No origin remote configured',
    };
  }

  const [{ metadata, error: lookupError }, upstreamUrl] = await Promise.all([
    githubRepositoryMetadata(repoPath, origin, { verifyWriteAccess }),
    readRemoteUrl('upstream', repoPath).catch(() => null),
  ]);

  const apiUpstream = repositoryIdentity(
    metadata?.sourceFullName || metadata?.parentFullName,
    origin.host,
  );
  const explicitUpstream = remoteIdentity(upstreamUrl);
  const upstream = metadata
    ? apiUpstream || repositoryIdentity(origin.fullName, origin.host)
    : explicitUpstream;
  const isFork = Boolean(upstream && origin.fullName
    && upstream.fullName.toLowerCase() !== origin.fullName.toLowerCase());
  const defaultBranch = apiUpstream
    ? (metadata.sourceDefaultBranch || metadata.parentDefaultBranch || metadata.defaultBranch || 'main')
    : metadata?.defaultBranch || null;

  // Preserve unknown for diagnostics. Only explicit write access admits sync.
  return {
    origin: {
      ...origin,
      isFork,
      isUpstream: upstream ? !isFork : null,
      canPush: typeof metadata?.canPush === 'boolean' ? metadata.canPush : null,
    },
    upstream: upstream ? { ...upstream, branch: defaultBranch } : null,
    isFork,
    available: Boolean(upstream),
    error: upstream ? null : lookupError || 'Could not determine the canonical upstream repository',
  };
}

// Contribution execution is stricter than display/update topology: only a fresh
// authenticated GitHub answer can authorize work against a separately owned repo.
// Never infer ownership from a remote named upstream or reuse stale metadata.
export async function resolveAppContributionTarget(app, { repoPath = app?.repoPath } = {}) {
  if (app?.contributionMode == null || app.contributionMode === 'origin') return null;
  const refuse = (reason) => {
    throw new ServerError(`Upstream contribution is blocked: ${reason}`, {
      status: 409, code: 'CONTRIBUTION_TARGET_UNVERIFIED',
    });
  };
  if (app.contributionMode !== 'upstream') refuse('unknown contribution mode.');
  if (!repoPath || !app.repoPath) refuse('no repository checkout configured.');
  const origin = await getOriginInfo(repoPath);
  if (!origin.hasOrigin || !isGithubHost(origin.host) || !origin.fullName) {
    refuse('configure a GitHub fork as origin.');
  }
  const host = githubApiHost(origin.host.toLowerCase());
  const fullNamePattern = /^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9_.-]+$/i;
  if (!fullNamePattern.test(origin.fullName)) refuse('invalid origin repository identity.');
  if (repoPath !== app.repoPath) {
    const registered = await getOriginInfo(app.repoPath);
    if (!registered?.fullName || githubApiHost(registered.host?.toLowerCase()) !== host
      || registered.fullName.toLowerCase() !== origin.fullName.toLowerCase()) {
      refuse('the worktree origin no longer matches the registered app fork.');
    }
  }
  const forge = await resolveForgeForRepo(repoPath, { forgeAccount: app.forgeAccount });
  const push = await execGitSafe(['remote', 'get-url', '--push', '--all', 'origin'], repoPath, { ignoreExitCode: true });
  const pushUrls = push.stdout?.trim().split(/\r?\n/).filter(Boolean) || [];
  const matchesOrigin = (url) => {
    if (!/^(?:https:\/\/|ssh:\/\/|[a-z0-9._-]+@[^:]+:)/i.test(url)) return false;
    const target = remoteIdentity(url);
    return target && target.host.toLowerCase() === host && target.fullName.toLowerCase() === origin.fullName.toLowerCase();
  };
  if (push.exitCode !== 0 || push.terminated || !pushUrls.length || !pushUrls.every(matchesOrigin)) {
    refuse('every origin push URL must point to the verified fork.');
  }
  // Use the explicitly selected host even when multiple gh accounts or remotes
  // are present. Do not include CLI error output (which could contain secrets).
  const raw = await execGh([
    'api', ...(host === 'github.com' ? [] : ['--hostname', host]), `repos/${origin.fullName}`, '--jq',
    '{id: .id, fullName: .full_name, defaultBranch: .default_branch, isFork: .fork, canPush: .permissions.push, '
      + 'source: (.source | {id, fullName: .full_name, defaultBranch: .default_branch}), '
      + 'parent: (.parent | {id, fullName: .full_name, defaultBranch: .default_branch})}',
  ], GH_TIMEOUT_MS, { cwd: repoPath, env: { ...withoutServerSecretsEnv(forge?.env), GH_HOST: host } }).catch(() => null);
  const metadata = safeJSONParse(raw, null);
  const valid = (entry) => entry && Number.isSafeInteger(entry.id) && entry.id > 0
    && typeof entry.fullName === 'string' && fullNamePattern.test(entry.fullName)
    && isBranchName(entry.defaultBranch);
  if (!valid(metadata) || metadata.fullName.toLowerCase() !== origin.fullName.toLowerCase()
    || metadata.isFork !== true || metadata.canPush !== true) {
    refuse('GitHub must confirm the origin is a writable fork with a known default branch.');
  }
  const upstream = metadata.source?.fullName ? metadata.source : metadata.parent;
  if (!valid(upstream) || upstream.id === metadata.id
    || upstream.fullName.toLowerCase() === metadata.fullName.toLowerCase()) {
    refuse('GitHub could not identify the canonical upstream and its default branch.');
  }
  const descriptor = (entry, role) => {
    const [owner, repo] = entry.fullName.split('/');
    return {
      role, forge: 'github', fullName: entry.fullName, owner, repo, host,
      apiHost: host, webHost: host, repoSpec: `${host}/${entry.fullName}`,
      repositoryId: entry.id, branch: entry.defaultBranch, ref: `refs/heads/${entry.defaultBranch}`,
    };
  };
  return { origin: descriptor(metadata, 'origin'), upstream: descriptor(upstream, 'upstream') };
}

const forkCompareKey = (repoPath, origin, upstream, branch) => JSON.stringify([
  repoPath, githubApiHost(origin.host), upstream.fullName, origin.fullName, branch,
]);

async function compareForkWithUpstream(checkout, repoPath) {
  if (!checkout?.origin?.isFork || !checkout.origin.fullName || !checkout.upstream?.fullName) return null;
  if (!isGithubHost(checkout.origin.host) || checkout.origin.host !== checkout.upstream.host) return null;
  const branch = checkout.upstream.branch || checkout.branch || 'main';
  const upstreamOwner = checkout.upstream.owner;
  const originOwner = checkout.origin.owner;
  const basehead = encodeURIComponent(`${upstreamOwner}:${branch}...${originOwner}:${branch}`);
  const host = githubApiHost(checkout.origin.host);
  // The compare endpoint is a core-quota read, and the Git tab plus the
  // Eidoverse banner both ask for it on every visit. Ahead/behind does not
  // move in the seconds between those mounts.
  const compareKey = forkCompareKey(repoPath, checkout.origin, checkout.upstream, branch);
  const cachedCompare = compareCache.get(compareKey);
  if (cachedCompare && Date.now() - cachedCompare.at < COMPARE_FRESH_MS) return cachedCompare.value;
  if (cachedCompare) compareCache.delete(compareKey);
  return compareInFlight.run(compareKey, async () => {
    const forge = await resolveForgeForRepo(repoPath).catch(() => null);
    if (!forge) return { available: false, ahead: null, behind: null, state: 'unknown', error: 'Could not compare the fork with canonical upstream' };
    const raw = await execGh([
      'api', ...(host === 'github.com' ? [] : ['--hostname', host]),
      `repos/${checkout.upstream.fullName}/compare/${basehead}`, '--jq',
      '{status: .status, ahead: .ahead_by, behind: .behind_by}',
    ], GH_TIMEOUT_MS, {
      cwd: repoPath,
      env: { ...withoutServerSecretsEnv(forge?.env), GH_HOST: host },
    }).catch(() => null);
    const parsed = safeJSONParse(raw, null);
    if (!parsed || !Number.isInteger(parsed.ahead) || !Number.isInteger(parsed.behind)) {
      return { available: false, ahead: null, behind: null, state: 'unknown', error: 'Could not compare the fork with canonical upstream' };
    }
    const value = {
      available: true,
      ahead: parsed.ahead,
      behind: parsed.behind,
      state: comparisonState(parsed.ahead, parsed.behind),
      error: null,
    };
    compareCache.set(compareKey, { at: Date.now(), value });
    return value;
  });
}

export const isBranchName = (name) => isSafeGitRef(name) && name !== 'HEAD' && name !== '@'
  && !name.startsWith('refs/') && name.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));

export async function configuredRuntimeBranch(repoPath) {
  const result = await execGitSafe(['config', '--get', 'portos.runtimeBranch'], repoPath, { ignoreExitCode: true });
  if (result.exitCode === 0 && !result.terminated) return result.stdout.trim() || null;
  if (result.exitCode === 1 && !result.terminated && !result.stderr?.trim()) return null;
  throw new ServerError(
    'Could not read portos.runtimeBranch. Check this checkout’s Git configuration and retry.',
    { status: 502, code: 'FORK_RUNTIME_BRANCH_UNAVAILABLE' },
  );
}

async function runtimeBranchDrift(repoPath, topology) {
  const source = topology.upstream?.branch;
  if (!topology.isFork || !isGithubHost(topology.origin.host) || topology.origin.canPush !== true || !isBranchName(source)) return null;
  const target = await configuredRuntimeBranch(repoPath).catch(() => null);
  if (!isBranchName(target) || target === source) return null;
  const targetRef = `refs/remotes/origin/${target}`;
  const sourceRef = `refs/remotes/origin/${source}`;
  // A shallow clone can still give an exact count if it can see a common
  // ancestor; without one, rev-list can describe unrelated history as drift.
  const mergeBase = await execGitSafe(['merge-base', targetRef, sourceRef], repoPath, { ignoreExitCode: true });
  const counts = mergeBase.exitCode === 0 && !mergeBase.terminated
    ? parseRevisionCounts(await execGitSafe(['rev-list', '--left-right', '--count', `${targetRef}...${sourceRef}`], repoPath, { ignoreExitCode: true }))
    : null;
  return { source, target, behind: counts?.behind ?? null };
}

async function inspectCheckout({ id, label, repoPath, includeRuntimeBranch }) {
  const present = typeof repoPath === 'string' && repoPath.trim().length > 0
    && await pathExists(join(repoPath, '.git'));
  if (!present) {
    return {
      id, label, present: false, branch: null, head: null, shortHead: null, clean: null,
      origin: null, upstream: null, localVsOrigin: null, forkVsUpstream: null,
      remoteFresh: false, remoteError: 'Checkout not found', upstreamError: null,
    };
  }

  const [branchResult, headResult, worktreeResult, topology] = await Promise.all([
    execGitSafe(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath, { ignoreExitCode: true }),
    execGitSafe(['rev-parse', 'HEAD'], repoPath, { ignoreExitCode: true }),
    execGitSafe(['status', '--porcelain'], repoPath, { ignoreExitCode: true }),
    resolveRepositoryTopology(repoPath),
  ]);
  const branchName = branchResult.exitCode === 0 ? branchResult.stdout.trim() : null;
  const branch = branchName && branchName !== 'HEAD' ? branchName : null;
  const head = headResult.exitCode === 0 ? headResult.stdout.trim() : null;
  const clean = worktreeResult.exitCode === 0 ? worktreeResult.stdout.trim().length === 0 : null;
  const submodulesOnly = clean === false
    && (await inspectPinnedSubmoduleDrift(repoPath)).onlyRepairable;
  // Skip the network hop when this checkout's remote refs were already
  // refreshed inside the freshness window — the refs really are current, so
  // `fresh: true` stays truthful. This read used to be reachable only from the
  // app's Git tab; the Eidoverse page now runs it on every visit, where an
  // ungated fetch would cost two `git fetch`es per mount (twice that under
  // React StrictMode) for an answer that cannot have changed.
  // `remoteError` speaks only for the origin fetch: a successful fetch means
  // the displayed origin revision is current even when GitHub could not say
  // which repository is canonical, which is reported apart as `upstreamError`.
  const fetchResult = !topology.origin.hasOrigin
    ? { fresh: false, error: topology.error }
    : isFetchFresh(repoPath)
      ? { fresh: true, error: null }
      : await fetchOrigin(repoPath).then(
        () => ({ fresh: true, error: null }),
        () => ({ fresh: false, error: 'Could not refresh the origin repository' }),
      );

  const originRef = branch ? `refs/remotes/origin/${branch}` : null;
  const [originHeadResult, countsResult] = originRef
    ? await Promise.all([
      execGitSafe(['rev-parse', '--verify', originRef], repoPath, { ignoreExitCode: true }),
      execGitSafe(['rev-list', '--left-right', '--count', `HEAD...${originRef}`], repoPath, { ignoreExitCode: true }),
    ])
    : [null, null];
  const originHead = originHeadResult?.exitCode === 0 ? originHeadResult.stdout.trim() : null;
  const checkout = {
    id,
    label,
    present: true,
    branch,
    head,
    shortHead: head?.slice(0, 7) || null,
    clean,
    submodulesOnly,
    origin: {
      ...topology.origin,
      url: topology.origin.originUrl,
      head: originHead,
      shortHead: originHead?.slice(0, 7) || null,
    },
    upstream: topology.upstream
      ? {
        fullName: topology.upstream.fullName,
        owner: topology.upstream.owner,
        branch: topology.upstream.branch,
        host: topology.upstream.host,
      }
      : null,
    localVsOrigin: countsResult ? parseRevisionCounts(countsResult) : null,
    remoteFresh: fetchResult.fresh,
    remoteError: fetchResult.error,
    upstreamError: topology.origin.hasOrigin ? topology.error : null,
  };
  const [forkVsUpstream, runtimeBranchVsFork] = await Promise.all([
    compareForkWithUpstream(checkout, repoPath),
    includeRuntimeBranch ? runtimeBranchDrift(repoPath, topology) : null,
  ]);
  return { ...checkout, forkVsUpstream, runtimeBranchVsFork };
}

/**
 * Can a managed update fast-forward THIS checkout's origin fork from canonical
 * upstream? Only when all three hold:
 *
 * - it is the primary checkout — `syncManagedAppFork` only ever touches
 *   `app.repoPath`, so a companion's fork has no sync path at all;
 * - the credential can push to that fork — cloning someone else's fork of a
 *   third project is normal (Eidoverse's video checkout is `anima-research`'s
 *   fork), and PortOS can never move a repository it can only read;
 * - the fork has not diverged — a diverged fork cannot be fast-forwarded.
 *
 * This is what separates "behind, and one click fixes it" from "behind, and
 * nothing PortOS can do will change that" — an out-of-date advisory raised for
 * the latter is unactionable and never clears (#6321).
 */
const isForkSyncable = (source) => source.id === 'primary'
  && Boolean(source.origin?.isFork)
  && source.origin?.canPush === true
  && source.forkVsUpstream?.state !== 'diverged';

function sourceDescriptors(app) {
  const companions = Array.isArray(app?.companionRepoPaths)
    ? [...new Set(app.companionRepoPaths)].filter((path) => path && path !== app.repoPath)
    : [];
  return [
    { id: 'primary', label: app.name || 'Application', repoPath: app.repoPath, includeRuntimeBranch: app.id !== PORTOS_APP_ID },
    ...companions.map((repoPath, index) => ({
      id: `companion-${index + 1}`,
      label: basename(repoPath) || `Companion repository ${index + 1}`,
      repoPath,
    })),
  ];
}

function publicTarget(repository, role) {
  if (!repository?.fullName) return null;
  const host = repository.host || 'github.com';
  const forge = hostToWorkTracker(host);
  return {
    role,
    forge,
    fullName: repository.fullName,
    repoSpec: isGithubHost(host) ? `${githubApiHost(host)}/${repository.fullName}` : null,
  };
}

// Same rule the update itself applies. Lazy so this module's many importers
// do not pull in the PM2 service.
async function updateWouldRestart(app) {
  if (app && usesAppLifecycle(app)) return await readAppLifecycleStatus(app) === 'online';
  if (!app?.pm2ProcessNames?.length) return false;
  const { getProcessesToRestartOnUpdate } = await import('./pm2.js');
  return (await getProcessesToRestartOnUpdate(app.pm2ProcessNames, app.pm2Home)).length > 0;
}

export async function getManagedAppRepositorySources(app) {
  const descriptors = sourceDescriptors(app);
  const [inspected, updateRestartsApp, contributionTarget] = await Promise.all([
    Promise.all(descriptors.map(inspectCheckout)),
    updateWouldRestart(app),
    resolveAppContributionTarget(app).then(target => ({ target, error: null }), () => ({
      target: null, error: 'Contribution targets could not be verified. Check the fork origin, push URL and GitHub account.',
    })),
  ]);
  const sources = inspected.map((source) => ({ ...source, forkSyncable: isForkSyncable(source) }));
  const primary = sources[0] || null;
  const originTarget = publicTarget(primary?.origin, 'origin');
  const upstreamTarget = publicTarget(primary?.upstream, 'upstream');
  const canChoose = Boolean(primary?.origin?.isFork && originTarget && upstreamTarget);
  return {
    kind: 'managed-app',
    contribution: { mode: app.contributionMode ?? 'origin', ...contributionTarget },
    checkedAt: new Date().toISOString(),
    // Only what a managed update can actually pull forward: any checkout behind
    // its own origin, plus a fork behind upstream that PortOS is allowed to
    // fast-forward. A fork PortOS can only read stays visible on the Git tab
    // but never claims an update is available.
    updateAvailable: sources.some((source) => source.submodulesOnly || source.localVsOrigin?.behind > 0
      || (source.forkSyncable && ((source.forkVsUpstream?.behind || 0) > 0
        || (source.runtimeBranchVsFork?.behind || 0) > 0))),
    updatePullsAll: true,
    updateRestartsApp,
    issueTargets: {
      default: canChoose || primary?.origin?.isUpstream == null ? 'upstream' : 'origin',
      canChoose,
      origin: originTarget,
      upstream: upstreamTarget,
    },
    sources,
  };
}

export async function resolveManagedAppIssueTarget(app, preference = 'upstream') {
  const topology = await resolveRepositoryTopology(app.repoPath);
  const origin = publicTarget(topology.origin, 'origin');
  if (preference === 'origin') return origin;
  if (!topology.available) return null;
  const upstream = publicTarget(topology.upstream, 'upstream');
  if (!topology.isFork || !upstream) return origin;
  return upstream;
}

/** Fast-forward the primary checkout's GitHub fork without touching local files. */
export async function syncManagedAppFork(app, { includeRuntimeBranch = false } = {}) {
  const topology = await resolveRepositoryTopology(app.repoPath, { verifyWriteAccess: true });
  const { origin, upstream } = topology;
  if (!origin?.hasOrigin) {
    throw new ServerError('The app checkout has no Git origin.', { status: 400, code: 'NO_ORIGIN' });
  }
  if (!isGithubHost(origin.host)) {
    throw new ServerError('Fork sync is available only for GitHub origins.', { status: 400, code: 'NOT_GITHUB' });
  }
  if (!topology.available) {
    throw new ServerError('Could not determine the canonical upstream repository.', { status: 502, code: 'UPSTREAM_UNAVAILABLE' });
  }
  if (!topology.isFork) {
    throw new ServerError(`The origin is already the canonical ${origin.fullName} repository.`, { status: 400, code: 'ALREADY_UPSTREAM' });
  }
  if (origin.canPush !== true) {
    if (origin.canPush == null) {
      throw new ServerError(
        `GitHub could not confirm write access to ${origin.fullName}. Check the app’s GitHub account before syncing.`,
        { status: 403, code: 'FORK_WRITE_ACCESS_UNKNOWN' },
      );
    }
    throw new ServerError(
      `The ${origin.fullName} fork belongs to someone else — PortOS can read it but cannot push to it, `
      + `so it cannot be fast-forwarded from ${upstream.fullName}. Ask its owner to sync it, or point this app at a fork you control.`,
      { status: 403, code: 'FORK_NOT_WRITABLE' },
    );
  }
  const branch = upstream.branch || null;
  const runtimeBranch = includeRuntimeBranch ? await configuredRuntimeBranch(app.repoPath) : null;
  if (runtimeBranch && (!isBranchName(runtimeBranch) || !isBranchName(branch))) {
    throw new ServerError(
      'Check that portos.runtimeBranch is a branch name and that the upstream default branch can be detected, then retry.',
      { status: 400, code: 'FORK_RUNTIME_BRANCH_INVALID' },
    );
  }
  const forge = await resolveForgeForRepo(app.repoPath);
  const args = ['repo', 'sync', origin.fullName, '--source', upstream.fullName];
  if (branch) args.push('--branch', branch);
  const options = { cwd: app.repoPath, env: { ...withoutServerSecretsEnv(forge?.env), GH_HOST: githubApiHost(origin.host) } };
  const output = await execGh(args, GH_TIMEOUT_MS, options).catch((error) => {
    // Syncing upstream commits that touch `.github/workflows/` needs the token's
    // `workflow` scope: a credential fix, not a failed sync.
    const missingScopes = forgeMissingScopesOf(error);
    if (missingScopes.length > 0) {
      throw forgeScopeMissingError({ host: githubApiHost(origin.host), scopes: missingScopes, error: error.message });
    }
    if (/fast forward|diverge|non-fast/i.test(error.message || '')) {
      throw new ServerError(
        `The ${origin.fullName} fork has commits that cannot be fast-forwarded from ${upstream.fullName}. Reconcile those commits on GitHub before syncing.`,
        { status: 409, code: 'FORK_DIVERGED' },
      );
    }
    throw new ServerError(`Could not sync the app fork: ${error.message}`, { status: 502, code: 'FORK_SYNC_FAILED' });
  });
  // This action changed (or just rechecked) the branch that feeds the badge.
  // Do not return the pre-sync comparison on the immediately refreshed page.
  compareCache.delete(forkCompareKey(app.repoPath, origin, upstream, branch || 'main'));
  const runtimeMerge = runtimeBranch && runtimeBranch !== branch
    ? await mergeForkIntoRuntimeBranch(origin, branch, runtimeBranch, options)
    : null;
  return {
    synced: true,
    ...(runtimeMerge ? { runtimeMerge } : {}),
    alreadyUpToDate: /up to date/i.test(output),
    fullName: origin.fullName,
    source: upstream.fullName,
    branch,
    message: output.trim(),
  };
}

// Resolve the exact branch ref on the fork, not a possibly ambiguous branch/tag
// name. GitHub performs the merge on the destination branch without touching
// the checkout or overwriting its existing branch history.
async function mergeForkIntoRuntimeBranch(origin, source, target, options) {
  const host = githubApiHost(origin.host);
  const prefix = ['api', ...(host === 'github.com' ? [] : ['--hostname', host])];
  const repo = `repos/${origin.fullName}`;
  const headRef = source.split('/').map(encodeURIComponent).join('/');
  const action = `Merge ${source} into ${target} on ${origin.fullName}`;
  try {
    const head = (await execGh([
      ...prefix, `${repo}/git/ref/heads/${headRef}`, '--jq', '.object.sha',
    ], GH_TIMEOUT_MS, options)).trim();
    if (!/^[a-f0-9]{40}$/i.test(head)) throw new Error(`Could not resolve the fork's ${source} branch to a commit.`);
    const output = await execGh([
      ...prefix, '--method', 'POST', `${repo}/merges`,
      '--raw-field', `base=${target}`, '--raw-field', `head=${head}`,
    ], GH_TIMEOUT_MS, options);
    return { source, target, head, alreadyUpToDate: !output.trim() };
  } catch (error) {
    const scopes = forgeMissingScopesOf(error);
    if (scopes.length) throw forgeScopeMissingError({ host, scopes, error: error.message });
    if (/\bHTTP 409\b/i.test(error.message || '')) {
      throw new ServerError(
        `${action} has conflicts. Resolve them on a separate branch or pull request, then retry. The app checkout and processes were not changed.`,
        { status: 409, code: 'FORK_RUNTIME_MERGE_CONFLICT' },
      );
    }
    throw new ServerError(
      `${action} could not complete: ${error.message} Check branch existence, permissions, and protection rules, then retry. The app checkout and processes were not changed.`,
      { status: 502, code: 'FORK_RUNTIME_MERGE_FAILED' },
    );
  }
}

/** A one-run choice to work on the verified writable fork, not a change to its upstream policy. */
export async function pinAppForkOperation(app) {
  const target = await resolveAppContributionTarget(app);
  if (!target) throw new ServerError('This app is not configured for upstream contributions.', { status: 409, code: 'CONTRIBUTION_TARGET_UNVERIFIED' });
  return {
    contributionModeAtQueue: 'origin',
    contributionTargetAtQueue: {
      originRepo: target.origin.repoSpec,
      upstreamRepo: target.upstream.repoSpec,
      originId: target.origin.repositoryId,
      upstreamId: target.upstream.repositoryId,
      baseBranch: target.upstream.branch,
      originBranch: target.origin.branch,
    },
  };
}

export function isPinnedForkOperation(metadata) {
  return metadata?.contributionModeAtQueue === 'origin' && metadata.contributionTargetAtQueue != null;
}

/** Revalidate immutable fork authority before selecting an origin-only app view. */
export async function resolvePinnedForkOperationApp(app, metadata, repoPath = app?.repoPath) {
  if (!isPinnedForkOperation(metadata)) return app;
  if (metadata.contributionAuthorityConflict || metadata.contributionExecution || metadata.contributionFollowUp) {
    throw new ServerError('Fork operation authority conflicts with an upstream contribution. Requeue the operation.', { status: 409, code: 'CONTRIBUTION_TARGET_UNVERIFIED' });
  }
  const target = await resolveAppContributionTarget(app, { repoPath });
  const pin = metadata.contributionTargetAtQueue;
  if (!target || target.origin.repoSpec.toLowerCase() !== pin.originRepo?.toLowerCase()
    || target.upstream.repoSpec.toLowerCase() !== pin.upstreamRepo?.toLowerCase()
    || target.origin.repositoryId !== pin.originId || target.upstream.repositoryId !== pin.upstreamId
    || target.origin.branch !== pin.originBranch || target.upstream.branch !== pin.baseBranch) {
    throw new ServerError('The verified fork or upstream changed. Requeue the operation for the intended repository.', { status: 409, code: 'CONTRIBUTION_TARGET_CHANGED' });
  }
  return { ...app, contributionMode: 'origin', workTracker: 'github' };
}
