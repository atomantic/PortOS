/**
 * Automation optimizer routes.
 *
 *   GET  /automation-optimizer                    → { settings, maintainer, apps, runs }
 *   PUT  /automation-optimizer/settings           → same shape, after the patch
 *   GET  /automation-optimizer/inventory          → what the optimizer agent reads
 *   POST /automation-optimizer/plan               → { run, collisionCount } (agent-facing)
 *   POST /automation-optimizer/runs/:runId/apply  → run (owner applies a review-mode run)
 *   POST /automation-optimizer/runs/:runId/revert → run
 *   POST /automation-optimizer/runs/:runId/dismiss → run
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { optimizerPlanSchema, optimizerRunParamsSchema, optimizerSettingsPatchSchema } from '../lib/automationOptimizerValidation.js';
import {
  applyOptimizerRun,
  buildOptimizerInventory,
  dismissOptimizerRun,
  getOptimizerState,
  revertOptimizerRun,
  submitOptimizerPlan,
  updateOptimizerSettings,
} from '../services/automationOptimizer.js';

const router = Router();

router.get('/automation-optimizer', asyncHandler(async (_req, res) => {
  res.json(await getOptimizerState());
}));

router.put('/automation-optimizer/settings', asyncHandler(async (req, res) => {
  res.json(await updateOptimizerSettings(validateRequest(optimizerSettingsPatchSchema, req.body)));
}));

router.get('/automation-optimizer/inventory', asyncHandler(async (_req, res) => {
  res.json(await buildOptimizerInventory());
}));

router.post('/automation-optimizer/plan', asyncHandler(async (req, res) => {
  res.json(await submitOptimizerPlan(validateRequest(optimizerPlanSchema, req.body)));
}));

router.post('/automation-optimizer/runs/:runId/apply', asyncHandler(async (req, res) => {
  const { runId } = validateRequest(optimizerRunParamsSchema, req.params);
  res.json(await applyOptimizerRun(runId));
}));

router.post('/automation-optimizer/runs/:runId/revert', asyncHandler(async (req, res) => {
  const { runId } = validateRequest(optimizerRunParamsSchema, req.params);
  res.json(await revertOptimizerRun(runId));
}));

router.post('/automation-optimizer/runs/:runId/dismiss', asyncHandler(async (req, res) => {
  const { runId } = validateRequest(optimizerRunParamsSchema, req.params);
  res.json(await dismissOptimizerRun(runId));
}));

export default router;
