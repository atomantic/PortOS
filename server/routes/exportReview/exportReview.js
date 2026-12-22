/**
 * Export review routes: start, read and record a director-invoked review of one rendered Film cut or Music Video final.
 *
 * Every write carries the export's `mediaRevision`; a write against a replaced or unreadable export
 * answers 409, and a range outside the export answers 422. Reads never run ffmpeg; starting a review,
 * a listening sample, the contact sheet, a motion scan and its stills do.
 */

import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { emptyQuerySchema } from '../../lib/queryValidation.js';
import {
  exportReviewAddItemSchema, exportReviewListQuerySchema, exportReviewMotionScanSchema, exportReviewStartSchema, exportReviewTimingSchema, exportReviewVerdictSchema,
} from '../../lib/video/exportReviewValidation.js';
import {
  addItem, exportReviewContactSheet, exportReviewListeningSample, exportReviewMotionFrames, listExportReviews, readExportReview, recordVerdict, scanReviewMotion, setItemTiming, startExportReview,
} from '../../services/exportReview/exportReviewService.js';

const router = Router();

router.get('/', asyncHandler(async (req, res) => {
  const { historyId } = validateRequest(exportReviewListQuerySchema, req.query);
  res.json(await listExportReviews(historyId));
}));

router.post('/', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { historyId } = validateRequest(exportReviewStartSchema, req.body);
  res.json(await startExportReview(historyId));
}));

router.get('/:id', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await readExportReview(req.params.id));
}));

router.post('/:id/items', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.status(201).json(await addItem(req.params.id, validateRequest(exportReviewAddItemSchema, req.body)));
}));

router.post('/:id/items/:itemId/verdict', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await recordVerdict(req.params.id, req.params.itemId, validateRequest(exportReviewVerdictSchema, req.body)));
}));

router.post('/:id/items/:itemId/timing', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await setItemTiming(req.params.id, req.params.itemId, validateRequest(exportReviewTimingSchema, req.body)));
}));

router.post('/:id/items/:itemId/listen', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await exportReviewListeningSample(req.params.id, req.params.itemId));
}));

router.post('/:id/contact-sheet', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await exportReviewContactSheet(req.params.id));
}));

router.post('/:id/motion-scan', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await scanReviewMotion(req.params.id, validateRequest(exportReviewMotionScanSchema, req.body)));
}));

router.post('/:id/items/:itemId/frames', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await exportReviewMotionFrames(req.params.id, req.params.itemId));
}));

export default router;
