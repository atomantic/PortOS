/**
 * Pipeline reverse-outline routes (#1286) — scene segmentation + plotline
 * tagging for a series' drafted manuscript. Read the stored outline, kick off a
 * (re)generation with SSE progress, probe/cancel an in-flight run.
 */

import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { manuscriptAnalysisGenerateSchema } from '../../lib/pipeline/pipelineManuscriptValidation.js';
import * as seriesSvc from '../../services/pipeline/series.js';
import * as reverseOutline from '../../services/pipeline/reverseOutline.js';
import { mapServiceError, mountSeriesSseRoutes } from './shared.js';

const router = Router();

// The stored outline (scenes + plotlines) with a `stale` flag.
router.get('/series/:id/reverse-outline', asyncHandler(async (req, res) => {
  await seriesSvc.getSeries(req.params.id).catch((err) => { throw mapServiceError(err); });
  res.json(await reverseOutline.getReverseOutline(req.params.id));
}));

// (Re)generate — batch over the whole manuscript, progress via SSE.
mountSeriesSseRoutes(router, {
  basePath: '/series/:id/reverse-outline/generate',
  schema: manuscriptAnalysisGenerateSchema,
  start: reverseOutline.startReverseOutlineRun,
  attach: reverseOutline.attachClient,
  isActive: reverseOutline.isReverseOutlineActive,
  cancel: reverseOutline.cancelReverseOutline,
  notActiveMessage: 'No active reverse-outline run for this series',
});

export default router;
