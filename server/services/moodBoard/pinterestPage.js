/**
 * Reads a whole Pinterest board, or one page of Pinterest, through the PortOS browser and its Pinterest sign-in.
 *
 * A board page pages through every pin, sections included, with same-origin JSON reads. Those
 * reads run inside the page, so they carry the browser's own sign-in: no cookie or credential
 * leaves it. They are Pinterest's undocumented web API, so callers treat a failure as expected.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { isBlockedIngestHost } from '../../lib/safeUrlFetch.js';
import { MAX_ITEMS_PER_BOARD } from '../../lib/moodBoardValidation.js';
import { getHealthStatus, navigateToUrlPinned } from '../browserService.js';
import { signInTabPath } from '../browser/signInTab.js';
import { resolvePinterestImportUrl } from './pinterestUrl.js';

const PAGE_SETTLE_MS = 2500;
// Pinterest answers about 250 pins every 3 seconds, so a full 2,000-pin board takes about 25.
const PAGE_READ_TIMEOUT_MS = 90000;

export function isPinterestImageUrl(raw) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return false;
  const image = new URL(raw);
  return image.protocol === 'https:' && image.hostname === 'i.pinimg.com' && !image.username && !image.password && !image.port;
}

/** Open a Pinterest page in the PortOS browser, run `expression` in it and return `{ url, snapshot }`. */
export async function readPinterestPage(url, expression) {
  const browser = await getHealthStatus();
  if (!browser?.connected) {
    throw new ServerError('The PortOS browser is not running', { status: 503, code: 'BROWSER_UNAVAILABLE' });
  }
  const page = await navigateToUrlPinned(url, {
    verifyRemoteIp: (ip) => !isBlockedIngestHost(ip),
    settleMs: PAGE_SETTLE_MS,
    evaluateExpression: expression,
    evaluateTimeoutMs: PAGE_READ_TIMEOUT_MS,
  }).catch(() => {
    throw new ServerError('Could not read Pinterest in the PortOS browser', {
      status: 502, code: 'PINTEREST_BROWSER_READ_FAILED',
    });
  });
  const snapshot = page.evalResult;
  if (!snapshot || typeof snapshot !== 'object') {
    throw new ServerError('Pinterest did not return a readable page', { status: 502, code: 'PINTEREST_BOARD_UNREADABLE' });
  }
  return { url: page.url, snapshot };
}

/** The page that was read is closed by now, so this opens the sign-in page to link to. */
export async function pinterestLoginRequired() {
  const livePath = await signInTabPath('https://www.pinterest.com/login/');
  return new ServerError('Sign in to Pinterest in the PortOS browser, then try again', {
    status: 401, code: 'PINTEREST_LOGIN_REQUIRED', ...(livePath && { context: { livePath } }),
  });
}

