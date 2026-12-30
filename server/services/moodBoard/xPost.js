/**
 * Mood Board — X.com (Twitter) post importer.
 *
 * Paste a public x.com/twitter.com post URL and pull its attached photos/video
 * into the board as re-hosted local assets — mirrors the Pinterest importer's
 * "fetch → download → dedupe → append in one locked write" shape (pinterest.js),
 * but this is a ONE-SHOT import, not a persisted link+sync: there's no ongoing
 * feed to track, so nothing is stored on the board beyond the resulting items.
 *
 * Reads a post's attached media without an API key, a scraper, or a headless
 * browser: tries Twitter's public tweet-syndication endpoint first, then falls
 * back to the public FxTwitter and VxTwitter embed JSON APIs when X's
 * syndication endpoint rejects direct requests (e.g. 403). `xPostMedia.js` owns
 * the URL validation, response checking, and media extraction (pure and
 * unit-tested). Both a post's photos and its video/GIF resolve to direct CDN
 * URLs, downloaded through the same SSRF-guarded fetch Pinterest uses (with
 * private/LAN addresses blocked) and re-hosted under data/images / data/videos
 * so the board survives link rot.
 */

import { createHash } from 'node:crypto';
import { access, unlink } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS, ensureDir, writeFileGuarded } from '../../lib/fileUtils.js';
import { detectImageFormat, detectVideoFormat } from '../../lib/mimeTypes.js';
import { parseXPostUrl, buildXPostLookupUrls, parseXPostResponse, extractXPostMedia } from '../../lib/xPostMedia.js';
import { fetchPublicText, fetchPublicBinary } from '../../lib/safeUrlFetch.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { emitRecordUpdated } from '../sharing/recordEvents.js';
import { MAX_ITEMS_PER_BOARD } from '../../lib/moodBoardValidation.js';
import * as store from './db.js';
import { fileExternalMedia } from '../externalMediaCollection.js';

const FETCH_TIMEOUT_MS = 20000;
const VIDEO_TIMEOUT_MS = 60000;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
// X's CDN (like Pinterest's) 403s obviously-bot user-agents; present a browsery one.
const X_UA = 'Mozilla/5.0 (compatible; PortOS Mood Board/1.0; +https://github.com/atomantic/PortOS)';
const JSON_HEADERS = { 'User-Agent': X_UA, Accept: 'application/json' };
const MEDIA_HEADERS = { 'User-Agent': X_UA, Accept: '*/*' };
const METADATA_FETCH_OPTIONS = {
  timeoutMs: FETCH_TIMEOUT_MS,
  headers: JSON_HEADERS,
  maxBytes: MAX_METADATA_BYTES,
  blockPrivate: true,
};

function fingerprint(canonicalUrl, tag) {
  return createHash('sha1').update(`${canonicalUrl}#${tag}`).digest('hex').slice(0, 16);
}

// Download an image (photo or video poster) into data/images/, sniffing the
// format from bytes (never trusting Content-Type) — same posture as Pinterest's
// downloadPinImage. Returns { path, created } (created=false when the post-keyed
// file already existed, so another board may name it), or null on any failure.
// Both downloads are post-keyed, so a re-import rewrites bytes a board may
// already name: each write holds the backup lease (#9982) so it never overlaps a snapshot.
async function downloadImage(url, canonicalUrl, tag) {
  const res = await fetchPublicBinary(url, {
    timeoutMs: FETCH_TIMEOUT_MS,
    headers: MEDIA_HEADERS,
    maxBytes: MAX_IMAGE_BYTES,
    blockPrivate: true,
  });
  if (!res?.buffer?.length) return null;
  const fmt = detectImageFormat(res.buffer);
  if (!fmt) return null;
  const filename = `x-${fingerprint(canonicalUrl, tag)}${fmt.ext}`;
  const target = join(PATHS.images, filename);
  const created = await access(target).then(() => false, () => true);
  await withBackupAssetPublication(() => writeFileGuarded(target, res.buffer));
  return { path: `/data/images/${filename}`, created };
}

// Download the post's video/GIF (X serves a looping GIF as an mp4) into
// data/videos/, sniffing the container from bytes (X's video CDN doesn't
// reliably set Content-Type). Returns the on-disk FILENAME (not a served path
// — video items' mediaKey carries the filename, matching
// handlePickGalleryVideo's shape), or null on any failure.
async function downloadVideo(url, canonicalUrl) {
  const res = await fetchPublicBinary(url, {
    timeoutMs: VIDEO_TIMEOUT_MS,
    headers: MEDIA_HEADERS,
    maxBytes: MAX_VIDEO_BYTES,
    blockPrivate: true,
  });
  if (!res?.buffer?.length || !detectVideoFormat(res.buffer)) return null;
  const filename = `x-${fingerprint(canonicalUrl, 'video')}.mp4`;
  await withBackupAssetPublication(() => writeFileGuarded(join(PATHS.videos, filename), res.buffer));
  return filename;
}

