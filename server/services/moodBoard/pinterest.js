/**
 * Mood Board — Pinterest importer (link + manual sync).
 *
 * A mood board can be linked to a Pinterest board. "Sync now" reads every pin on
 * it through the signed-in PortOS browser (`pinterestPage.js`), private boards
 * and sections included, downloads each NEW pin's image into the local gallery
 * (`data/images/`, so it federates as a normal board-item asset and survives
 * Pinterest link rot), and appends it as an image item — deduping by the pin
 * permalink stored as the item's `source`. When the browser cannot read the
 * board, the sync falls back to the board's public RSS feed, which lists only
 * the newest ~25 pins, and says so in its `notice`.
 *
 * Network I/O (board read + image downloads) runs OUTSIDE the board row lock;
 * the resulting items land in locked `appendPinterestItems` writes.
 * Re-exported through index.js (the public moodBoard entry) so the route imports
 * one module; the federation emit is fired here after each store mutation.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS, ensureDir, writeFileGuarded } from '../../lib/fileUtils.js';
import { detectImageFormat } from '../../lib/mimeTypes.js';
import { normalizePinterestFeedUrl, parsePinterestRss } from '../../lib/pinterestFeed.js';
import { fetchPublicText, fetchPublicBinary } from '../../lib/safeUrlFetch.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { emitRecordUpdated } from '../sharing/recordEvents.js';
import { MAX_ITEMS_PER_BOARD } from '../../lib/moodBoardValidation.js';
import * as store from './db.js';
import { fileExternalMedia } from '../externalMediaCollection.js';
import { readPinterestBoard } from './pinterestPage.js';
import { resolvePinterestBoardUrl } from './pinterestUrl.js';

const FEED_TIMEOUT_MS = 20000;
const IMAGE_TIMEOUT_MS = 20000;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
// Pinterest 403s obviously-bot user-agents on its CDN; present a browsery one.
const PINTEREST_UA = 'Mozilla/5.0 (compatible; PortOS Mood Board/1.0; +https://github.com/atomantic/PortOS)';
const FEED_HEADERS = { 'User-Agent': PINTEREST_UA, Accept: 'application/rss+xml, application/xml, text/xml' };
const IMAGE_HEADERS = { 'User-Agent': PINTEREST_UA, Accept: 'image/*' };
// One origin (i.pinimg.com) serves every pin and 403s bot-ish traffic, so keep
// the download fan-out small to avoid rate-limiting.
const DOWNLOAD_CONCURRENCY = 3;
// Save a long import as it goes, so an open board shows pins arriving and an
// interrupted import keeps what it has. A multiple of DOWNLOAD_CONCURRENCY.
const SAVE_EVERY = 60;

const syncs = createSingleFlight();

/**
 * Download a pin's image into data/images/ and return its served path
 * (`/data/images/<file>`), or null on failure. Tries the upsized (736x) URL
 * first, falling back to the original feed URL if it 404s. The filename is keyed
 * on the pin permalink so re-downloading the same pin is idempotent. Format +
 * extension are sniffed from the actual bytes (via detectImageFormat), which
 * also rejects a non-image body (an error/HTML page served with 200) — more
 * trustworthy than Pinterest's Content-Type header.
 */
export async function downloadPinImage({ pinUrl, imageUrl, imageUrlOriginal }) {
  let res = await fetchPublicBinary(imageUrl, { timeoutMs: IMAGE_TIMEOUT_MS, headers: IMAGE_HEADERS, maxBytes: MAX_IMAGE_BYTES });
  if (!res?.buffer?.length && imageUrlOriginal && imageUrlOriginal !== imageUrl) {
    res = await fetchPublicBinary(imageUrlOriginal, { timeoutMs: IMAGE_TIMEOUT_MS, headers: IMAGE_HEADERS, maxBytes: MAX_IMAGE_BYTES });
  }
  if (!res?.buffer?.length) return null;
  const fmt = detectImageFormat(res.buffer);
  if (!fmt) return null;
  const filename = `pinterest-${createHash('sha1').update(pinUrl).digest('hex').slice(0, 16)}${fmt.ext}`;
  // Pin-keyed, so a re-download rewrites bytes a board may already name: hold
  // the backup lease (#9982) so the in-place write never overlaps a snapshot.
  await withBackupAssetPublication(() => writeFileGuarded(join(PATHS.images, filename), res.buffer));
  await fileExternalMedia([{ kind: 'image', ref: filename }]);
  return `/data/images/${filename}`;
}

