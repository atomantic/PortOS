/** Execute GitHub CLI calls with credential-scoped quota backoff and caller accounting. */

import { withoutServerSecretsEnv } from '../../lib/serverSecretEnv.js';
import { spawn } from '../../lib/childProcess.js';
import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { createHash } from 'node:crypto';
import { safeJSONParse } from '../../lib/fileUtils.js';
import { createGhReadBudget } from './ghReadBudget.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { isForgeNoAccessMessage, parseForgeMissingScopes } from '../../lib/forgeAccessErrors.js';
import { isGhEscapeRefusal } from '../../lib/github/ghRawOutput.js';
import { ServerError } from '../../lib/http/serverError.js';

export const GITHUB_HOST = 'github.com';
export const DEFAULT_EXEC_GH_TIMEOUT_MS = 60000;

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
  ghReadBudget.clear();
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
    if (/[\\/]services[\\/]github[\\/](?:github|ghCli|ghHealth|githubRepos|githubPullRequests)\.js:/.test(frame)) continue;
    const named = frame.match(/at (?:async )?([^\s(]+) \(/);
    const file = frame.match(/\/(server\/[^:)]+):\d+:\d+/);
    const site = file ? file[1] : null;
    const fn = named && !named[1].includes('file:') && named[1] !== 'async' ? named[1].replace(/^Object\./, '') : '';
    if (site || fn) return site && fn ? `${site}:${fn}` : (site || fn);
  }
  return 'unknown';
}

