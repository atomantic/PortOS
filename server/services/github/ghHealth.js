/** Probe GitHub CLI reachability and resolve authenticated GitHub credentials. */

import { safeJSONParse } from '../../lib/fileUtils.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { spawn } from '../../lib/childProcess.js';
import { ServerError } from '../../lib/errorHandler.js';
import { withoutServerSecretsEnv } from '../../lib/serverSecretEnv.js';
import { execGh, GITHUB_HOST, ghCredentialCacheKey, ghListQuotaWaitUntil, ghQuotaError, observeGhQuota, ghRateLimitExceeded } from './ghCli.js';

const GITHUB_ENV_TOKEN_KEYS = ['GH_TOKEN', 'GITHUB_TOKEN'];
const githubDotComEnv = (baseEnv) => ({ ...withoutServerSecretsEnv(baseEnv), GH_HOST: GITHUB_HOST });
const githubEnvironmentToken = (env = process.env) => (
  GITHUB_ENV_TOKEN_KEYS.map((key) => env[key]).find((value) => typeof value === 'string' && value.trim())?.trim() || null
);
const githubCredentialSource = (env = process.env) => (
  githubEnvironmentToken(env)
    ? 'env'
    : 'cli'
);
const githubPinnedEnv = (token, baseEnv) => {
  const env = githubDotComEnv(baseEnv);
  delete env.GITHUB_TOKEN;
  env.GH_TOKEN = token;
  return env;
};

// --- Forge (gh CLI) reachability -------------------------------------------
//
// Roughly thirty call sites across PortOS run `gh` and swallow the failure into
// an empty result (`.catch(() => [])`). That collapses "the forge said there is
// nothing" into "we could not ask the forge" — the exact conflation the root
// AGENTS.md's sentinel-and-validate rule exists to prevent. In practice it means
// a `gh` that cannot reach api.github.com is indistinguishable from a quiet
// repo: the PR reviewer sees no PRs, branchReconcile sees no branches, and an agent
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
 * Classify an `execGh` rejection: a non-zero exit by its stderr, a spawn
 * failure by its errno code, anything else by its message. A gh timeout carries
 * the HTTP code GATEWAY_TIMEOUT rather than a spawn errno, so its message is
 * what marks the call as unreachable.
 */
export function classifyGhError(error) {
  // Admission may reject before spawning gh, and a header-only quota failure
  // may have no rate-limit wording on stderr. The typed result is authoritative.
  if (error?.code === 'GITHUB_QUOTA_WAIT') return { status: 'rate-limited', detail: error.message };
  if (error?.ghExitCode !== undefined) return classifyGhProbe({ code: error.ghExitCode, stderr: error.ghStderr });
  if (error?.code && error.code !== 'GATEWAY_TIMEOUT') return classifyGhProbe({ spawnError: error });
  return classifyGhProbe({ code: null, stderr: error?.message });
}

/**
 * Human-readable remedy for a given probe status. Kept beside the classifier so
 * the message and the state it describes cannot drift apart.
 */
export function ghRemedy(status, { hostname = null } = {}) {
  switch (status) {
    case 'not-installed':
      return 'Install the GitHub CLI from Settings › Software to let PortOS read pull requests and issues.';
    case 'not-authenticated':
      // gh keeps one credential per host, and SSH access to a repo's git remote
      // grants no API access — so an enterprise host needs its own login.
      return hostname
        ? `gh has no usable credential for ${hostname} (SSH git access does not grant API access). Sign in to ${hostname} from GitHub › Accounts.`
        : 'PortOS can reach GitHub but has no usable credential. Sign in from GitHub › Accounts.';
    case 'unreachable':
      return 'gh cannot open an outbound connection. If an outbound firewall (e.g. Little Snitch) is installed, allow the gh binary to reach api.github.com — a denied connect surfaces as "bad file descriptor".';
    case 'rate-limited':
      return 'Wait for the GitHub quota to reset. Signing in again won’t reset the quota.';
    case 'error':
      return 'Could not reach GitHub. Check your connection and try again.';
    default:
      return null;
  }
}

// Keyed by hostname (`''` = gh's default host). An operator commonly has a
// working github.com credential and a broken enterprise one (or the reverse), so
// one process-wide verdict would report the wrong forge's health — the same
// host-keying the self-login cache (ghSelfLogin.js) already needs.
const healthProbes = createSingleFlight();
const ghHealthCache = new Map();
// Successful `api user` results only, so signing in shows on the next read.
const authStatusProbes = createSingleFlight();
const ghAuthStatusCache = new Map();

// Keeps the newest verdict: a failure drops the entry instead of being stored.
function rememberGitHubAuthStatus(key, status) {
  const now = Date.now();
  for (const [cacheKey, entry] of ghAuthStatusCache) {
    if ((now - entry.at) >= GH_HEALTH_TTL_MS) ghAuthStatusCache.delete(cacheKey);
  }
  if (status.authenticated) ghAuthStatusCache.set(key, { status, at: now });
  else ghAuthStatusCache.delete(key);
}

// The credential and config fields that change which account `gh` answers as.
const ghProbeCacheKey = (host, env) => JSON.stringify([ghCredentialCacheKey(host, env), env.GH_CONFIG_DIR,
  env.HOME, env.XDG_CONFIG_HOME, env.PATH]);

