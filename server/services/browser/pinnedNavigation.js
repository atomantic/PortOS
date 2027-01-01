/**
 * CDP pinned navigation orchestration: opens a blank / disposable tab, drives
 * Page.navigate while capturing Network events, and gates the read on the pure
 * SSRF verification in the lib/browser module. Re-exported from
 * browserService.js.
 */
import { safeJSONParse } from '../../lib/fileUtils.js';
import { readResponseJson } from '../../lib/readResponseJson.js';
import { scrubEphemeralSecretsDeep } from '../../lib/secretText.js';
import { pageSharedWorkerEvents, pickMainFrameHops, ssrfPinRefusalReason } from '../../lib/browser/pinnedNavigation.js';
import {
  browserEvents, cdpRequest, openCdpSession, listCdpPages, getCdpVersion,
  HEALTH_TIMEOUT_MS, NAVIGATE_TIMEOUT_MS, CDP_EVALUATE_TIMEOUT_MS,
} from './cdpClient.js';

// Session-scoped CDP commands the pinned tab issues after `Network.enable` and
// BEFORE `Page.navigate`, so that the main document arrives with a peer address
// the SSRF pin can actually verify. Both remove a delivery path that hands
// Chrome a response it cannot annotate with a `remoteIPAddress`:
//   - `setBypassServiceWorker`: a SW-mediated document carries no peer address
//     even when the worker passed the fetch straight through to the network,
//     which made every PWA unreadable behind the fail-closed empty-IP gate.
//   - `setCacheDisabled`: a document served from the HTTP/prefetch cache made no
//     connection at all, so nothing about the *current* resolution of its host
//     was verified — a body cached earlier from a since-blocked address would be
//     ingested unpinned. Forcing a real fetch is what the pin is for.
// Both are scoped to this fresh, disposable tab, so the user's normal browsing
// is unaffected; cookies are untouched, so a signed-in session still applies.
// Ids are offset well past the navigate (2) / read (3) request ids.
const PIN_SETUP_COMMANDS = [
  { method: 'Network.setBypassServiceWorker', params: { bypass: true } },
  { method: 'Network.setCacheDisabled', params: { cacheDisabled: true } },
];
const PIN_SETUP_ID_BASE = 10;

// Site isolation gives a cross-origin iframe, a worker and a service worker a CDP
// target of their own, and what they request is reported only there. Attaching to
// each one while it is still paused means it cannot dial anywhere unobserved.
// `setAutoAttach` covers direct children only, so every child session gets it too.
const AUTO_ATTACH = {
  method: 'Target.setAutoAttach',
  params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
};
const PAGE_SETUP_COMMANDS = [...PIN_SETUP_COMMANDS, AUTO_ATTACH];
const RESUME = { method: 'Runtime.runIfWaitingForDebugger' };
const OBSERVE_COMMANDS = [{ method: 'Network.enable' }, ...PIN_SETUP_COMMANDS];
const CHILD_COMMANDS = [...OBSERVE_COMMANDS, AUTO_ATTACH, RESUME];
const CHILD_ID_BASE = 1000;

/**
 * Collect what SharedWorkers request. They attach to no page session; only the
 * browser endpoint reports them, for every open tab, so each event carries the
 * `workerUrl` that `pageSharedWorkerEvents` attributes to a page. Returns the live
 * event list, and rejects when Chrome won't attach.
 */
async function watchSharedWorkers(browser) {
  const events = [];
  const workerUrls = new Map();
  browser.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
    workerUrls.set(sessionId, targetInfo?.url);
    // The worker may belong to another tab: a rejected command must not strand it,
    // and the cache bypass it gets here ends with this browser session.
    for (const { method, params } of [...OBSERVE_COMMANDS, RESUME]) browser.send(method, params, sessionId).catch(() => {});
  });
  for (const method of ['Network.requestWillBeSent', 'Network.responseReceived', 'Network.webSocketCreated']) {
    browser.on(method, (params, sessionId) => events.push({ method, params, sessionId, workerUrl: workerUrls.get(sessionId) }));
  }
  await browser.send(AUTO_ATTACH.method, { ...AUTO_ATTACH.params, filter: [{ type: 'shared_worker' }] });
  return events;
}

