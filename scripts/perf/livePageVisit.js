/**
 * Visit nav pages on the running install through the write-blocking transport
 * (liveTraffic.js) and measure each one. Shared by `audit:pages` and
 * `audit:endpoints`; the pure metrics, thresholds and report shape live in
 * scripts/audit/pageAuditCore.js.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { createTrafficAccumulator } from './collectionTraffic.js';
import { createEndpointRedactor, installLiveTransport } from './liveTraffic.js';
import { CDP_EVENTS, STAGE_TIMEOUT_MS, waitForUsefulContent } from './liveBrowserSession.js';
import { requestApi } from '../portos-api.js';
import {
  countUnnamedControls, createTimingTracker, isConnectionRefused, summarizePage,
} from '../audit/pageAuditCore.js';

const DEFAULT_TAIL_MS = 1000;
const VISIT_ATTEMPTS = 3;
const HEALTH_WAIT_MS = 120000;

/** Wait until the install answers its health check again (it may be restarting). Resolves false on timeout or abort. */
export async function waitForHealth({ origin, request = requestApi, signal, timeoutMs = HEALTH_WAIT_MS, pollMs = 2000 }) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline && !signal?.aborted) {
    const healthy = await request(`${origin}/api/system/health`, { method: 'GET', headers: {}, body: null, timeoutMs: 5000 })
      .then(response => response.status === 200, () => false);
    if (healthy) return true;
    await delay(pollMs, undefined, { signal }).catch(() => {});
  }
  return false;
}

// Runs in the page. Scrolling is the only honest test for sideways overflow.
const domFacts = () => {
  const root = document.scrollingElement || document.documentElement;
  window.scrollTo(1, 0);
  const scrolledX = window.scrollX;
  window.scrollTo(0, 0);
  return {
    elements: document.getElementsByTagName('*').length,
    headings: document.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]').length,
    scrollWidth: root.scrollWidth, clientWidth: root.clientWidth, scrolledX,
  };
};

/**
 * Runs in the page: loaded images (and video posters) with natural and drawn
 * size, transferred bytes from resource timing, and class-name chains for a
 * locator. It never returns a src, alt, text or id. Posters are decoded in a
 * probe `Image` for their natural size.
 */
export const imageFacts = async () => {
  const sizes = new Map();
  // globalThis: this module imports Node's `performance`, which is not the page's resource-timing source.
  for (const entry of globalThis.performance.getEntriesByType('resource')) {
    sizes.set(entry.name, Math.max(sizes.get(entry.name) || 0, entry.encodedBodySize || 0, entry.transferSize || 0));
  }
  const chains = element => {
    const found = [Array.from(element.classList || [])];
    let node = element.parentElement;
    for (let depth = 0; node && found.length < 3 && depth < 12; depth++, node = node.parentElement) {
      if (node.classList?.length) found.push(Array.from(node.classList));
    }
    return found;
  };
  const fact = (element, naturalWidth, naturalHeight, url) => {
    const box = element.getBoundingClientRect();
    return { naturalWidth, naturalHeight, renderedWidth: box.width, renderedHeight: box.height, bytes: sizes.get(url) || 0, classes: chains(element) };
  };
  const facts = [];
  for (const img of document.images) {
    if (img.complete && img.naturalWidth > 0 && img.currentSrc) facts.push(fact(img, img.naturalWidth, img.naturalHeight, img.currentSrc));
  }
  for (const video of document.querySelectorAll('video[poster]')) {
    const url = video.poster;
    if (!url || !sizes.get(url)) continue;
    const natural = await new Promise(resolve => {
      const probe = new Image();
      const timer = setTimeout(() => resolve(null), 2000);
      probe.onload = () => { clearTimeout(timer); resolve(probe); };
      probe.onerror = () => { clearTimeout(timer); resolve(null); };
      probe.src = url;
    });
    if (natural) facts.push(fact(video, natural.naturalWidth, natural.naturalHeight, url));
  }
  return facts;
};

