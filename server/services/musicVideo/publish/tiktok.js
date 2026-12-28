/**
 * TikTok adapter (#9282), driving TikTok Studio's web upload.
 *
 * TikTok adapter (#9282), driving TikTok Studio's web upload. prepare()
 * uploads the vertical cut, writes the caption, sets a chosen cover (the
 * default is frame 0, often a title card) and turns on the AI-generated label
 * (a switch with its own confirm dialog). submit() presses Post.
 */
import { PUBLISH_STEP_TIMEOUT_MS as T, clickVisibleText, loginRequired, opening, pollUntil, replaceEditorText, step, waitForPageReady } from './browser.js';

const UPLOAD_URL = 'https://www.tiktok.com/tiktokstudio/upload';
const label = 'TikTok';
const TOUR = '.react-joyride__overlay';
// Joyride renders each step's tooltip (stock or custom) inside its floater.
const TOUR_BUTTONS = '.__floater button, .react-joyride__tooltip button';
const POST_LIST_WAIT_MS = 10_000;
const POST_LIST_POLL_MS = 250;
const CREATION_SKEW_MS = 5_000;
const CREATION_FUTURE_SKEW_MS = 60_000;
const PUBLISH_RESPONSE_METHODS = new Set(['POST', 'PUT', 'PATCH']);
const VIDEO_ID_KEYS = new Set(['item_id', 'itemId', 'aweme_id', 'awemeId', 'video_id', 'videoId', 'post_id', 'postId']);
const VIDEO_URL_KEYS = new Set(['share_url', 'shareUrl', 'video_url', 'videoUrl', 'url', 'permalink']);
// Remember the caption prepared in a tab so submit(page) still has the post's
// caption when a caller does not pass `payload` again.
const preparedCaptions = new WeakMap();

const extractVideoId = (value) => {
  const text = String(value || '').trim();
  if (!text) return null;
  const fromPath = text.match(/\/video\/(\d+)/);
  if (fromPath) return fromPath[1];
  const fromQuery = text.match(/[?&](?:item_id|aweme_id|video_id)=(\d+)/i);
  if (fromQuery) return fromQuery[1];
  return /^[1-9]\d*$/.test(text) ? text : null;
};

const extractPreSubmitIds = (payload) => {
  const source = payload?.preSubmitVideoIds ?? payload?.existingVideoIds ?? payload?.existingUrls;
  if (!source || typeof source[Symbol.iterator] !== 'function' || typeof source === 'string') return null;
  const ids = new Set();
  for (const entry of source) {
    const id = extractVideoId(entry);
    if (id) ids.add(id);
  }
  return ids;
};

const findProviderIdentityInPayload = (value, depth = 0) => {
  if (!value || typeof value !== 'object' || depth > 5) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findProviderIdentityInPayload(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  let id = null;
  let url = null;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string' || typeof entry === 'number') {
      const str = String(entry).trim();
      if (!url && VIDEO_URL_KEYS.has(key) && /\/video\/\d+/.test(str)) {
        url = str;
        id = id || extractVideoId(str);
      } else if (!id && VIDEO_ID_KEYS.has(key) && /^[1-9]\d*$/.test(str)) {
        id = str;
      }
    }
  }
  if (id) return { id, url };
  for (const entry of Object.values(value)) {
    if (entry && typeof entry === 'object') {
      const found = findProviderIdentityInPayload(entry, depth + 1);
      if (found) return found;
    }
  }
  return null;
};

function trackPublishResponse(page) {
  let identity = null;
  if (typeof page?.on !== 'function') {
    return { get: () => identity, stop: () => {} };
  }
  const onResponse = (response) => {
    if (identity) return;
    const method = String(response?.request?.()?.method?.() || '').toUpperCase();
    if (!PUBLISH_RESPONSE_METHODS.has(method)) return;
    const status = typeof response?.status === 'function' ? response.status() : (response?.ok?.() ? 200 : 0);
    if (status < 200 || status >= 300) return;
    const resUrl = String(response?.url?.() || '');
    if (resUrl && !/tiktok\.com/i.test(resUrl)) return;
    if (typeof response?.json !== 'function') return;
    Promise.resolve(response.json()).then((body) => {
      if (identity) return;
      const found = findProviderIdentityInPayload(body);
      if (found) identity = found;
    }).catch(() => {});
  };
  page.on('response', onResponse);
  return {
    get: () => identity,
    stop: () => {
      if (typeof page.off === 'function') page.off('response', onResponse);
      else if (typeof page.removeListener === 'function') page.removeListener('response', onResponse);
    },
  };
}

/**
 * Find the newly submitted `/video/` link on TikTok Studio's content list.
 * Caption text alone is not enough because retries and alternate cuts often
 * reuse the exact same caption (or first 40 characters) as an older post.
 * Requires one of:
 *   1. A provider-issued fresh video ID (from the publish response or redirect URL),
 *   2. A pre-submit row ID baseline (`preSubmitIds`) excluding older rows, or
 *   3. Row-level creation timestamp evidence at or after `submittedAt`.
 * Otherwise returns null for manual verification rather than returning an older post.
 */
