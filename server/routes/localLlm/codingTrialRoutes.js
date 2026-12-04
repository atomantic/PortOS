/** Operator endpoints for running and comparing the fixed local coding suite. */

import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { codingTrialCancelSchema, codingTrialStartSchema } from '../../lib/codingTrialValidation.js';
import { emitToOperatorsOn } from '../../services/socketIo.js';

const router = Router();
const service = () => import('../../services/codingTrials.js');

router.get('/coding-trials', asyncHandler(async (_req, res) => {
  const { getCodingTrials } = await service();
  res.json(await getCodingTrials());
}));

router.post('/coding-trials', asyncHandler(async (req, res) => {
  const { presets, passes } = validateRequest(codingTrialStartSchema, req.body);
  const { startCodingTrials } = await service();
  const io = req.app.get('io');
  const run = await startCodingTrials(presets, (snapshot) => emitToOperatorsOn(io, 'localLlm:coding-trials:changed', snapshot), { passes });
  res.status(202).json(run);
}));

router.post('/coding-trials/cancel', asyncHandler(async (req, res) => {
  const { id } = validateRequest(codingTrialCancelSchema, req.body);
  const { cancelCodingTrials } = await service();
  res.json(cancelCodingTrials(id));
}));

export default router;
