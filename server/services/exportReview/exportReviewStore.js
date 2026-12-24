/**
 * Export review store: every review of a rendered Film or Music Video export, kept per media revision with its history.
 *
 * Storage: `file-primary` (`data/export-reviews.json`) — machine-local, never federated, backed up
 * with the data snapshot. A review is a sidecar of the file-backed Media History
 * (`data/video-history.json`) and of the machine-local video file it judges, so it lives beside them;
 * a review of a replaced export is kept as history, never rewritten. One write tail serializes every
 * read-modify-write of the file.
 */

import { join } from 'node:path';
import { atomicWrite, ensureDir, PATHS, readJSONFile } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';

const STORE_VERSION = 1;
const storePath = () => join(PATHS.data, 'export-reviews.json');
const queueWrite = createFileWriteQueue();

async function readStore() {
  // Strict: a corrupt file must refuse, not read as "no reviews" and be overwritten by the next save.
  const raw = await readJSONFile(storePath(), null, { strict: true });
  return Array.isArray(raw?.reviews) ? raw.reviews : [];
}

export const listExportReviews = readStore;

export async function getExportReview(id) {
  return (await readStore()).find((review) => review.id === id) ?? null;
}

/** Reviews of one Media History entry, newest first. */
export async function listReviewsForExport(historyId) {
  return (await readStore()).filter((review) => review.historyId === historyId)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/**
 * Read-modify-write the store under its one tail. `mutate(reviews)` returns
 * `{ reviews, result }`; returning the same array unchanged skips the write.
 */
export function mutateExportReviews(mutate) {
  return queueWrite(async () => {
    const reviews = await readStore();
    const { reviews: next, result } = await mutate(reviews);
    if (next !== reviews) {
      await ensureDir(PATHS.data);
      await atomicWrite(storePath(), { version: STORE_VERSION, reviews: next });
    }
    return result;
  });
}
