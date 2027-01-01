/**
 * Permission requests raised by live CoS runs. A run's own hook opens and polls its request; only the operator decides.
 */

import { Router } from '../lib/http/index.js';
import { decidePermissionRequestSchema, openPermissionRequestSchema, pollPermissionRequestSchema } from '../lib/cos/cosPermissionValidation.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { requestHasOperatorHostControl } from '../lib/requestOrigin.js';
import { validateRequest } from '../lib/validateRequest.js';
import { decidePermissionRequest, listPermissionRequests, openPermissionRequest, pollPermissionRequest } from '../services/cos/cosPermissionRequests.js';

const router = Router();

router.get('/permission-requests', asyncHandler(async (_req, res) => {
  res.json({ requests: await listPermissionRequests() });
}));

router.post('/permission-requests', asyncHandler(async (req, res) => {
  res.json(await openPermissionRequest(validateRequest(openPermissionRequestSchema, req.body)));
}));

router.post('/permission-requests/:id/poll', asyncHandler(async (req, res) => {
  res.json(await pollPermissionRequest({ ...validateRequest(pollPermissionRequestSchema, req.body), id: req.params.id }));
}));

router.post('/permission-requests/:id/decision', asyncHandler(async (req, res) => {
  // A delegated agent session cannot answer its own request.
  if (!requestHasOperatorHostControl(req)) {
    throw new ServerError('Only the operator can answer a permission request. Open PortOS on this machine, or sign in with the instance password.', { status: 403, code: 'OPERATOR_REQUIRED' });
  }
  res.json(await decidePermissionRequest(req.params.id, validateRequest(decidePermissionRequestSchema, req.body)));
}));

export default router;
