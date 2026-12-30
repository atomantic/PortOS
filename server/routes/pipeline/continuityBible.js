/**
 * Pipeline continuity-bible routes (#1305) — established-facts ledger for a
 * series, auto-seeded from canon and learned from prose. Read the stored
 * ledger, kick off a (re)generation with SSE progress, probe/cancel a run.
 */

import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { manuscriptAnalysisGenerateSchema } from '../../lib/pipeline/pipelineManuscriptValidation.js';
import * as seriesSvc from '../../services/pipeline/series.js';
import * as continuityBible from '../../services/pipeline/continuityBible.js';
import { mapServiceError, mountSeriesSseRoutes } from './shared.js';

const router = Router();

// The stored ledger (facts) with a `stale` flag.
router.get('/series/:id/continuity-bible', asyncHandler(async (req, res) => {
  await seriesSvc.getSeries(req.params.id).catch((err) => { throw mapServiceError(err); });
  res.json(await continuityBible.getContinuityBible(req.params.id));
}));

// (Re)generate — seed from canon + extract from the whole manuscript, progress via SSE.
mountSeriesSseRoutes(router, {
  basePath: '/series/:id/continuity-bible/generate',
  schema: manuscriptAnalysisGenerateSchema,
  start: continuityBible.startContinuityBibleRun,
  attach: continuityBible.attachClient,
  isActive: continuityBible.isContinuityBibleActive,
  cancel: continuityBible.cancelContinuityBible,
  notActiveMessage: 'No active continuity-bible run for this series',
});

export default router;
