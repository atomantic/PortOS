import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { gettingStartedQuerySchema } from '../lib/queryValidation.js';
import { validateRequest } from '../lib/validateRequest.js';
import { getCapabilitiesSnapshot } from '../services/capabilitiesSnapshot.js';

const router = Router();
router.get('/getting-started', asyncHandler(async (req, res) => {
  const { dashboard } = validateRequest(gettingStartedQuerySchema, req.query);
  const { getGettingStarted } = await import('../services/gettingStarted.js');
  res.set('Cache-Control', 'no-store').json(await getGettingStarted({ dashboard: dashboard === '1' }));
}));
router.get('/', asyncHandler(async (req, res) => {
  res.json(await getCapabilitiesSnapshot());
}));
export default router;
