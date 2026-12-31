/** Explicit user dispatch of a pinned review follow-up for a managed fork's upstream PR. */

import { Router } from '../../lib/http/index.js';
import { z } from '../../lib/schema/index.js';
import { pullRequestParamsSchema } from '../../lib/appValidation.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { queueContributionFollowUp } from '../../services/upstreamContributionFollowUp.js';
import { loadApp } from './shared.js';

const router = Router();
const followUpBodySchema = z.object({ headSha: z.string().length(40).regex(/^[a-f0-9]+$/i).toLowerCase() }).strict();

router.post('/:id/upstream-contributions/:number/follow-up', loadApp, asyncHandler(async (req, res) => {
  const { number } = validateRequest(pullRequestParamsSchema, req.params);
  const { headSha } = validateRequest(followUpBodySchema, req.body);
  const result = await queueContributionFollowUp(req.loadedApp, number, headSha);
  res.status(result.duplicate ? 200 : 202).json(result);
}));

export default router;
