/**
 * TikTok adapter (#9282), driving TikTok Studio's web upload.
 *
 * prepare()
 * uploads the vertical cut, writes the caption, sets a chosen cover (the
 * default is frame 0, often a title card) and optionally turns on the AI-generated label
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
const PUBLISH_RESPONSE_METHODS = new Set(['POST']);
const TIKTOK_PUBLISH_HOSTS = new Set(['www.tiktok.com', 'tiktok.com']);
const PUBLISH_ENDPOINT_PATHS = [
  /^\/api\/v\d+\/web\/project\/post\/?$/i,
  /^\/tiktok\/web\/project\/post\/v\d+\/?$/i,
  /^\/api\/v\d+\/item\/create\/?$/i,
  /^\/aweme\/v\d+\/create\/aweme\/?$/i,
];
const VIDEO_ID_KEYS = new Set(['item_id', 'itemId', 'aweme_id', 'awemeId', 'video_id', 'videoId', 'post_id', 'postId']);
const VIDEO_URL_KEYS = new Set(['share_url', 'shareUrl', 'video_url', 'videoUrl', 'url', 'permalink']);
// Remember the caption and known-excluded video IDs prepared in a tab so
// submit(page) still has them when a caller does not pass `payload` again.
const preparedCaptions = new WeakMap();
const preparedExcludedIds = new WeakMap();

const parseVerifiedTikTokUrl = (raw) => {
  const text = String(raw || '').trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (!TIKTOK_PUBLISH_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  return parsed;
};

const isVerifiedPublishUrl = (raw) => {
  const parsed = parseVerifiedTikTokUrl(raw);
  if (!parsed) return false;
  return PUBLISH_ENDPOINT_PATHS.some((pattern) => pattern.test(parsed.pathname));
};

const isVerifiedTikTokVideoUrl = (raw) => {
  const parsed = parseVerifiedTikTokUrl(raw);
  if (!parsed) return false;
  return /\/video\/\d+/.test(parsed.pathname);
};

const extractVideoId = (value) => {
  const text = String(value || '').trim();
  if (!text) return null;
  const fromPath = text.match(/\/video\/(\d+)/);
  if (fromPath) return fromPath[1];
  const fromQuery = text.match(/[?&](?:item_id|aweme_id|video_id)=(\d+)/i);
  if (fromQuery) return fromQuery[1];
  return /^[1-9]\d*$/.test(text) ? text : null;
};

const isNonStringIterable = (value) =>
  Boolean(value) && typeof value !== 'string' && typeof value[Symbol.iterator] === 'function';

const collectIdsFromIterable = (source, { strict = false } = {}) => {
  if (!isNonStringIterable(source)) return null;
  const ids = new Set();
  for (const entry of source) {
    const text = String(entry ?? '').trim();
    if (!text) continue;
    const id = extractVideoId(text);
    if (!id) {
      if (strict) return null;
      continue;
    }
    ids.add(id);
  }
  return ids;
};

const mergeIdSets = (...sources) => {
  const merged = new Set();
  for (const source of sources) {
    if (!source) continue;
    for (const id of source) merged.add(id);
  }
  return merged;
};

/**
 * Partial known-old IDs (e.g. a kit's prior TikTok URL in `existingUrls`).
 * These are ONLY used to reject known-old IDs and must NEVER be treated as a
 * complete pre-submit account snapshot.
 */
const extractKnownExclusions = (payload) => mergeIdSets(
  collectIdsFromIterable(payload?.existingUrls),
  collectIdsFromIterable(payload?.existingVideoIds),
  collectIdsFromIterable(payload?.preSubmitVideoIds),
  collectIdsFromIterable(payload?.preSubmitSnapshot?.ids),
);

/**
 * A genuinely complete pre-submit snapshot of the account's content list.
 * Returns null if no complete snapshot was provided, if explicit completeness
 * (`complete: true` / `preSubmitVideoIdsComplete: true`) is not asserted, or
 * if the snapshot contains unparseable entries.
 */
const extractCompletePreSubmitSnapshot = (payload) => {
  if (payload?.preSubmitSnapshot != null) {
    if (payload.preSubmitSnapshot.complete !== true) return null;
    return collectIdsFromIterable(payload.preSubmitSnapshot.ids, { strict: true });
  }
  if (payload?.preSubmitVideoIds != null && payload?.preSubmitVideoIdsComplete === true) {
    return collectIdsFromIterable(payload.preSubmitVideoIds, { strict: true });
  }
  return null;
};

/**
 * Collect known-old video IDs from any open sibling `/tiktokstudio/content`
 * tab. Because an open sibling tab may be stale, filtered, paginated, or still
 * loading, these IDs are treated strictly as known exclusions (never as a
 * complete pre-submit baseline).
 */
