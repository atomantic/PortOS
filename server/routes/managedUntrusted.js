import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { managedAnalyzeSchema, managedClassifyBatchSchema, managedRepoScanSchema, managedUntrustedIdSchema } from '../lib/managedUntrustedValidation.js';
import * as managedUntrusted from '../services/managedUntrusted.js';

// docs/MANAGED_UNTRUSTED_API.md. `req.managedUntrustedAuth` is set only by the
// auth gate's branch for this namespace (a local, same-origin `mu1_` caller).
export function createManagedUntrustedRoutes(service = managedUntrusted) {
  const router = Router();
  router.use((req, _res, next) => {
    if (!req.managedUntrustedAuth) return next(new ServerError('Managed app credential required.', { status: 401 }));
    next();
  });
  router.get('/status', asyncHandler(async (req, res) => res.json(await service.readinessForApp(req.managedUntrustedAuth))));
  router.post('/analyze', asyncHandler(async (req, res) => {
    const { status, body } = await service.analyzeForApp(req.managedUntrustedAuth, await validateRequest(managedAnalyzeSchema, req.body));
    res.status(status).json(body);
  }));
  router.post('/classify-batch', asyncHandler(async (req, res) => {
    res.json(await service.classifyBatchForApp(req.managedUntrustedAuth, await validateRequest(managedClassifyBatchSchema, req.body)));
  }));
  router.post('/repo-scan', asyncHandler(async (req, res) => {
    res.json(await service.startRepoScanForApp(req.managedUntrustedAuth, await validateRequest(managedRepoScanSchema, req.body)));
  }));
  router.get('/repo-scan/:id', asyncHandler(async (req, res) => {
    res.json(await service.getRepoScanForApp(req.managedUntrustedAuth, await validateRequest(managedUntrustedIdSchema, req.params.id)));
  }));
  return router;
}

export default createManagedUntrustedRoutes();
