/**
 * Pure SSRF gate for CDP pinned navigation: decides from captured Network
 * events whether every connection Chrome made dialed an allowed address.
 * No PM2, fs, or network side effects.
 */

// `serviceWorkerResponseSource` values that mean the service worker answered
// from a local store instead of dialing out: its own Cache Storage, the HTTP
// cache, or the worker's synthesized fallback response. `'network'` — the SW
// passed the request THROUGH — is deliberately absent: that hop did make a
// connection, it just isn't annotated with the peer address.
const NO_NETWORK_SW_SOURCES = new Set(['cache-storage', 'http-cache', 'fallback-code']);

// CDP's `remoteIPAddress` and WHATWG's `hostname` both bracket IPv6 literals;
// `verifyRemoteIp` predicates take the bare address.
const unbracket = (host) => host.replace(/^\[|\]$/g, '');

// Hostname of a URL, or null when it isn't parseable. Used wherever the only
// address signal available is the URL itself (WebSockets and connectionless
// hops), never as a substitute for a verified peer IP.
const hostOf = (raw) => {
  if (typeof raw !== 'string') return null;
  try { return unbracket(new URL(raw).hostname); } catch { return null; }
};

// `'null'` (what WHATWG reports for an opaque origin) also covers an unparseable URL.
const originOf = (raw) => {
  try { return new URL(raw).origin; } catch { return 'null'; }
};

// One main-frame hop from a CDP `Network.Response` (a `responseReceived`
// payload or the `redirectResponse` riding on the next request).
const toHop = (r, requestId) => ({
  requestId,
  url: r.url || null,
  remoteIPAddress: r.remoteIPAddress || '',
  status: r.status ?? null,
  fromServiceWorker: r.fromServiceWorker === true,
  fromDiskCache: r.fromDiskCache === true,
  fromPrefetchCache: r.fromPrefetchCache === true,
  serviceWorkerResponseSource: r.serviceWorkerResponseSource || null,
});

// True when Chrome explicitly reported that this hop was served WITHOUT opening
// a connection (disk cache, prefetch cache, or a service worker answering from
// its own store). Such a hop has no peer IP to pin because there is no peer —
// distinct from an empty `remoteIPAddress` with no explanation, which stays a
// refusal. Exported for testing.
export function hopMadeNoConnection(hop) {
  if (!hop) return false;
  return hop.fromDiskCache === true
    || hop.fromPrefetchCache === true
    || NO_NETWORK_SW_SOURCES.has(hop.serviceWorkerResponseSource);
}

// True when a `Network.loadingFailed` describes a load Chrome ABANDONED rather
// than one that failed against a peer. Chrome 150 flags a superseded top-level
// navigation with `canceled: true` and `net::ERR_ABORTED`; either signal alone
// is accepted so a Chrome that reports only one of them still classifies. Every
// other error kind is a real connection outcome we could not pin. Exported for
// testing.
export function navigationWasCanceled(params) {
  return params?.canceled === true || params?.errorText === 'net::ERR_ABORTED';
}

// Human-readable cause for an empty-IP refusal, so the next occurrence is
// diagnosable from the thrown message without a manual CDP replay.
const describeHopDelivery = (hop) => `no remoteIPAddress; fromServiceWorker=${hop.fromServiceWorker === true}`
  + `, fromDiskCache=${hop.fromDiskCache === true}`
  + `, fromPrefetchCache=${hop.fromPrefetchCache === true}`
  + `, serviceWorkerResponseSource=${hop.serviceWorkerResponseSource || 'none'}`;