/**
 * Download the pins a board does not have yet and hand them to `save(items)`,
 * an append that resolves `{ board, added, aborted? }`, in groups of SAVE_EVERY.
 * `save` runs once with no items when nothing is new. `full` means pins were
 * left out because the board has no room.
 */
export async function importPins(board, pins, save) {
  const items = Array.isArray(board.items) ? board.items : [];
  const seen = new Set(items.map((it) => it?.source).filter(Boolean));
  const fresh = pins.filter((pin) => pin.pinUrl && !seen.has(pin.pinUrl));
  // Dedupe and cap BEFORE downloading, so no image is fetched only to be dropped.
  const candidates = fresh.slice(0, Math.max(0, MAX_ITEMS_PER_BOARD - items.length));
  const result = { board, added: 0, failed: 0, full: candidates.length < fresh.length, aborted: false };

  await ensureDir(PATHS.images);
  let start = 0;
  do {
    const group = candidates.slice(start, start + SAVE_EVERY);
    const imported = [];
    for (let i = 0; i < group.length; i += DOWNLOAD_CONCURRENCY) {
      const urls = await Promise.all(group.slice(i, i + DOWNLOAD_CONCURRENCY)
        .map(async (pin) => ({ imageUrl: await downloadPinImage(pin).catch(() => null), source: pin.pinUrl })));
      // A pin's title and description are someone else's words, so none is kept.
      imported.push(...urls.filter((item) => item.imageUrl));
    }
    result.failed += group.length - imported.length;
    const saved = await save(imported);
    result.board = saved.board;
    if (saved.aborted) return { ...result, aborted: true };
    result.added += saved.added;
    start += SAVE_EVERY;
  } while (start < candidates.length);
  return result;
}

/** What kept an import from adding every pin, as one sentence for the user, or null. */
export function importNotice({ complete, capped, limitedBy }, { failed, full }) {
  if (full || capped) return `This mood board is full at ${MAX_ITEMS_PER_BOARD.toLocaleString('en-US')} items, so some pins were left out.`;
  if (limitedBy) return `Only the newest pins were checked. ${limitedBy}.`;
  if (!complete) return 'Pinterest stopped answering partway through the board. Sync or import it again to get the rest.';
  if (failed) return `${failed} pin image${failed === 1 ? '' : 's'} could not be downloaded. Sync or import again to retry.`;
  return null;
}

/**
 * Link a board to a Pinterest board URL (or `.rss` feed URL). Validates +
 * normalizes the URL (throws 400 on a non-Pinterest host) and stores the link.
 */
export async function linkPinterestBoard(boardId, { url }) {
  const { feedUrl, boardUrl, isSection } = await resolvePinterestBoardUrl(url);
  const board = await store.setPinterestLink(boardId, { feedUrl, boardUrl });
  emitRecordUpdated('moodBoard', boardId);
  console.log(`📌 Pinterest link set: board ${boardId} → ${feedUrl}${isSection ? ' (section)' : ''}`);
  return board;
}

export async function unlinkPinterestBoard(boardId) {
  const board = await store.clearPinterestLink(boardId);
  emitRecordUpdated('moodBoard', boardId);
  return board;
}

// Every pin through the PortOS browser, else the newest ones from the public
// feed with the reason in `limitedBy`. A board neither can read reports the
// browser's reason, which is the one the user can act on. A section has no feed
// of its own, and its board's feed would bring in pins from outside it.
async function readLinkedBoard({ boardUrl, feedUrl, isSection }) {
  const read = await readPinterestBoard(boardUrl).catch((error) => {
    if (error instanceof ServerError) return { error };
    throw error;
  });
  if (!read.error) return read;
  if (isSection) throw read.error;
  const xml = await fetchPublicText(feedUrl, { timeoutMs: FEED_TIMEOUT_MS, headers: FEED_HEADERS });
  // Pinterest can answer a private board's feed URL with an HTML page.
  if (!xml || !/<rss[\s>]/i.test(xml)) throw read.error;
  const pins = parsePinterestRss(xml);
  console.log(`📌 Pinterest sync: read the public feed only (${read.error.code})`);
  return { pins, pinCount: null, complete: false, limitedBy: read.error.message };
}

