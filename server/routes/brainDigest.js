/**
 * Brain Digest & Review Routes
 *
 * Daily digest and weekly review generation + history.
 */

import { Router } from '../lib/http/index.js';
import * as brainService from '../services/brain/brain.js';
import * as brainStorage from '../services/brain/brainStorage.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { limitQuerySchema, parsePagination } from '../lib/queryValidation.js';
import { validateRequest } from '../lib/validateRequest.js';
import { brainDigestRunSchema } from '../lib/brainValidation.js';

const router = Router();

/**
 * GET /api/brain/digest/latest
 * Get the most recent daily digest
 */
router.get('/digest/latest', asyncHandler(async (req, res) => {
  const digest = await brainStorage.getLatestDigest();
  res.json(digest);
}));

/**
 * GET /api/brain/digests
 * Get digest history
 */
router.get('/digests', asyncHandler(async (req, res) => {
  const { limit } = parsePagination(validateRequest(limitQuerySchema, req.query), { defaultLimit: 10, maxLimit: 500 });
  const digests = await brainStorage.getDigests(limit);
  res.json(digests);
}));

/**
 * POST /api/brain/digest/run
 * Manually trigger daily digest generation
 */
router.post('/digest/run', asyncHandler(async (req, res) => {
  const { providerOverride, modelOverride } = validateRequest(brainDigestRunSchema, req.body || {});
  const digest = await brainService.runDailyDigest(providerOverride, modelOverride);
  res.json(digest);
}));

/**
 * GET /api/brain/review/latest
 * Get the most recent weekly review
 */
router.get('/review/latest', asyncHandler(async (req, res) => {
  const review = await brainStorage.getLatestReview();
  res.json(review);
}));

/**
 * GET /api/brain/reviews
 * Get review history
 */
router.get('/reviews', asyncHandler(async (req, res) => {
  const { limit } = parsePagination(validateRequest(limitQuerySchema, req.query), { defaultLimit: 10, maxLimit: 500 });
  const reviews = await brainStorage.getReviews(limit);
  res.json(reviews);
}));

/**
 * POST /api/brain/review/run
 * Manually trigger weekly review generation
 */
router.post('/review/run', asyncHandler(async (req, res) => {
  const { providerOverride, modelOverride } = validateRequest(brainDigestRunSchema, req.body || {});
  const review = await brainService.runWeeklyReview(providerOverride, modelOverride);
  res.json(review);
}));

export default router;
