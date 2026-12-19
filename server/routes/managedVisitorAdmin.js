import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { visitorCredentialSchema, visitorIdSchema } from '../lib/managedVisitorValidation.js';
import { getManagedVisitorBroker } from '../services/managedVisitors.js';
import { isCrossOrigin } from '../../lib/portosAuthCore.js';
import { validateRequest } from '../lib/validateRequest.js';
import { PEER_AUTH_HEADER } from '../lib/peer/peerHttpClient.js';
import { requestHasOperatorHostControl } from '../lib/requestOrigin.js';

// Owner provisioning lives in its own module so the route-graph scan, which
// keys a module by its router, credits these routes to this mount alone.
export function createManagedVisitorAdminRoutes(getBroker = getManagedVisitorBroker) {
  const router = Router();
  router.use((req, _res, next) => {
    // Peer credentials do not acquire local owner authority when auth is off.
    if (isCrossOrigin(req) || /^Bearer m[uv]1_/i.test(req.headers.authorization ?? '')
      || req.headers[PEER_AUTH_HEADER.toLowerCase()] !== undefined || !requestHasOperatorHostControl(req)) {
      return next(new ServerError('Visitor credential management requires the owner interface.', { status: 403 }));
    }
    next();
  });
  router.get('/', asyncHandler(async (_req, res) => res.json({ credentials: await getBroker().listCredentials() })));
  router.post('/:appId/credential', asyncHandler(async (req, res) => {
    const id = await validateRequest(visitorIdSchema, req.params.appId), body = await validateRequest(visitorCredentialSchema, req.body);
    res.set('Cache-Control', 'no-store'); res.json(await getBroker().provision(id, body));
  }));
  router.delete('/:appId/credential', asyncHandler(async (req, res) => {
    res.json(await getBroker().revoke(await validateRequest(visitorIdSchema, req.params.appId)));
  }));
  return router;
}

export default createManagedVisitorAdminRoutes();