// Close a CDP tab by target id (best-effort). Used by `navigateToUrlPinned` to
// fail closed after an SSRF-pin refusal (a tab that connected to a disallowed
// address is torn down rather than left open for the DOM reader) AND to tear
// down a tab it read from itself (`closeAfterRead`). Read callers should NOT
// call this for a tab whose read `navigateToUrlPinned` performed — that tab is
// already closed. It stays exported for callers that own a tab outright: a
// handoff, or `POST /api/browser/navigate`, whose tab IS the deliverable.
export async function closeCdpPage(id) {
  if (!id) return;
  await cdpRequest(`/json/close/${id}`, { timeout: HEALTH_TIMEOUT_MS }).catch(() => {});
  browserEvents.emit('pages:changed');
}

async function withDisposableBrowserTarget(browser, read) {
  let browserContextId;
  try {
    ({ browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true }));
    if (!browserContextId) throw new Error('CDP did not return a disposable browser context');
    const { targetId } = await browser.send('Target.createTarget', {
      url: 'about:blank', browserContextId, hidden: true, background: true,
    });
    if (!targetId) throw new Error('CDP did not create a disposable page target');
    const target = (await listCdpPages({ strict: true })).find(page => page.id === targetId);
    if (!target?.webSocketDebuggerUrl) throw new Error('CDP did not return a disposable page target');
    return await read(target);
  } finally {
    try {
      if (browserContextId) await browser.send('Target.disposeBrowserContext', { browserContextId });
    } catch {
      // Chrome also disposes this context when its owning session detaches.
      console.warn('⚠️ CDP could not explicitly dispose the temporary browser context');
    }
  }
}

/**
 * Navigate to a URL in a fresh tab and verify — against Chrome's OWN reported
 * connection IP — that EVERY main-frame hop connected to an allowed address:
 * the initial `Page.navigate`, every HTTP redirect, AND any client-side
 * top-level navigation (meta-refresh / `location.replace`) that fires during the
 * post-load `settleMs` window. This closes the DNS-rebinding TOCTOU a
 * pre-navigation `dns.lookup` cannot — Chrome resolves DNS itself, so we open a
 * BLANK tab, subscribe to CDP Network events, THEN drive `Page.navigate`, keep
 * the subscription open across the settle window, and check the
 * `remoteIPAddress` Chrome actually dialed for each hop. The tab also bypasses
 * the site's service worker and disables its cache (`PIN_SETUP_COMMANDS`), so
 * the main document is fetched by Chrome itself and therefore carries a
 * pinnable peer IP instead of arriving from a store we can't verify. Connections
 * made by the page's iframes and workers, at any depth, are verified the same way.
 *
 * `verifyRemoteIp(ip)` returns false to refuse. On ANY refusal (unverifiable /
 * empty IP, a navigation that never yields a document response, or a top-level
 * nav still in flight) we fail closed: close the tab and throw, so a
 * rebind-to-private answer never reaches the caller.
 *
 * When `evaluateExpression` is given, the DOM read runs on the SAME CDP session
 * (a `Runtime.evaluate` after settle), and the pin is RE-checked over events
 * captured up to and during that read — so there is no gap between "stop
 * monitoring" and "read the DOM" for a late client-side navigation to slip
 * through. The evaluated value is returned as `evalResult` (or null). Without
 * `evaluateExpression` the caller gets a page handle to read separately.
 *
 * TAB OWNERSHIP follows the read, and is NOT the caller's to remember:
 * `closeAfterRead` defaults to true exactly when `evaluateExpression` was
 * supplied, because a tab we already read from is scratch — leaving it open
 * litters the user's browser one tab per navigation (which is precisely how the
 * catalog URL ingest and the Stacker News identity check each leaked). So the
 * teardown happens HERE, on both the refusal path and the success path. Only a
 * caller that omits `evaluateExpression` — one for whom the TAB is the
 * deliverable (a browser handoff, `POST /api/browser/navigate`) — gets a tab
 * back to close on its own schedule. Pass `closeAfterRead: false` to read AND
 * keep the tab; passing it explicitly decides teardown either way.
 * `disposableContext` uses an off-the-record context without profile history or
 * existing sign-ins. It always disposes the entire context before returning.
 *
 * Because of that, `id` / `webSocketDebuggerUrl` in the return value name a
 * CLOSED tab whenever this function performed the read. They are still returned
 * (for logging and for the `closeAfterRead: false` case) but must NOT be used to
 * re-derive a handoff URL, re-evaluate on the session, or close the tab again.
 *
 * The caller does NOT sleep — the settle wait happens HERE, so the DOM has had
 * `settleMs` to render (and every navigation in that window is pinned) by the
 * time this resolves. A DOM read also returns the final document's `responseStatus`.
 */
