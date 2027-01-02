/**
 * Export review service: start, read and record director-invoked reviews of one exact rendered Film or Music Video export.
 *
 * A review binds the export's Media History id, the SHA-256 of its bytes, the edit map recorded with
 * the render (selected takes, trims, rates and holds) and the intent it was checked against. Writes
 * name the revision they were judged on and are refused once the file changed, so a re-export under
 * the same filename never inherits a verdict; the old review stays as history. Nothing here selects
 * media, edits a source project or take decision, spends credits or publishes.
 */

import { randomUUID } from 'node:crypto';
import { withExportReviewMedia } from './exportReviewActivity.js';
import { ServerError } from '../../lib/errorHandler.js';
import { canonicalSnapshotChecksum } from '../../lib/snapshotChecksum.js';
import {
  addMotionItems, addReviewerItem, applyManualTiming, applyVerdict, assertReviewWritable, buildReviewItems, correctionHandoff, summarizeReview,
} from '../../lib/video/exportReviewItems.js';
import { exportFileState, measureReviewItems, mediaRevisionOf, probeExport, resolveExport } from './exportReviewMedia.js';
import { motionFrameStills, scanExportMotion } from './exportReviewMotion.js';
import { exportReviewSource } from './exportReviewSources.js';
import { writersRoomEvents } from '../writersRoomEvents.js';
import { getExportReview, listExportReviews as listAllExportReviews, listReviewsForExport, mutateExportReviews } from './exportReviewStore.js';

// A Film cut list shows its render's review, so it refetches when one starts or changes.
const announce = (review) => {
  if (review.subject?.kind === 'film' && review.subject.workId) writersRoomEvents.emit('film-cuts', { workId: review.subject.workId });
};

const intentBasis = (intents) => canonicalSnapshotChecksum(intents.map(({ id, kind, label, source, output }) => ({ id, kind, label, source, output })));

async function requireReview(id) {
  const review = await getExportReview(id);
  if (!review) throw new ServerError('Review not found', { status: 404, code: 'NOT_FOUND' });
  return review;
}

/** The path of the exact file a review judges; refuses when it was replaced or is gone, since `what` would come from other bytes. */
async function reviewedFile(review, what) {
  const { path } = await resolveExport(review.historyId);
  if (!path || (await mediaRevisionOf(path)) !== review.mediaRevision) {
    throw new ServerError(`The export changed or is missing, so ${what} would not match this review.`, { status: 409, code: 'EXPORT_REVIEW_STALE' });
  }
  return path;
}

/** A stored review with what is true of it now: its file state, summary and correction handoff. */
export async function presentReview(review) {
  const file = await exportFileState(review);
  return {
    ...review,
    state: file.status,
    currentMediaRevision: file.mediaRevision,
    summary: summarizeReview(review),
    handoff: correctionHandoff(review),
    videoUrl: `/data/videos/${encodeURIComponent(review.filename)}`,
  };
}

const pendingStarts = new Map();

async function createExportReview({ historyId, entry, path, mediaRevision, durationSec, hasAudio }) {
  const { subject, intents } = await exportReviewSource(entry);
  const editMap = entry.exportEditMap ?? null;
  const at = new Date().toISOString();
  const items = buildReviewItems({ editMap, intents, durationSec });
  const measured = await measureReviewItems(items, { path, hasAudio, at });
  const review = {
    id: randomUUID(), historyId, filename: entry.filename, mediaRevision, durationSec, hasAudio,
    subject, editMap: editMap ?? { status: 'missing' }, intentBasis: intentBasis(intents),
    measurements: measured, items, createdAt: at, updatedAt: at,
  };
  const saved = await mutateExportReviews((reviews) => {
    // Two starts racing on the same revision keep one review.
    const raced = reviews.find((other) => other.historyId === historyId && other.mediaRevision === mediaRevision);
    return raced ? { reviews, result: raced } : { reviews: [...reviews, review], result: review };
  });
  announce(saved);
  console.log(`🎬 Export review started [${saved.id.slice(0, 8)}]: ${subject.kind} export ${historyId.slice(0, 8)}, ${items.length} items`);
  return saved;
}

/**
 * Start a review of the export behind `historyId`, or return the review already open on its current
 * revision. Refuses an export whose file cannot be read: nothing in it could be judged.
 */
export function startExportReview(historyId) {
  return withExportReviewMedia(historyId, () => startReview(historyId));
}

