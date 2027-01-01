/**
 * Safe public-URL fetch — SSRF-guarded text/binary fetch for "go grab this
 * remote thing the user pointed us at" flows (RSS feeds, remote images, …).
 *
 * Centralizes the guard so new callers reuse ONE implementation instead of
 * copying the host-parsing logic a fourth time (it already lives, subtly
 * differently, in feeds.js `fetchFeedXml` and catalogIngestSources.js
 * `assertIngestUrlSafe`). The hard part — classifying a host literal as
 * loopback/link-local/cloud-metadata across IPv4 / IPv6 / IPv4-mapped forms —
 * is reused from `isBlockedIngestHost` (defined below); this module adds the
 * DNS-resolve check and the redirect-revalidating fetch wrappers on top.
 *
 * Posture (matches the catalog ingest gate): block non-http(s) schemes,
 * loopback, link-local, and the cloud-metadata endpoint; ALLOW other
 * private/LAN hosts (a single-user tool legitimately reaches Tailscale peers /
 * home wikis). A redirect to a blocked target fails CLOSED (returns null) — the
 * landed hop is revalidated exactly like the first.
 *
 * Strict posture (`blockPrivate: true`): additionally reject ALL private/LAN
 * addresses (RFC1918, CGNAT-adjacent, IPv6 ULA fc00::/7, …) — both host literals
 * and DNS-resolved addresses. RSS feeds use this so an arbitrary user-added feed
 * URL can't be pointed at the home network, preserving feeds.js's historical
 * block-all-private posture while gaining the connect-time IP pin.
 */

import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { ServerError } from './errorHandler.js';
import { awaitWithAbort } from './abortTimeout.js';
import { embeddedIPv4Candidates } from './ipv6EmbeddedV4.js';
import { pinnedHttpRequest } from './pinnedHttpRequest.js';

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_BYTES = 12 * 1024 * 1024; // 12 MB — generous for a single image/feed

// One spelling per host for the classifiers below: lowercased, without brackets
// or trailing FQDN dots; IPv6 also loses its %zone and takes the WHATWG
// compressed form, so `0:0:0:0:0:0:0:1` and `::1` compare equal.
function canonicalHost(host) {
  const h = host.toLowerCase().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  if (!h.includes(':')) return h;
  const address = h.replace(/%.*$/, '');
  return isIP(address) === 6 ? new URL(`http://[${address}]`).hostname.slice(1, -1) : h;
}

// A host that the URL ingest must refuse:
// loopback, link-local (incl. the 169.254.169.254 cloud-metadata endpoint),
// the named cloud-metadata endpoints that hide inside allowed private ranges
// (Alibaba 100.100.100.200, AWS IPv6 IMDS fd00:ec2::254 — see inline note),
// and the unspecified address — in plain IPv4, IPv6, IPv4-mapped-IPv6
// (`::ffff:127.0.0.1` → WHATWG-hex `::ffff:7f00:1`), AND the other forms
// `embeddedIPv4Candidates` decodes, so the guard can't be bypassed by embedding a blocked
// v4 address inside an IPv6 literal. A trailing
// FQDN dot (`localhost.`, `127.0.0.1.`) is stripped first since resolvers treat
// it as equivalent. NOTE: decimal / hex / octal / shorthand IPv4 (`2130706433`,
// `0x7f000001`, `127.1`) need no special handling — `new URL()` already
// normalizes them to canonical dotted-quad in `.hostname` before this runs. We
// deliberately ALLOW other private/LAN hosts (incl. IPv6 ULA `fd00::/8`):
// reaching a Tailscale peer or home-network wiki is a legit use of this
// single-user tool. This is a host-literal guard, not a DNS-resolution or
// post-redirect check — a hostname that RESOLVES to loopback, or a redirect to
// a blocked host, is not caught here.
export const isBlockedIngestHost = (host) => {
  const h = canonicalHost(host);
  if (h === 'localhost' || h.endsWith('.localhost') || h === 'metadata.google.internal') return true;
  if (h === '::1' || h === '::') return true;
  // Named cloud-metadata endpoints that live INSIDE otherwise-allowed private
  // ranges, so the "allow LAN" posture would leak them without an explicit
  // literal block: Alibaba ECS metadata `100.100.100.200` sits in the CGNAT
  // 100.64/10 block (which Tailscale also uses), and AWS's IPv6 IMDS
  // `fd00:ec2::254` sits in IPv6 ULA fd00::/8. Both WHATWG-normalize to these
  // exact canonical forms (and dns.lookup returns them canonical too), so an
  // exact match catches both the URL-literal and DNS-resolved paths. Blocking
  // these two exact IPs does NOT meaningfully shrink the Tailscale/ULA space a
  // real peer could occupy (a peer landing on exactly 100.100.100.200 is a
  // 1-in-4M collision), and a PortOS install has no reason to fetch cloud IMDS.
  if (h === 'fd00:ec2::254') return true;
  // IPv6 link-local fe80::/10 (first hextet fe80–febf), e.g. [fe80::1].
  if (h.includes(':') && /^fe[89ab][0-9a-f]?:/i.test(h)) return true;
  const v4Blocked = (ip) => /^127\./.test(ip) || /^169\.254\./.test(ip) || ip === '0.0.0.0' || ip === '100.100.100.200';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return v4Blocked(h);
  // A blocked v4 address embedded in an IPv6 literal (conservatively checking
  // all RFC 6052 prefix-length candidates for local-use NAT64 64:ff9b:1::/48).
  if (embeddedIPv4Candidates(h).some(v4Blocked)) return true;
  return false;
};

