import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { artGuideProposeSchema, previzProposeSchema, shotSheetProposeSchema, storyApplySchema, storyBeatsApplySchema, storyProposeSchema, storySummarySchema } from '../lib/musicVideo/musicVideoStoryValidation.js';
import { applyStory, applyStoryBeats, proposeArtGuides, proposeStory, saveStorySummary, storyContext } from '../services/musicVideo/story.js';
import { proposeShotSheet } from '../services/musicVideo/shots/shotSheetProposals.js';
import { proposePrevizEdit } from '../services/musicVideo/previzProposals.js';

const router = Router();
router.get('/:id/story/context', asyncHandler(async (req, res) => {
  res.json(await storyContext(req.params.id));
}));
router.put('/:id/story/summary', asyncHandler(async (req, res) => {
  res.json(await saveStorySummary(req.params.id, validateRequest(storySummarySchema, req.body)));
}));
router.post('/:id/story/propose', asyncHandler(async (req, res) => {
  res.json(await proposeStory(req.params.id, validateRequest(storyProposeSchema, req.body), { hasHostControl: true }));
}));
router.post('/:id/story/art-guides', asyncHandler(async (req, res) => {
  res.json(await proposeArtGuides(req.params.id, validateRequest(artGuideProposeSchema, req.body), { hasHostControl: true }));
}));
router.post('/:id/shot-sheet/propose', asyncHandler(async (req, res) => {
  res.json(await proposeShotSheet(req.params.id, validateRequest(shotSheetProposeSchema, req.body), { hasHostControl: true }));
}));
// A proposal only: the client saves the parts the director keeps.
router.post('/:id/previz/propose', asyncHandler(async (req, res) => {
  res.json(await proposePrevizEdit(req.params.id, validateRequest(previzProposeSchema, req.body), { hasHostControl: true }));
}));
router.post('/:id/story/apply', asyncHandler(async (req, res) => {
  res.json(await applyStory(req.params.id, validateRequest(storyApplySchema, req.body)));
}));
router.post('/:id/story/beats', asyncHandler(async (req, res) => {
  res.json(await applyStoryBeats(req.params.id, validateRequest(storyBeatsApplySchema, req.body)));
}));
export default router;
