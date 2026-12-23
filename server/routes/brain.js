/**
 * Brain API Routes (barrel)
 *
 * Thin assembler over the per-domain sub-routers. Each sub-router owns one
 * brain concern; this file just mounts them under /api/brain. See routes/cos.js
 * for the same pattern.
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { developIdeaSchema, undevelopIdeaSchema } from '../lib/brainValidation.js';
import { developIdea, undevelopIdea } from '../services/brain/developIdea.js';
import captureRoutes from './brainCapture.js';
import crudRoutes from './brainCrud.js';
import ideaProjectRoutes from './brainIdeaProjects.js';
import questionRoutes from './brainQuestion.js';
import settingsRoutes from './brainSettings.js';
import linkRoutes from './brainLinks.js';
import sourceWatchesRoutes from './sourceWatches.js';
import graphRoutes from './brainGraph.js';
import syncRoutes from './brainSync.js';
import dailyLogRoutes from './brainDailyLog.js';
import onThisDayRoutes from './brainOnThisDay.js';
import songbookRoutes from './brainSongbook.js';
import threadRoutes from './brainThreads.js';
import youtubeRoutes from './brainYoutube.js';
import ideaLoomRoutes from './brainIdeaLoom.js';
import ideaWorkbenchRoutes, { assertWorkbenchOperator } from './brainIdeaWorkbench.js';

const router = Router();

// Turn an idea into a project, or a sketch into a mood board, track or Catalog idea too, linked through a thread (#24598, #25740).
router.post('/develop', asyncHandler(async (req, res) => {
  const input = validateRequest(developIdeaSchema, req.body);
  // A sketch can be a private idea draft, so developing one is for the signed-in operator, as reading one is.
  if (!['brain.idea', 'catalog.ingredient'].includes(input.source.kind)) await assertWorkbenchOperator(req);
  res.status(201).json(await developIdea(input));
}));

router.post('/develop/undo', asyncHandler(async (req, res) => {
  res.json(await undevelopIdea(validateRequest(undevelopIdeaSchema, req.body)));
}));

router.use(captureRoutes);
router.use(ideaProjectRoutes);
// Static IdeaLoom routes must mount before brainCrud's `/ideas/:id` route.
router.use(ideaLoomRoutes);
router.use(ideaWorkbenchRoutes);
router.use(crudRoutes);
router.use(questionRoutes);
router.use(settingsRoutes);
router.use(linkRoutes);
router.use('/watches', sourceWatchesRoutes);
router.use(graphRoutes);
router.use(syncRoutes);
router.use(dailyLogRoutes);
router.use(onThisDayRoutes);
router.use('/songbook', songbookRoutes);
router.use('/threads', threadRoutes);
router.use('/youtube', youtubeRoutes);

export default router;
