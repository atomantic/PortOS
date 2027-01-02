/**
 * Cross-app git checkout routes for the App Maintenance Git tab.
 *
 *   GET /git-checkouts[?ids=a,b][&refresh=1] → { results: { [appId]: <checkout> }, errors: { [appId]: message } }
 *   GET /:id/git-checkout[?refresh=1]        → single app checkout payload
 *
 * Mounted BEFORE the CRUD router so `/git-checkouts` is not shadowed by `GET /:id`.
 */

import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { forgeBatchQuerySchema, refreshQuerySchema } from '../../lib/queryValidation.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import * as appsService from '../../services/apps.js';
import { getAppGitCheckoutCached } from '../../services/appGitCheckouts.js';
import { loadApp } from './shared.js';

const router = Router();

export const GIT_BATCH_CONCURRENCY = 4;

async function selectApps(ids) {
  if (ids === undefined) return appsService.getAllApps({ includeArchived: false });
  const apps = await appsService.getAllApps();
  const wanted = new Set(ids.split(',').map((id) => id.trim()).filter(Boolean));
  return apps.filter((app) => wanted.has(app.id));
}

const isTruthyRefresh = (value) => value === '1' || value === 'true';

router.get('/git-checkouts', asyncHandler(async (req, res) => {
  const { ids, refresh } = validateRequest(forgeBatchQuerySchema, req.query);
  const apps = await selectApps(ids);
  const options = { refresh: isTruthyRefresh(refresh) };
  const results = {};
  const errors = {};
  await mapWithConcurrency(apps, GIT_BATCH_CONCURRENCY, async (app) => {
    const outcome = await getAppGitCheckoutCached(app, options).then(
      (payload) => ({ payload }),
      (err) => ({ message: err?.message || 'Request failed' }),
    );
    if (outcome.payload) results[app.id] = outcome.payload;
    else errors[app.id] = outcome.message;
  });
  res.json({ results, errors });
}));

router.get('/:id/git-checkout', loadApp, asyncHandler(async (req, res) => {
  const { refresh } = validateRequest(refreshQuerySchema, req.query);
  res.json(await getAppGitCheckoutCached(req.loadedApp, { refresh: isTruthyRefresh(refresh) }));
}));

export default router;
