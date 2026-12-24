/** Resolve which login `gh` is authenticated as on one host. */

import { execGh } from './github.js';
import { isExpectedGhSkipError, logExpectedGhSkip } from '../../lib/ghHandledWait.js';

// Cache the gh-authenticated login PER HOST, for the process lifetime. Host-keyed
// for two reasons: (1) `gh api` does NOT infer the host from the working
// directory's git remote the way `gh pr list` / `gh issue list` do — it hits the
// default host (github.com) unless given an explicit `--hostname`; (2) the
// operator is commonly a DIFFERENT login on github.com vs a self-hosted
// enterprise host, so one process-wide login would gate enterprise PRs against
// the wrong identity. Each host resolves once and is cached independently.
const _selfLoginCache = new Map();

/**
 * Resolve the gh-authenticated user's login on `host` (e.g. "alice" on
 * github.com, "alice_corp" on an enterprise host). Returns null when `host` is
 * falsy or gh isn't authenticated there — callers that need it for an author
 * gate must treat null as "can't gate, don't fire blindly". Optional scoped
 * `{ cwd, env }` execution options bypass the ambient host-only cache.
 */
export async function getSelfLogin(host, forgeExec) {
  if (!host) return null;
  // Scoped credentials can select another account on the same host. Never
  // consume or populate the ambient cache (or key it by a secret).
  const cacheable = !forgeExec;
  if (cacheable && _selfLoginCache.has(host)) return _selfLoginCache.get(host);
  // `--hostname` is required: without it `gh api` targets github.com regardless
  // of cwd, resolving the wrong identity for an enterprise repo.
  const login = await execGh(
    ['api', 'user', '--hostname', host, '--jq', '.login'],
    undefined,
    { ...forgeExec, backoffKey: host }
  ).catch((err) => {
    // Log rather than swallow (#3358): without this a firewalled/unauthenticated
    // gh is indistinguishable from "this host has no login", and every self/others
    // gate silently stops firing with nothing in the log to explain it.
    if (isExpectedGhSkipError(err)) logExpectedGhSkip('gh-self-login', `gh login lookup on ${host}`, err);
    else console.error(`❌ Could not resolve the gh login on ${host}: ${err.message}`);
    return null;
  });
  // Only memoize a SUCCESSFUL lookup. Caching a null from a transient gh/auth
  // failure (keychain locked mid-tick, gh re-auth in progress) would wedge every
  // later self/others gate on this host into 'self-login-unavailable' until
  // process restart; leaving it unset lets the next tick retry once auth recovers.
  const trimmed = login && login.trim();
  if (cacheable && trimmed) _selfLoginCache.set(host, trimmed);
  return trimmed || null;
}

// Test seam — reset the memoized logins between cases.
export function __resetSelfLoginCache() {
  _selfLoginCache.clear();
}