async function collectSiblingContentVideoIds(page) {
  const pages = typeof page?.context === 'function' ? page.context()?.pages?.() : null;
  if (!Array.isArray(pages)) return new Set();
  const ids = new Set();
  for (const tab of pages) {
    if (!tab || tab === page || typeof tab.url !== 'function' || typeof tab.evaluate !== 'function') continue;
    const parsed = parseVerifiedTikTokUrl(tab.url());
    if (!parsed || !/^\/tiktokstudio\/content(?:\/|$)/i.test(parsed.pathname)) continue;
    const hrefs = await tab.evaluate(() => [...document.querySelectorAll('a[href*="/video/"]')]
      .map((link) => link?.href || link?.getAttribute?.('href') || '')
      .filter(Boolean)).catch(() => []);
    if (!Array.isArray(hrefs)) continue;
    for (const href of hrefs) {
      const id = extractVideoId(href);
      if (id) ids.add(id);
    }
  }
  return ids;
}

const collectProviderIdsInPayload = (value, out = new Set(), depth = 0) => {
  if (!value || typeof value !== 'object' || depth > 5) return out;
  if (Array.isArray(value)) {
    for (const item of value) collectProviderIdsInPayload(item, out, depth + 1);
    return out;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string' || typeof entry === 'number') {
      const str = String(entry).trim();
      if (VIDEO_ID_KEYS.has(key) && /^[1-9]\d*$/.test(str)) {
        out.add(str);
      } else if (VIDEO_URL_KEYS.has(key) && isVerifiedTikTokVideoUrl(str)) {
        const id = extractVideoId(str);
        if (id) out.add(id);
      }
    } else if (entry && typeof entry === 'object') {
      collectProviderIdsInPayload(entry, out, depth + 1);
    }
  }
  return out;
};

