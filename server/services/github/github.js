import { hasHealthyAutoMergeRequest } from '../../lib/mergeGateContract.js';
import { spawn } from '../../lib/childProcess.js';
import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { join } from 'path';
import { createHash } from 'node:crypto';
import { PATHS, safeJSONParse, createCachedStore } from '../../lib/fileUtils.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { ServerError } from '../../lib/errorHandler.js';
import { createMutex } from '../../lib/asyncMutex.js';
import { dispatchHintFromLabels } from '../../lib/dispatchLabels.js';
import { isForgeNoAccessMessage, parseForgeMissingScopes } from '../../lib/forgeAccessErrors.js';

const REPOS_FILE = join(PATHS.data, 'github-repos.json');
const CONCURRENCY = 3;
const GITHUB_HOST = 'github.com';
const GITHUB_ENV_TOKEN_KEYS = ['GH_TOKEN', 'GITHUB_TOKEN'];
const REPO_SYNC_LIMIT = 200;
const SECRET_SYNC_TIMEOUT_MS = 30000;
const withGitHubMutation = createMutex();

const defaultData = () => ({
  repos: {},
  secrets: {},
  lastRepoSync: null,
  lastRepoSyncTruncated: false,
  githubUser: null
});

// Holds user flags and secret assignments, not just remote repo data. The
// store's serialized `mutate` owns every read-modify-write, and its
// `withLiveRestore` is registered in the live restore owner registry so a live restore
// invalidates the cache before queued mutations run.
const store = createCachedStore(REPOS_FILE, defaultData(), { context: 'github' });
const load = () => store.load();

export const withLiveRestore = (restore) => store.withLiveRestore(restore);

/** Test seam — drops the short-lived persisted-data cache. */
export const __resetGitHubDataCache = () => store.invalidateCache();

const DEFAULT_EXEC_GH_TIMEOUT_MS = 60000;
const githubDotComEnv = (baseEnv = process.env) => ({ ...baseEnv, GH_HOST: GITHUB_HOST });
const githubEnvironmentToken = (env = process.env) => (
  GITHUB_ENV_TOKEN_KEYS.map((key) => env[key]).find((value) => typeof value === 'string' && value.trim())?.trim() || null
);
const githubCredentialSource = (env = process.env) => (
  githubEnvironmentToken(env)
    ? 'env'
    : 'cli'
);
const githubPinnedEnv = (token, baseEnv = process.env) => {
  const env = githubDotComEnv(baseEnv);
  delete env.GITHUB_TOKEN;
  env.GH_TOKEN = token;
  return env;
};

const repoOwner = (fullName) => typeof fullName === 'string' ? fullName.split('/')[0] : null;
const repoBelongsToAccount = (repo, login) => (
  typeof login === 'string'
  && repoOwner(repo?.fullName)?.toLowerCase() === login.toLowerCase()
);
const reposForAccount = (data, login = data.githubUser) => Object.fromEntries(
  Object.entries(data.repos || {}).filter(([, repo]) => repoBelongsToAccount(repo, login))
);

// Consecutive-failure backoff, opt-in per call via `backoffKey`. A caller that
// polls the same gh read on every scheduler tick (branch-reconcile's `pr list`,
// updateChecker's release check, …) must not re-fire it on the very next tick
// after a failure — that is what piled up concurrent 60s-timeout `gh`
// processes across every managed repo during a real `gh` blip (branch-reconcile,
// updateChecker, and repeated retries all hit the same struggling `gh` at once).
// One-off/mutating calls (create a PR, merge, set a secret) intentionally opt
// out by not passing `backoffKey` — silently skipping those would be a correctness
// surprise, not a load-shedding win. In-memory only: a stuck cooldown clears
// itself after GH_BACKOFF_MAX_MS, same as a server restart would clear it.
const GH_BACKOFF_BASE_MS = 30_000;
const GH_BACKOFF_MAX_MS = 15 * 60 * 1000;
const ghCallBackoff = new Map();

function ghBackoffActive(key, now = Date.now()) {
  const entry = ghCallBackoff.get(key);
  return Boolean(entry && now < entry.retryAfter);
}

function recordGhCallOutcome(key, ok, maxMs = GH_BACKOFF_MAX_MS, now = Date.now()) {
  if (ok) {
    ghCallBackoff.delete(key);
    return;
  }
  const failures = (ghCallBackoff.get(key)?.failures || 0) + 1;
  const delay = Math.min(GH_BACKOFF_BASE_MS * 2 ** (failures - 1), maxMs);
  ghCallBackoff.set(key, { failures, retryAfter: now + delay });
}

/** Test seam — drops the in-memory `execGh` backoff state between runs. */
export function __resetGhCallBackoff() {
  ghCallBackoff.clear();
  ghQuotaScopes.clear();
  ghCallCounts.clear();
  ghAccountedSince = 0;
}

// Per-call-site counts for the commands that spend the hourly core quota.
// `gh` itself does not say which PortOS job issued the call, and a busy
// install was exhausting 5000 requests with nothing in the pm2 log. The
// label is the first stack frame outside this module. A line is logged at
// most once per window so the top callers stay visible without a new endpoint.
const GH_ACCOUNT_LOG_MS = 15 * 60 * 1000;
const ghCallCounts = new Map();
let ghAccountedSince = 0;

