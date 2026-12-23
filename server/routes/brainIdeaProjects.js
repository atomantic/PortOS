/** Brain idea-to-project routes: ideas to start a project from, and proposed matches between open ideas and existing projects. */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { ideaSuggestionsQuerySchema, refuseIdeaMatchSchema } from '../lib/brainValidation.js';
import { proposeIdeaMatches, refuseIdeaMatch } from '../services/brain/ideaProjects.js';
import { suggestIdeas } from '../services/brain/ideaSuggestions.js';

const router = Router();

router.get('/idea-matches', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json({ matches: await proposeIdeaMatches() });
}));

router.post('/idea-matches/refuse', asyncHandler(async (req, res) => {
  const { ideaId, projectId } = validateRequest(refuseIdeaMatchSchema, req.body);
  res.json(await refuseIdeaMatch(ideaId, projectId));
}));

router.get('/idea-suggestions', asyncHandler(async (req, res) => {
  res.json({ ideas: await suggestIdeas(validateRequest(ideaSuggestionsQuerySchema, req.query)) });
}));

export default router;