function trackPublishResponse(page, { excludedIds = new Set() } = {}) {
  const candidateIds = new Set();
  let pending = 0;
  if (typeof page?.on !== 'function') {
    return {
      get: () => ({ id: null, ambiguous: false, pending: false }),
      stop: () => {},
    };
  }
  const onResponse = (response) => {
    const method = String(response?.request?.()?.method?.() || '').toUpperCase();
    if (!PUBLISH_RESPONSE_METHODS.has(method)) return;
    const status = typeof response?.status === 'function' ? response.status() : (response?.ok?.() ? 200 : 0);
    if (status < 200 || status >= 300) return;
    const resUrl = String(response?.url?.() || '');
    if (!isVerifiedPublishUrl(resUrl)) return;
    if (typeof response?.json !== 'function') return;
    pending += 1;
    Promise.resolve(response.json()).then((body) => {
      if (typeof body?.status_code === 'number' && body.status_code !== 0) return;
      if (typeof body?.statusCode === 'number' && body.statusCode !== 0) return;
      for (const id of collectProviderIdsInPayload(body)) {
        if (excludedIds.has(id)) continue;
        candidateIds.add(id);
      }
    }).catch(() => {}).finally(() => {
      pending -= 1;
    });
  };
  page.on('response', onResponse);
  return {
    get: () => {
      if (candidateIds.size > 1) return { id: null, ambiguous: true, pending: pending > 0 };
      const [id = null] = candidateIds;
      return { id, ambiguous: false, pending: pending > 0 };
    },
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
 * Partial known exclusions (`excludedIds`, such as a kit's prior TikTok URL in
 * `existingUrls`) are only used to reject known-old IDs and never authorize
 * accepting an unverified row. Requires one of:
 *   1. An unambiguous provider-issued fresh video ID (from a verified TikTok
 *      publish endpoint response or verified redirect URL),
 *   2. A genuinely complete pre-submit snapshot (`completePreSubmitIds`), or
 *   3. Row-level creation timestamp evidence at or after `submittedAt`.
 * Arbitrary response URLs are never returned; if identity is missing,
 * incomplete, or ambiguous, returns null for manual verification.
 */
async function findNewPostUrl(page, {
  caption = '',
  submittedAt,
  excludedIds = new Set(),
  completePreSubmitIds = null,
  getProviderIdentity = () => ({ id: null, ambiguous: false, pending: false }),
} = {}) {
  const want = opening(caption).replace(/\s+/g, ' ').slice(0, 40);
  const readPageUrlIdentity = () => {
    const currentUrl = typeof page?.url === 'function' ? String(page.url() || '') : '';
    if (!isVerifiedTikTokVideoUrl(currentUrl)) return null;
    const id = extractVideoId(currentUrl);
    if (!id || excludedIds.has(id)) return null;
    return id;
  };

  const outcome = await pollUntil(async () => {
    const provider = getProviderIdentity() || { id: null, ambiguous: false, pending: false };
    if (provider.ambiguous) return { url: null };
    if (provider.pending) return null;
    const providerId = provider.id && !excludedIds.has(provider.id) ? provider.id : readPageUrlIdentity();
    if (!providerId && !want) return null;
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

    if (providerId) {
      const match = rows.find((row) => row.videoId === providerId && !excludedIds.has(row.videoId) && isVerifiedTikTokVideoUrl(row.href));
      return match ? { url: match.href } : null;
    }

    const now = Date.now();
    const isFreshTimestamp = (ts) => ts !== null && ts >= submittedAt - CREATION_SKEW_MS && ts <= now + CREATION_FUTURE_SKEW_MS;
    const matchedById = new Map();
    for (const row of rows) {
      if (!row.videoId || excludedIds.has(row.videoId) || !isVerifiedTikTokVideoUrl(row.href)) continue;
      if (!row.text.includes(want)) continue;
      if (completePreSubmitIds !== null) {
        if (completePreSubmitIds.has(row.videoId)) continue;
        if (row.createdAtMs !== null && !isFreshTimestamp(row.createdAtMs)) continue;
        matchedById.set(row.videoId, row.href);
        continue;
      }
      if (isFreshTimestamp(row.createdAtMs)) matchedById.set(row.videoId, row.href);
    }
    if (matchedById.size === 1) return { url: [...matchedById.values()][0] };
    if (matchedById.size > 1) return { url: null };
    return null;
  }, { timeoutMs: POST_LIST_WAIT_MS, pollMs: POST_LIST_POLL_MS }).catch(() => null);

  return outcome?.url || null;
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
    const preparedExclusions = mergeIdSets(extractKnownExclusions(payload), await collectSiblingContentVideoIds(page));
    if (preparedExclusions.size) preparedExcludedIds.set(page, preparedExclusions);
    else preparedExcludedIds.delete(page);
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
    let aiLabel = 'Left unchanged; review disclosure before posting';
    if (payload.aiLabel === true) {
      await step(label, 'open the post settings', async () => {
        await clearTour(page);
        await page.locator('text=Show more').first().click({ timeout: T });
      });
      aiLabel = await step(label, 'turn on the AI-generated label', async () => {
        const was = await page.evaluate(() => {
          const text = [...document.querySelectorAll('*')].find((e) => e.children.length === 0 && e.textContent.trim() === 'AI-generated content');
          let node = text;
          for (let i = 0; i < 8 && node; i += 1) {
            node = node.parentElement;
            const sw = node?.querySelector('[role=switch]');
            if (sw) {
              const state = sw.getAttribute('aria-checked');
              if (state === 'false') sw.click();
              return state;
            }
          }
          return null;
        });
        if (was !== 'true' && was !== 'false') return 'Not confirmed: review AI-generated content yourself';
        if (was === 'false') {
          const confirm = await page.waitForFunction(() => [...document.querySelectorAll('button,[role=button]')]
            .some((e) => e.offsetParent && (e.innerText || '').trim() === 'Turn on'), null, { timeout: 1500, polling: 100 }).then(() => true, () => false);
          if (confirm) await clickVisibleText(page, 'Turn on').catch(() => {}); // the confirm dialog, when TikTok shows one
        }
        return 'Requested; confirm AI-generated content before posting';
      });
    }
    const checks = await page.evaluate(() => (document.body.innerText.match(/Content check lite[^\n]*\n?[^\n]{0,120}/) || [])[0] || null);
    return { caption: payload.caption, cover, aiLabel, checks };
  },
  async submit(page, payload = null) {
    const completePreSubmitIds = extractCompletePreSubmitSnapshot(payload);
    const excludedIds = mergeIdSets(
      extractKnownExclusions(payload),
      preparedExcludedIds.get(page),
      completePreSubmitIds,
      await collectSiblingContentVideoIds(page),
    );
    const publishResponse = trackPublishResponse(page, { excludedIds });
    const submittedAt = Date.now();
    try {
      await step(label, 'post', () => clickVisibleText(page, 'Post'));
      const url = await step(label, 'find the new post', async () => {
        await page.waitForURL(/tiktokstudio\/content/, { timeout: 120_000 });
        const caption = payload?.caption ?? preparedCaptions.get(page) ?? '';
        return findNewPostUrl(page, {
          caption,
          submittedAt,
          excludedIds,
          completePreSubmitIds,
          getProviderIdentity: publishResponse.get,
        });
      });
      return { url };
    } finally {
      publishResponse.stop();
    }
  },
};