function ghCallerLabel() {
  const frames = String(new Error().stack || '').split('\n').slice(1);
  for (const frame of frames) {
    if (frame.includes('/services/github/github.js') || frame.includes('\\services\\github\\github.js')) continue;
    const named = frame.match(/at (?:async )?([^\s(]+) \(/);
    const file = frame.match(/\/(server\/[^:)]+):\d+:\d+/);
    const site = file ? file[1] : null;
    const fn = named && !named[1].includes('file:') && named[1] !== 'async' ? named[1].replace(/^Object\./, '') : '';
    if (site || fn) return site && fn ? `${site}:${fn}` : (site || fn);
  }
  return 'unknown';
}

function noteGhCall(args) {
  const kind = args?.[0];
  if (!['api', 'pr', 'issue', 'repo', 'auth'].includes(kind) || (kind === 'auth' && args[1] !== 'status')) return;
  if (isGhRateLimitProbe(args)) return;
  const now = Date.now();
  if (ghAccountedSince === 0) ghAccountedSince = now;
  if (now - ghAccountedSince >= GH_ACCOUNT_LOG_MS) {
    const rows = ghCallAccountingSnapshot();
    ghCallCounts.clear();
    ghAccountedSince = now;
    if (rows.length > 0) {
      const totals = rows.reduce((sum, row) => ({
        api: sum.api + row.api, pr: sum.pr + row.pr, issue: sum.issue + row.issue,
        repo: sum.repo + row.repo, auth: sum.auth + row.auth,
      }), { api: 0, pr: 0, issue: 0, repo: 0, auth: 0 });
      const top = rows.slice(0, 5).map((row) => `${row.caller}×${row.total}`).join(' ');
      console.log(`📊 gh calls ${totals.api} api, ${totals.pr} pr, ${totals.issue} issue, ${totals.repo} repo, ${totals.auth} auth status; top ${top}`);
    }
  }
  const label = ghCallerLabel();
  const row = ghCallCounts.get(label) || { api: 0, pr: 0, issue: 0, repo: 0, auth: 0 };
  row[kind] += 1;
  ghCallCounts.set(label, row);
}

/** In-memory counts since the last log window. Highest totals first. */
export function ghCallAccountingSnapshot() {
  return [...ghCallCounts.entries()]
    .map(([caller, counts]) => ({ caller, ...counts, total: counts.api + counts.pr + counts.issue + counts.repo + counts.auth }))
    .sort((a, b) => b.total - a.total || a.caller.localeCompare(b.caller));
}

// Pause the credential and API bucket GitHub actually limited. CLI commands
// with opaque transport honor all known buckets for that credential.
const GH_QUOTA_PROBE_MS = 15_000;
const GH_QUOTA_FALLBACK_MS = 60_000;
const GH_QUOTA_MAX_MS = 65 * 60 * 1000;
const ghQuotaScopes = new Map();

function ghFlag(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : args.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1);
}

/**
 * Cache/quota key for one gh credential on one host. Selects the dotcom or
 * enterprise token the way gh will, and never embeds the raw token: ambient
 * keyring operations are scoped by host alone, while explicit environment
 * credentials never share a key with a different token.
 */
function ghCredentialCacheKey(host, env) {
  const token = host === GITHUB_HOST || host.endsWith('.ghe.com')
    ? env.GH_TOKEN || env.GITHUB_TOKEN
    : env.GH_ENTERPRISE_TOKEN || env.GITHUB_ENTERPRISE_TOKEN;
  return `${host}#${token ? createHash('sha256').update(token).digest('hex') : 'keyring'}`;
}

function ghQuotaContext(args, env) {
  const repo = ghFlag(args, '--repo') || ghFlag(args, '-R');
  const host = (ghFlag(args, '--hostname') || repo?.match(/^(?:https?:\/\/)?([^/]+)\/[^/]+\/[^/]+(?:\/|$)/)?.[1]
    || env.GH_HOST || GITHUB_HOST).toLowerCase();
  const key = ghCredentialCacheKey(host, env);
  const flagsWithValue = new Set(['--hostname', '-H', '--header', '-X', '--method', '-f', '-F', '--raw-field', '--field', '--input', '--cache', '--jq', '-q', '--template', '-t']);
  let path;
  if (args[0] === 'api') {
    for (let index = 1; index < args.length; index++) {
      if (flagsWithValue.has(args[index])) index++;
      else if (!args[index].startsWith('-')) { path = args[index].replace(/^\/+/, ''); break; }
    }
  }
  const resource = path === 'graphql' ? 'graphql' : path?.startsWith('search/')
    ? (path.startsWith('search/code') ? 'code_search' : 'search')
    : path || (args[0] === 'auth' && args[1] === 'status') ? 'core' : null;
  return { host, key, resource };
}

function ghQuotaFor({ key, resource }, now) {
  const scope = ghQuotaScopes.get(key);
  if (!scope) return 0;
  for (const [bucket, until] of scope.waits) if (until <= now) scope.waits.delete(bucket);
  if (!scope.waits.size && !scope.probe) ghQuotaScopes.delete(key);
  const common = Math.max(scope.waits.get('*') || 0, scope.probingUntil || 0);
  return resource ? Math.max(common, scope.waits.get(resource) || 0)
    : Math.max(common, ...scope.waits.values());
}

function ghQuotaError(until) {
  return Object.assign(new Error(`Waiting for GitHub quota: backing off until ${new Date(until).toISOString()} after the GitHub API rate limit`), {
    code: 'GITHUB_QUOTA_WAIT', retryAt: until,
  });
}

function isGhRateLimitProbe(args) {
  return Array.isArray(args) && args[0] === 'api' && args.includes('rate_limit') && !args.includes('--method');
}

const isLocalGhCommand = args => args[0] === 'auth' && args[1] === 'token';

function ghRateLimitExceeded(stderr) {
  const text = String(stderr || '');
  if (/rate limiting is not enabled/i.test(text)) return false;
  return /rate limit exceeded|secondary rate limit|HTTP 429/i.test(text);
}

function ghRetryAfterMs(stderr, now) {
  const value = String(stderr || '').match(/(?:^|\n)retry-after:[ \t]*([^\r\n]+)/i)?.[1]?.trim()
    || String(stderr || '').match(/retry[- ]after:?[ \t]*(\d+)/i)?.[1];
  if (!value) return null;
  const until = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(until) ? Math.min(Math.max(now + 1000, until), now + GH_QUOTA_MAX_MS) : null;
}

