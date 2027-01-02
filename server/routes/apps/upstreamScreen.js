/**
 * Safety check of an upstream repository before agents run in it.
 *
 *   GET  /:id/upstream-screen       → the last result since PortOS started, or null
 *   POST /:id/upstream-screen/check → check the current upstream default branch
 *   POST /:id/upstream-screen/allow → record the operator's decision on named findings
 */

import { Router } from '../../lib/http/index.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { upstreamScreenAllowBodySchema } from '../../lib/appValidation.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { allowUpstreamFindings } from '../../services/apps.js';
import { checkUpstreamRepo, latestUpstreamRepoScreen } from '../../services/upstreamScreening.js';
import { loadApp } from './shared.js';

const router = Router();

const upstreamApp = (req) => {
  if (req.loadedApp.contributionMode !== 'upstream') {
    throw new ServerError('Upstream contribution is not configured for this app.', { status: 409, code: 'CONTRIBUTION_TARGET_UNVERIFIED' });
  }
  return req.loadedApp;
};

router.get('/:id/upstream-screen', loadApp, asyncHandler(async (req, res) => {
  res.json({ result: await latestUpstreamRepoScreen(upstreamApp(req)) });
}));

router.post('/:id/upstream-screen/check', loadApp, asyncHandler(async (req, res) => {
  res.json({ result: await checkUpstreamRepo(upstreamApp(req)) });
}));

router.post('/:id/upstream-screen/allow', loadApp, asyncHandler(async (req, res) => {
  // Any app: an issue someone else filed is checked whatever the contribution mode.
  const app = req.loadedApp;
  const { keys } = validateRequest(upstreamScreenAllowBodySchema, req.body);
  await allowUpstreamFindings(app.id, keys);
  res.json({ result: await latestUpstreamRepoScreen(app) });
}));

export default router;
