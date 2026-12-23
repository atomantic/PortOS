/** Brain idea-to-project routes: ideas to start a project from, and proposed matches between open ideas and existing projects. */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { ideaSuggestionsQuerySchema } from '../lib/brainValidation.js';
import { proposeIdeaMatches } from '../services/brain/ideaProjects.js';
import { suggestIdeas } from '../services/brain/ideaSuggestions.js';

const router = Router();

// A match is answered like the daily question: `brain-question:match:<ideaId>:<target>:<projectId>` in the Review Queue.
router.get('/idea-matches', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json({ matches: await proposeIdeaMatches() });
}));

router.get('/idea-suggestions', asyncHandler(async (req, res) => {
  res.json({ ideas: await suggestIdeas(validateRequest(ideaSuggestionsQuerySchema, req.query)) });
}));

export default router;
