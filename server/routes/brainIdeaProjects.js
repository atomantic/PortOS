/** Brain idea-to-project routes: proposed matches between open ideas and finished or running projects, and their refusal. */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { refuseIdeaMatchSchema } from '../lib/brainValidation.js';
import { proposeIdeaMatches, refuseIdeaMatch } from '../services/brain/ideaProjects.js';

const router = Router();

router.get('/idea-matches', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json({ matches: await proposeIdeaMatches() });
}));

router.post('/idea-matches/refuse', asyncHandler(async (req, res) => {
  const { ideaId, projectId } = validateRequest(refuseIdeaMatchSchema, req.body);
  res.json(await refuseIdeaMatch(ideaId, projectId));
}));

export default router;
