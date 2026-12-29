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

async function getStitchFrame(page, exactPath, workspaceLabel, overview, timeout) {
  if (!allowed(page.url(), exactPath)) throw problem('browser-login-or-redirect');
  // Google's hidden account iframe is not the Stitch app. Require precisely
  // one visible, top-level iframe with the observed official app origin.
  const iframe = await soleVisible(page.locator(`iframe[src^="${FRAME_ORIGIN}/"]:visible`), 'browser-layout-unverified', timeout);
  const handle = await iframe.elementHandle();
  const frame = await handle?.contentFrame();
  await handle?.dispose();
  if (!frame || frame.parentFrame() !== page.mainFrame()) throw problem('browser-layout-unverified');
  await frame.waitForURL(url => matchesFramePath(url.href, exactPath), { waitUntil: 'domcontentloaded', timeout: TIMEOUT }).catch(() => { throw problem('browser-layout-unverified'); });
  if (!allowed(page.url(), exactPath) || !matchesFramePath(frame.url(), exactPath)) throw problem('browser-login-or-redirect');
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
async function followLink(page, link, url) {
  const target = await link.getAttribute('target');
  if (target && !['_self', '_parent', '_top'].includes(target)) throw problem('browser-layout-unverified');
  if (new URL(await link.getAttribute('href') ?? '', ORIGIN).href !== url.href) throw problem('browser-layout-unverified');
  await link.click({ timeout: TIMEOUT });
  await page.waitForURL(value => allowed(value.href, url.pathname), { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
}

const isRecommendedLabel = card => card.evaluate(node => {
  const previous = node.previousElementSibling;
  if (previous?.tagName !== 'P' || previous.textContent?.trim() !== 'Recommended solution') return false;
  const bounds = previous.getBoundingClientRect();
  const style = getComputedStyle(previous);
  return bounds.width > 0 && bounds.height > 0 && style.visibility === 'visible' && style.display !== 'none';
});

/** Fresh scratch page in the managed signed-in browser. Never reuses, navigates,
 * or closes an existing user tab; never reads cookies, scripts or hidden state. */
export const withStitchBrowser = (entry, metadata, fn, { connect = connectPortosBrowser, timeout = TIMEOUT, beforeOpen = async () => {}, serialize = serializeBrowserOperation } = {}) => serialize(async () => {
  await beforeOpen();
  let browser;
  let page;
  try {
    const connected = await connect({ launch: false });
    browser = connected.browser;
    page = await connected.context.newPage();
    const overview = pathFor(entry);
    await page.goto(`${ORIGIN}${overview}`, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
    const overviewFrame = await getStitchFrame(page, overview, metadata.workspaceLabel, overview, timeout);
    const heading = await soleVisible(overviewFrame.getByRole('heading', { name: entry.loopName, exact: true, level: 2 }), 'browser-loop-unverified', timeout);
    const link = await soleVisible(heading.getByRole('link', { name: entry.loopName, exact: true }), 'browser-loop-unverified', timeout);
    const loop = verifyLoopHref(await link.getAttribute('href'), entry);
    await followLink(page, link, loop);
    const loopFrame = await getStitchFrame(page, loop.pathname, metadata.workspaceLabel, overview, timeout);
    await soleVisible(loopFrame.getByRole('heading', { name: entry.loopName, exact: true, level: 1 }), 'browser-loop-unverified', timeout);
    const candidate = metadata.candidate;
    const tasks = await soleVisible(loopFrame.getByRole('region', { name: 'Tasks', exact: true }), 'browser-layout-unverified', timeout);
    const insightLink = await soleVisible(tasks.getByRole('link', { name: candidate.insightTitle, exact: true }), 'browser-insight-unverified', timeout);
    const insight = verifyInsightHref(await insightLink.getAttribute('href'), entry, loop.pathname, candidate.insightId);
    await followLink(page, insightLink, insight);

    const verifiedAction = async () => {
      const frame = await getStitchFrame(page, insight.pathname, metadata.workspaceLabel, overview, timeout);
      const heading = await soleVisible(frame.getByRole('heading', { level: 1, name: candidate.insightTitle, exact: true }), 'browser-insight-unverified', timeout);
      const panel = await soleVisible(frame.getByRole('tabpanel', { name: 'Solutions', exact: true }), 'browser-layout-unverified', timeout);
      const cards = panel.locator('p + [data-slot="clickable-card"]')
        .filter({ has: frame.getByRole('img', { name: 'A', exact: true }) })
        .filter({ has: frame.getByRole('button', { name: `View solution: ${candidate.solutionTitle}`, exact: true }) });
      const card = await soleVisible(cards, 'browser-recommended-unverified', timeout);
      if (!await isRecommendedLabel(card)) throw problem('browser-recommended-unverified');
      const start = await soleVisible(card.locator('[data-slot="solution-row-actions"]').getByRole('button', { name: 'Start', exact: true }), 'browser-start-unavailable', timeout);
      if (!await start.isEnabled() || !allowed(page.url(), insight.pathname) || !matchesFramePath(frame.url(), insight.pathname)) throw problem('browser-start-unavailable');
      if (await frame.getByRole('dialog').count() || await page.getByRole('dialog').count()) throw problem('browser-confirmation-unverified');
      return { start, frame, heading, card };
    };
    await verifiedAction();
    return await fn({ start: async admit => {
      const { start, frame, heading, card } = await verifiedAction();
      // This is only a capability to reverify and dispatch the already-scoped
      // control. The caller performs its final local authorization immediately
      // before click(), holding the same admission lock as configuration saves.
      return admit({
        verify: async () => {
          if (!allowed(page.url(), insight.pathname) || !matchesFramePath(frame.url(), insight.pathname)
            || await heading.count() !== 1 || !await heading.isVisible() || !await isRecommendedLabel(card)
            || await frame.getByRole('dialog').count() || await page.getByRole('dialog').count()
            || await start.count() !== 1 || !await start.isVisible() || !await start.isEnabled()) throw problem('browser-start-unavailable');
        },
        click: onDispatch => {
          if (!allowed(page.url(), insight.pathname) || !matchesFramePath(frame.url(), insight.pathname)) throw problem('browser-start-unavailable');
          onDispatch();
          return start.click({ timeout: Math.min(timeout, 2000) });
        },
      });
    } });
  } finally {
    await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}, { label: 'Stitch', status: 'checking recommendation' });
