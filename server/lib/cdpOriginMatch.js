/**
 * Strict URL origin and host matching for CDP browser tab selection and intercepted network requests.
 *
 * Replaces `.includes()` substring checks so lookalike subdomains, path/query substrings, and
 * downgraded schemes (`http:`, `javascript:`) cannot spoof an expected HTTPS provider origin.
 */
import { isLoopbackHostname } from '../../lib/portosAuthCore.js';

function parseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

function matchesPathPrefix(pathname, pathPrefix) {
  if (!pathPrefix) return true;
  if (pathPrefix.endsWith('/')) return pathname.startsWith(pathPrefix);
  return pathname === pathPrefix || pathname.startsWith(`${pathPrefix}/`);
}

/**
 * True when `rawUrl` parses as an `https:` URL on the default port (443) whose exact hostname is in
 * `allowedHosts` (string or iterable of hostnames) and whose pathname matches optional `pathPrefix`.
 */
export function matchesHttpsOriginHost(rawUrl, allowedHosts, { pathPrefix = null } = {}) {
  const parsed = parseUrl(rawUrl);
  if (!parsed || parsed.protocol !== 'https:' || parsed.port !== '') return false;
  const hosts = typeof allowedHosts === 'string' ? [allowedHosts] : allowedHosts;
  if (!hosts) return false;
  let hostMatched = false;
  for (const host of hosts) {
    if (typeof host === 'string' && parsed.hostname === host.toLowerCase()) {
      hostMatched = true;
      break;
    }
  }
  if (!hostMatched) return false;
  return matchesPathPrefix(parsed.pathname, pathPrefix);
}

/**
 * True when `rawUrl` matches the exact origin (`protocol`, `hostname`, `port`) of `targetUrl`.
 * Requires `https:`, except for explicit loopback `http:` targets (localhost, 127.0.0.0/8, [::1]).
 */
export function matchesTargetOrigin(rawUrl, targetUrl) {
  const target = targetUrl instanceof URL ? targetUrl : parseUrl(targetUrl);
  if (!target) return false;
  const allowHttp = target.protocol === 'http:' && isLoopbackHostname(target.hostname);
  if (target.protocol !== 'https:' && !allowHttp) return false;
  const candidate = parseUrl(rawUrl);
  if (!candidate) return false;
  return candidate.origin === target.origin;
}

/**
 * True when a CDP `/json/list` entry is a browser tab. The list also returns embedded frames, service
 * workers and browser UI pages. An entry without a type counts as a tab.
 */
export const isCdpTab = (entry) => !entry.type || entry.type === 'page';
