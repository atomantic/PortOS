/**
 * Creative sketch routes: list, read, decide and rate every small creative draft PortOS made,
 * whether it came from a Brain idea, a commission or the Persistent Mind.
 */
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { creativeSketchIdSchema, creativeSketchListQuerySchema, creativeSketchRatingSchema } from '../lib/creative/creativeSketchValidation.js';
import { ideaWorkbenchDecisionSchema } from '../lib/ideaWorkbenchValidation.js';
import { decideSketch, listSketches, rateSketch, readSketch } from '../services/creativeSketches/store.js';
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

router.get('/', asyncHandler(async (req, res) => {
  const query = validateRequest(creativeSketchListQuerySchema, req.query);
  if (!query.source || query.source === 'idea') await assertWorkbenchOperator(req);
  res.json(await listSketches(query));
}));

router.get('/:sketchId', asyncHandler(async (req, res) => {
  const sketch = await openSketch(req);
  res.json(sketch.source === 'idea' ? withRevisability(sketch) : sketch);
}));

router.post('/:sketchId/decision', asyncHandler(async (req, res) => {
  const { id } = await openSketch(req);
  const decision = validateRequest(ideaWorkbenchDecisionSchema, req.body);
  if (decision.action === 'revise') await assertRevisionFits(id, decision.feedback);
  res.json(await decideSketch(id, decision));
}));

router.post('/:sketchId/rating', asyncHandler(async (req, res) => {
  const { id } = await openSketch(req);
  res.json(await rateSketch(id, validateRequest(creativeSketchRatingSchema, req.body)));
}));

export default router;