/**
 * Import a public x.com/twitter.com post's photos/video into a board. Fetches
 * the post's attached media via Twitter's public syndication endpoint with
 * FxTwitter/VxTwitter fallbacks (no API key), downloads each into the local
 * gallery, and appends the new items in one locked write — deduping by a
 * per-item `source` (`<canonical post url>#0`, `#video`, …) so re-importing the
 * same post is a no-op. Downloads run OUTSIDE the board row lock, same as the
 * Pinterest sync.
 *
 * Throws 404 (no board), 400 (not an x.com/twitter.com post URL, or the post
 * has no photos/video attached, or the board is full), or 502 (the post or its
 * media couldn't be fetched).
 *
 * @returns {Promise<{ board: object, added: number, alreadyPresent?: boolean }>}
 */
export async function importXPost(boardId, { url }) {
  const { statusId, canonicalUrl } = parseXPostUrl(url);
  const lookups = buildXPostLookupUrls(statusId);

  // Independent lookups (board row vs. first post-metadata endpoint) — run concurrently.
  const [board, firstRaw] = await Promise.all([
    store.getBoard(boardId),
    fetchPublicText(lookups[0].url, METADATA_FETCH_OPTIONS),
  ]);
  if (!board) throw new ServerError('Mood board not found', { status: 404, code: 'NOT_FOUND' });

  let parsed = parseXPostResponse(firstRaw, lookups[0].source);
  let source = lookups[0].source;
  let sawUnparseable = Boolean(parsed.unparseable);
  for (let i = 1; !parsed.ok && i < lookups.length; i++) {
    const raw = await fetchPublicText(lookups[i].url, METADATA_FETCH_OPTIONS);
    parsed = parseXPostResponse(raw, lookups[i].source);
    source = lookups[i].source;
    if (parsed.unparseable) sawUnparseable = true;
  }
  if (!parsed.ok) {
    throw new ServerError(
      sawUnparseable
        ? 'Could not read that post’s media'
        : 'Could not fetch that post (it may be private, deleted, or rate-limited)',
      { status: 502, code: 'X_POST_FETCH_FAILED' },
    );
  }

  const { images, video } = extractXPostMedia(parsed.json);
  if (!images.length && !video) {
    throw new ServerError('That post has no photos or video attached', { status: 400, code: 'NO_MEDIA_FOUND' });
  }

  const items = Array.isArray(board.items) ? board.items : [];
  const seen = new Set(items.map((it) => it?.source).filter(Boolean));
  const allSourcesPresent = images.every((_, index) => seen.has(`${canonicalUrl}#${index}`))
    && (!video || seen.has(`${canonicalUrl}#video`));
  if (allSourcesPresent) return { board, added: 0, alreadyPresent: true };
  const capacity = MAX_ITEMS_PER_BOARD - items.length;
  if (capacity <= 0) {
    throw new ServerError(`Board is full (max ${MAX_ITEMS_PER_BOARD} items)`, { status: 400, code: 'BOARD_FULL' });
  }

  await ensureDir(PATHS.images);
  const imported = [];
  for (let i = 0; i < images.length && imported.length < capacity; i++) {
    const source = `${canonicalUrl}#${i}`;
    if (seen.has(source)) continue;
    const image = await downloadImage(images[i], canonicalUrl, String(i));
    if (image) imported.push({ type: 'image', imageUrl: image.path, source, caption: null });
  }
  if (video && imported.length < capacity) {
    const source = `${canonicalUrl}#video`;
    if (!seen.has(source)) {
      await ensureDir(PATHS.videos);
      // The video body and its poster are independent CDN downloads — run
      // them concurrently rather than one after the other.
      const [filename, poster] = await Promise.all([
        downloadVideo(video.url, canonicalUrl),
        video.poster ? downloadImage(video.poster, canonicalUrl, 'poster') : Promise.resolve(null),
      ]);
      if (filename) {
        imported.push({ type: 'video', mediaKey: `video:${filename}`, imageUrl: poster?.path ?? null, source, caption: null });
      } else if (poster?.created) {
        // The video failed but its poster downloaded first (they ran in
        // parallel) — nothing will ever reference a poster THIS import created,
        // so remove it rather than leaving an orphan. A poster that already
        // existed may be named by another board's item: leave it alone.
        await withBackupAssetPublication(() => unlink(join(PATHS.images, basename(poster.path)))).catch(() => {});
      }
    }
  }

  if (!imported.length) {
    throw new ServerError('Could not download that post’s media (the CDN links may have expired or be geo-restricted)', {
      status: 502, code: 'X_POST_DOWNLOAD_FAILED',
    });
  }

  // The append first names the downloaded media, so it commits under the lease.
  const { board: nextBoard, added } = await withBackupAssetPublication(() => store.appendImportedItems(boardId, imported));
  emitRecordUpdated('moodBoard', boardId);
  // Filed after the append so a poster removed above never lands in the collection.
  await fileExternalMedia(imported.flatMap((it) => [
    ...(it.imageUrl ? [{ kind: 'image', ref: basename(it.imageUrl) }] : []),
    ...(it.mediaKey ? [{ kind: 'video', ref: it.mediaKey.slice('video:'.length) }] : []),
  ]));
  console.log(`🐦 X post import: board ${boardId} +${added} item(s) from ${canonicalUrl} (${source})`);
  return { board: nextBoard, added };
}