/**
 * Extract EVERY main-frame document network hop (each top-level navigation's
 * initial request + every HTTP redirect + final response) from a captured stream
 * of CDP Network events, each annotated with the *actual* IP Chrome connected to
 * (`remoteIPAddress`).
 *
 * CDP marks a main-document load with `requestId === loaderId`; redirects reuse
 * that requestId and arrive as a `redirectResponse` on the following
 * `Network.requestWillBeSent`, and the final hop lands as a
 * `Network.responseReceived` with the same requestId. A page can start MORE than
 * one top-level navigation (a client-side `location.replace` / meta-refresh
 * during the settle window is a fresh `requestId === loaderId`), so we track a
 * SET of main requestIds — not just the first — and collect the hops of each.
 * Walking these reconstructs every address Chrome dialed for the top document
 * over the whole capture window — the thing a pre-navigation `dns.lookup` can't
 * know, because Chrome resolves DNS itself (the rebinding TOCTOU).
 *
 * Pure + exported so the SSRF-pin decision is unit-testable without a live
 * browser. Returns `{ hops: [{ requestId, url, remoteIPAddress, status,
 * fromServiceWorker, fromDiskCache, fromPrefetchCache,
 * serviceWorkerResponseSource }], finalUrl, responseStatus, mainRequestIds: string[],
 * pendingMainRequestIds: string[], pendingMainRequestUrls: string[] }` (the
 * URLs are positional to the pending ids, so a refusal can name the destination
 * without re-parsing the stream). The delivery flags ride along so the gate
 * can tell "Chrome dialed somewhere we can't see" apart from "Chrome made no
 * connection at all" (see `hopMadeNoConnection`), and `requestId` keeps the hops
 * of ONE top-level navigation distinguishable from another's.
 * `pendingMainRequestIds` are top-level navigations that STARTED but produced no
 * `responseReceived` in the captured window — i.e. a navigation still in flight
 * whose final connection IP was never observed. The caller must fail closed on a
 * non-empty pending set: Chrome could complete that navigation (to a private /
 * metadata target) right after we stop capturing, leaving it unpinned. A
 * navigation Chrome reported as CANCELED (`Network.loadingFailed` with
 * `canceled`/`net::ERR_ABORTED` — what a client-side route change that
 * supersedes an in-flight one produces) is NOT pending: it was abandoned before
 * any answer, so nothing commits and no connection outcome is hidden. Any other
 * failure kind stays pending and keeps failing closed — see
 * `navigationWasCanceled`.
 */