function noteGhCall(args, label) {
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
const ghSharedReads = createSingleFlight();
const ghReadBudget = createGhReadBudget({ quotaFor: ghQuotaFor, quotaError: ghQuotaError });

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
export function ghCredentialCacheKey(host, env) {
  const token = host === GITHUB_HOST || host.endsWith('.ghe.com')
    ? env.GH_TOKEN || env.GITHUB_TOKEN
    : env.GH_ENTERPRISE_TOKEN || env.GITHUB_ENTERPRISE_TOKEN;
  return `${host}#${token ? createHash('sha256').update(token).digest('hex') : 'keyring'}`;
}

const GH_API_FLAGS_WITH_VALUE = new Set(['--hostname', '-H', '--header', '-X', '--method', '-f', '-F', '--raw-field', '--field', '--input', '--cache', '--jq', '-q', '--template', '-t', '-p', '--preview']);

function ghQuotaContext(args, env) {
  const repo = ghFlag(args, '--repo') || ghFlag(args, '-R');
  const host = (ghFlag(args, '--hostname') || repo?.match(/^(?:https?:\/\/)?([^/]+)\/[^/]+\/[^/]+(?:\/|$)/)?.[1]
    || env.GH_HOST || GITHUB_HOST).toLowerCase();
  const key = ghCredentialCacheKey(host, env);
  let path;
  if (args[0] === 'api') {
    for (let index = 1; index < args.length; index++) {
      if (GH_API_FLAGS_WITH_VALUE.has(args[index])) index++;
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

/**
 * End of the active quota window that would block listing PRs/issues (core,
 * GraphQL or a host-wide pause) for this host and credential, or 0. Search-only
 * waits are ignored: they cannot stop `gh pr list`/`gh issue list`.
 */
export function ghListQuotaWaitUntil(host, env, now = Date.now()) {
  const key = ghCredentialCacheKey(host, env);
  return Math.max(ghQuotaFor({ key, resource: 'core' }, now), ghQuotaFor({ key, resource: 'graphql' }, now));
}

/**
 * Typed HTTP failure for a gh rejection: routes that let it escape answer the
 * mapped status instead of a 500. Extra props (`retryAt`, `ghStderr`, ...) stay
 * on the error itself for non-HTTP callers.
 */
function ghHttpError(message, { status, code, context, ...props }) {
  return Object.assign(new ServerError(message, { status, code, context }), props);
}

export function ghQuotaError(until) {
  return ghHttpError(`Waiting for GitHub quota: backing off until ${new Date(until).toISOString()} after the GitHub API rate limit`, {
    status: 503, code: 'GITHUB_QUOTA_WAIT', context: { retryAt: until }, retryAt: until,
  });
}

/** Map a non-zero `gh` exit to the HTTP status a caller can act on. */
function classifyGhExit({ detail, retryAt, noAccess, missingScopes }) {
  if (retryAt) return { status: 503, code: 'GITHUB_QUOTA_WAIT', context: { retryAt } };
  if (missingScopes.length > 0) return { status: 403, code: 'GITHUB_MISSING_SCOPE', context: { scopes: missingScopes } };
  if (noAccess || /\bHTTP 404\b/i.test(detail)) return { status: 404, code: 'GITHUB_NOT_FOUND' };
  if (/\bHTTP 401\b|bad credentials|authentication required|not logged in/i.test(detail)) return { status: 401, code: 'GITHUB_NOT_AUTHENTICATED' };
  if (/\bHTTP 403\b/i.test(detail)) return { status: 403, code: 'GITHUB_FORBIDDEN' };
  if (/\bHTTP 422\b/i.test(detail)) return { status: 422, code: 'GITHUB_UNPROCESSABLE' };
  return { status: 502, code: 'GITHUB_UPSTREAM_ERROR' };
}

function isGhRateLimitProbe(args) {
  return Array.isArray(args) && args[0] === 'api' && args.includes('rate_limit') && !args.includes('--method');
}

const isGhListRead = ([kind, action]) => ['issue', 'pr'].includes(kind) && action === 'list';
const isGhViewRead = ([kind, action]) => ['issue', 'pr'].includes(kind) && action === 'view';

function parseGhApiMethodFlag(args, index) {
  const arg = args[index];
  if (arg === '--method' || arg === '-X') return { matched: true, method: args[index + 1], consumeNext: true };
  if (arg.startsWith('--method=')) return { matched: true, method: arg.slice('--method='.length), consumeNext: false };
  if (arg.startsWith('-X=')) return { matched: true, method: arg.slice('-X='.length), consumeNext: false };
  if (arg.startsWith('-X') && arg.length > 2) return { matched: true, method: arg.slice(2), consumeNext: false };
  return { matched: false, method: null, consumeNext: false };
}

function isGhApiFieldOrInputFlag(arg) {
  return arg === '--field' || arg.startsWith('--field=')
    || arg === '--raw-field' || arg.startsWith('--raw-field=')
    || arg === '--input' || arg.startsWith('--input=')
    || arg === '-f' || arg.startsWith('-f')
    || arg === '-F' || arg.startsWith('-F');
}

function hasExplicitNonGetApiMethod(args) {
  if (!Array.isArray(args) || args[0] !== 'api') return false;
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') break;
    const parsed = parseGhApiMethodFlag(args, index);
    if (parsed.matched) {
      if (typeof parsed.method !== 'string' || parsed.method.toUpperCase() !== 'GET') return true;
      if (parsed.consumeNext) index++;
    } else if (GH_API_FLAGS_WITH_VALUE.has(arg)) {
      index++;
    }
  }
  return false;
}

function isGhApiRead(args) {
  if (!Array.isArray(args) || args[0] !== 'api' || isGhRateLimitProbe(args) || isLocalGhCommand(args)) return false;
  let path = null;
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') break;
    const parsed = parseGhApiMethodFlag(args, index);
    if (parsed.matched) {
      if (typeof parsed.method !== 'string' || parsed.method.toUpperCase() !== 'GET') return false;
      if (parsed.consumeNext) index++;
    } else if (isGhApiFieldOrInputFlag(arg)) {
      return false;
    } else if (GH_API_FLAGS_WITH_VALUE.has(arg)) {
      index++;
    } else if (!arg.startsWith('-') && path === null) {
      path = arg.replace(/^\/+/, '').split('?')[0];
      if (path === 'rate_limit') return false;
    }
  }
  return Boolean(path);
}

/** Shares the health probe's quota observation; this never spawns another gh call. */
export function observeGhQuota(key, resources) {
  for (const [name, row] of Object.entries(resources || {})) {
    if (row) ghReadBudget.observe(key, name, { remaining: row.remaining, limit: row.limit, resetAt: row.reset * 1000 });
  }
}

export const ghReadQueueStatus = () => ghReadBudget.snapshot();

function observeGhHeaders(key, headers) {
  const value = name => headers.match(new RegExp(`^x-ratelimit-${name}:[ \t]*([^\r\n]+)`, 'im'))?.[1]?.trim();
  ghReadBudget.observe(key, value('resource'), {
    remaining: Number(value('remaining')), limit: Number(value('limit')), resetAt: Number(value('reset')) * 1000,
  });
}

const isLocalGhCommand = args => args[0] === 'auth' && args[1] === 'token';

export function ghRateLimitExceeded(stderr) {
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
  const match = String(stderr || '').match(/\b(?:x-ratelimit-reset|reset(?:s| at)?)[:\s]+(\d{10})\b/i);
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
      observeGhQuota(context.key, resources);
      done(Object.entries(resources).flatMap(([bucket, row]) =>
        row?.remaining === 0 && Number.isFinite(row.reset) && row.reset * 1000 > now
          ? [[bucket, Math.min(row.reset * 1000, now + GH_QUOTA_MAX_MS)]] : []));
    });
  });
}

