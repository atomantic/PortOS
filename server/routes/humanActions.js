/**
 * Human action plans — schedule steps only the person can take as Brain
 * threads with reminders (see services/humanActions.js).
 *
 * Mounted at /api/human-actions. Agents call POST /plans (via
 * `node scripts/portos-api.js`) to hand the person a dated, explicit step with
 * its ready-to-paste text instead of a chat message they'll lose.
 */

import { listQuerySchema, planKeyParamsSchema } from '../lib/humanActionsValidation.js';
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { humanActionPlanSchema } from '../lib/humanActions.js';
import { cancelHumanActionPlan, listHumanActions, scheduleHumanActionPlan } from '../services/humanActions.js';

const router = Router();

router.get('/', asyncHandler(async (req, res) => {
  const { planKey, includeDone } = validateRequest(listQuerySchema, req.query);
  res.json({ actions: await listHumanActions({ planKey: planKey || null, includeDone: includeDone === 'true' }) });
}));

router.post('/plans', asyncHandler(async (req, res) => {
  const plan = validateRequest(humanActionPlanSchema, req.body ?? {});
  res.status(201).json(await scheduleHumanActionPlan(plan));
}));

router.delete('/plans/:planKey', asyncHandler(async (req, res) => {
  const { planKey } = validateRequest(planKeyParamsSchema, req.params);
  res.json(await cancelHumanActionPlan(planKey));
}));

export default router;