export function pickMainFrameHops(messages, topFrameId = null) {
  // CDP sets `requestId === loaderId` on the main resource of EVERY frame — the
  // top document AND cross-origin sub-frames (iframes). When the caller passes
  // the top frame's `frameId` (from the `Page.navigate` response) we classify a
  // top-level navigation by `frameId === topFrameId` instead, so a slow/cached
  // iframe document can't land in the pending/empty-IP gate and over-refuse a safe
  // public page. Defensive fallback: if NO document request in the stream carries
  // `topFrameId` (a frameId-format surprise), retain the `requestId === loaderId`
  // classification so the gate can never regress to refuse-all. Sub-frame /
  // sub-resource IPs are still fully verified by `collectConnectedIps`.
  // Events from an attached child target (`sessionId`) never describe the top
  // document, whichever classification applies.
  const pageMessages = messages.filter((m) => !m?.sessionId);
  const useFrameId = topFrameId != null && pageMessages.some((m) => (
    m?.method === 'Network.requestWillBeSent' && m.params?.type === 'Document' && m.params?.frameId === topFrameId
  ));
  const isMainDocRequest = (p) => p.type === 'Document' && p.requestId
    && (useFrameId ? p.frameId === topFrameId : p.requestId === p.loaderId);
  const mainRequestIds = new Set();
  const respondedIds = new Set();
  const failedIds = new Set();
  // Latest requested URL per main-frame navigation (a redirect overwrites it),
  // so a pending navigation can be NAMED in the refusal without a second parse.
  const mainRequestUrls = new Map();
  const hops = [];
  let finalUrl = null;
  let responseStatus = null;
  for (const msg of pageMessages) {
    const p = msg?.params;
    if (!p) continue;
    if (msg.method === 'Network.requestWillBeSent') {
      if (isMainDocRequest(p)) {
        mainRequestIds.add(p.requestId);
      }
      if (mainRequestIds.has(p.requestId)) {
        if (p.request?.url) mainRequestUrls.set(p.requestId, p.request.url);
        if (p.redirectResponse) hops.push(toHop(p.redirectResponse, p.requestId));
      }
    } else if (msg.method === 'Network.responseReceived') {
      if (mainRequestIds.has(p.requestId) && p.response) {
        respondedIds.add(p.requestId);
        hops.push(toHop(p.response, p.requestId));
        finalUrl = p.response.url || finalUrl;
        responseStatus = p.response.status ?? null;
      }
    } else if (msg.method === 'Network.loadingFailed' && mainRequestIds.has(p.requestId)) {
      // ONLY a navigation Chrome CANCELED clears the pending gate. A cancel is
      // "this load was abandoned before any answer" — nothing committed and no
      // connection outcome is being hidden. Every OTHER failure kind
      // (ERR_CONNECTION_RESET, ERR_CONNECTION_REFUSED, …) means Chrome did
      // reach out and got something back, and `loadingFailed` carries no
      // `remoteIPAddress`, so we cannot verify WHERE — a private endpoint that
      // accepts and resets would otherwise pass unpinned. Those stay pending
      // and the gate keeps failing closed on them.
      // A failure arriving AFTER the response is only a truncated body, and
      // that hop is already pinned, so `respondedIds` still wins either way.
      if (navigationWasCanceled(p)) failedIds.add(p.requestId);
    }
  }
  const pendingMainRequestIds = [...mainRequestIds]
    .filter((id) => !respondedIds.has(id) && !failedIds.has(id));
  return {
    hops,
    finalUrl,
    responseStatus,
    mainRequestIds: [...mainRequestIds],
    pendingMainRequestIds,
    pendingMainRequestUrls: pendingMainRequestIds.map((id) => mainRequestUrls.get(id) || '(url unknown)'),
  };
}
// Every address Chrome ACTUALLY dialed across the capture window — the main
// document, its redirects, AND every sub-resource / XHR / fetch the page or one of
// its child targets issued (any request type), each with a non-empty
// `remoteIPAddress`. Empty IPs (data:/blob:/cache/service-worker responses — no
// network connection) are omitted so legit pages aren't false-refused. Pure; exported for testing.
export function collectConnectedIps(messages) {
  const out = [];
  for (const msg of messages) {
    const p = msg?.params;
    if (!p) continue;
    if (msg.method === 'Network.requestWillBeSent' && p.redirectResponse?.remoteIPAddress) {
      out.push({ url: p.redirectResponse.url || null, remoteIPAddress: p.redirectResponse.remoteIPAddress });
    } else if (msg.method === 'Network.responseReceived' && p.response?.remoteIPAddress) {
      out.push({ url: p.response.url || null, remoteIPAddress: p.response.remoteIPAddress });
    }
  }
  return out;
}

// Hosts of every WebSocket the page opened during the capture window. CDP routes
// WS through dedicated `Network.webSocket*` events whose payloads carry NO
// `remoteIPAddress`, so we can only gate the WS by its URL host, not by Chrome's
// actual connect IP (the resolver-level pin HTTP gets). Pure; exported for tests.
export function collectWebSocketHosts(messages) {
  const out = [];
  for (const msg of messages) {
    if (msg?.method !== 'Network.webSocketCreated') continue;
    const raw = msg.params?.url;
    if (typeof raw !== 'string') continue;
    out.push({ url: raw, host: hostOf(raw) });
  }
  return out;
}

// The browser endpoint reports the SharedWorkers of EVERY open tab. A page can only
// start one from its own origin or from an opaque `data:` URL, so keep those and
// leave the user's other tabs out of this page's verdict. `workerEvents` are Network
// events annotated with the `workerUrl` of the worker that made them.
export function pageSharedWorkerEvents(messages, workerEvents) {
  const origins = new Set(['null']);
  for (const msg of messages) {
    if (msg?.method === 'Network.responseReceived' && msg.params?.type === 'Document') origins.add(originOf(msg.params.response?.url));
  }
  return workerEvents.filter(({ workerUrl }) => origins.has(originOf(workerUrl)));
}

