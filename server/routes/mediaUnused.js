/**
 * Unused media: what no project uses, and deleting it (services/mediaUnused.js).
 *
 *   GET  /api/media/unused?project=<source>:<id> → { replaced: { count, bytes }, unlinked: { count, bytes }, projects: [{ id, label, title, count }], unread: [title], unreadable: [title] }
 *   POST /api/media/unused/delete { keys }       → { items: [{ key, status, gone, error? }], skipped: [key] }
 *
 * The list itself is GET /api/image-gen/gallery with `use=unused|replaced|unlinked` and `project`.
 */
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { unusedMediaDeleteSchema, unusedMediaQuerySchema } from '../lib/mediaGenerationValidation.js';
import { summarizeUnusedMedia } from '../services/mediaUnused.js';

const router = Router();

router.get('/', asyncHandler(async (req, res) => {
  res.json(await summarizeUnusedMedia(validateRequest(unusedMediaQuerySchema, req.query)));
}));

router.post('/delete', asyncHandler(async (req, res) => {
  const { keys } = validateRequest(unusedMediaDeleteSchema, req.body ?? {});
  const { deleteUnusedMedia } = await import('../services/mediaUnusedDelete.js');
  res.json(await deleteUnusedMedia(keys));
}));

export default router;
