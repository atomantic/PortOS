/** Verify and operate only the official Stitch web UI's visible recommended solution Start control. */
import { connectPortosBrowser, serializeBrowserOperation } from '../musicVideo/publish/browser.js';

const ORIGIN = 'https://stitch.google.com';
const FRAME_ORIGIN = 'https://jules-web.uc.r.appspot.com';
const TIMEOUT = 15_000;
const problem = code => Object.assign(new Error(code), { stitchReason: code });
const pathFor = entry => `/loop/${entry.workspaceSlug}/${entry.repoSlug}/loops`;
const allowed = (url, path) => {
  try {
    const parsed = new URL(url);
    return parsed.origin === ORIGIN && !parsed.username && !parsed.password && parsed.pathname === path && !parsed.search && !parsed.hash;
  } catch { return false; }
};
const matchesFramePath = (url, outerPath) => {
  try {
    const parsed = new URL(url);
    return parsed.origin === FRAME_ORIGIN && parsed.pathname === outerPath.slice('/loop'.length);
  } catch { return false; }
};

async function soleVisible(locator, reason, timeout = TIMEOUT) {
  await locator.first().waitFor({ state: 'visible', timeout }).catch(() => { throw problem(reason); });
  if (await locator.count() !== 1 || !await locator.isVisible()) throw problem(reason);
  return locator;
}

async function visibleStitchFrame(page, exactPath, timeout, search = '') {
  const exactOuter = url => {
    try {
      const parsed = new URL(url);
      return parsed.origin === ORIGIN && !parsed.username && !parsed.password && parsed.pathname === exactPath && parsed.search === search && !parsed.hash;
    } catch { return false; }
  };
  if (!exactOuter(page.url())) throw problem('browser-login-or-redirect');
  // Google's hidden account iframe is not the Stitch app. Require precisely
  // one visible, top-level iframe with the observed official app origin.
  const iframe = await soleVisible(page.locator(`iframe[src^="${FRAME_ORIGIN}/"]:visible`), 'browser-layout-unverified', timeout);
  const handle = await iframe.elementHandle();
  const frame = await handle?.contentFrame();
  await handle?.dispose();
  if (!frame || frame.parentFrame() !== page.mainFrame()) throw problem('browser-layout-unverified');
  await frame.waitForURL(url => matchesFramePath(url.href, exactPath), { waitUntil: 'domcontentloaded', timeout: TIMEOUT }).catch(() => { throw problem('browser-layout-unverified'); });
  // Chrome drops a click on a cross-origin frame that has not painted yet, and
  // Playwright reports that click as done. Wait for a painted frame instead of
  // clicking again: a repeated Start click could start a task twice.
  await frame.waitForFunction(() => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
  }), undefined, { timeout }).catch(() => { throw problem('browser-layout-unverified'); });
  if (!exactOuter(page.url()) || !matchesFramePath(frame.url(), exactPath)) throw problem('browser-login-or-redirect');
  return frame;
}

async function getStitchFrame(page, exactPath, workspaceLabel, overview, timeout) {
  const frame = await visibleStitchFrame(page, exactPath, timeout);
  const banner = frame.getByRole('banner');
  await soleVisible(banner.getByRole('button', { name: workspaceLabel, exact: true }), 'browser-workspace-unverified', timeout);
  const expected = `${ORIGIN}${overview}`;
  const navigation = await soleVisible(frame.getByRole('navigation', { name: 'Navigation', exact: true }), 'browser-workspace-unverified', timeout);
  const link = await soleVisible(navigation.getByRole('link', { name: 'Loops', exact: true }), 'browser-workspace-unverified', timeout);
  const href = await link.getAttribute('href');
  if (new URL(href ?? '', ORIGIN).href !== expected) throw problem('browser-workspace-unverified');
  return frame;
}

const verifyLoopHref = (href, entry) => {
  try {
    const url = new URL(href, ORIGIN);
    const prefix = `${pathFor(entry)}/`;
    const slug = url.pathname.slice(prefix.length);
    if (!url.pathname.startsWith(prefix) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(slug) || !allowed(url.href, url.pathname)) throw problem('browser-loop-unverified');
    return url;
  } catch { throw problem('browser-loop-unverified'); }
};