async function findNewPostUrl(page, { caption = '', submittedAt, preSubmitIds = null, getProviderIdentity = () => null } = {}) {
  const want = opening(caption).replace(/\s+/g, ' ').slice(0, 40);
  const readPageUrlIdentity = () => {
    const currentUrl = typeof page?.url === 'function' ? String(page.url() || '') : '';
    const id = extractVideoId(currentUrl);
    return id ? { id, url: /\/video\/\d+/.test(currentUrl) ? currentUrl : null } : null;
  };
  const resolvedProviderIdentity = () => getProviderIdentity() || readPageUrlIdentity();

  const found = await pollUntil(async () => {
    const provider = resolvedProviderIdentity();
    if (!provider && !want) return null;
    const rows = await page.evaluate(() => {
      const ROW_TAGS = new Set(['TR', 'LI', 'ARTICLE']);
      const LIST_TAGS = new Set(['TABLE', 'TBODY', 'UL', 'OL', 'MAIN', 'BODY', 'HTML']);
      const TIME_ATTRS = ['data-create-time', 'data-created-at', 'data-publish-time', 'data-timestamp'];
      const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const hrefOf = (link) => link?.href || link?.getAttribute?.('href') || '';
      const parseTimestamp = (raw) => {
        if (raw == null) return null;
        const text = String(raw).trim();
        if (!text) return null;
        if (/^\d+(?:\.\d+)?$/.test(text)) {
          const num = Number(text);
          if (!Number.isFinite(num) || num <= 0) return null;
          return num < 1e12 ? num * 1000 : num;
        }
        const parsed = Date.parse(text);
        return Number.isFinite(parsed) ? parsed : null;
      };
      const readCreatedAt = (container) => {
        const readAttrs = (el) => {
          if (!el || typeof el.getAttribute !== 'function') return null;
          for (const attr of TIME_ATTRS) {
            const parsed = parseTimestamp(el.getAttribute(attr));
            if (parsed !== null) return parsed;
          }
          const dt = el.getAttribute('datetime');
          return dt ? parseTimestamp(dt) : null;
        };
        const direct = readAttrs(container);
        if (direct !== null) return direct;
        if (typeof container.querySelector === 'function') {
          const timeEl = container.querySelector('time[datetime],[data-create-time],[data-created-at],[data-publish-time],[data-timestamp]');
          const nested = readAttrs(timeEl);
          if (nested !== null) return nested;
        }
        return null;
      };
      const results = [];
      const seenHrefs = new Set();
      for (const link of document.querySelectorAll('a[href*="/video/"]')) {
        const href = hrefOf(link);
        if (!href || seenHrefs.has(href)) continue;
        seenHrefs.add(href);
        const idMatch = href.match(/\/video\/(\d+)/);
        let container = link;
        for (let depth = 0; depth < 8; depth += 1) {
          const tag = (container.tagName || '').toUpperCase();
          const role = container.getAttribute?.('role') || '';
          if (ROW_TAGS.has(tag) || role === 'row' || role === 'listitem') break;
          const parent = container.parentElement;
          if (!parent || LIST_TAGS.has((parent.tagName || '').toUpperCase())) break;
          if (typeof parent.querySelectorAll !== 'function') break;
          const siblingHrefs = new Set([...parent.querySelectorAll('a[href*="/video/"]')].map(hrefOf).filter(Boolean));
          if (siblingHrefs.size !== 1) break;
          container = parent;
        }
        results.push({
          href,
          videoId: idMatch ? idMatch[1] : null,
          text: normalize(container.innerText || container.textContent),
          createdAtMs: readCreatedAt(container),
        });
      }
      return results;
    });

    if (provider?.id) {
      const match = rows.find((row) => row.videoId === provider.id);
      return match ? match.href : null;
    }

    const now = Date.now();
    const isFreshTimestamp = (ts) => ts !== null && ts >= submittedAt - CREATION_SKEW_MS && ts <= now + CREATION_FUTURE_SKEW_MS;
    for (const row of rows) {
      if (!row.text.includes(want)) continue;
      if (preSubmitIds !== null) {
        if (!row.videoId || preSubmitIds.has(row.videoId)) continue;
        if (row.createdAtMs !== null && !isFreshTimestamp(row.createdAtMs)) continue;
        return row.href;
      }
      if (isFreshTimestamp(row.createdAtMs)) return row.href;
    }
    return null;
  }, { timeoutMs: POST_LIST_WAIT_MS, pollMs: POST_LIST_POLL_MS }).catch(() => null);

  if (found) return found;
  const provider = resolvedProviderIdentity();
  return provider?.url || null;
}

/**
 * Close TikTok Studio's onboarding tooltips ("Preview your video on your
 * phone"…). Their overlay covers the whole form, so every click times out
 * until it is gone. Joyride mounts a step a beat after the upload, so the
 * first check waits `waitMs` for one to appear. A tour can chain several
 * steps, and once dismissed it does not come back for the account. Only the
 * tooltip's own buttons are pressed; Escape is the fallback.
 */