// Pure gate over a captured CDP message stream: returns a refusal reason string,
// or null when the navigation is safe to read. Exported for unit testing.
export function ssrfPinRefusalReason(messages, verifyRemoteIp, _url, topFrameId = null) {
  const { hops, pendingMainRequestUrls } = pickMainFrameHops(messages, topFrameId);
  if (!hops.length) return 'no main-frame document response was observed';
  // The main document must have a verifiable (present) connection IP — an empty
  // one can't be checked, so fail closed. The ONE exception is a hop Chrome
  // explicitly flagged as served without a connection (disk/prefetch cache, or a
  // service worker answering from its own store): there is no peer to pin, and
  // refusing it false-positives every PWA. Two conditions bound that exception so
  // it can never stand in for a network check:
  //   1. Another hop of the SAME top-level navigation (same requestId — i.e. an
  //      earlier link in this redirect chain) must have verified a real IP. A
  //      verified IP from a DIFFERENT navigation proves nothing about this one:
  //      a page that loads clean from public and then client-side-navigates to a
  //      cached `http://127.0.0.1/…` document would otherwise be admitted.
  //   2. The hop's own URL host must still pass `verifyRemoteIp` — that catches a
  //      cached document whose URL is a blocked literal (loopback/metadata),
  //      which is the only address signal a connectionless hop carries. (Same
  //      host-level fallback the WebSocket gate uses.)
  const verifiedRequestIds = new Set(hops.filter((h) => h.remoteIPAddress).map((h) => h.requestId));
  for (const hop of hops) {
    if (hop.remoteIPAddress) continue;
    const noConnection = hopMadeNoConnection(hop);
    const host = hostOf(hop.url);
    if (noConnection && verifiedRequestIds.has(hop.requestId) && host && verifyRemoteIp(host)) continue;
    const detail = noConnection
      ? `${describeHopDelivery(hop)}; no verified network address for this navigation`
      : describeHopDelivery(hop);
    return `Chrome connected to an unverifiable address for a main-frame document (${detail})`;
  }
  // A top-level navigation that STARTED, produced no response, and was not
  // reported as failed was never pinned. Counts retain diagnostic value without
  // copying browsing history or URL credentials into errors and their logs.
  if (pendingMainRequestUrls.length) {
    return `a top-level navigation was still in flight (unpinned): ${pendingMainRequestUrls.length} pending`;
  }
  // EVERY connection Chrome made must dial an allowed address — not just the
  // main document. A rebinding page can load public, then `fetch()` its
  // now-private-resolving hostname; the browser treats it as same-origin, JS
  // injects that private response into the DOM we ingest, and the sub-resource's
  // real `remoteIPAddress` surfaces it here. (`isBlockedIngestHost` blocks only
  // loopback/link-local/metadata, not RFC1918 LAN, so LAN pages aren't refused.)
  for (const conn of collectConnectedIps(messages)) {
    if (!verifyRemoteIp(unbracket(conn.remoteIPAddress))) {
      return 'Chrome connected to a disallowed address';
    }
  }
  // WebSockets: CDP exposes no remoteIPAddress for WS, so we can only refuse a WS
  // opened to a blocked HOST (a direct ws://127.0.0.1 / ws://localhost / metadata
  // literal). A WS to a hostname that DNS-rebinds to a private IP is a residual
  // this interception approach can't see — closing it fully needs Chrome-launch
  // `--host-resolver-rules` (a per-navigation relaunch of the shared browser,
  // out of scope here). Bounded by the single-user trust model; cloud metadata,
  // the primary target, is HTTP-only and fully covered above.
  for (const ws of collectWebSocketHosts(messages)) {
    if (!ws.host || !verifyRemoteIp(ws.host)) {
      return 'page opened a WebSocket to a disallowed host';
    }
  }
  return null;
}