// Block schemes and hosts that would turn "fetch this page" into local-file
// exfiltration or cloud-metadata SSRF: non-http(s) schemes (file:/chrome:/
// javascript:/ftp:) and the blocked hosts above.
export const isSafeIngestUrl = (raw) => {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  return !isBlockedIngestHost(u.hostname);
};

/**
 * Classify an IP literal as private/loopback/link-local (IPv4 or IPv6) for the
 * strict `blockPrivate` posture. `isBlockedIngestHost` only covers
 * loopback/link-local/metadata (the default posture ALLOWS LAN); this widens the
 * net to the full RFC1918 / CGNAT-adjacent / IPv6-ULA ranges so a feed URL can't
 * reach the home network. Brackets and %zone are accepted. Anything that is not
 * an IP literal (empty, a hostname) fails closed (private).
 */
export function isPrivateAddress(ip) {
  if (!ip) return true;
  const literal = canonicalHost(ip);
  const family = isIP(literal);
  if (!family) return true;
  if (family === 6) {
    if (literal === '::1' || literal === '::') return true;
    // A private v4 embedded in an IPv6 literal can't slip past: decode and re-check as IPv4.
    const embeddedV4s = embeddedIPv4Candidates(literal);
    if (embeddedV4s.length > 0) return embeddedV4s.some(isPrivateAddress);
    const firstWord = parseInt(literal.split(':')[0], 16); // NaN for a leading `::`
    return (firstWord & 0xfe00) === 0xfc00 // ULA fc00::/7
      || (firstWord & 0xff80) === 0xfe80 // link-local fe80::/10 and deprecated site-local fec0::/10
      || (firstWord & 0xff00) === 0xff00; // multicast ff00::/8
  }
  // 198.18.0.0/15 is deliberately absent: fake-IP VPN clients answer every public name from it.
  const [a, b, c] = literal.split('.').map(Number);
  return a === 0 || a === 10 || a === 127
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) // CGNAT 100.64/10 (Tailscale et al.)
    || (a === 169 && b === 254)
    || (a === 192 && b === 0 && c === 0) // IETF protocol assignments 192.0.0.0/24
    || a >= 224; // multicast, reserved, broadcast
}

/**
 * The strict `verifyRemoteIp` predicate for pinned browser navigation, which
 * receives both connected IPs and bare URL hosts (WebSockets, cached hops).
 * Public hostnames pass; blocked names and private IP literals do not.
 */
export function isPublicPinnedHost(host) {
  if (!host || isBlockedIngestHost(host)) return false;
  const h = canonicalHost(host);
  return isIP(h) ? !isPrivateAddress(h) : true;
}

