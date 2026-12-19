/** Plan and enqueue cloud video object removal / inpainting jobs. */

import { Router } from '../lib/http/index.js';
import { asyncHandler, failValidation, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { eraseBodySchema, erasePlanQuerySchema, historyIdSchema } from '../lib/video/videoGenValidation.js';
import { enqueueFalVideoErase, planEraseHistoryItem } from '../services/videoGen/falEraseJob.js';

const router = Router();

router.get('/erase/:id/plan', asyncHandler(async (req, res) => {
  const parsed = historyIdSchema.safeParse(req.params.id);
  if (!parsed.success) failValidation(parsed);
  const query = validateRequest(erasePlanQuerySchema, req.query ?? {});
  res.json({ ok: true, plan: await planEraseHistoryItem(parsed.data, query) });
}));

router.post('/erase/:id', asyncHandler(async (req, res) => {
  const parsed = historyIdSchema.safeParse(req.params.id);
  if (!parsed.success) failValidation(parsed);
  const body = validateRequest(eraseBodySchema, req.body ?? {});
  if (body.sceneId && !body.musicVideoProjectId) {
    throw new ServerError('A Music Video project is required when targeting a shot.', {
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  }
  const job = await enqueueFalVideoErase(parsed.data, body);
  res.json({ ok: true, job });
}));

export default router;
