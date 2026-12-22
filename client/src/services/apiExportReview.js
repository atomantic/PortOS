/**
 * Export review API: review one rendered Film cut or Music Video final against its required events. Server: server/routes/exportReview/exportReview.js.
 */

import { request } from './apiCore.js';

const enc = encodeURIComponent;
const post = (path, body, options) => request(path, { ...options, method: 'POST', body: JSON.stringify(body) });

/** Start a review of a Media History export, or reopen the one already open on its current revision. */
export const startExportReview = (historyId, options = {}) => post('/export-reviews', { historyId }, options);
export const getExportReview = (id, options = {}) => request(`/export-reviews/${enc(id)}`, options);
/** Every review of one export, newest first, each with its file state (`current`, `replaced`, `unavailable`). */
export const listExportReviews = (historyId, options = {}) => request(`/export-reviews?historyId=${enc(historyId)}`, options);
// Writes carry the export's `mediaRevision`; each resolves `{ item, review }`.
export const recordExportVerdict = (id, itemId, body, options = {}) => post(`/export-reviews/${enc(id)}/items/${enc(itemId)}/verdict`, body, options);
export const setExportItemTiming = (id, itemId, body, options = {}) => post(`/export-reviews/${enc(id)}/items/${enc(itemId)}/timing`, body, options);
export const addExportReviewItem = (id, body, options = {}) => post(`/export-reviews/${enc(id)}/items`, body, options);
export const getExportReviewContactSheet = (id, options = {}) => post(`/export-reviews/${enc(id)}/contact-sheet`, {}, options);
/** Scan the next uncovered part of the export for brief repeats and stray frames; resolves `{ review }` with `review.motionScan`. */
export const scanExportMotion = (id, body, options = {}) => post(`/export-reviews/${enc(id)}/motion-scan`, body, options);
/** Stills around a motion candidate: `{ status, frames: [{ role, atSec, url }] }`. */
export const getExportMotionFrames = (id, itemId, options = {}) => post(`/export-reviews/${enc(id)}/items/${enc(itemId)}/frames`, {}, options);
/** A WAV of the export's own audio over one item, `{ status, clips }` (`absent` when the export has no audio stream). */
export const getExportListeningSample = (id, itemId, options = {}) => post(`/export-reviews/${enc(id)}/items/${enc(itemId)}/listen`, {}, options);
