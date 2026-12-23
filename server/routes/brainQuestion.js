/** Today's Brain question and every stale project; answers go through the Review Queue (`brain-question:<id>`), where the question also shows. */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { getDailyQuestion, listStaleProjects } from '../services/brain/brainQuestion.js';

const router = Router();

router.get('/question', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const [question, staleProjects] = await Promise.all([getDailyQuestion(), listStaleProjects()]);
  res.json({ question, staleProjects });
}));

export default router;