async function startReview(historyId) {
  const { entry, path } = await resolveExport(historyId);
  if (!path) throw new ServerError('The exported file is missing, so it cannot be played or reviewed. Re-render it, then review the new export.', { status: 409, code: 'EXPORT_REVIEW_UNAVAILABLE' });
  const [mediaRevision, { durationSec, hasAudio }] = await Promise.all([mediaRevisionOf(path), probeExport(path)]);
  if (!mediaRevision || !durationSec) throw new ServerError('The exported file cannot be read, so it cannot be played or reviewed.', { status: 409, code: 'EXPORT_REVIEW_UNAVAILABLE' });
  const existing = (await listReviewsForExport(historyId)).find((review) => review.mediaRevision === mediaRevision);
  if (existing) return presentReview(existing);

  const startKey = `${historyId}\0${mediaRevision}`;
  let pending = pendingStarts.get(startKey);
  if (!pending) {
    pending = createExportReview({ historyId, entry, path, mediaRevision, durationSec, hasAudio })
      .finally(() => {
        if (pendingStarts.get(startKey) === pending) pendingStarts.delete(startKey);
      });
    pendingStarts.set(startKey, pending);
  }
  return presentReview(await pending);
}

export async function readExportReview(id) {
  const review = await requireReview(id);
  const presented = await presentReview(review);
  // Intent edited since the review started: the review still stands for the export, but says so
  // (null when the source can no longer be read).
  const entry = await resolveExport(review.historyId).then((found) => found.entry, () => null);
  const source = entry ? await exportReviewSource(entry).catch(() => null) : null;
  return { ...presented, intentChanged: source ? intentBasis(source.intents) !== review.intentBasis : null };
}

/** Every review of one export, newest first, each with its file state. */
export async function listExportReviews(historyId) {
  return Promise.all((await listReviewsForExport(historyId)).map(presentReview));
}

/** Apply one change to a review under the store's write tail, after checking the file is still the one judged. */
async function writeReview(id, mediaRevision, change) {
  const review = await requireReview(id);
  return withExportReviewMedia(review.historyId, async () => {
    const current = await exportFileState(review);
    const at = new Date().toISOString();
    const { item, saved } = await mutateExportReviews((reviews) => {
      const stored = reviews.find((entry) => entry.id === id);
      if (!stored) throw new ServerError('Review not found', { status: 404, code: 'NOT_FOUND' });
      const next = structuredClone(stored);
      assertReviewWritable(next, { mediaRevision, current });
      const changed = change(next, at);
      return { reviews: reviews.map((entry) => (entry.id === id ? next : entry)), result: { item: changed, saved: next } };
    });
    announce(saved);
    return { item, review: await presentReview(saved) };
  });
}

export const recordVerdict = (id, itemId, { mediaRevision, ...verdict }) =>
  writeReview(id, mediaRevision, (review, at) => applyVerdict(review, itemId, verdict, { at, hasAudio: review.hasAudio }));

export const setItemTiming = (id, itemId, { mediaRevision, ...timing }) =>
  writeReview(id, mediaRevision, (review, at) => applyManualTiming(review, itemId, timing, { at }));

export const addItem = (id, { mediaRevision, ...item }) =>
  writeReview(id, mediaRevision, (review, at) => addReviewerItem(review, item, { at, id: `added:${randomUUID().slice(0, 8)}` }));

/**
 * The latest review of each export, summarized for a cut list: unresolved count, partial and whether
 * the file is still the one reviewed. Exports never reviewed are absent from the map.
 */
export async function exportReviewBadges(historyIds) {
  const wanted = new Set(historyIds);
  const latest = new Map();
  for (const review of await listAllExportReviews()) {
    if (!wanted.has(review.historyId)) continue;
    const seen = latest.get(review.historyId);
    if (!seen || String(review.createdAt) > String(seen.createdAt)) latest.set(review.historyId, review);
  }
  const badges = new Map();
  for (const [historyId, review] of latest) {
    const file = await exportFileState(review);
    const { total, observed, unresolved, partial } = summarizeReview(review);
    badges.set(historyId, { reviewId: review.id, state: file.status, total, observed, unresolved: unresolved.length, partial });
  }
  return badges;
}

/** The navigation contact sheet of a review's export (videoInspection's sheet and detected hard cuts). */
export async function exportReviewContactSheet(id) {
  const review = await requireReview(id);
  return withExportReviewMedia(review.historyId, async () => {
    const path = await reviewedFile(review, 'its contact sheet');
    const { inspectVideoVisuals, videoThumbnailUrl } = await import('../videoInspection.js');
    const { meta, sheetName } = await inspectVideoVisuals(path, { cachePrefix: 'export-review', keyframeFractions: [], unreadableStatus: 409, unreadableCode: 'EXPORT_REVIEW_UNAVAILABLE', unreadableMessage: 'The export could not be read for a contact sheet.' });
    return { url: videoThumbnailUrl(sheetName), timesSec: meta.sheetTimesSec, columns: meta.sheetColumns, rows: meta.sheetRows, detectedCuts: meta.cuts };
  });
}

