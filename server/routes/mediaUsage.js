/**
 * Where each media file is used (services/mediaUsage.js).
 *
 *   GET  /api/media/usages        → { items: { '<kind>:<ref>': [{ source, label, id, title, role, href }] } }
 *   POST /api/media/usages/lookup { keys } → the same shape, only for the requested keys that are used
 */
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { mediaUsageLookupSchema } from '../lib/mediaGenerationValidation.js';
import { getMediaUsageIndex } from '../services/mediaUsage.js';

const router = Router();

router.get('/', asyncHandler(async (req, res) => {
  res.json({ items: await getMediaUsageIndex() });
}));

router.post('/lookup', asyncHandler(async (req, res) => {
  const { keys } = validateRequest(mediaUsageLookupSchema, req.body ?? {});
  const index = await getMediaUsageIndex();
  const items = {};
  for (const key of keys) {
    if (Object.hasOwn(index, key)) items[key] = index[key];
  }
  res.json({ items });
}));

export default router;
