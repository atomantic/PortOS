/**
 * Origin parsing for OAuth `redirect_uri` construction: a strictly validated browser-supplied origin and the origin a request arrived on.
 *
 * A browser-sent origin is UNTRUSTED input (the `redirect_uri` is where the provider sends the authorization
 * code), so `parseBrowserOrigin` accepts only a bare `http(s)://host[:port]`: a value carrying a path, a query,
 * credentials or a trailing slash is refused rather than trimmed. Callers decide which hosts they accept.
 *
 * Pure: no I/O.
 */
import { isAllowedHost, isLoopbackHostname } from '../../lib/portosAuthCore.js';

// Re-exported so OAuth callers reuse this one loopback-spelling predicate.
export { isLoopbackHostname };

/**
 * Parse a browser-supplied origin string. Returns the `URL`, or `null` when the
 * value is anything other than a bare `http(s)://host[:port]`.
 */
export function parseBrowserOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  if (!url.hostname) return null;
  // `URL.origin` normalizes away a path, a query, a fragment and credentials —
  // so demanding the input equal it is one check for all four.
  if (url.origin !== trimmed) return null;
  return url;
}

/**
 * The origin this request actually arrived on, from the socket scheme
 * (`req.secure`) and the `Host` header. `X-Forwarded-*` is deliberately ignored:
 * PortOS enables no `trust proxy` and sits behind no trusted reverse proxy, so
 * those headers are caller-controlled and would let a forged request poison the
 * OAuth `redirect_uri`. The host must also be one PortOS answers on
 * (`isAllowedHost`). Returns `null` when no valid origin can be derived.
 */
export function requestOriginFrom(req) {
  const host = req?.headers?.host;
  if (typeof host !== 'string' || !isAllowedHost(host)) return null;
  const candidate = `${req.secure ? 'https' : 'http'}://${host.trim().toLowerCase()}`;
  return parseBrowserOrigin(candidate)?.origin ?? null;
}