function probeGh(timeoutMs, hostname, env = null) {
  return new Promise((resolve) => {
    // `rate_limit` is authenticated, cheap, and — unlike every other endpoint —
    // does not itself consume quota, so polling this probe is free.
    // `--hostname` is required for an enterprise host: without it `gh api`
    // targets github.com regardless of cwd, so an enterprise repo would be
    // gated on a host it never talks to.
    const args = hostname ? ['api', 'rate_limit', '--hostname', hostname] : ['api', 'rate_limit'];
    const child = spawn('gh', args, { shell: false, ...(env ? { env } : {}) });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => {
      // setTimeout callback boundary — a kill() throw here would be uncaught.
      try { child.kill('SIGKILL'); } catch (err) { console.error(`❌ gh health probe: failed to kill child: ${err.message}`); }
      done({ code: null, stderr: `gh api rate_limit timed out after ${timeoutMs}ms`, spawnError: null });
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => done({ code: null, stderr, spawnError: err }));
    child.on('close', (code) => done({ code, stderr, stdout, spawnError: null }));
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
  // A null env uses the scrubbed ambient environment, with the same forge settings.
  const probeEnv = env || process.env;
  const host = (hostname || probeEnv.GH_HOST || GITHUB_HOST).toLowerCase();
  // `gh api rate_limit` is free and exits 0 even with the quota exhausted, so an
  // active execGh quota window must be reported here — without spawning gh and
  // without caching a verdict that outlives the window.
  const quotaUntil = ghListQuotaWaitUntil(host, probeEnv, now);
  if (quotaUntil > now) {
    return {
      status: 'rate-limited',
      retryAt: quotaUntil,
      ok: false,
      detail: ghQuotaError(quotaUntil).message,
      remedy: ghRemedy('rate-limited', { hostname }),
      checkedAt: new Date(now).toISOString()
    };
  }
  const key = ghProbeCacheKey(host, probeEnv);
  const cached = ghHealthCache.get(key);
  if (!force && cached && (now - cached.at) < GH_HEALTH_TTL_MS) return cached.health;

  const probe = await healthProbes.run(JSON.stringify([key, hostname, timeoutMs]), () => probeGh(timeoutMs, hostname, env));
  if (probe.code === 0) observeGhQuota(ghCredentialCacheKey(host, probeEnv), safeJSONParse(probe.stdout, null, { logError: false })?.resources);
  const { status, detail } = classifyGhProbe(probe);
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
 *
 * A successful result is cached for a minute. Use `getPinnedGitHubAuth` when
 * the answer gates a write.
 */
export async function getGitHubAuthStatus({ env = process.env } = {}) {
  const key = ghProbeCacheKey(GITHUB_HOST, env);
  const cached = ghAuthStatusCache.get(key);
  if (cached && (Date.now() - cached.at) < GH_HEALTH_TTL_MS) return { ...cached.status };
  const status = await authStatusProbes.run(key, async () => {
    const probed = await probeGitHubAuthStatus(env);
    rememberGitHubAuthStatus(key, probed);
    return probed;
  });
  return { ...status };
}

async function probeGitHubAuthStatus(env) {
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

  const classified = classifyGhError(attempt.error);
  const status = classified.status === 'ok' ? 'error' : classified.status;
  return {
    authenticated: false,
    status,
    login: null,
    credentialSource,
    ...(status === 'rate-limited' && Number.isFinite(attempt.error?.retryAt) && { retryAt: attempt.error.retryAt }),
    remedy: credentialSource === 'env' && status === 'not-authenticated'
      ? 'GH_TOKEN or GITHUB_TOKEN is set but GitHub rejected it. Update or remove that environment credential, then sign in from GitHub › Accounts.'
      : ghRemedy(status),
  };
}

export async function getPinnedGitHubAuth() {
  const baseEnv = withoutServerSecretsEnv();
  const environmentToken = githubEnvironmentToken(baseEnv);
  // Always probes: a cached account must not choose the credential for a write.
  const status = await probeGitHubAuthStatus(environmentToken ? githubPinnedEnv(environmentToken, baseEnv) : baseEnv);
  // So the read that follows a sync reports the account this probe saw.
  rememberGitHubAuthStatus(ghProbeCacheKey(GITHUB_HOST, baseEnv), status);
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
/** Drop cached verdicts after the active login changes (an account switch). */
export function forgetGitHubAuthStatus() {
  ghHealthCache.clear();
  ghAuthStatusCache.clear();
}

export const __resetGhHealthCache = forgetGitHubAuthStatus;

/**
 * Gate for a forge-dependent scheduled job (#3358). Runs the probe and, when the
 * forge is NOT usable, emits ONE single-line error naming the job and the probe
 * status — then the caller skips the cycle instead of executing against a forge
 * it cannot read and concluding "everything is quiet".
 *
 * A probe that itself blows up is reported as `error` rather than silently
 * passing: "we could not even ask whether we can ask" is still not `ok`.
 *
 * @param {string} label - job name for the log line (e.g. 'merge-queue')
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
  // A quota pause self-clears: a handled skip, not a fault to investigate.
  if (health.status === 'rate-limited') console.log(`⏳ GitHub poll: ${label}: skipping this cycle, gh is ${health.status}${where}${detail}`);
  else console.error(`❌ GitHub poll: ${label}: skipping this cycle, gh is ${health.status}${where}${detail}`);
  return health;
}