/**
 * Core SSRF resolve: scheme + blocked-host-literal (sync, via isSafeIngestUrl),
 * AND a single DNS resolve so a hostname whose A record points at a blocked
 * address (cloud metadata / loopback / link-local) is rejected too. Returns the
 * vetted IP so the caller can PIN it at connect time — closing the DNS-rebinding
 * TOCTOU where a re-resolution at connect could land on a private address the
 * validation lookup never saw. Never throws.
 *
 * `address` is null only for an IP-literal target (the connect goes straight to
 * the literal — there's no name to re-resolve, so no TOCTOU and nothing to pin).
 * A hostname that can't be resolved fails CLOSED ({ safe: false }) rather than
 * falling through to an unpinned fetch: an unpinned connect would re-resolve at
 * connect time, exactly the rebinding window this guard exists to close (an
 * attacker can fail the validation lookup, then answer a private IP at connect).
 *
 * `allAddresses` asks for every answer, refuses the name when ANY of them is
 * blocked, and also returns the whole vetted list as `addresses`, so a caller
 * can fall back from a dead IPv6 route without resolving again.
 *
 * @returns {Promise<{ safe: boolean, address?: string|null, family?: number, addresses?: {address: string, family: number}[] }>}
 */
export async function resolvePublicHttpUrl(target, { blockPrivate = false, allAddresses = false } = {}) {
  if (!isSafeIngestUrl(target)) return { safe: false };
  const { hostname } = new URL(target);
  // Host literals were already classified by isSafeIngestUrl and need no pinning
  // (net connects straight to the literal — there's no name to rebind).
  const isIpLiteral = /^[\d.]+$/.test(hostname) || hostname.includes(':');
  if (isIpLiteral) {
    // Strict posture must still reject a private LITERAL (e.g. http://192.168.1.5)
    // that isSafeIngestUrl deliberately allows in the default LAN-friendly gate.
    if (blockPrivate && isPrivateAddress(hostname)) return { safe: false };
    return { safe: true, address: null };
  }
  const blocked = ({ address }) => isBlockedIngestHost(address) || (blockPrivate && isPrivateAddress(address));
  if (allAddresses) {
    const addresses = await dns.lookup(hostname, { all: true }).catch(() => []);
    if (!addresses.length || addresses.some(blocked)) return { safe: false };
    return { safe: true, ...addresses[0], addresses };
  }
  const resolved = await dns.lookup(hostname).catch(() => null);
  if (!resolved?.address) return { safe: false }; // can't vet → can't safely pin → fail closed
  if (blocked(resolved)) return { safe: false };
  return { safe: true, address: resolved.address, family: resolved.family };
}

/**
 * Boolean SSRF gate. Returns false on any failure — never throws — so redirect
 * revalidation can fail closed. `blockPrivate` opts into the strict posture.
 */
export async function isPublicHttpUrlSafe(target, { blockPrivate = false } = {}) {
  return (await resolvePublicHttpUrl(target, { blockPrivate })).safe;
}

// Supply the vetted address (or every vetted `addresses` entry) in either lookup callback shape used by node:net.
export function buildPinnedLookup(address, family, addresses) {
  const entry = { address, family: family || (address.includes(':') ? 6 : 4) };
  return (_hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    cb(null, options?.all ? (addresses ?? [entry]) : entry.address, entry.family);
  };
}

function pinnedFetch(url, resolved, { headers, method, body }, timeoutMs, signal) {
  const lookup = resolved.address ? buildPinnedLookup(resolved.address, resolved.family) : undefined;
  return pinnedHttpRequest(url, { headers, lookup, signal, method, body }, timeoutMs).catch(() => null);
}

function discardBody(res) {
  return res.body?.cancel().catch(() => {});
}

function throwUnsafeUrl() {
  throw new ServerError('refusing to fetch a non-http(s) or loopback/link-local URL', {
    status: 400,
    code: 'UNSAFE_URL',
  });
}