function ghInlineResetMs(stderr, now) {
  const match = String(stderr || '').match(/\breset(?:s| at)?[:\s]+(\d{10})\b/i);
  if (!match) return null;
  const ms = Number(match[1]) * 1000;
  if (!Number.isFinite(ms)) return null;
  if (ms <= now) return now + GH_QUOTA_FALLBACK_MS;
  return Math.min(ms, now + GH_QUOTA_MAX_MS);
}

function readRateLimitReset(context, env, now) {
  return new Promise((resolve) => {
    const child = spawn('gh', ['api', 'rate_limit', '--hostname', context.host], { shell: false, env });
    let stdout = '';
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (err) { console.error(`❌ gh rate-limit probe: failed to kill child: ${err.message}`); }
      done(null);
    }, GH_QUOTA_PROBE_MS);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.on('error', () => done(null));
    child.on('close', (code) => {
      if (code !== 0) return done(null);
      const resources = safeJSONParse(stdout, null)?.resources || {};
      done(Object.entries(resources).flatMap(([bucket, row]) =>
        row?.remaining === 0 && Number.isFinite(row.reset) && row.reset * 1000 > now
          ? [[bucket, Math.min(row.reset * 1000, now + GH_QUOTA_MAX_MS)]] : []));
    });
  });
}

function armGhRateLimit(stderr, env, context) {
  const now = Date.now();
  const secondary = /secondary rate limit|HTTP 429/i.test(String(stderr || ''));
  const bucket = secondary ? '*' : context.resource || '*';
  const fallback = now + GH_QUOTA_FALLBACK_MS;
  const known = Math.max(ghInlineResetMs(stderr, now) || 0, ghRetryAfterMs(stderr, now) || 0);
  const scope = ghQuotaScopes.get(context.key) || { waits: new Map(), probe: null };
  ghQuotaScopes.set(context.key, scope);
  const extend = (family, until) => {
    const previous = scope.waits.get(family) || 0;
    if (until <= previous) return false;
    scope.waits.set(family, until);
    return previous <= now;
  };
  const announce = (until) => console.log(`⏳ GitHub API rate limit exceeded; gh calls back off until ${new Date(until).toISOString()}`);
  if (known || secondary) {
    if (extend(bucket, known || fallback)) announce(known || fallback);
    return known || fallback;
  }
  if (bucket !== '*') extend(bucket, fallback);
  if (!scope.probe) {
    scope.probingUntil = bucket === '*' ? fallback : 0;
    scope.probe = readRateLimitReset(context, env, now)
      .then(waiting => {
        if (ghQuotaScopes.get(context.key) !== scope) return;
        if (waiting?.length) {
          for (const [family, until] of waiting) extend(family, until);
        } else if (scope.probingUntil) extend('*', fallback);
        announce(Math.max(fallback, ...scope.waits.values()));
      })
      .catch(err => console.error(`❌ gh rate-limit probe failed: ${err.message}`))
      .finally(() => { scope.probe = null; scope.probingUntil = 0; });
  } else if (bucket === '*') scope.probingUntil ||= fallback;
  return fallback;
}

/**
 * Execute a gh CLI command safely using spawn. `gh` hits the network, so a
 * stalled call (bad credentials prompt, hung network) would otherwise leave
 * the returned promise pending forever and wedge scheduled jobs (prWatcher,
 * issueReconcile, branchReconcile, updateChecker) while orphaning the child
 * process. `timeoutMs` kills the child and rejects with a clear error; it's
 * cleared on normal exit so it never fires for a completed run. `input`, when
 * supplied, is written to stdin (used by structured `gh api --input -` calls).
 * `backoffKey`, when supplied, opts this call into the consecutive-failure
 * backoff above — see the comment there for why it's opt-in. `backoffMaxMs`
 * overrides the default cap: it MUST exceed the calling scheduler's own tick
 * interval, or the cooldown always expires before the next tick and never
 * actually suppresses a retry — a real attempt fires every tick regardless of
 * `backoffKey` (caught in review on the updateChecker caller: its 30-min
 * interval exceeds the 15-min default cap, so the backoff there was a no-op).
 */
