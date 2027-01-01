/**
 * One-shot import for Pinterest Pins and boards visible to the signed-in
 * PortOS browser profile. The page read is pinned through the browser service's
 * CDP SSRF guard; only Pinterest pin permalinks and i.pinimg.com image URLs
 * leave the page, and the images are re-hosted into the normal mood-board asset
 * store. No cookies, credentials, or recurring sync state are persisted.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { emitRecordUpdated } from '../sharing/recordEvents.js';
import * as store from './db.js';
import { importNotice, importPins } from './pinterest.js';
import { isPinterestImageUrl, pinterestLoginRequired, readPinterestBoard, readPinterestPage } from './pinterestPage.js';
import { resolvePinterestImportUrl } from './pinterestUrl.js';

const imports = createSingleFlight();

// Read only the requested Pin's closeup or page metadata, never the related-pin
// grid. The server independently validates the landed URL and every image URL.
function pinSnapshotExpression(pinUrl) {
  return `(() => new Promise(async (resolve) => {
    const source = ${JSON.stringify(pinUrl)};
    const isPinImage = (raw) => {
      try {
        const url = new URL(raw, location.href);
        return url.protocol === 'https:' && url.hostname === 'i.pinimg.com' && !url.username && !url.password && !url.port;
      } catch { return false; }
    };
    const fromSrcset = (img) => (img?.getAttribute('srcset') || '').split(',')
      .map((entry) => entry.trim().split(/\\s+/)[0]).filter(Boolean).reverse();
    // Pinterest renames its closeup test ids; fall back from the known ids to
    // page metadata, then the largest content image outside the related-pin grid.
    const findCloseupImages = () => {
      const inRelated = (node) => Boolean(node.closest(
        '[data-test-id="masonry-container"], [data-test-id="carousel-pin"], [data-test-id="pin"], [data-test-id="related-pins-grid"]',
      ));
      // Pinterest can render the closeup itself inside the related-pin masonry
      // grid, so a named closeup image is only rejected when a related-pin card
      // sits between it and the closeup container that matched.
      const relatedCard = '[data-test-id="carousel-pin"], [data-test-id="pin"]';
      const inCardWithin = (node, container) => {
        const card = node.closest(relatedCard);
        return Boolean(card && card !== container && container.contains(card));
      };
      const named = [
        '[data-test-id="pin-closeup-image"]',
        '[data-test-id="closeup-image"]',
        '[data-test-id="visual-content-container"]',
        '[data-test-id="closeup-body"]',
        '[data-test-id="closeup-container"]',
      ].flatMap((selector) => [...document.querySelectorAll(selector)])
        .filter((container) => !container.closest(relatedCard))
        .flatMap((container) => (container.matches('img') ? [container] : [...container.querySelectorAll('img')])
          .filter((node) => !inCardWithin(node, container)));
      const outsideGrid = [...document.querySelectorAll('img')].filter((node) => !inRelated(node) && !node.closest('header, nav'));
      const area = (node) => (node.naturalWidth || node.width || 0) * (node.naturalHeight || node.height || 0);
      return { named, loose: outsideGrid.sort((a, b) => area(b) - area(a)) };
    };
    const read = () => {
      const loginRequired = /^\\/(?:login|session\\/login)(?:\\/|$)/i.test(location.pathname)
        || Boolean(document.querySelector('input[type="password"]'));
      const { named, loose } = findCloseupImages();
      const metaImages = ['meta[property="og:image"]', 'meta[name="twitter:image"]', 'meta[name="twitter:image:src"]', 'link[rel="image_src"]']
        .map((selector) => document.querySelector(selector))
        .map((node) => node?.content || node?.getAttribute('href'));
      const candidates = [
        ...named.flatMap((img) => [...fromSrcset(img), img.currentSrc, img.src]),
        ...metaImages,
        // Last resort: unlabeled page images, after trustworthy metadata.
        ...loose.flatMap((img) => [...fromSrcset(img), img.currentSrc, img.src]),
      ];
      const imageUrl = candidates
        .filter((raw) => raw && isPinImage(raw))
        .map((raw) => new URL(raw, location.href).href)
        // Avatars and favicons are tiny fixed-size crops, never the pin itself.
        .find((href) => !/\\/(?:\\d{1,3}x\\d{1,3}(?:_RS)?|avatars?)\\//.test(href));
      return { loginRequired, expectedCount: 1, pins: imageUrl ? [{ source, imageUrl }] : [] };
    };
    let snapshot = read();
    for (let i = 0; i < 60 && !snapshot.loginRequired && !snapshot.pins.length; i++) {
      await new Promise((done) => setTimeout(done, 250));
      snapshot = read();
    }
    resolve(snapshot);
  }))()`;
}

async function readSinglePin(pinUrl) {
  const { url, snapshot } = await readPinterestPage(pinUrl, pinSnapshotExpression(pinUrl));
  if (snapshot.loginRequired) throw await pinterestLoginRequired();
  if ((await resolvePinterestImportUrl(url)).pinUrl !== pinUrl) {
    throw new ServerError('Pinterest opened a different Pin than the one requested', {
      status: 502, code: 'PINTEREST_BOARD_REDIRECTED',
    });
  }
  const [pin, ...others] = Array.isArray(snapshot.pins) ? snapshot.pins : [];
  if (others.length || pin?.source !== pinUrl || !isPinterestImageUrl(pin.imageUrl)) {
    throw new ServerError('Pinterest did not show an image for this Pin', {
      status: 502, code: 'PINTEREST_PIN_UNAVAILABLE',
    });
  }
  return { pins: [{ pinUrl, imageUrl: pin.imageUrl }], pinCount: 1, complete: true };
}

/**
 * Import a single Pin, or every pin of a Pinterest board, using the signed-in
 * PortOS CDP browser. Images download outside the mood-board row lock, then the
 * store performs locked, source-deduplicated appends.
 *
 * @returns {Promise<{ board: object, added: number, found: number, skipped: number, notice: string|null }>}
 */
export async function importPrivatePinterestBoard(boardId, { url }) {
  const { boardUrl, pinUrl } = await resolvePinterestImportUrl(url);
  const board = await store.getBoard(boardId);
  if (!board) throw new ServerError('Mood board not found', { status: 404, code: 'NOT_FOUND' });

  return imports.run(`${boardId} ${pinUrl || boardUrl}`, async () => {
    const read = pinUrl ? await readSinglePin(pinUrl) : await readPinterestBoard(boardUrl);
    const found = read.pinCount ?? read.pins.length;
    let latest = board;
    const result = await importPins(board, read.pins, async (items) => {
      if (!items.length) return { board: latest, added: 0 };
      // The append first names the downloaded pins, so it commits under the backup lease (#9982).
      const saved = await withBackupAssetPublication(() => store.appendImportedItems(boardId, items));
      if (saved.added > 0) emitRecordUpdated('moodBoard', boardId);
      latest = saved.board;
      return saved;
    });
    if (result.failed > 0 && result.added === 0) {
      throw new ServerError('Pinterest pin images could not be downloaded', {
        status: 502, code: 'PINTEREST_IMAGE_DOWNLOAD_FAILED',
      });
    }
    return {
      board: result.board,
      added: result.added,
      found,
      skipped: Math.max(0, found - result.added),
      notice: importNotice(read, result),
    };
  });
}
