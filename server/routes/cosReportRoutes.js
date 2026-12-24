/**
 * CoS Activity Routes
 */

import { Router } from '../lib/http/index.js';
import { whileAwayQuerySchema } from '../lib/cos/cosValidation.js';
import { getTodayActivity, getWhileAwayActivity } from '../services/cos/cosReports.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';

const router = Router();

// GET /api/cos/activity/today - Get today's activity summary
router.get('/activity/today', asyncHandler(async (req, res) => {
  const activity = await getTodayActivity();
  res.json(activity);
}));

// GET /api/cos/activity/while-away - What agents did since ?since=<ISO> (the
// client's last-visit marker). Powers the "While You Were Away" dashboard card.
router.get('/activity/while-away', asyncHandler(async (req, res) => {
  const { since } = validateRequest(whileAwayQuerySchema, req.query);
  const activity = await getWhileAwayActivity(since);
  res.json(activity);
}));

export default router;
