import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { upstreamContributionsQuerySchema } from '../../lib/appValidation.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { loadApp } from './shared.js';

const router = Router();

router.get('/:id/upstream-contributions', loadApp, asyncHandler(async (req, res) => {
  const query = validateRequest(upstreamContributionsQuerySchema, req.query);
  const { listAppUpstreamContributions } = await import('../../services/appUpstreamContributions.js');
  res.json(await listAppUpstreamContributions(req.loadedApp, query));
}));

export default router;