const verifyInsightHref = (href, entry, loopPath, insightId) => {
  try {
    const url = new URL(href, ORIGIN);
    const paths = [`${loopPath}/insights/${insightId}`, `${pathFor(entry)}/${entry.loopId}/insights/${insightId}`];
    if (!paths.some(path => allowed(url.href, path))) throw problem('browser-insight-unverified');
    return url;
  } catch { throw problem('browser-insight-unverified'); }
};


/** Follow only the exact already-verified, visible in-app link. Stitch sets up
 * the Solutions drawer through its UI router; direct deep links can leave the
 * panel visible but without hydrated recommendation cards. */
async function followLink(page, link, url, checkNavigation = () => {}) {
  const target = await link.getAttribute('target');
  if (target && !['_self', '_parent', '_top'].includes(target)) throw problem('browser-layout-unverified');
  if (new URL(await link.getAttribute('href') ?? '', ORIGIN).href !== url.href) throw problem('browser-layout-unverified');
  checkNavigation();
  await link.click({ timeout: TIMEOUT });
  checkNavigation();
  await page.waitForURL(value => allowed(value.href, url.pathname), { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
  checkNavigation();
}

const isRecommendedLabel = card => card.evaluate(node => {
  const previous = node.previousElementSibling;
  if (previous?.tagName !== 'P' || previous.textContent?.trim() !== 'Recommended solution') return false;
  const bounds = previous.getBoundingClientRect();
  const style = getComputedStyle(previous);
  return bounds.width > 0 && bounds.height > 0 && style.visibility === 'visible' && style.display !== 'none';
});

/** Complete read-only proof of visible rank letters, never inferred from
 * card order or a missing Recommended label. Only evaluated unranked
 * generations use this path. The caller provides every exact CLI title. */
async function readVisibleRanks(frame, panel, expectedTitles, timeout) {
  if (!Array.isArray(expectedTitles) || !expectedTitles.length || expectedTitles.length > 26
    || new Set(expectedTitles).size !== expectedTitles.length) throw problem('browser-recommended-unverified');
  const all = panel.locator('[data-slot="clickable-card"]:visible');
  await all.first().waitFor({ state: 'visible', timeout }).catch(() => { throw problem('browser-recommended-unverified'); });
  if (await all.count() !== expectedTitles.length) throw problem('browser-recommended-unverified');
  const ranks = [];
  for (const title of expectedTitles) {
    const card = await soleVisible(all.filter({ has: frame.getByRole('button', { name: `View solution: ${title}`, exact: true }) }), 'browser-recommended-unverified', timeout);
    await soleVisible(card.getByRole('button', { name: /^View solution: / }), 'browser-recommended-unverified', timeout);
    const marker = await soleVisible(card.getByRole('img', { name: /^[A-Z]$/ }), 'browser-recommended-unverified', timeout);
    // Stitch also renders its letter status circles as an explicitly named
    // role=img span, not an HTML img. The accessible name matches both forms,
    // but only native images have alt. Reject conflicting or indirect labels
    // rather than inferring rank from card order or unrelated text.
    const letter = await marker.evaluate(node => {
      const alt = node.getAttribute('alt');
      const label = node.getAttribute('aria-label');
      if (node.hasAttribute('aria-labelledby')) return null;
      if (node.tagName === 'IMG') return label === null || label === alt ? alt : null;
      if (node.tagName !== 'SPAN' || node.getAttribute('role') !== 'img'
        || node.getAttribute('data-testid') !== 'status-circle-letter' || alt !== null) return null;
      const glyphs = node.querySelectorAll('[data-testid="status-icon-letter"]');
      if (glyphs.length !== 1 || glyphs[0].getAttribute('aria-hidden') !== 'true') return null;
      const glyph = glyphs[0];
      const bounds = glyph.getBoundingClientRect();
      const style = getComputedStyle(glyph);
      return bounds.width > 0 && bounds.height > 0 && style.visibility === 'visible' && style.display !== 'none'
        && typeof glyph.checkVisibility === 'function' && glyph.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        && glyph.textContent?.trim() === label ? label : null;
    });
    if (!/^[A-Z]$/.test(letter || '')) throw problem('browser-recommended-unverified');
    ranks.push({ title, rank: letter.charCodeAt(0) - 64 });
  }
  if (new Set(ranks.map(value => value.rank)).size !== ranks.length || ranks.some(value => value.rank > ranks.length)) throw problem('browser-recommended-unverified');
  return ranks;
}

/** Observe only the scratch tab's official top-level workspace navigations,
 * not iframe, subresource or API responses. A 429 may replace the expected
 * page so preserve the precise failure even when the layout check throws. */
function observeNavigationRateLimit(page, overview) {
  let rateLimited = false;
  const contextPath = overview.replace(/\/loops$/, '/context');
  const observe = response => {
    if (response.status() !== 429) return;
    try {
      const request = response.request();
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
      const url = new URL(response.url());
      if (url.origin === ORIGIN && !url.username && !url.password
        && (url.pathname === overview || url.pathname.startsWith(`${overview}/`) || url.pathname === contextPath)) rateLimited = true;
    } catch { /* Ignore a navigation whose frame or URL is no longer readable. */ }
  };
  const check = () => { if (rateLimited) throw problem('browser-rate-limited'); };
  page.on('response', observe);
  return { check, detach: () => page.off('response', observe) };
}

/** A private scratch tab for one cohort. Navigation/dispatch and cleanup use
 * the shared browser queue; deliberate pauses between visits do not hold it.
 * Each visit starts from the exact verified prior insight (or initial overview)
 * and rechecks workspace, alias, loop, insight and recommended Start afresh.
 * Never reuses, navigates or closes an existing user tab. */
export function createStitchBrowserSession(entry, { connect = connectPortosBrowser, timeout = TIMEOUT, serialize = serializeBrowserOperation } = {}) {
  let browser;
  let page;
  let previousInsight;
  let navigationRateLimit;
  const checkNavigation = () => navigationRateLimit?.check();
  let closed = false;
  const visit = (metadata, fn, { beforeOpen = async () => {} } = {}) => serialize(async () => {
    if (closed) throw problem('browser-layout-unverified');
    checkNavigation();
    await beforeOpen();
    checkNavigation();
    const overview = pathFor(entry);
    if (!page) {
      const connected = await connect({ launch: false });
      browser = connected.browser;
      page = await connected.context.newPage();
      // Keep the scoped listener through the quiet gap: a Start can trigger
      // a delayed official navigation after the previous visit has returned.
      navigationRateLimit = observeNavigationRateLimit(page, overview);
    }
    try {
      if (!previousInsight) {
        const navigation = await page.goto(`${ORIGIN}${overview}`, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
        if (navigation?.status() === 429) throw problem('browser-rate-limited');
        checkNavigation();
      } else {
        // Only the last verified insight is a valid starting point. A redirect
        // or unexpected dialog after Start is not permission to navigate again.
        const previousFrame = await getStitchFrame(page, previousInsight, metadata.workspaceLabel, overview, timeout);
        if (await previousFrame.getByRole('dialog').count() || await page.getByRole('dialog').count()) throw problem('browser-confirmation-unverified');
        const navigation = await soleVisible(previousFrame.getByRole('navigation', { name: 'Navigation', exact: true }), 'browser-workspace-unverified', timeout);
        const back = await soleVisible(navigation.getByRole('link', { name: 'Loops', exact: true }), 'browser-workspace-unverified', timeout);
        await followLink(page, back, new URL(`${ORIGIN}${overview}`), checkNavigation);
      }
      let overviewFrame = await getStitchFrame(page, overview, metadata.workspaceLabel, overview, timeout);
      if (entry.repository && (metadata.evaluation === true || entry.repoSlug.toLowerCase() !== entry.repository.split('/')[1].toLowerCase())) {
        // An alias is never authority by itself. Recheck its actual connected
        // GitHub repository through visible Code context on every attempt, then
        // return through the verified Loops link before looking at recommendations.
        const codeFrame = await verifyVisibleRepository(page, overviewFrame, overview, metadata.workspaceLabel, entry.repository, timeout, checkNavigation);
        const navigation = await soleVisible(codeFrame.getByRole('navigation', { name: 'Navigation', exact: true }), 'browser-workspace-unverified', timeout);
        const back = await soleVisible(navigation.getByRole('link', { name: 'Loops', exact: true }), 'browser-workspace-unverified', timeout);
        await followLink(page, back, new URL(`${ORIGIN}${overview}`), checkNavigation);
        overviewFrame = await getStitchFrame(page, overview, metadata.workspaceLabel, overview, timeout);
      }
      const heading = await soleVisible(overviewFrame.getByRole('heading', { name: entry.loopName, exact: true, level: 2 }), 'browser-loop-unverified', timeout);
      const link = await soleVisible(heading.getByRole('link', { name: entry.loopName, exact: true }), 'browser-loop-unverified', timeout);
      const loop = verifyLoopHref(await link.getAttribute('href'), entry);
      await followLink(page, link, loop, checkNavigation);
      const loopFrame = await getStitchFrame(page, loop.pathname, metadata.workspaceLabel, overview, timeout);
      await soleVisible(loopFrame.getByRole('heading', { name: entry.loopName, exact: true, level: 1 }), 'browser-loop-unverified', timeout);
      const candidate = metadata.candidate;
      const discoveringRanks = metadata.evaluation === true && Array.isArray(metadata.rankDiscoveryTitles);
      const rank = metadata.evaluation === true ? candidate.rank : 1;
      if (!discoveringRanks && (!Number.isInteger(rank) || rank < 1 || rank > 26)) throw problem('browser-recommended-unverified');
      const rankLetter = String.fromCharCode(64 + rank);
      const tasks = await soleVisible(loopFrame.getByRole('region', { name: 'Tasks', exact: true }), 'browser-layout-unverified', timeout);
      const insightLink = await soleVisible(tasks.getByRole('link', { name: candidate.insightTitle, exact: true }), 'browser-insight-unverified', timeout);
      const insight = verifyInsightHref(await insightLink.getAttribute('href'), entry, loop.pathname, candidate.insightId);
      await followLink(page, insightLink, insight, checkNavigation);

      const verifiedPanel = async () => {
        checkNavigation();
        const frame = await getStitchFrame(page, insight.pathname, metadata.workspaceLabel, overview, timeout);
        const heading = await soleVisible(frame.getByRole('heading', { level: 1, name: candidate.insightTitle, exact: true }), 'browser-insight-unverified', timeout);
        const panel = await soleVisible(frame.getByRole('tabpanel', { name: 'Solutions', exact: true }), 'browser-layout-unverified', timeout);
        if (await frame.getByRole('dialog').count() || await page.getByRole('dialog').count()) throw problem('browser-confirmation-unverified');
        return { frame, heading, panel };
      };
      if (discoveringRanks) {
        const { frame, panel } = await verifiedPanel();
        const ranks = await readVisibleRanks(frame, panel, metadata.rankDiscoveryTitles, timeout);
        if (!allowed(page.url(), insight.pathname) || !matchesFramePath(frame.url(), insight.pathname)) throw problem('browser-insight-unverified');
        checkNavigation();
        previousInsight = insight.pathname;
        // No callback and no Start capability during discovery.
        return ranks;
      }
      const visibleProof = metadata.evaluation === true ? metadata.visibleRankProof : null;
      const verifyRanks = async (frame, panel) => {
        if (!visibleProof) return;
        const ranks = await readVisibleRanks(frame, panel, visibleProof.map(value => value.title), timeout);
        if (ranks.some(value => !visibleProof.some(saved => saved.title === value.title && saved.rank === value.rank))
          || !ranks.some(value => value.title === candidate.solutionTitle && value.rank === rank)) throw problem('browser-recommended-unverified');
      };
      const verifiedAction = async () => {
        checkNavigation();
        const { frame, heading, panel } = await verifiedPanel();
        await verifyRanks(frame, panel);
        const cards = panel.locator(rank === 1 && !visibleProof ? 'p + [data-slot="clickable-card"]' : '[data-slot="clickable-card"]')
          .filter({ has: frame.getByRole('img', { name: rankLetter, exact: true }) })
          .filter({ has: frame.getByRole('button', { name: `View solution: ${candidate.solutionTitle}`, exact: true }) });
        const card = await soleVisible(cards, 'browser-recommended-unverified', timeout);
        if (!visibleProof && (rank === 1) !== await isRecommendedLabel(card)) throw problem('browser-recommended-unverified');
        const start = await soleVisible(card.locator('[data-slot="solution-row-actions"]').getByRole('button', { name: 'Start', exact: true }), 'browser-start-unavailable', timeout);
        if (!await start.isEnabled() || !allowed(page.url(), insight.pathname) || !matchesFramePath(frame.url(), insight.pathname)) throw problem('browser-start-unavailable');
        if (await frame.getByRole('dialog').count() || await page.getByRole('dialog').count()) throw problem('browser-confirmation-unverified');
        checkNavigation();
        return { start, frame, heading, card, panel };
      };
      await verifiedAction();
      previousInsight = insight.pathname;
      const result = await fn({ start: async admit => {
        const { start, frame, heading, card, panel } = await verifiedAction();
        // This is only a capability to reverify and dispatch the already-scoped
        // control. The caller performs its final local authorization immediately
        // before click(), holding the same admission lock as configuration saves.
        return admit({
          verify: async () => {
            checkNavigation();
            await verifyRanks(frame, panel);
            if (!allowed(page.url(), insight.pathname) || !matchesFramePath(frame.url(), insight.pathname)
              || await heading.count() !== 1 || !await heading.isVisible() || (!visibleProof && (rank === 1) !== await isRecommendedLabel(card))
              || await frame.getByRole('dialog').count() || await page.getByRole('dialog').count()
              || await start.count() !== 1 || !await start.isVisible() || !await start.isEnabled()) throw problem('browser-start-unavailable');
            checkNavigation();
          },
          click: onDispatch => {
            checkNavigation();
            if (!allowed(page.url(), insight.pathname) || !matchesFramePath(frame.url(), insight.pathname)) throw problem('browser-start-unavailable');
            onDispatch();
            return start.click({ timeout: Math.min(timeout, 2000) }).then(checkNavigation);
          },
        });
      } });
      checkNavigation();
      return result;
    } catch (error) {
      checkNavigation();
      throw error;
    }
  }, { label: 'Stitch', status: 'checking recommendation' });

  const close = async () => {
    if (closed) return;
    closed = true;
    if (!page && !browser) return;
    await serialize(async () => {
      navigationRateLimit?.detach();
      await page?.close().catch(() => {});
      await browser?.close().catch(() => {});
    }, { label: 'Stitch', status: 'closing check tab' });
  };
  return { visit, close, checkNavigation };
}

/** Compatibility entry point for one check, or a supplied cohort session. */
export async function withStitchBrowser(entry, metadata, fn, { session, beforeOpen, ...options } = {}) {
  const active = session ?? createStitchBrowserSession(entry, options);
  try {
    return await active.visit(metadata, fn, { beforeOpen });
  } finally {
    if (!session) await active.close();
  }
}

async function verifyVisibleRepository(page, overviewFrame, overview, workspaceLabel, repository, timeout, checkNavigation = () => {}) {
  const contextPath = overview.replace(/\/loops$/, '/context');
  const navigation = await soleVisible(overviewFrame.getByRole('navigation', { name: 'Navigation', exact: true }), 'browser-workspace-unverified', timeout);
  const contextLink = await soleVisible(navigation.getByRole('link', { name: 'Context', exact: true }), 'browser-workspace-unverified', timeout);
  const contextUrl = new URL(await contextLink.getAttribute('href') ?? '', ORIGIN);
  if (!allowed(contextUrl.href, contextPath)) throw problem('browser-workspace-unverified');
  await followLink(page, contextLink, contextUrl, checkNavigation);
  const contextFrame = await getStitchFrame(page, contextPath, workspaceLabel, overview, timeout);
  const code = await soleVisible(contextFrame.getByRole('tab', { name: 'Code', exact: true }), 'browser-workspace-unverified', timeout);
  checkNavigation();
  await code.click({ timeout });
  checkNavigation();
  await page.waitForURL(url => url.origin === ORIGIN && url.pathname === contextPath && url.search === '?contextTab=code' && !url.hash, { waitUntil: 'domcontentloaded', timeout });
  checkNavigation();
  const codeFrame = await visibleStitchFrame(page, contextPath, timeout, '?contextTab=code');
  const panel = await soleVisible(codeFrame.getByRole('tabpanel', { name: 'Code', exact: true }), 'browser-workspace-unverified', timeout);
  const repoLink = await soleVisible(panel.getByRole('link'), 'browser-workspace-unverified', timeout);
  const repo = new URL(await repoLink.getAttribute('href') ?? '', ORIGIN);
  if (repo.origin !== 'https://github.com' || repo.username || repo.password || repo.search || repo.hash
    || repo.pathname.toLowerCase() !== `/${repository.toLowerCase()}`
    || page.url() !== `${ORIGIN}${contextPath}?contextTab=code` || !matchesFramePath(codeFrame.url(), contextPath)) throw problem('browser-workspace-unverified');
  checkNavigation();
  return codeFrame;
}

export const parseStitchOverviewUrl = (value) => {
  try {
    const url = new URL(value, ORIGIN);
    const match = /^\/loop\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99})\/loops$/.exec(url.pathname);
    if (!match || !allowed(url.href, url.pathname)) return null;
    return { url, workspaceSlug: match[1], repoSlug: match[2] };
  } catch { return null; }
};

/** Resolve a browser URL only from visible workspace navigation and its exact
 * single connected GitHub repository. The CLI UUID is not exposed in the UI;
 * callers require a unique CLI workspace label/repo before invoking this read.
 * A returned URL is a suggestion for explicit Save, not Start authorization. */
export const findStitchWorkspaceUrl = (workspace, { connect = connectPortosBrowser, timeout = TIMEOUT, beforeOpen = async () => {}, serialize = serializeBrowserOperation } = {}) => serialize(async () => {
  await beforeOpen();
  let browser;
  let page;
  try {
    const connected = await connect({ launch: false });
    browser = connected.browser;
    page = await connected.context.newPage();
    // The official Loop landing redirects to the signed-in last-used workspace.
    await page.goto(`${ORIGIN}/loop/`, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForURL(url => !!parseStitchOverviewUrl(url.href), { waitUntil: 'domcontentloaded', timeout }).catch(() => { throw problem('browser-login-or-redirect'); });
    const initial = parseStitchOverviewUrl(page.url());
    if (!initial) throw problem('browser-login-or-redirect');
    const frame = await visibleStitchFrame(page, initial.url.pathname, timeout);
    const switcher = await soleVisible(frame.getByRole('banner').getByRole('button', { name: /^(?!.*Account Menu$|Notifications$).+/ })
      .and(frame.locator('button[aria-haspopup="menu"]')), 'browser-workspace-unverified', timeout);
    await switcher.click({ timeout });
    const item = await soleVisible(frame.getByRole('menuitem', { name: workspace.label, exact: true }).and(frame.locator('a[data-slot="dropdown-menu-item"]')), 'browser-workspace-unverified', timeout);
    const candidate = parseStitchOverviewUrl(await item.getAttribute('href'));
    if (!candidate) throw problem('browser-workspace-unverified');
    await followLink(page, item, candidate.url);
    const overview = candidate.url.pathname;
    const selected = await getStitchFrame(page, overview, workspace.label, overview, timeout);
    // Match visible loop names too; when the view is incomplete or ambiguous,
    // fall back to an operator supplied URL instead of guessing.
    for (const loop of workspace.loops) {
      await soleVisible(selected.getByRole('heading', { name: loop.loopName, exact: true, level: 2 }), 'browser-loop-unverified', timeout);
    }
    await verifyVisibleRepository(page, selected, overview, workspace.label, workspace.repository, timeout);
    return { url: candidate.url.href };
  } finally {
    await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}, { label: 'Stitch', status: 'finding workspace URL' });
