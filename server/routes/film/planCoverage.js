/**
 * Plan coverage (#25122): the shared, read-only preview and check API Film and Music Video use to suggest and validate camera cuts.
 *
 * Both endpoints are pure functions of the request body: they read no project, write nothing, queue no
 * job and call no provider, so a preview can never spend credits or change the screenplay, authored
 * cuts, approved media or pending work. Applying a plan happens in each editor through its own actions.
 */
import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { emptyQuerySchema } from '../../lib/queryValidation.js';
import { coveragePlanCheckSchema, coveragePlanInputSchema } from '../../lib/video/coveragePlanValidation.js';
import { planCoverage } from '../../lib/video/coveragePlan.js';
import { checkCoveragePlan } from '../../lib/video/coveragePlanCheck.js';

const router = Router();

router.post('/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(coveragePlanInputSchema, req.body);
  const plan = planCoverage(input);
  res.json({ plan, check: checkCoveragePlan(input, plan) });
}));

router.post('/check', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { input, plan } = validateRequest(coveragePlanCheckSchema, req.body);
  res.json(checkCoveragePlan(input, plan));
}));

export default router;
