/** Configure and preview watches for existing Brain links and feed subscriptions. */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { sourceWatchParams, sourceWatchQuery, sourceWatchSettings } from '../lib/sourceWatchValidation.js';
import { validateRequest } from '../lib/validateRequest.js';
import { listSourceWatches, previewSourceWatch, removeSourceWatch, saveSourceWatch } from '../services/sourceWatches.js';

const router = Router();

router.get('/', asyncHandler(async (req, res) => {
  const { sourceType } = validateRequest(sourceWatchQuery, req.query);
  res.json(await listSourceWatches(sourceType));
}));

router.put('/:sourceType/:sourceId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const identity = validateRequest(sourceWatchParams, req.params);
  const settings = validateRequest(sourceWatchSettings, req.body);
  res.json(await saveSourceWatch(identity, settings));
}));

router.post('/:sourceType/:sourceId/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const identity = validateRequest(sourceWatchParams, req.params);
  const settings = validateRequest(sourceWatchSettings, req.body);
  res.json(await previewSourceWatch(identity, settings));
}));

router.delete('/:sourceType/:sourceId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const identity = validateRequest(sourceWatchParams, req.params);
  await removeSourceWatch(identity);
  res.json({ removed: true });
}));

export default router;
