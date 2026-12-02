/**
 * Search Routes
 *
 * GET /api/search?q=<query>
 *   Fan-out keyword search across all PortOS data sources.
 *   Returns categorized results and reports unavailable sources.
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { fanOutSearch } from '../services/search.js';
import { searchQuerySchema } from '../lib/queryValidation.js';

const router = Router();

// GET /api/search?q=<query>
router.get('/', asyncHandler(async (req, res) => {
  const { q } = validateRequest(searchQuerySchema, req.query);
  const { sources, unavailableSources } = await fanOutSearch(q);
  res.json({ query: q, sources, unavailableSources });
}));

export default router;
