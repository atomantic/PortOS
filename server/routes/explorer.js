/**
 * Concept Explorer routes (Create → Explorer): write variation lines, queue a
 * round of image options, and read the board of starting points or the whole
 * tree an image belongs to. Lineage lives on gallery sidecars, so the tree is
 * a view of media history.
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import {
  exploreBoardQuerySchema, exploreRoundSchema, exploreTreeParamsSchema, exploreVariationsSchema,
} from '../lib/conceptExplorer/conceptExplorerValidation.js';

// The service reaches the DB, the prompt runner and the media queue; it loads on first request.
const explorer = () => import('../services/conceptExplorer/conceptExplorer.js');

const router = Router();

router.get('/board', asyncHandler(async (req, res) => {
  const page = validateRequest(exploreBoardQuerySchema, req.query);
  res.json(await (await explorer()).listExploreBoard(page));
}));

router.get('/tree/:filename', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { filename } = validateRequest(exploreTreeParamsSchema, req.params);
  res.json(await (await explorer()).getExploreTree(filename));
}));

router.post('/variations', asyncHandler(async (req, res) => {
  const body = validateRequest(exploreVariationsSchema, req.body);
  res.json(await (await explorer()).writeExploreVariations(body));
}));

router.post('/rounds/compose', asyncHandler(async (req, res) => {
  const body = validateRequest(exploreRoundSchema, req.body);
  res.json(await (await explorer()).startExploreRound(body, { preview: true }));
}));

router.post('/rounds', asyncHandler(async (req, res) => {
  const body = validateRequest(exploreRoundSchema, req.body);
  res.status(202).json(await (await explorer()).startExploreRound(body));
}));

export default router;