// A listening sample is at most this long (videoInspection/audioPreviews.js caps a preview at 6 s).
const LISTEN_MAX_SEC = 6;

/**
 * A WAV of the export's own audio over one item's interval, cut from the file under review, for a
 * reviewer or tool that listens outside the player. `absent` when the export has no audio stream.
 */
export async function exportReviewListeningSample(id, itemId) {
  const review = await requireReview(id);
  return withExportReviewMedia(review.historyId, async () => {
    const item = review.items.find((entry) => entry.id === itemId);
    if (!item) throw new ServerError('This review has no such item.', { status: 404, code: 'NOT_FOUND' });
    const path = await reviewedFile(review, 'a sample');
    const range = item.mapping.ranges[0];
    if (!range) throw new ServerError('This event is not placed in the export. Set its timing first.', { status: 422, code: 'EXPORT_REVIEW_UNPLACED' });
    if (review.hasAudio !== true) return { status: review.hasAudio === false ? 'absent' : 'unavailable', clips: [] };
    const [{ findFfmpeg }, { inspectVideoAudioPreviews }, { videoThumbnailUrl }, { ensureDir, PATHS }, { join }] = await Promise.all([
      import('../../lib/ffmpeg.js'), import('../videoInspection/audioPreviews.js'), import('../videoInspection.js'), import('../../lib/fileUtils.js'), import('node:path'),
    ]);
    const ffmpeg = await findFfmpeg();
    if (!ffmpeg) return { status: 'unavailable', clips: [] };
    const middle = (range.startSec + range.endSec) / 2;
    const half = Math.min(LISTEN_MAX_SEC, range.endSec - range.startSec) / 2;
    const startSec = Math.round(Math.max(0, middle - half) * 1000) / 1000;
    const sample = { startSec, endSec: Math.round(Math.min(review.durationSec, startSec + 2 * half) * 1000) / 1000 };
    await ensureDir(PATHS.videoThumbnails);
    return inspectVideoAudioPreviews(path, {
      ffmpeg, key: review.mediaRevision.slice(0, 16), durationSec: review.durationSec, audioStatus: 'ready', cachedRanges: [sample],
      at: (name) => join(PATHS.videoThumbnails, name), url: videoThumbnailUrl, cachePrefix: 'export-review',
    });
  });
}

const motionScans = new Map();

/**
 * Scan the export for briefly repeated or stray frames and add what it finds as open items. Each call
 * reads the next part not yet covered (a long export takes several); the result is stored with the
 * review only while the file is still the revision it was read from. A second call for the same
 * review joins the scan already running.
 */
export async function scanReviewMotion(id, { mediaRevision }) {
  const review = await requireReview(id);
  return withExportReviewMedia(review.historyId, async () => {
    assertReviewWritable(review, { mediaRevision, current: await exportFileState(review) });
    if (!motionScans.has(id)) motionScans.set(id, runMotionScan(id).finally(() => motionScans.delete(id)));
    return motionScans.get(id);
  });
}

async function runMotionScan(id) {
  // Read again now that no other scan is running: one may have finished since the caller's read.
  const review = await requireReview(id);
  const path = await reviewedFile(review, 'a motion scan');
  const { findings, ...scan } = await scanExportMotion(path, {
    durationSec: review.durationSec, covered: review.motionScan?.covered,
    cutsSec: (review.editMap?.segments ?? []).slice(1).map((segment) => segment.outStartSec),
  });
  const { item: added, review: saved } = await writeReview(review.id, review.mediaRevision, (next, at) => {
    next.motionScan = { ...scan, at };
    return addMotionItems(next, findings, { at });
  });
  console.log(`🎬 Export motion scan [${review.id.slice(0, 8)}]: ${scan.status}${scan.reason ? ` (${scan.reason})` : ''}, ${added} new candidates`);
  return { review: saved };
}

/** Stills of the frames immediately before, during and after a motion candidate. */
export async function exportReviewMotionFrames(id, itemId) {
  const review = await requireReview(id);
  return withExportReviewMedia(review.historyId, async () => {
    const frames = review.items.find((entry) => entry.id === itemId)?.motion?.frames;
    if (!frames) throw new ServerError('This review has no such motion candidate.', { status: 404, code: 'NOT_FOUND' });
    const path = await reviewedFile(review, 'its frames');
    const names = await motionFrameStills(path, { mediaRevision: review.mediaRevision, frames });
    if (!names) return { status: 'unavailable', frames: [] };
    const { videoThumbnailUrl } = await import('../videoInspection.js');
    return { status: 'ready', frames: frames.map((frame, n) => ({ ...frame, url: videoThumbnailUrl(names[n]) })) };
  });
}
