/** Music Video cuts (#25763): save the current edit under a name, list, restore and delete saved cuts. */
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { musicVideoCutCreateSchema } from '../lib/musicVideo/routeValidation/cuts.js';
import { getProject } from '../services/musicVideo/projects/projects.js';
import { presentProjectForRead } from '../services/musicVideo/projects/projectPresentation.js';
import { withoutReviewHistory } from '../services/musicVideo/projects/withoutReviewHistory.js';

const router = Router();
const service = () => import('../services/musicVideo/cuts/cuts.js');

router.get('/:id/cuts', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json({ cuts: await (await service()).listCuts(req.params.id) });
}));

router.post('/:id/cuts', asyncHandler(async (req, res) => {
  const input = validateRequest(musicVideoCutCreateSchema, req.body);
  res.status(201).json({ cut: await (await service()).saveCut(req.params.id, input) });
}));

router.post('/:id/cuts/:cutId/restore', asyncHandler(async (req, res) => {
  const outcome = await (await service()).restoreCut(req.params.id, req.params.cutId);
  res.json({ ...outcome, project: withoutReviewHistory(await presentProjectForRead(await getProject(req.params.id))) });
}));

router.delete('/:id/cuts/:cutId', asyncHandler(async (req, res) => {
  await (await service()).deleteCut(req.params.id, req.params.cutId);
  res.json({ ok: true });
}));

export default router;
