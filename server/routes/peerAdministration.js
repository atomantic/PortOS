import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import {
  peerAdminPreflightSchema, peerAdminPlanSchema, peerAdminReceiptSchema, peerExecutionPreflightSchema, peerExecutionDispatchSchema, peerExecutionStatusSchema,
} from '../lib/peerAdminValidation.js';
import {
  createPeerAdminPreflight,
  createPeerAdminPlan, getPeerAdminPlan, rejectPeerAdminExecution,
} from '../services/peer/peerAdministration.js';

const router = Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.post('/preflight', asyncHandler(async (req, res) => {
  const input = validateRequest(peerAdminPreflightSchema, req.body);
  res.json(await createPeerAdminPreflight(req, input));
}));
router.post('/plans', asyncHandler(async (req, res) => {
  const input = validateRequest(peerAdminPlanSchema, req.body);
  // A plan is a preview, not accepted/queued work: deliberately HTTP 200.
  res.json(await createPeerAdminPlan(req, input));
}));
router.post('/receipt', asyncHandler(async (req, res) => {
  const { requestId } = validateRequest(peerAdminReceiptSchema, req.body);
  res.json(await getPeerAdminPlan(req, requestId));
}));
router.post('/execute', asyncHandler(async (req, _res) => {
  const { requestId } = validateRequest(peerAdminReceiptSchema, req.body);
  await rejectPeerAdminExecution(req, requestId);
}));
router.post('/execution/preflight', asyncHandler(async (req, res) => {
  const input = validateRequest(peerExecutionPreflightSchema, req.body);
  const { peerExecutionRuntime } = await import('../services/peer/peerExecutionRuntime.js');
  res.json(await (await peerExecutionRuntime()).preflight(req, input));
}));
router.post('/execution/dispatch', asyncHandler(async (req, res) => {
  const input = validateRequest(peerExecutionDispatchSchema, req.body);
  const { peerExecutionRuntime } = await import('../services/peer/peerExecutionRuntime.js');
  res.status(202).json(await (await peerExecutionRuntime()).dispatch(req, input));
}));
router.post('/execution/status', asyncHandler(async (req, res) => {
  const input = validateRequest(peerExecutionStatusSchema, req.body);
  const { peerExecutionRuntime } = await import('../services/peer/peerExecutionRuntime.js');
  res.json(await (await peerExecutionRuntime()).status(req, input));
}));
export default router;