export function execGh(args, timeoutMs = DEFAULT_EXEC_GH_TIMEOUT_MS, { cwd = null, env = null, input = null, backoffKey = null, backoffMaxMs = GH_BACKOFF_MAX_MS, result = false, signal } = {}) {
  if (signal?.aborted) return Promise.reject(new DOMException('gh command cancelled', 'AbortError'));
  const now = Date.now();
  const baseEnv = env || process.env;
  const context = ghQuotaContext(args, baseEnv);
  const until = ghQuotaFor(context, now);
  if (until > now && !isGhRateLimitProbe(args) && !isLocalGhCommand(args)) {
    return Promise.reject(ghQuotaError(until));
  }
  if (backoffKey !== null && ghBackoffActive(backoffKey)) {
    return Promise.reject(Object.assign(new Error(`gh command backing off for ${backoffKey} after repeated failures`), { code: 'GH_BACKOFF_ACTIVE' }));
  }
  noteGhCall(args);
  return new Promise((resolve, reject) => {
    const operation = 'gh command';
    const child = spawn('gh', args, {
      shell: false,
      ...(cwd ? { cwd, env: withSpawnCwdEnv(baseEnv, cwd) } : (env ? { env } : {}))
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const settle = (ok) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (backoffKey !== null && ok !== null) recordGhCallOutcome(backoffKey, ok, backoffMaxMs);
    };
    const onAbort = () => {
      if (settled) return;
      clearTimeout(timer);
      settle(null);
      try { child.kill('SIGKILL'); } catch (err) { console.error(`❌ execGh: failed to kill cancelled ${operation}: ${err.message}`); }
      reject(new DOMException('gh command cancelled', 'AbortError'));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      // setTimeout callback boundary — guard so a kill() throw can't crash
      // the process (e.g. the child already exited between checks).
      try { child.kill('SIGKILL'); } catch (err) { console.error(`❌ execGh: failed to kill timed-out ${operation}: ${err.message}`); }
      settle(false);
      reject(Object.assign(new Error(`${operation} timed out after ${timeoutMs}ms`), { ghStderr: stderr.trim() }));
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code, exitSignal) => {
      if (timedOut || settled) return;
      clearTimeout(timer);
      if (exitSignal === 'SIGTERM' || (code !== 0 && isHostShuttingDown())) {
        // PM2 may deliver SIGTERM to the child before the host latch is set.
        // Other signals count as failures unless the host confirms shutdown.
        // Cancellation says nothing about forge health; preserve prior backoff.
        settle(null);
        reject(Object.assign(new Error(exitSignal ? `gh command cancelled by ${exitSignal}` : 'gh command cancelled during host shutdown'), {
          name: 'AbortError', signal: exitSignal, terminated: Boolean(exitSignal)
        }));
      } else if (code !== 0) {
        const detail = stderr.trim();
        // A no-access 404 is PERMANENT until credentials change, so it must not
        // feed the consecutive-failure backoff: that would park the shared
        // `repoSpec` key for every other caller over a condition retrying can
        // never clear. `settle(null)` preserves whatever backoff a genuinely
        // transient failure already recorded. See lib/forgeAccessErrors.js.
        const noAccess = isForgeNoAccessMessage(detail);
        // A missing OAuth scope is permanent until the token is refreshed, the
        // same as no-access: retrying cannot clear it, so it stays out of backoff.
        const missingScopes = parseForgeMissingScopes(detail);
        const headers = /^HTTP\//.test(stdout) && (args.includes('--include') || args.includes('-i'))
          ? stdout.split(/\r?\n\r?\n/, 1)[0] : '';
        const rateLimited = ghRateLimitExceeded(detail) || /x-ratelimit-remaining:[ \t]*0(?:\r?\n|$)/i.test(headers);
        const retryAt = rateLimited ? armGhRateLimit(`${detail}\n${headers}`, baseEnv, context) : null;
        // A rate-limit pause is the global quota window, not another
        // exponential step on this key.
        settle(noAccess || missingScopes.length > 0 || rateLimited ? null : false);
        const error = new Error(detail || `gh exited with ${exitSignal ? `signal ${exitSignal}` : `code ${code}`}`);
        error.ghExitCode = code;
        error.ghStderr = detail;
        if (result) error.ghStdout = stdout.trim();
        if (retryAt) Object.assign(error, { code: 'GITHUB_QUOTA_WAIT', retryAt });
        if (noAccess) error.ghNoAccess = true;
        if (missingScopes.length > 0) error.ghMissingScopes = missingScopes;
        reject(error);
      } else {
        settle(true);
        resolve(result ? { stdout: stdout.trim(), stderr: stderr.trim(), code: 0 } : stdout.trim());
      }
    });
    child.on('error', (err) => {
      if (timedOut) return;
      clearTimeout(timer);
      settle(false);
      reject(Object.assign(err, { ghStderr: stderr.trim() }));
    });
    if (input !== null && input !== undefined) {
      child.stdin.on('error', (err) => {
        if (timedOut || err.code === 'EPIPE') return;
        clearTimeout(timer);
        settle(false);
        reject(err);
      });
      child.stdin.end(String(input));
    }
  });
}

/** CLI-shaped result for detector callers migrating from ungated spawn helpers. */
export function runGitHubCli(args, timeoutMs, options) {
  return execGh(args, timeoutMs, { ...options, result: true }).catch(error => ({
    stdout: error.ghStdout || '',
    stderr: error.retryAt ? [error.ghStderr, ghQuotaError(error.retryAt).message].filter(Boolean).join('\n') : error.ghStderr || error.message,
    code: error.ghExitCode ?? -1,
    ...(error.retryAt ? { retryAt: error.retryAt } : {}),
  }));
}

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

/**
 * Sync repos from GitHub using gh CLI
 */