async function dismissStudioTour(page, { attempts = 5, waitMs = 3000 } = {}) {
  if (waitMs) await page.locator(TOUR).first().waitFor({ state: 'attached', timeout: waitMs }).catch(() => {});
  for (let i = 0; i < attempts; i += 1) {
    if (!(await page.locator(TOUR).count())) return true;
    const press = (text) => clickVisibleText(page, text, { selector: TOUR_BUTTONS }).then(() => true, () => false);
    if (!(await press('Got it')) && !(await press('Skip'))) await page.keyboard.press('Escape');
    await page.locator(TOUR).first().waitFor({ state: 'detached', timeout: 800 }).catch(() => {});
  }
  return !(await page.locator(TOUR).count());
}

/** Close a tour step that mounted after the last check, before a click it would swallow. */
const clearTour = (page) => dismissStudioTour(page, { waitMs: 0 });

export const tiktokAdapter = {
  label,
  async prepare(page, payload) {
    await step(label, 'open TikTok Studio', () => page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: T }));
    const readiness = await step(label, 'wait for TikTok Studio', () => waitForPageReady(page, {
      signedOutUrl: /\/login/,
      readySelector: 'input[type=file][accept*=video]',
      timeoutMs: T,
    }));
    if (readiness === 'signed-out') throw loginRequired(label, UPLOAD_URL);
    await step(label, 'upload the video', () => page.locator('input[type=file][accept*=video]').first().setInputFiles(payload.video.path, { timeout: T }));
    await step(label, 'wait for the caption editor', () => page.locator('[contenteditable=true]').first().waitFor({ timeout: T }));
    await step(label, 'close the Studio tour', async () => {
      if (!(await dismissStudioTour(page))) throw new Error('an onboarding tooltip still covers the form');
    });
    if (payload.caption) {
      preparedCaptions.set(page, payload.caption);
      await step(label, 'write the caption', () => replaceEditorText(page, '[contenteditable=true]', payload.caption));
      await page.keyboard.press('Escape'); // closes the hashtag suggestion popup, nothing else
    } else {
      preparedCaptions.delete(page);
    }
    let cover = false;
    if (payload.cover) {
      await step(label, 'set the cover frame', async () => {
        await clearTour(page);
        await page.locator('text=Edit cover').first().click({ timeout: T });
        await page.locator('input[type=file][accept*=image]').first().setInputFiles(payload.cover.path, { timeout: T });
        await page.waitForFunction(() => [...document.querySelectorAll('button,[role=button]')]
          .some((e) => e.offsetParent && (e.innerText || '').trim() === 'Save' && !e.disabled && e.getAttribute?.('aria-disabled') !== 'true'), null, { timeout: 10_000, polling: 200 }).catch(() => {});
        await clickVisibleText(page, 'Save');
        await page.locator('input[type=file][accept*=image]').first().waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
      });
      cover = true;
    }
    await step(label, 'open the post settings', async () => {
      await clearTour(page);
      await page.locator('text=Show more').first().click({ timeout: T });
    });
    const aiLabel = await step(label, 'turn on the AI-generated label', async () => {
      const was = await page.evaluate(() => {
        const text = [...document.querySelectorAll('*')].find((e) => e.children.length === 0 && e.textContent.trim() === 'AI-generated content');
        let node = text;
        for (let i = 0; i < 8 && node; i += 1) {
          node = node.parentElement;
          const sw = node?.querySelector('[role=switch]');
          if (sw) {
            const on = sw.getAttribute('aria-checked') === 'true' || /checked|on/i.test(sw.className);
            if (!on) sw.click();
            return on;
          }
        }
        return null;
      });
      if (was === null) throw new Error('no AI-generated content switch');
      if (was === false) {
        const confirm = await page.waitForFunction(() => [...document.querySelectorAll('button,[role=button]')]
          .some((e) => e.offsetParent && (e.innerText || '').trim() === 'Turn on'), null, { timeout: 1500, polling: 100 }).then(() => true, () => false);
        if (confirm) await clickVisibleText(page, 'Turn on').catch(() => {}); // the confirm dialog, when TikTok shows one
      }
      return true;
    });
    const checks = await page.evaluate(() => (document.body.innerText.match(/Content check lite[^\n]*\n?[^\n]{0,120}/) || [])[0] || null);
    return { caption: payload.caption, cover, aiLabel, checks };
  },
  async submit(page, payload = null) {
    const publishResponse = trackPublishResponse(page);
    const submittedAt = Date.now();
    try {
      await step(label, 'post', () => clickVisibleText(page, 'Post'));
      const url = await step(label, 'find the new post', async () => {
        await page.waitForURL(/tiktokstudio\/content/, { timeout: 120_000 });
        const caption = payload?.caption ?? preparedCaptions.get(page) ?? '';
        const preSubmitIds = extractPreSubmitIds(payload);
        return findNewPostUrl(page, {
          caption,
          submittedAt,
          preSubmitIds,
          getProviderIdentity: publishResponse.get,
        });
      });
      return { url };
    } finally {
      publishResponse.stop();
    }
  },
};
