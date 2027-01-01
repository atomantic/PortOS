/** Explicit operator onboarding preview, local binding and portable PR task. */
import { Router } from '../../lib/http/index.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { requestHasOperatorHostControl } from '../../lib/requestOrigin.js';
import { appOnboardingActionSchema, appOnboardingConfigureSchema, appOnboardingPrSchema } from '../../lib/appValidation.js';
import { claimRepoOperation, endRepoOperation } from '../../services/appOperations.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { getAppById } from '../../services/apps.js';
import { loadApp } from './shared.js';

const router = Router();

function requireOperator(req) {
  if (!requestHasOperatorHostControl(req)) throw new ServerError('Operator access is required for app onboarding.', { status: 403 });
}

function requireSeparateHost(req, plan) {
  if (!plan.host) return;
  const rawHost = req.headers?.host;
  const host = typeof rawHost === 'string' && /^(?:[a-z0-9.-]+|\[::1\])(?::\d+)?$/i.test(rawHost)
    ? URL.parse('http://' + rawHost)?.hostname.toLowerCase().replace(/\.$/, '') : null;
  // An HTTP app on the same host receives non-Secure PortOS cookies even on
  // another port. Only use a separate literal private address when PortOS is
  // being operated via its verified MagicDNS name or local loopback.
  if (!host || host === plan.host || ![plan.dnsName?.toLowerCase(), 'localhost', '127.0.0.1', '[::1]'].includes(host)) {
    throw new ServerError('Open PortOS using its verified MagicDNS hostname or loopback before configuring or verifying private launch. Different ports on one hostname do not isolate cookies.', { status: 409 });
  }
}

async function withOnboardingMutation(req, callback) {
  const app = req.loadedApp;
  const claim = claimRepoOperation(app.repoPath, 'onboarding');
  if (!claim.ok) throw new ServerError(claim.message, { status: 409, code: 'APP_LIFECYCLE_BUSY' });
  try {
    return await maintenance.run('app-operation', claim.resource, async () => {
      const current = await getAppById(app.id);
      if (!current || current.repoPath !== app.repoPath) throw new ServerError('App registration changed. Refresh and retry.', { status: 409 });
      return callback(current);
    });
  } finally {
    endRepoOperation(claim.resource, claim.operation);
  }
}

router.post('/:id/onboarding/preview', loadApp, asyncHandler(async (req, res) => {
  requireOperator(req);
  validateRequest(appOnboardingActionSchema, req.body);
  const { inspectAppOnboarding } = await import('../../services/appOnboarding.js');
  const plan = await inspectAppOnboarding(req.loadedApp);
  requireSeparateHost(req, plan);
  res.json(plan);
}));

router.post('/:id/onboarding/configure', loadApp, asyncHandler(async (req, res) => {
  requireOperator(req);
  const { token } = validateRequest(appOnboardingConfigureSchema, req.body);
  const { inspectAppOnboarding, configureAppOnboarding } = await import('../../services/appOnboarding.js');
  const result = await withOnboardingMutation(req, async app => {
    requireSeparateHost(req, await inspectAppOnboarding(app));
    return configureAppOnboarding(app, token);
  });
  res.json(result);
}));

router.post('/:id/onboarding/verify', loadApp, asyncHandler(async (req, res) => {
  requireOperator(req);
  validateRequest(appOnboardingActionSchema, req.body);
  const { inspectAppOnboarding, verifyAppOnboarding } = await import('../../services/appOnboarding.js');
  res.json(await withOnboardingMutation(req, async app => {
    requireSeparateHost(req, await inspectAppOnboarding(app));
    return verifyAppOnboarding(app);
  }));
}));

router.post('/:id/onboarding/disable', loadApp, asyncHandler(async (req, res) => {
  requireOperator(req);
  validateRequest(appOnboardingActionSchema, req.body);
  const { disableAppOnboarding } = await import('../../services/appOnboarding.js');
  res.json(await withOnboardingMutation(req, disableAppOnboarding));
}));

router.post('/:id/onboarding/prepare-pr', loadApp, asyncHandler(async (req, res) => {
  requireOperator(req);
  const { destination } = validateRequest(appOnboardingPrSchema, req.body);
  const { queueAppOnboardingPr } = await import('../../services/appOnboarding.js');
  res.json(await queueAppOnboardingPr(req.loadedApp, destination));
}));

export default router;