function armGhRateLimit(stderr, env, context) {
  const now = Date.now();
  const retryAfter = ghRetryAfterMs(stderr, now);
  const secondary = /secondary rate limit|HTTP 429/i.test(String(stderr || ''))
    || (retryAfter !== null && !/x-ratelimit-remaining:[ \t]*0(?:\r?\n|$)/i.test(stderr));
  if (secondary) ghReadBudget.penalize(context.key);
  const bucket = secondary ? '*' : context.resource || '*';
  const fallback = now + GH_QUOTA_FALLBACK_MS;
  const known = secondary ? retryAfter : Math.max(ghInlineResetMs(stderr, now) || 0, retryAfter || 0);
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
 * the returned promise pending forever and wedge scheduled jobs (the merge queue,
 * issueReconcile, branchReconcile, updateChecker) while orphaning the child
 * process. `timeoutMs` kills the child and rejects with a clear error; it's
 * cleared on normal exit so it never fires for a completed run. `input`, when
 * supplied, is written to stdin (used by structured `gh api --input -` calls).
 * `backoffKey`, when supplied, opts this call into the consecutive-failure
 * backoff above — see the comment there for why it's opt-in. `backoffMaxMs`
 * overrides the default cap: it MUST exceed the calling scheduler's own tick
 * interval, or the cooldown always expires before the next tick and never
 * actually suppresses a retry. `coalesceRead` is only for callers which own
 * exclusively read-only argv (e.g. the perpetual-work detector); never use it
 * for a mutation or a read used to verify an intervening write.
 */
export function execGh(args, timeoutMs = DEFAULT_EXEC_GH_TIMEOUT_MS, { cwd = null, env = null, input = null, backoffKey = null, backoffMaxMs = GH_BACKOFF_MAX_MS, result = false, signal, coalesceRead = false, interactive = false, maxOutputBytes = Infinity } = {}) {
  if (signal?.aborted) return Promise.reject(new DOMException('gh command cancelled', 'AbortError'));
  const now = Date.now();
  const baseEnv = env && env !== process.env ? env : withoutServerSecretsEnv();
  const context = ghQuotaContext(args, baseEnv);
  const until = ghQuotaFor(context, now);
  if (until > now && !isGhRateLimitProbe(args) && !isLocalGhCommand(args)) {
    return Promise.reject(ghQuotaError(until));
  }
  if (backoffKey !== null && ghBackoffActive(backoffKey)) {
    return Promise.reject(ghHttpError(`gh command backing off for ${backoffKey} after repeated failures`, { status: 503, code: 'GH_BACKOFF_ACTIVE' }));
  }
  const caller = ghCallerLabel();
  const run = () => {
    // Re-check backoff at admission time in case an earlier queued read for
    // the same key failed while this call waited in ghReadBudget.
    if (backoffKey !== null && ghBackoffActive(backoffKey)) {
      return Promise.reject(ghHttpError(`gh command backing off for ${backoffKey} after repeated failures`, { status: 503, code: 'GH_BACKOFF_ACTIVE' }));
    }
    return spawnGh(args, timeoutMs, { cwd, env, input, backoffKey, backoffMaxMs, result, signal, baseEnv, context, caller, maxOutputBytes });
  };
  const isGraphqlRead = isGhListRead(args) || isGhViewRead(args);
  const isApiRead = isGhApiRead(args);
  const canCoalesce = coalesceRead && !isGhRateLimitProbe(args) && !isLocalGhCommand(args) && !hasExplicitNonGetApiMethod(args);
  if ((!canCoalesce && !isGraphqlRead && !isApiRead) || input != null || signal) return run();
  const admit = () => ghReadBudget.run({
    ...context, interactive, budgetResource: isGraphqlRead ? 'graphql' : context.resource,
  }, run);
  // Keep single-flight coalescing off for backoffKey callers and uncoalesced
  // view/api reads (e.g. post-write verification, actor trust lookups), while
  // still gating them through shared read admission so secondary quota
  // penalties bound their concurrency.
  if (backoffKey !== null || (!canCoalesce && !isGhListRead(args))) return admit();
  // Identical lists share only a pending process, never a completed claim or UI snapshot.
  return ghSharedReads.run(JSON.stringify([
    context.key, baseEnv.GH_CONFIG_DIR, baseEnv.HOME, baseEnv.XDG_CONFIG_HOME, baseEnv.GH_REPO, baseEnv.PATH,
    cwd, args, timeoutMs, result, interactive, maxOutputBytes,
  ]), admit);
}

function spawnGh(args, timeoutMs, { cwd, env, input, backoffKey, backoffMaxMs, result, signal, baseEnv, context, caller, maxOutputBytes }) {
  noteGhCall(args, caller);
  return new Promise((resolve, reject) => {
    const operation = 'gh command';
    const child = spawn('gh', args, {
      shell: false,
      ...(cwd ? { cwd, env: withSpawnCwdEnv(baseEnv, cwd) } : (env ? { env: baseEnv } : {}))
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
      reject(ghHttpError(`${operation} timed out after ${timeoutMs}ms`, { status: 504, ghStderr: stderr.trim() }));
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    // User-triggered diagnostics may read contributor-controlled logs. A cap
    // is a complete-output refusal, never a truncated successful response.
    let outputBytes = 0;
    const acceptChunk = (d) => {
      if (settled) return false;
      outputBytes += Buffer.isBuffer(d) ? d.length : Buffer.byteLength(d);
      if (outputBytes <= maxOutputBytes) return true;
      clearTimeout(timer);
      settle(null);
      try { child.kill('SIGKILL'); } catch (err) { console.error(`❌ execGh: failed to kill oversized ${operation}: ${err.message}`); }
      reject(ghHttpError('GitHub CLI output exceeds the requested safety limit', { status: 502, code: 'GH_OUTPUT_TOO_LARGE' }));
      return false;
    };
    child.stdout.on('data', (d) => { if (acceptChunk(d)) stdout += d.toString(); });
    child.stderr.on('data', (d) => { if (acceptChunk(d)) stderr += d.toString(); });
    child.on('close', (code, exitSignal) => {
      if (timedOut || settled) return;
      clearTimeout(timer);
      const headers = /^HTTP\//.test(stdout) && (args.includes('--include') || args.includes('-i'))
        ? stdout.split(/\r?\n\r?\n/, 1)[0] : '';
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
        const rateLimited = ghRateLimitExceeded(detail) || (/^HTTP\/\S+ 403\b/.test(headers) && ghRetryAfterMs(headers, Date.now())) || /x-ratelimit-remaining:[ \t]*0(?:\r?\n|$)/i.test(headers);
        const retryAt = rateLimited ? armGhRateLimit(`${detail}\n${headers}`, baseEnv, context) : null;
        if (headers) observeGhHeaders(context.key, headers);
        // A rate-limit pause is the global quota window, not another
        // exponential step on this key. An escape-byte refusal is about the
        // text one call asked for, so it says nothing about GitHub either.
        settle(noAccess || missingScopes.length > 0 || rateLimited || isGhEscapeRefusal(detail) ? null : false);
        const error = ghHttpError(detail || `gh exited with ${exitSignal ? `signal ${exitSignal}` : `code ${code}`}`, classifyGhExit({ detail, retryAt, noAccess, missingScopes }));
        error.ghExitCode = code;
        error.ghStderr = detail;
        if (result) error.ghStdout = stdout.trim();
        if (retryAt) error.retryAt = retryAt;
        if (noAccess) error.ghNoAccess = true;
        if (missingScopes.length > 0) error.ghMissingScopes = missingScopes;
        const probe = isGhListRead(args) && retryAt && ghQuotaScopes.get(context.key)?.probe;
        // Lists drive the countdown: use the already-running quota probe's reset
        // instead of sending the one-minute fallback on the first failed read.
        if (probe) {
          void probe.then(() => {
            error.retryAt = ghQuotaFor(context, Date.now()) || retryAt;
            error.context.retryAt = error.retryAt;
            reject(error);
          });
        } else reject(error);
      } else {
        if (headers) observeGhHeaders(context.key, headers);
        ghReadBudget.succeeded(context.key);
        settle(true);
        resolve(result ? { stdout: stdout.trim(), stderr: stderr.trim(), code: 0 } : stdout.trim());
      }
    });
    child.on('error', (err) => {
      if (timedOut || settled) return;
      clearTimeout(timer);
      settle(false);
      // Keep the spawn `code` (ENOENT) for classifyGhProbe; status/responseMessage
      // give HTTP callers a 503 instead of the generic filesystem 500.
      reject(Object.assign(err, { ghStderr: stderr.trim() }, err.code === 'ENOENT' && {
        status: 503, responseMessage: 'GitHub CLI (gh) is not installed on this host',
      }));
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