/**
 * Throwing variant for the FIRST hop (the user-supplied / stored URL) so a bad
 * target surfaces a clean 400 at the route instead of a silent null.
 */
export async function assertPublicHttpUrl(target, { blockPrivate = false } = {}) {
  if (!await isPublicHttpUrlSafe(target, { blockPrivate })) throwUnsafeUrl();
}

// Fetch with the first-hop gate + manual redirect revalidation (fails closed).
// Every hop is resolved AND pinned, so the connect can't re-resolve to a blocked
// address after the check passes. Returns the final response and URL, or null on a network
// error / blocked redirect / missing Location. The caller decides what to do
// with a non-ok status. First-hop unsafe THROWS a clean 400 by default (routes
// want that); `throwOnUnsafe: false` makes it fail closed to null instead — for
// callers (RSS feeds) whose own contract is a friendly "couldn't fetch" result
// rather than a bubbled error.
// A `method` other than GET sends one request and no more: its redirect is returned
// to the caller, because following it would send the write to an address nobody chose.
async function fetchGuarded(url, { timeoutMs = DEFAULT_TIMEOUT_MS, headers, method = 'GET', body, blockPrivate = false, throwOnUnsafe = true, signal, dispatchRequest = start => start() } = {}) {
  signal?.throwIfAborted();
  const first = await awaitWithAbort(resolvePublicHttpUrl(url, { blockPrivate }), signal);
  if (!first.safe) {
    if (throwOnUnsafe) throwUnsafeUrl();
    return null;
  }
  const res = await dispatchRequest(() => pinnedFetch(url, first, { headers, method, body }, timeoutMs, signal));
  if (method === 'GET' && res && res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location');
    await discardBody(res);
    if (!location) return null;
    // A malformed Location must fail closed to null (not throw) so the
    // throwOnUnsafe:false contract holds for the redirect hop too — same
    // guarded-parse pattern as isSafeIngestUrl.
    let redirectUrl;
    try { redirectUrl = new URL(location, url).href; } catch { return null; }
    const hop = await awaitWithAbort(resolvePublicHttpUrl(redirectUrl, { blockPrivate }), signal);
    if (!hop.safe) return null;
    const next = await dispatchRequest(() => pinnedFetch(redirectUrl, hop, { headers }, timeoutMs, signal));
    // A second Fetch redirect used to reject via redirect: 'error'.
    if (next && [301, 302, 303, 307, 308].includes(next.status)) {
      await discardBody(next);
      return null;
    }
    return next && { response: next, url: redirectUrl };
  }
  return res && { response: res, url };
}

/**
 * Resolve a short URL without reading its body. Every hop is DNS-vetted and
 * pinned, with a bounded redirect count and a shared request-time budget.
 * `allowUrl(URL)` can restrict every hop to a service's own hosts. Returns the
 * final 2xx URL, or null on an unsafe/disallowed hop or resolution failure.
 */
export async function resolvePublicUrl(url, {
  timeoutMs = DEFAULT_TIMEOUT_MS, maxRedirects = 3, headers,
  blockPrivate = false, allowUrl,
} = {}) {
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 10) return null;
  const deadline = Date.now() + timeoutMs;
  let current = url;
  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    if (!URL.canParse(current)) return null;
    const target = new URL(current);
    if (allowUrl && !allowUrl(target)) return null;
    const resolved = await resolvePublicHttpUrl(target.href, { blockPrivate });
    const remainingMs = deadline - Date.now();
    if (!resolved.safe || remainingMs <= 0) return null;
    const res = await pinnedFetch(target.href, resolved, { headers }, remainingMs);
    if (!res) return null;
    // Headers are all we need; do not download a Pinterest page (or retain a
    // redirect response's socket) just to learn its destination.
    await discardBody(res);
    if (res.ok) return target.href;
    if (res.status < 300 || res.status >= 400 || redirects === maxRedirects) return null;
    const location = res.headers.get('location');
    if (!location || !URL.canParse(location, target.href)) return null;
    current = new URL(location, target.href).href;
  }
  return null;
}