export async function navigateToUrlPinned(url, {
  verifyRemoteIp,
  dispatchRequest,
  settleMs = 0,
  navigateTimeoutMs = NAVIGATE_TIMEOUT_MS,
  evaluateExpression = null,
  evaluateTimeoutMs = CDP_EVALUATE_TIMEOUT_MS,
  closeAfterRead = Boolean(evaluateExpression),
  disposableContext = false,
} = {}) {
  if (typeof verifyRemoteIp !== 'function') {
    throw new Error('navigateToUrlPinned requires a verifyRemoteIp(ip) predicate');
  }

  return withPinningBrowser(navigateTimeoutMs, (browser, sharedWorkerEvents) => {
    const read = target => readPinnedTarget(target, url, {
      browser, sharedWorkerEvents, verifyRemoteIp, dispatchRequest, settleMs, navigateTimeoutMs, evaluateExpression, evaluateTimeoutMs,
    });
    return disposableContext
      ? withDisposableBrowserTarget(browser, read)
      : withBrowserTab(read, { navigateTimeoutMs, closeAfterRead });
  });
}

/**
 * `navigateToUrlPinned` for a tab that is already open. The tab belongs to the user, so a refusal replaces the page with
 * a blank one and keeps the tab; only a tab that can't be blanked is closed. An address that did not answer leaves
 * Chrome's own error page. What the page being left still loads is not judged.
 */
export async function navigateOpenTabPinned(targetId, url, { verifyRemoteIp, settleMs = 0, navigateTimeoutMs = NAVIGATE_TIMEOUT_MS }) {
  const target = (await listCdpPages({ strict: true })).find(page => page.id === targetId);
  if (!target) throw new Error('The tab to navigate is no longer open');
  await withPinningBrowser(navigateTimeoutMs, (browser, sharedWorkerEvents) => readPinnedTarget(target, url, {
    browser, sharedWorkerEvents, verifyRemoteIp, settleMs, navigateTimeoutMs, openTab: true,
  }).catch(async (error) => {
    if (!error.unreachable) await blankTab(target);
    throw error;
  }));
}

async function blankTab(target) {
  const session = await openCdpSession(target.webSocketDebuggerUrl).catch(() => null);
  const blanked = await session?.send('Page.navigate', { url: 'about:blank' }).then(() => true, () => false);
  session?.close();
  if (!blanked) await closeCdpPage(target.id);
}

async function withPinningBrowser(commandTimeoutMs, navigate) {
  const version = await getCdpVersion();
  const browser = await openCdpSession(version?.webSocketDebuggerUrl, { commandTimeoutMs });
  try {
    return await navigate(browser, await watchSharedWorkers(browser));
  } finally {
    browser.close();
  }
}

/**
 * Picks the events of a navigation in a tab that already shows a page: nothing until its document request, then only
 * that request until it is answered, then everything. Chrome gives a tab's top frame the id of its target.
 */
function createNavigationFilter(targetId) {
  let requestId = null;
  let answered = false;
  return ({ method, params, sessionId }) => {
    if (answered) return true;
    if (sessionId) return false;
    if (method === 'Network.requestWillBeSent' && params?.type === 'Document' && params.frameId === targetId) requestId = params.requestId;
    if (!requestId || params?.requestId !== requestId) return false;
    answered = method === 'Network.responseReceived';
    return true;
  };
}

