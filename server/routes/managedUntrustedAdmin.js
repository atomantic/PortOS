import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { managedUntrustedCredentialSchema, managedUntrustedIdSchema } from '../lib/managedUntrustedValidation.js';
import { getManagedUntrustedCredentialStore } from '../services/managedUntrustedCredentials.js';
import { isCrossOrigin } from '../../lib/portosAuthCore.js';
import { validateRequest } from '../lib/validateRequest.js';
import { PEER_AUTH_HEADER } from '../lib/peer/peerHttpClient.js';
import { requestHasOperatorHostControl } from '../lib/requestOrigin.js';

// Owner provisioning for managed untrusted-content credentials, in its own
// module so the route-graph scan credits these routes to this mount alone.
export function createManagedUntrustedAdminRoutes(getStore = getManagedUntrustedCredentialStore) {
  const router = Router();
  router.use((req, _res, next) => {
    // Peer credentials do not acquire local owner authority when auth is off.
    if (isCrossOrigin(req) || /^Bearer m[uv]1_/i.test(req.headers.authorization ?? '')
      || req.headers[PEER_AUTH_HEADER.toLowerCase()] !== undefined || !requestHasOperatorHostControl(req)) {
      return next(new ServerError('Managed credential management requires the owner interface.', { status: 403 }));
    }
    next();
  });
  router.get('/', asyncHandler(async (_req, res) => res.json({ credentials: await getStore().listCredentials() })));
  router.post('/:appId/credential', asyncHandler(async (req, res) => {
    const id = await validateRequest(managedUntrustedIdSchema, req.params.appId);
    const body = await validateRequest(managedUntrustedCredentialSchema, req.body);
    res.set('Cache-Control', 'no-store');
    res.json(await getStore().provision(id, body));
  }));
  router.delete('/:appId/credential', asyncHandler(async (req, res) => {
    res.json(await getStore().revoke(await validateRequest(managedUntrustedIdSchema, req.params.appId)));
  }));
  return router;
}

export default createManagedUntrustedAdminRoutes();