/**
 * Read a response body into a Buffer bounded by `maxBytes`, or null when the
 * body exceeds the cap. The cap is enforced first via Content-Length (cheap
 * early-out) and then bounds PEAK MEMORY by streaming the body and aborting the
 * moment accumulated bytes exceed it — so a server that omits or lies about
 * Content-Length can't stream gigabytes into memory before a post-read check
 * fires. Falls back to a buffered read only when the response exposes no
 * stream (e.g. a test double). Shared by fetchPublicBinary and the opt-in
 * fetchPublicText cap.
 */
export async function readBodyCapped(res, maxBytes) {
  const declared = Number(res.headers.get('content-length'));
  if (maxBytes && Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(res);
    return null;
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    // No readable stream (some runtimes / test doubles) — fall back to a
    // buffered read, still capped post-read.
    const buffer = Buffer.from(await res.arrayBuffer());
    if (maxBytes && buffer.byteLength > maxBytes) return null;
    return buffer;
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (maxBytes && total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released by cancel() */ }
  }
  return Buffer.concat(chunks);
}

/**
 * Fetch with every hop vetted and DNS-pinned, returning the raw Response of ANY
 * status (3xx without a followable Location excluded) so callers that classify
 * on status (privacy scan) keep it. Returns null on a network error or a
 * blocked/invalid redirect. The caller owns reading the body.
 * `method: 'POST'` with a `body` sends once, never follows a redirect (the 3xx
 * response is returned), and a null result means the outcome is unknown.
 */
export async function fetchPublicResponse(url, { timeoutMs, headers, method, body, blockPrivate = false, throwOnUnsafe = true, signal, dispatchRequest } = {}) {
  const result = await fetchGuarded(url, { timeoutMs, headers, method, body, blockPrivate, throwOnUnsafe, signal, dispatchRequest });
  return result?.response ?? null;
}

/**
 * Fetch a URL's body as text. Returns the string on a 2xx, or null on any
 * failure (network error, non-ok status, blocked redirect). `blockPrivate` opts
 * into the strict block-all-private posture and `throwOnUnsafe: false` returns
 * null (instead of throwing a 400) when the first hop is unsafe — both used by
 * RSS feed fetches. `maxBytes` (opt-in — no default, so existing callers keep
 * the plain `res.text()` behavior) streams the body through the shared cap and
 * returns null when it's exceeded, bounding peak memory exactly like
 * fetchPublicBinary. An optional signal bounds DNS, redirects and body reads.
 * acceptResponse receives the response and final URL and may decline the body.
 * onOversize runs (and may throw a specific error) when `maxBytes` is exceeded,
 * so a caller can tell an oversize body from any other null result.
 */
export async function fetchPublicText(url, { timeoutMs, headers, maxBytes, blockPrivate = false, throwOnUnsafe = true, signal, acceptResponse, onOversize } = {}) {
  const result = await fetchGuarded(url, { timeoutMs, headers, blockPrivate, throwOnUnsafe, signal });
  if (!result) return null;
  const { response: res } = result;
  if (!(acceptResponse?.(res, result.url) ?? true) || !res.ok) {
    await discardBody(res);
    return null;
  }
  if (!maxBytes) return res.text();
  const buffer = await readBodyCapped(res, maxBytes);
  if (buffer === null) { onOversize?.(); return null; }
  return buffer.toString('utf-8');
}

/**
 * Fetch a URL's body as a Buffer. Returns `{ buffer, contentType }` on a 2xx
 * within the size cap, or null on any failure (see readBodyCapped for the
 * streaming peak-memory bound).
 */
export async function fetchPublicBinary(url, { timeoutMs, headers, maxBytes = DEFAULT_MAX_BYTES, blockPrivate = false, throwOnUnsafe = true, signal } = {}) {
  const result = await fetchGuarded(url, { timeoutMs, headers, blockPrivate, throwOnUnsafe, signal });
  if (!result) return null;
  const { response: res } = result;
  if (!res.ok) {
    await discardBody(res);
    return null;
  }
  const contentType = res.headers.get('content-type') || '';
  const buffer = await readBodyCapped(res, maxBytes);
  return buffer === null ? null : { buffer, contentType };
}