async function withBrowserTab(read, { navigateTimeoutMs, closeAfterRead }) {
  // Open a BLANK tab first so Network listeners attach BEFORE the target URL is
  // fetched — `/json/new?<url>` would navigate immediately and we'd miss the
  // document request (and its remoteIPAddress).
  const response = await cdpRequest('/json/new?about:blank', { method: 'PUT', timeout: navigateTimeoutMs });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`CDP open-blank failed (${response.status})`);
  }
  browserEvents.emit('pages:changed');
  const target = await readResponseJson(response, { fallback: null, emptyValue: null });
  if (!target?.id || !target?.webSocketDebuggerUrl) {
    throw new Error('CDP open-blank returned a malformed response');
  }

  let keepTab = false;
  try {
    const page = await read(target);
    keepTab = !closeAfterRead;
    return page;
  } finally {
    if (keepTab) browserEvents.emit('pages:changed');
    else await closeCdpPage(target.id);
  }
}

async function readPinnedTarget(target, url, {
  browser, sharedWorkerEvents, verifyRemoteIp, dispatchRequest, settleMs, navigateTimeoutMs, evaluateExpression, evaluateTimeoutMs, openTab = false,
}) {
  const READ_ID = 3;
  const { default: WebSocket } = await import('ws');
  const messages = [];
  const belongs = openTab ? createNavigationFilter(target.id) : () => true;
  const refusalReason = (topFrameId) => {
    if (!browser.isOpen()) return 'CDP browser session closed during navigation';
    return ssrfPinRefusalReason([...messages, ...pageSharedWorkerEvents(messages, sharedWorkerEvents)], verifyRemoteIp, url, topFrameId);
  };
  const result = await new Promise((resolve) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    let settled = false;
    let phase = 'nav';
    // The top frame's id, reported by the `Page.navigate` response (id 2). Threaded
    // into the pin so ONLY the top document gates the pending/empty-IP checks —
    // slow/cached iframes (which also carry `requestId === loaderId`) don't.
    let topFrameId = null;
    let overallTimer;
    let settleTimer = null;
    let evalTimer = null;
    let nextChildCommandId = CHILD_ID_BASE;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      clearTimeout(settleTimer);
      clearTimeout(evalTimer);
      try { ws.close(); } catch {}
      resolve(value);
    };
    // Overall cap: fail closed if the FIRST document response never arrives.
    overallTimer = setTimeout(
      () => finish({ ok: false, reason: 'navigation timed out before the document response' }),
      navigateTimeoutMs,
    );

    // Settle expired: verify everything captured so far, then either read the DOM
    // on THIS same session (so no monitoring gap) or resolve for a separate read.
    const onSettleEnd = () => {
      const bad = refusalReason(topFrameId);
      if (bad) return finish({ ok: false, reason: bad });
      if (!evaluateExpression) {
        const { finalUrl } = pickMainFrameHops(messages, topFrameId);
        return finish({ ok: true, finalUrl, evalResult: null });
      }
      phase = 'read';
      evalTimer = setTimeout(() => finish({ ok: false, reason: 'DOM read timed out' }), evaluateTimeoutMs);
      try {
        ws.send(JSON.stringify({
          id: READ_ID,
          method: 'Runtime.evaluate',
          params: { expression: evaluateExpression, returnByValue: true, awaitPromise: true },
        }), (err) => {
          if (err) finish({ ok: false, reason: 'CDP websocket error during DOM read' });
        });
      } catch {
        finish({ ok: false, reason: 'CDP websocket error during DOM read' });
      }
    };

    ws.on('open', async () => {
      try {
        ws.send(JSON.stringify({ id: 1, method: 'Network.enable' }));
        PAGE_SETUP_COMMANDS.forEach((cmd, i) => ws.send(JSON.stringify({ id: PIN_SETUP_ID_BASE + i, ...cmd })));
        const navigate = () => {
          if (!settled) ws.send(JSON.stringify({ id: 2, method: 'Page.navigate', params: { url } }));
        };
        // The URL stays local until the caller authorizes the handoff after blank-tab setup.
        if (dispatchRequest) await dispatchRequest(navigate);
        else navigate();
      } catch (error) {
        finish({ ok: false, error });
      }
    });
    ws.on('message', (data) => {
      const msg = safeJSONParse(data.toString(), null, { context: 'cdp-pin' });
      if (!msg) return;
      // A Page.navigate Chrome rejects outright (bad scheme, etc.) errors on id 2;
      // otherwise its result carries the top frame's `frameId` we pin against.
      if (msg.id === 2) {
        if (msg.error) return finish({ ok: false, reason: 'CDP rejected navigation' });
        if (msg.result?.frameId) topFrameId = msg.result.frameId;
        if (openTab) {
          // Only the #fragment changed, so nothing was requested.
          if (!msg.result?.loaderId) return finish({ ok: true });
          // An aborted navigation is a download, which answers like a document and leaves the page in place.
          const failed = msg.result.errorText;
          if (failed && failed !== 'net::ERR_ABORTED') finish({ ok: false, reason: 'the address did not answer', unreachable: true });
        }
        return;
      }
      const setupIndex = msg.id - PIN_SETUP_ID_BASE;
      if (setupIndex >= 0 && setupIndex < PAGE_SETUP_COMMANDS.length) {
        if (!msg.error) return;
        const command = PAGE_SETUP_COMMANDS[setupIndex];
        // Nothing else would reveal what an unattached child connected to.
        if (command === AUTO_ATTACH) return finish({ ok: false, reason: 'CDP rejected auto-attach to child targets' });
        // Non-fatal: a Chrome that rejects one of these just keeps its service
        // worker / cache in front of the document, and the empty-IP gate still
        // fails closed on the unpinnable response — never under-verifies.
        console.warn(`⚠️ CDP ${command.method} rejected`);
        return;
      }
      if (msg.id === READ_ID) {
        // DOM read returned. RE-verify over ALL events captured up to now: any
        // top-level navigation that committed during the read is in `messages`,
        // so a late rebind that changed the page under us fails closed here.
        const bad = refusalReason(topFrameId);
        if (bad) return finish({ ok: false, reason: bad });
        const evalResult = (msg.error || msg.result?.exceptionDetails) ? null : scrubEphemeralSecretsDeep(msg.result?.result?.value ?? null);
        const { finalUrl, responseStatus } = pickMainFrameHops(messages, topFrameId);
        return finish({ ok: true, finalUrl, responseStatus, evalResult });
      }
      if (!msg.method) return;
      if (msg.method === 'Target.attachedToTarget') {
        // Replies are ignored: some target types have no Network domain, and the
        // resume that follows must reach the child whatever was rejected.
        for (const command of CHILD_COMMANDS) {
          ws.send(JSON.stringify({ id: nextChildCommandId++, sessionId: msg.params?.sessionId, ...command }));
        }
        return;
      }
      if (!belongs(msg)) return;
      messages.push(msg);
      // First main-frame document RESPONSE (type 'Document', emitted before any
      // sub-frame doc) starts the settle window; keep capturing across it so a
      // client-side navigation during settle is pinned too.
      if (phase === 'nav' && !msg.sessionId && msg.method === 'Network.responseReceived' && msg.params?.type === 'Document' && !settleTimer) {
        clearTimeout(overallTimer);
        settleTimer = setTimeout(onSettleEnd, settleMs);
      }
    });
    ws.on('error', () => finish({ ok: false, reason: 'CDP websocket error during navigation' }));
    ws.on('close', () => finish({ ok: false, reason: 'CDP websocket closed during navigation' }));
  });

  if (!result.ok) {
    if (result.error) throw result.error;
    throw Object.assign(new Error(`refusing to ingest: ${result.reason}`), { unreachable: result.unreachable });
  }

  return {
    id: target.id,
    url: result.finalUrl || url,
    title: '',
    webSocketDebuggerUrl: target.webSocketDebuggerUrl,
    evalResult: result.evalResult,
    ...(evaluateExpression ? { responseStatus: result.responseStatus } : {}),
  };
}