async function visitOnce({ context, origin, path, redact, tailMs, blocked, collectDom, disableCache }) {
  const traffic = createTrafficAccumulator({ label: redact });
  const timings = createTimingTracker({ label: redact });
  const blockedIds = new Set();
  const page = await context.newPage();
  let consoleErrors = 0;
  // A write the transport blocked logs its own console error; that is the audit, not the page.
  page.on('console', message => { if (message.type() === 'error' && !/ERR_BLOCKED_BY_CLIENT/.test(message.text())) consoleErrors++; });
  page.on('pageerror', () => { consoleErrors++; });
  try {
    page.setDefaultTimeout(STAGE_TIMEOUT_MS);
    const cdp = await context.newCDPSession(page);
    for (const name of CDP_EVENTS) {
      cdp.on('Network.' + name, event => {
        if (name === 'loadingFailed' && /ERR_BLOCKED_BY_CLIENT/.test(event.errorText || '')) {
          blockedIds.add(event.requestId);
        }
        const forwarded = name === 'loadingFailed' && blockedIds.has(event.requestId)
          ? { ...event, canceled: true }
          : event;
        traffic.event(name, forwarded);
        timings.event(name, forwarded);
      });
    }
    await cdp.send('Network.enable');
    if (disableCache) await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    const started = performance.now();
    await page.goto(origin + path, { waitUntil: 'domcontentloaded' });
    if (new URL(page.url()).pathname === '/login') return { loginRedirect: true };
    let status = 'ok';
    let settleMs = null;
    try {
      await waitForUsefulContent(page, traffic);
      settleMs = Math.round(performance.now() - started);
    } catch { status = 'unsettled'; }
    await delay(tailMs);
    // Endpoint discovery needs only the GET URLs, so it skips the DOM, ARIA and image probes.
    const dom = collectDom
      ? await page.evaluate(domFacts)
      : { elements: 0, headings: 0, scrollWidth: 0, clientWidth: 0, scrolledX: 0, unnamedControls: 0 };
    if (collectDom) dom.unnamedControls = countUnnamedControls(await page.locator('body').ariaSnapshot());
    // Traffic is read before the image pass: decoding a poster issues one more request that must not count.
    const measured = { rows: traffic.snapshot().cold ?? {}, timings: timings.endpoints(), byKind: timings.byKind(), assets: timings.assets() };
    const images = collectDom ? await page.evaluate(imageFacts) : undefined;
    const result = summarizePage({
      path, status, settleMs, ...measured, dom, consoleErrors, images, blocked: blocked.byEndpoint, blockedWrites: blocked.writes,
    });
    return { result, readUrls: timings.readUrls() };
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * Visit `pages` in order. Finished pages are handed to `onPage` as they complete,
 * so an interrupted run keeps them. A refused connection waits for the health
 * check and retries; a page still refused afterwards is left out of `visited`
 * (the caller reports it as never reached).
 *
 * `collectDom: false` and `disableCache: false` are for discovery-only walks (no DOM/ARIA/image
 * probes, warm static bundles); their page records carry no usable DOM facts.
 *
 * Returns `{ visited, blocked, readUrls, unverified }`; `unverified` is the
 * NEXT_STEPS reason when the browser lands on /login.
 */
export async function walkPages({ browser, origin, token, pages, width, signal, request = requestApi, onPage = () => {}, tailMs = DEFAULT_TAIL_MS, collectDom = true, disableCache = true }) {
  const redact = createEndpointRedactor({ origin, pages: pages.map(path => path.split('?')[0]) });
  const blocked = new Map();
  let pageBlocked = { byEndpoint: new Map(), writes: new Map() };
  const visited = [];
  const readUrls = new Set();
  const context = await browser.newContext({ viewport: { width, height: 800 }, serviceWorkers: 'block' });
  try {
    await installLiveTransport(context, {
      origin, token,
      onBlocked: (reason, url, method) => {
        const endpoint = redact(url, method);
        const key = [reason, endpoint].join('\0');
        blocked.set(key, (blocked.get(key) || 0) + 1);
        pageBlocked.byEndpoint.set(endpoint, (pageBlocked.byEndpoint.get(endpoint) || 0) + 1);
        if (reason === 'mutation') {
          pageBlocked.writes.set(endpoint, (pageBlocked.writes.get(endpoint) || 0) + 1);
        }
      },
    });
    for (const path of pages) {
      if (signal?.aborted) break;
      for (let attempt = 1; attempt <= VISIT_ATTEMPTS && !signal?.aborted; attempt++) {
        pageBlocked = { byEndpoint: new Map(), writes: new Map() };
        try {
          const visit = await visitOnce({ context, origin, path, redact, tailMs, blocked: pageBlocked, collectDom, disableCache });
          if (visit.loginRedirect) return { visited, blocked, readUrls, unverified: 'login-redirect' };
          visited.push(visit.result);
          for (const url of visit.readUrls) readUrls.add(url);
          onPage(visit.result);
          break;
        } catch (error) {
          // Playwright errors carry URLs and DOM text: only the class crosses.
          if (isConnectionRefused(error)) {
            if (!await waitForHealth({ origin, request, signal })) break;
          } else {
            const result = summarizePage({ path, status: 'failed', settleMs: null, rows: {}, timings: [],
              dom: { elements: 0, headings: 0, scrollWidth: 0, clientWidth: 0, scrolledX: 0, unnamedControls: 0 }, consoleErrors: 0 });
            visited.push(result);
            onPage(result);
            break;
          }
        }
      }
    }
  } finally {
    await context.close().catch(() => {});
  }
  return { visited, blocked, readUrls };
}