export async function syncRepos() {
  return withGitHubMutation(async () => {
    const auth = await getPinnedGitHubAuth();
    if (!auth.authenticated || !auth.login) {
      throw new ServerError(auth.remedy || 'Sign in to GitHub before syncing repositories.', {
        status: 401,
        code: 'GITHUB_NOT_AUTHENTICATED'
      });
    }
    const owner = auth.login;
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
    // mutate persists whatever fn returns, so the outcome lists are captured by closure.
    const data = await store.mutate((current) => {
      const remoteNames = new Set();

      for (const repo of remoteRepos) {
        const fullName = repo.nameWithOwner;
        remoteNames.add(fullName);
        const existing = current.repos[fullName] || {};
        current.repos[fullName] = {
          name: repo.name,
          fullName,
          description: repo.description || '',
          isArchived: repo.isArchived,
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
      // for no reason but a scope change. Only drop cached rows that carry
      // no user configuration; anything else is stamped, not deleted, so a
      // real deletion still eventually clears once nothing is left to lose.
      const candidates = listingMayBeTruncated
        ? []
        : Object.entries(current.repos)
          .filter(([, repo]) => repoBelongsToAccount(repo, owner) && !remoteNames.has(repo.fullName));
      for (const [fullName, repo] of candidates) {
        const hasUserState = repo.managedSecrets?.length > 0 || Object.keys(repo.flags || {}).length > 0;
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
    });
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
  if (!auth.authenticated || !auth.login) {
    throw new ServerError(auth.remedy || 'Sign in to GitHub before changing repositories.', {
      status: 401,
      code: 'GITHUB_NOT_AUTHENTICATED'
    });
  }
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
 * Set a secret value and sync to all repos with it in managedSecrets
 */
export async function setSecret(name, value) {
  return withGitHubMutation(async () => {
    const accountData = await load();
    await requireActiveCachedAccount(accountData);

    // Secret operations alone need settings; repo reads and sync keep this subtree lazy.
    const { getSettings, updateSettings } = await import('../settings.js');
    // Store value in settings.json (never returned to client)
    const settings = await getSettings();
    const secrets = settings.secrets || {};
    secrets[name] = value;
    await updateSettings({ secrets });

    // Update metadata in github-repos.json
    await store.mutate((data) => {
      data.secrets[name] = {
        hasValue: true,
        updatedAt: new Date().toISOString()
      };
    });

    // Call the unwrapped `*Now` form, not `syncSecretToRepos` — `setSecret` is
    // already inside `withGitHubMutation`, and the mutex is non-reentrant with
    // no timeout, so re-entering it here would deadlock every GitHub mutation
    // for the life of the process.
    return syncSecretToReposNow(name);
  });
}

/**
 * Sync a secret to all repos that have it in managedSecrets
 */
export async function syncSecretToRepos(name) {
  return withGitHubMutation(() => syncSecretToReposNow(name));
}

async function syncSecretToReposNow(name) {
  const data = await load();
  const auth = await requireActiveCachedAccount(data);
  const { getSettings } = await import('../settings.js');
  const settings = await getSettings();
  const value = settings.secrets?.[name];
  if (!value) throw new ServerError(`No value stored for secret: ${name}`, { status: 400, code: 'SECRET_NOT_CONFIGURED' });

  const targetRepos = Object.values(data.repos).filter(
    r => repoBelongsToAccount(r, auth.login) && r.managedSecrets?.includes(name) && !r.isArchived
  );

  if (targetRepos.length === 0) {
    return { synced: 0, failed: 0, errors: [] };
  }

  let synced = 0;
  let failed = 0;
  const errors = [];
  const succeeded = new Set();

  const tasks = targetRepos.map(repo => async () => {
    const result = await syncOneSecret(name, value, repo.fullName, auth.env);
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
    for (const fullName of succeeded) {
      if (current.repos[fullName]) {
        current.repos[fullName].lastSecretSync = new Date().toISOString();
      }
    }
  });

  console.log(`🔑 Secret ${name} synced to ${synced} repos (${failed} failed)`);
  return { synced, failed, errors };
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
  return withGitHubMutation(async () => {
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

// --- Forge (gh CLI) reachability -------------------------------------------
//
// Roughly thirty call sites across PortOS run `gh` and swallow the failure into
// an empty result (`.catch(() => [])`). That collapses "the forge said there is
// nothing" into "we could not ask the forge" — the exact conflation the root
// AGENTS.md's sentinel-and-validate rule exists to prevent. In practice it means
// a `gh` that cannot reach api.github.com is indistinguishable from a quiet
// repo: prWatcher sees no PRs, branchReconcile sees no branches, and an agent
// told to open a PR reports success having opened nothing.
//
// This probe answers the question those call sites cannot: is `gh` actually
// usable right now, and if not, which of the three failure modes is it? Callers
// stay unchanged — the value is that the state is *reportable* (see the `forge`
// block on GET /api/system/health/details) instead of silently absent.

const GH_PROBE_TIMEOUT_MS = 10000;
const GH_HEALTH_TTL_MS = 60000;

// Matched against `gh`'s stderr. Auth is checked first: an unauthenticated `gh`
// can still reach the network, and its message is the more actionable one.
const GH_AUTH_MARKERS = [
  'not logged in',
  'authentication required',
  'requires authentication',
  'bad credentials',
  'gh auth login',
  'no such host: authentication'
];

// A blocked or broken transport. `bad file descriptor` belongs here because an
// outbound-filtering firewall (Little Snitch and friends) denies the connect()
// rather than refusing it, and Go surfaces that as EBADF — which reads like a
// local bug unless it is named as a network failure.
const GH_NETWORK_MARKERS = [
  'dial tcp',
  'bad file descriptor',
  'no such host',
  'connection refused',
  'connection reset',
  'network is unreachable',
  'i/o timeout',
  'timed out',
  'tls handshake',
  'certificate',
  // gh's own DNS/connect-failure wrapper (seen on gh 2.9x), distinct from the
  // raw Go transport strings above — this is what a `--hostname` pointed at an
  // unreachable or misresolved self-hosted GitHub Enterprise instance actually
  // prints, and it was falling through to the generic 'error' bucket.
  'error connecting to'
];

const includesAny = (haystack, needles) => needles.some(n => haystack.includes(n));

// GitHub Enterprise Server admins can disable the `/rate_limit` endpoint
// outright (a documented GHES setting) — `gh api rate_limit` then fails with
// "HTTP 404: Rate limiting is not enabled" even though `gh` successfully
// authenticated and round-tripped to that host. This bucket is only valid
// because probeGh is classifyGhProbe's one caller and always hits
// `/rate_limit` (see probeGh) — that response is proof the forge IS
// reachable, not evidence it is not. Without this marker it fell into the
// generic 'error' bucket ("gh failed for an unrecognised reason"), so a
// perfectly healthy GHES install with rate limiting turned off never got
// past the health gate to list PRs/issues. If classifyGhProbe ever gains a
// second caller probing a different endpoint, move this bucket into probeGh
// so it stays scoped to the endpoint it actually describes.
const GH_RATE_LIMIT_DISABLED_MARKERS = [
  'rate limiting is not enabled'
];

/**
 * Classify a `gh` probe result. Split out from the spawn so the mapping from
 * failure text to status is testable without a network or a `gh` binary.
 *
 * @param {{ code?: number|null, stderr?: string, spawnError?: Error|null }} probe
 * @returns {{ status: 'ok'|'not-installed'|'not-authenticated'|'unreachable'|'rate-limited'|'error', detail: string|null }}
 */
export function classifyGhProbe({ code = null, stderr = '', spawnError = null } = {}) {
  if (spawnError) {
    // ENOENT is the only spawn error that reliably means "no binary on PATH";
    // anything else (EACCES, EPERM) is a real local fault worth reporting as-is.
    const status = spawnError.code === 'ENOENT' ? 'not-installed' : 'error';
    return { status, detail: spawnError.message || String(spawnError) };
  }
  if (code === 0) return { status: 'ok', detail: null };

  const text = String(stderr || '').trim();
  const lower = text.toLowerCase();
  if (ghRateLimitExceeded(text) || /waiting for github quota/i.test(text)) return { status: 'rate-limited', detail: text };
  if (includesAny(lower, GH_AUTH_MARKERS)) return { status: 'not-authenticated', detail: text || null };
  if (includesAny(lower, GH_RATE_LIMIT_DISABLED_MARKERS)) return { status: 'ok', detail: null };
  if (includesAny(lower, GH_NETWORK_MARKERS)) return { status: 'unreachable', detail: text || null };
  return { status: 'error', detail: text || `gh exited with code ${code}` };
}

/**
 * Human-readable remedy for a given probe status. Kept beside the classifier so
 * the message and the state it describes cannot drift apart.
 */
export function ghRemedy(status, { hostname = null } = {}) {
  switch (status) {
    case 'not-installed':
      return 'Install the GitHub CLI (brew install gh) to let PortOS read pull requests and issues.';
    case 'not-authenticated':
      // gh keeps one credential per host, and SSH access to a repo's git remote
      // grants no API access — so an enterprise host needs its own login.
      return hostname
        ? `Run \`gh auth login --hostname ${hostname}\` — gh has no usable credential for ${hostname} (SSH git access does not grant API access).`
        : 'Run `gh auth login` — PortOS can reach GitHub but has no usable credential.';
    case 'unreachable':
      return 'gh cannot open an outbound connection. If an outbound firewall (e.g. Little Snitch) is installed, allow the gh binary to reach api.github.com — a denied connect surfaces as "bad file descriptor".';
    case 'rate-limited':
      return 'Wait for the GitHub quota to reset. Signing in again won’t reset the quota.';
    case 'error':
      return 'gh failed for an unrecognised reason — run `gh api rate_limit` in a terminal to see the full output.';
    default:
      return null;
  }
}

// Keyed by hostname (`''` = gh's default host). An operator commonly has a
// working github.com credential and a broken enterprise one (or the reverse), so
// one process-wide verdict would report the wrong forge's health — the same
// host-keying prWatcher's self-login cache already needs.
const ghHealthCache = new Map();

function probeGh(timeoutMs, hostname, env = null) {
  return new Promise((resolve) => {
    // `rate_limit` is authenticated, cheap, and — unlike every other endpoint —
    // does not itself consume quota, so polling this probe is free.
    // `--hostname` is required for an enterprise host: without it `gh api`
    // targets github.com regardless of cwd, so an enterprise repo would be
    // gated on a host it never talks to.
    const args = hostname ? ['api', 'rate_limit', '--hostname', hostname] : ['api', 'rate_limit'];
    const child = spawn('gh', args, { shell: false, ...(env ? { env } : {}) });
    let stderr = '';
    let settled = false;
    const done = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => {
      // setTimeout callback boundary — a kill() throw here would be uncaught.
      try { child.kill('SIGKILL'); } catch (err) { console.error(`❌ gh health probe: failed to kill child: ${err.message}`); }
      done({ code: null, stderr: `gh api rate_limit timed out after ${timeoutMs}ms`, spawnError: null });
    }, timeoutMs);
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => done({ code: null, stderr, spawnError: err }));
    child.on('close', (code) => done({ code, stderr, spawnError: null }));
  });
}

/**
 * Probe whether `gh` can actually talk to the forge right now.
 *
 * Result is cached per host for a minute — /api/system/health/details is polled,
 * and the probe spawns a process. Pass `{ force: true }` to bypass the cache.
 *
 * @param {{ force?: boolean, timeoutMs?: number, hostname?: string|null, env?: object|null }} [opts]
 *   `hostname` targets a specific forge host (a GitHub Enterprise install);
 *   omitted means gh's default host.
 * @returns {Promise<{ status: string, ok: boolean, detail: string|null, remedy: string|null, checkedAt: string }>}
 */
export async function checkGhHealth({ force = false, timeoutMs = GH_PROBE_TIMEOUT_MS, hostname = null, env = null } = {}) {
  const now = Date.now();
  // A null env means the probe inherits process.env, so key off the same view.
  const probeEnv = env || process.env;
  const host = (hostname || probeEnv.GH_HOST || GITHUB_HOST).toLowerCase();
  const key = ghCredentialCacheKey(host, probeEnv);
  const cached = ghHealthCache.get(key);
  if (!force && cached && (now - cached.at) < GH_HEALTH_TTL_MS) return cached.health;

  const { status, detail } = classifyGhProbe(await probeGh(timeoutMs, hostname, env));
  const health = {
    status,
    ok: status === 'ok',
    detail,
    remedy: ghRemedy(status, { hostname }),
    checkedAt: new Date(now).toISOString()
  };
  // Drop expired verdicts so the cache cannot grow with every credential ever seen.
  for (const [cacheKey, entry] of ghHealthCache) {
    if ((now - entry.at) >= GH_HEALTH_TTL_MS) ghHealthCache.delete(cacheKey);
  }
  ghHealthCache.set(key, { health, at: now });
  return health;
}

/**
 * Resolve the account the GitHub CLI will actually use ON GITHUB.COM. A
 * successful `api user` is stronger than merely finding a token: it proves
 * the credential works and gives repo sync the owner it must query. The login
 * is returned only to the local UI; the credential inventory reduces this to
 * presence/source.
 *
 * Unlike `checkGhHealth`/`probeGh` below (which accept a `hostname` for a
 * GitHub Enterprise forge), this repo-sync feature is intentionally
 * github.com-only — the UI it backs links directly to `https://github.com/…`
 * and lists the account's own personal/org repos, not a per-project managed
 * host. Do not thread an enterprise hostname through here without also
 * reworking that UI.
 */
export async function getGitHubAuthStatus({ env = process.env } = {}) {
  const credentialSource = githubCredentialSource(env);
  const attempt = await execGh(
    ['api', 'user', '--hostname', GITHUB_HOST, '--jq', '.login'],
    GH_PROBE_TIMEOUT_MS,
    { env: githubDotComEnv(env) },
  )
    .then((login) => ({ login, error: null }))
    .catch((error) => ({ login: null, error }));
  if (attempt.login) {
    return { authenticated: true, status: 'ok', login: attempt.login, credentialSource, remedy: null };
  }

  const classified = attempt.error?.ghExitCode !== undefined
    ? classifyGhProbe({ code: attempt.error.ghExitCode, stderr: attempt.error.ghStderr })
    : attempt.error?.code
      ? classifyGhProbe({ spawnError: attempt.error })
      : classifyGhProbe({ code: null, stderr: attempt.error?.message });
  const status = classified.status === 'ok' ? 'error' : classified.status;
  return {
    authenticated: false,
    status,
    login: null,
    credentialSource,
    remedy: credentialSource === 'env' && status === 'not-authenticated'
      ? 'GH_TOKEN or GITHUB_TOKEN is set but GitHub rejected it. Update or remove that environment credential before using gh auth login.'
      : ghRemedy(status),
  };
}

async function getPinnedGitHubAuth() {
  const baseEnv = { ...process.env };
  const environmentToken = githubEnvironmentToken(baseEnv);
  const status = await getGitHubAuthStatus({
    env: environmentToken ? githubPinnedEnv(environmentToken, baseEnv) : baseEnv,
  });
  if (!status.authenticated || !status.login) return status;

  const token = environmentToken || await execGh([
    'auth', 'token', '--user', status.login, '--hostname', GITHUB_HOST,
  ], GH_PROBE_TIMEOUT_MS, { env: githubDotComEnv(baseEnv) })
    // `--user` on `gh auth token` is a relatively recent flag. PortOS installs
    // upgrade independently, so an older local `gh` is a normal state, not an
    // edge case — fall back to the unqualified form, which still resolves to
    // the single active account `getGitHubAuthStatus` just verified.
    .catch(() => execGh(
      ['auth', 'token', '--hostname', GITHUB_HOST],
      GH_PROBE_TIMEOUT_MS,
      { env: githubDotComEnv(baseEnv) },
    ))
    .catch(() => null);
  if (!token) {
    throw new ServerError('Could not pin the active GitHub credential. Re-authenticate with gh and try again.', {
      status: 503,
      code: 'GITHUB_CREDENTIAL_UNAVAILABLE'
    });
  }
  return { ...status, env: githubPinnedEnv(token, baseEnv) };
}

/** Test seam — drops the memoized probe results. */
export function __resetGhHealthCache() {
  ghHealthCache.clear();
}

/**
 * Gate for a forge-dependent scheduled job (#3358). Runs the probe and, when the
 * forge is NOT usable, emits ONE single-line error naming the job and the probe
 * status — then the caller skips the cycle instead of executing against a forge
 * it cannot read and concluding "everything is quiet".
 *
 * A probe that itself blows up is reported as `error` rather than silently
 * passing: "we could not even ask whether we can ask" is still not `ok`.
 *
 * @param {string} label - job name for the log line (e.g. 'pr-watcher')
 * @param {{ hostname?: string|null }} [opts] - the forge host this job actually
 *   talks to. Pass it whenever the caller knows the repo's host: a bare probe
 *   hits github.com, so an enterprise job would otherwise be gated on the health
 *   of a host it never contacts (and vice versa).
 * @returns {Promise<{ ok: boolean, status: string, detail: string|null, remedy: string|null }>}
 */
export async function ensureForgeReachable(label, { hostname = null, env = null } = {}) {
  const health = await checkGhHealth({ hostname, env }).catch(err => ({
    status: 'error', ok: false, detail: err.message, remedy: ghRemedy('error', { hostname })
  }));
  if (health.ok) return health;
  const detail = health.detail ? ` — ${String(health.detail).split('\n')[0].slice(0, 160)}` : '';
  const where = hostname ? ` on ${hostname}` : '';
  console.error(`❌ GitHub poll: ${label}: skipping this cycle, gh is ${health.status}${where}${detail}`);
  return health;
}

/**
 * Does a pull request exist for `branch`? Three answers, never collapsed to two
 * (#3358): `found` (the forge has one), `none` (the forge answered and has
 * none), `unavailable` (we could not ask). A caller must never read
 * `unavailable` as `none` — that is how a run that opened no PR gets recorded as
 * a success while `gh` is firewalled.
 *
 * `--state all` deliberately: a PR that was opened and then closed still proves
 * the agent DID reach the forge, which is the question being asked by default.
 * Duplicate-creation recovery needs only the currently open PR.
 *
 * @param {string} branch - head branch name
 * @param {{ cwd?: string, env?: object|null, openOnly?: boolean }} [opts] - repo dir gh resolves the
 *   remote from, and the env overlay to run under. Pass the `env` from
 *   `resolveForgeForRepo` so the lookup authenticates as the SAME repo-owner-
 *   pinned account that opened the PR — on a multi-login host the ambient
 *   account may not even see it, which would read as "no PR".
 * @returns {Promise<{ status: 'found'|'none'|'unavailable', number: number|null, url: string|null, body: string|null, detail: string|null }>}
 */
export async function findPullRequestForBranch(branch, { cwd = null, env = null, includeDraft = false, openOnly = false } = {}) {
  if (!branch) return { status: 'unavailable', number: null, url: null, detail: 'no branch name' };
  const raw = await execGh(
    ['pr', 'list', '--head', branch, '--state', openOnly ? 'open' : 'all', '--limit', '1', '--json', 'number,url,body,state,isDraft,mergedAt,autoMergeRequest,headRefName,headRefOid,baseRefName,isCrossRepository,statusCheckRollup'],
    DEFAULT_EXEC_GH_TIMEOUT_MS,
    { cwd, env }
  ).catch(err => err);
  if (raw instanceof Error) {
    return { status: 'unavailable', number: null, url: null, detail: raw.message };
  }
  const parsed = safeJSONParse(raw, null);
  // A zero-exit gh that emitted nothing parseable told us nothing — that is
  // "could not ask", not "no PR".
  if (!Array.isArray(parsed)) {
    return { status: 'unavailable', number: null, url: null, detail: 'gh returned unparseable output' };
  }
  const pr = parsed[0];
  if (!pr) return { status: 'none', number: null, url: null, detail: null };
  const mergedAt = typeof pr.mergedAt === 'string' && Number.isFinite(Date.parse(pr.mergedAt)) ? pr.mergedAt : null;
  return {
    status: 'found',
    number: pr.number ?? null, url: pr.url || null, body: typeof pr.body === 'string' ? pr.body : null,
    detail: pr.state || null, headRefOid: typeof pr.headRefOid === 'string' ? pr.headRefOid : null,
    headBranch: pr.headRefName, baseBranch: pr.baseRefName, sameRepository: pr.isCrossRepository === false,
    autoMergeEnabled: hasHealthyAutoMergeRequest(pr),
    ...(mergedAt ? { mergedAt } : {}), ...(includeDraft ? { isDraft: pr.isDraft === true } : {}),
  };
}

/**
 * Read ONE pull request's state. Same two-not-three-answers discipline as
 * `findPullRequestForBranch`: `known` carries a real forge answer, `unavailable`
 * means we could not ask (gh firewalled, PR deleted, unparseable output). A
 * caller must never read `unavailable` as "not merged" — the whole point is to
 * distinguish "the forge says OPEN" from "we never got to ask", because the
 * merge-follow-up reaper turns the first into a needs-manual-finish failure and
 * the second must leave prior behavior alone.
 *
 * GitHub only. PortOS opens GitLab MRs too, and `gh pr view` against a GitLab
 * URL answers nothing useful — callers classify the host first and skip this.
 *
 * @param {string} prRef - PR url or number (anything `gh pr view` accepts)
 * @param {{ cwd?: string, env?: object|null }} [opts] - repo dir gh resolves the
 *   remote from, and the env overlay to run under (see `resolveForgeForRepo`).
 * @returns {Promise<{ status: 'known'|'unavailable', state: string|null, detail: string|null }>}
 *   `state` is upper-cased (`MERGED` / `OPEN` / `CLOSED`) when status is `known`.
 */
export async function getPullRequestState(prRef, { cwd = null, env = null } = {}) {
  if (!prRef) return { status: 'unavailable', state: null, detail: 'no PR reference' };
  const { readPullRequestOutcome } = await import('../prProbe.js');
  const { view, reason } = await readPullRequestOutcome(prRef, 'state', { cwd, env, timeoutMs: DEFAULT_EXEC_GH_TIMEOUT_MS });
  if (!view) return { status: 'unavailable', state: null, detail: reason };
  const state = typeof view.state === 'string' ? view.state.toUpperCase() : null;
  // A zero-exit gh that emitted nothing parseable told us nothing.
  if (!state) return { status: 'unavailable', state: null, detail: 'gh returned unparseable output' };
  return { status: 'known', state, detail: null };
}

/**
 * Read one issue's `model:`/`effort:` dispatch-hint labels, for a caller (e.g.
 * branch-reconcile's per-branch prompt line) that wants to route an
 * issue-derived branch by the same labels a planner already chose. GitHub only
 * — same scope as `findPullRequestForBranch` / `getPullRequestState`.
 *
 * Same two-not-three-answers discipline as those two: `unavailable` means we
 * could not ask (gh firewalled, issue deleted, unparseable output) and a
 * caller must never read it as "no labels" — the whole point is to let a
 * failed read be silently omitted rather than misreported as an actual
 * absence of dispatch hints.
 *
 * @param {number|string} issueNumber
 * @param {{ cwd?: string, env?: object|null }} [opts] - repo dir gh resolves the remote from, and the env overlay to run under
 * @returns {Promise<{ status: 'known'|'unavailable', model: string|null, effort: string|null }>}
 */
export async function getIssueDispatchHint(issueNumber, { cwd = null, env = null } = {}) {
  if (!issueNumber) return { status: 'unavailable', model: null, effort: null };
  const raw = await execGh(
    ['issue', 'view', String(issueNumber), '--json', 'labels'],
    DEFAULT_EXEC_GH_TIMEOUT_MS,
    { cwd, env }
  ).catch(err => err);
  if (raw instanceof Error) return { status: 'unavailable', model: null, effort: null };
  const parsed = safeJSONParse(raw, null);
  const labels = Array.isArray(parsed?.labels) ? parsed.labels : null;
  // A zero-exit gh that emitted nothing parseable told us nothing.
  if (!labels) return { status: 'unavailable', model: null, effort: null };
  const names = labels.map((l) => (typeof l?.name === 'string' ? l.name : '')).filter(Boolean);
  return { status: 'known', ...dispatchHintFromLabels(names) };
}
