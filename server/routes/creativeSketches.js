/**
 * Creative sketch routes: list, read, rate and decide on every small creative draft PortOS made,
 * whether it came from a Brain idea, a commission or the Persistent Mind.
 */
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import {
  creativeSketchDecisionSchema, creativeSketchIdSchema, creativeSketchListQuerySchema, creativeSketchRatingSchema,
} from '../lib/creative/creativeSketchValidation.js';
import { decideSketch, deleteCommissionSketch, listSketches, rateSketch, readSketch } from '../services/creativeSketches/store.js';
import { withPictureSizes } from '../services/creativeSketches/pictureSizes.js';
import { assertRevisionFits, withRevisability } from '../services/brain/ideaWorkbench.js';
import { assertWorkbenchOperator } from './brainIdeaWorkbench.js';

const router = Router();

// An idea draft quotes the private note it was made from, so it stays with the signed-in
// operator here as on /api/brain/workbench. Other sketches are open to a delegated agent.
async function openSketch(req) {
  validateRequest(emptyQuerySchema, req.query);
  const { sketchId } = validateRequest(creativeSketchIdSchema, req.params);
  const sketch = await readSketch(sketchId);
  if (sketch.source === 'idea') await assertWorkbenchOperator(req);
  return sketch;
}

const forPage = sketch => sketch.source === 'idea' ? withRevisability(sketch) : sketch;

router.get('/', asyncHandler(async (req, res) => {
  const { status, ...query } = validateRequest(creativeSketchListQuerySchema, req.query);
  if (!query.source || query.source === 'idea') await assertWorkbenchOperator(req);
  res.json(await withPictureSizes(await listSketches({ ...query, ...(status && { statuses: status }) })));
}));

router.get('/:sketchId', asyncHandler(async (req, res) => {
  const [sized] = await withPictureSizes([await openSketch(req)]);
  res.json(forPage(sized));
}));

router.delete('/:sketchId', asyncHandler(async (req, res) => {
  await assertWorkbenchOperator(req);
  validateRequest(emptyQuerySchema, req.query);
  const { sketchId } = validateRequest(creativeSketchIdSchema, req.params);
  res.json(await deleteCommissionSketch(sketchId));
}));

router.post('/:sketchId/rating', asyncHandler(async (req, res) => {
  const { id } = await openSketch(req);
  res.json(await rateSketch(id, validateRequest(creativeSketchRatingSchema, req.body)));
}));

router.post('/:sketchId/decision', asyncHandler(async (req, res) => {
  const { id } = await openSketch(req);
  const decision = validateRequest(creativeSketchDecisionSchema, req.body);
  if (decision.action === 'retry') {
    const { retrySketch } = await import('../services/creativeSketches/sketchSet.js');
    res.json(await retrySketch(id));
    return;
  }
  if (decision.action === 'revise') await assertRevisionFits(id, decision.feedback);
  res.json(forPage(await decideSketch(id, decision)));
}));

export default router;