// Serialized into the Pinterest page, so it can use only its argument and browser globals.
async function readBoardInPage({ username, slug, section, sourceUrl, maxPins }) {
  // Never send the board's name to a site the page was redirected to. The caller checks the exact board.
  if (location.protocol !== 'https:' || !/(?:^|\.)pinterest\.[a-z.]+$/.test(location.hostname)) return { redirected: true };
  const get = async (resource, options) => {
    const query = new URLSearchParams({ source_url: sourceUrl, data: JSON.stringify({ options }) });
    const response = await fetch(`${location.origin}/resource/${resource}Resource/get/?${query}`, {
      mode: 'same-origin',
      credentials: 'same-origin',
      // Pinterest answers 403 without this header.
      headers: { 'X-Pinterest-PWS-Handler': 'www/[username]/[slug].js' },
    }).catch(() => null);
    const body = await response?.json().catch(() => null);
    return {
      data: response?.ok ? body?.resource_response?.data : null,
      bookmark: body?.resource_response?.bookmark,
      signedIn: body?.client_context?.is_authenticated === true,
    };
  };

  const target = section
    ? await get('BoardSection', { username, board_slug: slug, section_slug: section })
    : await get('Board', { username, slug, field_set_key: 'detailed' });
  if (!target.data?.id) return { opened: false, signedIn: target.signedIn };

  const pins = new Map();
  const pinCount = Number.isInteger(target.data.pin_count) ? target.data.pin_count : null;
  const result = (complete, capped = false) => ({
    opened: true, pinCount, complete, capped: capped || pins.size > maxPins, pins: [...pins.values()].slice(0, maxPins),
  });
  const readPage = (bookmark) => {
    const paging = bookmark ? { bookmarks: [bookmark] } : {};
    // 250 and 50 are the largest pages Pinterest accepts for each feed.
    return section
      ? get('BoardSectionPins', { section_id: target.data.id, page_size: 50, ...paging })
      : get('BoardFeed', {
        board_id: target.data.id, field_set_key: 'react_grid_pin', filter_section_pins: false, page_size: 250, ...paging,
      });
  };

  const readBookmarks = new Set();
  let bookmark = null;
  for (;;) {
    let page = await readPage(bookmark);
    if (!Array.isArray(page.data)) {
      // Pinterest now and then fails one page of a board it lists fully a second later.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      page = await readPage(bookmark);
    }
    if (!Array.isArray(page.data)) return result(false);
    for (const entry of page.data) {
      // The feed mixes in stories and other modules that are not pins.
      if (entry?.type !== 'pin') continue;
      // A few pins have an opaque id; their page link still holds the number.
      const id = [entry.seo_url?.match(/^\/pin\/(\d+)\/?$/)?.[1], entry.id].find((value) => /^\d+$/.test(value));
      const original = entry.images?.orig?.url || '';
      const imageUrl = entry.images?.['736x']?.url || original;
      if (!id || !imageUrl) continue;
      const pinUrl = `https://www.pinterest.com/pin/${id}/`;
      pins.set(pinUrl, { pinUrl, imageUrl, imageUrlOriginal: original });
    }
    bookmark = page.bookmark;
    if (!bookmark || bookmark === '-end-') break;
    if (pins.size >= maxPins) return result(true, true);
    if (readBookmarks.has(bookmark)) return result(false);
    readBookmarks.add(bookmark);
  }
  return result(true);
}

const boardPath = (url) => new URL(url).pathname.replace(/\/+$/, '');

/**
 * Read every pin of a board, or of one section when the URL names a section.
 *
 * `pins` is `[{ pinUrl, imageUrl, imageUrlOriginal }]`, at most a full mood board. `pinCount` is
 * Pinterest's own count (null when it gives none) and can be slightly above the pins it lists.
 * `complete` is false when Pinterest stopped answering partway, and `capped` is true when the board
 * lists more pins than a mood board holds. Throws a ServerError when the
 * browser is down, or the board needs a sign-in or is not visible to the signed-in account.
 */
export async function readPinterestBoard(boardUrl) {
  const sourceUrl = `${boardPath(boardUrl)}/`;
  const [username, slug, section] = sourceUrl.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
  const input = { username, slug, section, sourceUrl, maxPins: MAX_ITEMS_PER_BOARD };
  const { url, snapshot } = await readPinterestPage(boardUrl, `(${readBoardInPage})(${JSON.stringify(input)})`);

  if (!snapshot.opened && !snapshot.redirected) {
    if (!snapshot.signedIn) throw await pinterestLoginRequired();
    throw new ServerError('The Pinterest account in the PortOS browser cannot see this board', {
      status: 403, code: 'PINTEREST_BOARD_UNAVAILABLE',
    });
  }
  const landed = snapshot.redirected ? {} : await resolvePinterestImportUrl(url);
  if (!landed.boardUrl || boardPath(landed.boardUrl) !== boardPath(boardUrl)) {
    throw new ServerError('Pinterest opened a different board than the one requested', {
      status: 502, code: 'PINTEREST_BOARD_REDIRECTED',
    });
  }

  const pins = (Array.isArray(snapshot.pins) ? snapshot.pins : []).filter((pin) => (
    /^https:\/\/www\.pinterest\.com\/pin\/\d+\/$/.test(pin?.pinUrl) && isPinterestImageUrl(pin.imageUrl)
    && (!pin.imageUrlOriginal || isPinterestImageUrl(pin.imageUrlOriginal))));
  if (!pins.length && (snapshot.pinCount > 0 || !snapshot.complete)) {
    throw new ServerError('Pinterest did not list any pins for this board', { status: 502, code: 'PINTEREST_NO_PINS_READ' });
  }
  return { pins, pinCount: snapshot.pinCount ?? null, complete: snapshot.complete === true, capped: snapshot.capped === true };
}