/**
 * Sync the linked Pinterest board: read it, download every NEW pin's image and
 * append them. Returns `{ board, added, found, notice, limited }`: `notice` says
 * why some pins are missing, or is null, and `limited` is true when only the
 * public feed was readable. A second call during a sync joins it. Throws 404 (no
 * board), 400 (not linked), or the browser's error when neither source is readable.
 */
export async function syncPinterestBoard(boardId) {
  const board = await store.getBoard(boardId);
  if (!board) throw new ServerError('Mood board not found', { status: 404, code: 'NOT_FOUND' });
  if (!board.pinterest?.feedUrl) throw new ServerError('This board is not linked to a Pinterest board', { status: 400, code: 'NOT_LINKED' });
  return syncs.run(`${boardId} ${board.pinterest.boardUrl || board.pinterest.feedUrl}`, () => syncLinkedBoard(boardId, board));
}

async function syncLinkedBoard(boardId, linkedBoard) {
  let board = linkedBoard;
  // Self-heal links saved before section detection: a section URL was stored with
  // a `/user/board/section.rss` feed that Pinterest serves as HTML (0 pins). Re-
  // normalize the stored link (preferring the displayed boardUrl, which retains
  // the section path) and persist the corrected board-level feed in place. The
  // heal is guarded under lock (healPinterestFeed) so it can't resurrect/clobber
  // a link the user unlinked or repointed concurrently — same re-entrancy guard
  // the locked append below uses via expectedFeedUrl.
  const staleFeedUrl = board.pinterest.feedUrl;
  const { feedUrl: healedFeedUrl, boardUrl: healedBoardUrl, isSection } =
    normalizePinterestFeedUrl(board.pinterest.boardUrl || staleFeedUrl);
  if (healedFeedUrl !== staleFeedUrl) {
    const { board: healed, changed } = await store.healPinterestFeed(boardId, {
      fromFeedUrl: staleFeedUrl, feedUrl: healedFeedUrl, boardUrl: healedBoardUrl,
    });
    board = healed;
    if (changed) {
      // The heal persisted a feed-URL correction — emit now so federation/UI
      // pick it up even if the fetch below fails (otherwise peers keep the stale
      // section feed until a later successful sync).
      emitRecordUpdated('moodBoard', boardId);
      console.log(`📌 Pinterest sync: board ${boardId} feed corrected to ${healedFeedUrl} (section URL has no RSS)`);
    }
  }
  // This sync is committed to `healedFeedUrl` (== staleFeedUrl when no heal was
  // needed). If a concurrent unlink/repoint during the heal left the persisted
  // board on a different feed, abort rather than sync a feed this run wasn't
  // started for — same guard the locked append applies via expectedFeedUrl.
  const feedUrl = healedFeedUrl;
  if (board.pinterest?.feedUrl !== feedUrl) {
    console.log(`📌 Pinterest sync: board ${boardId} aborted — link changed mid-sync`);
    return { board, added: 0, found: 0, notice: null, limited: false, aborted: true };
  }

  // Sections of one board share its feed, so the feed alone does not identify the link.
  const expectedBoardUrl = board.pinterest.boardUrl ?? null;
  const read = await readLinkedBoard({ boardUrl: healedBoardUrl, feedUrl, isSection });
  const found = read.pinCount ?? read.pins.length;
  const syncedAt = new Date().toISOString();
  const result = await importPins(board, read.pins, async (items) => {
    // The append first names the downloaded pins, so it commits under the lease.
    // It aborts if the user unlinked or repointed the board while downloads ran.
    const saved = await withBackupAssetPublication(
      () => store.appendPinterestItems(boardId, items, { syncedAt, expectedFeedUrl: feedUrl, expectedBoardUrl }),
    );
    if (!saved.aborted) emitRecordUpdated('moodBoard', boardId);
    return saved;
  });
  const outcome = { board: result.board, added: result.added, found, limited: Boolean(read.limitedBy) };
  if (result.aborted) {
    console.log(`📌 Pinterest sync: board ${boardId} aborted — link changed mid-sync`);
    return { ...outcome, notice: null, aborted: true };
  }
  console.log(`📌 Pinterest sync: board ${boardId} +${result.added} new (${read.pins.length} pins read)`);
  return { ...outcome, notice: importNotice(read, result) };
}
