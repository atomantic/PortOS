/**
 * Cross-app forge lists for the App Maintenance page.
 *
 *   GET /pull-requests[?ids=a,b][&refresh=1] → { results: { [appId]: <per-app payload> }, errors: { [appId]: message } }
 *   GET /issues[?ids=a,b][&refresh=1]        → same shape
 *
 * Each `results` entry is exactly what `GET /:id/pull-requests` / `GET /:id/issues`
 * answers (same forge / reason / transient / headline / remedy contract), so a
 * forge that is unreachable for one app stays that app's own row and never fails
 * the batch. The lists come through a short per-app cache with single-flight
 * loading (`?refresh=1` bypasses it) and run with bounded concurrency; the CoS
 * state the PR rows are annotated from is read once per batch.
 *
 * Mounted BEFORE the CRUD router: `/pull-requests` would otherwise be read as
 * an app id by `GET /:id`.
 */

import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { forgeBatchQuerySchema } from '../../lib/queryValidation.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import * as appsService from '../../services/apps.js';
import { listAppIssuesCached } from '../../services/appIssues.js';
import { listAppPullRequestsCached } from '../../services/appPullRequests.js';
import { createActionStateReads, listWithActionState } from './pullRequests.js';

const router = Router();

// Forge CLIs shell out per app; a handful at once keeps a 20+ app install from
// spawning a gh/glab process per app simultaneously.
export const FORGE_BATCH_CONCURRENCY = 4;

async function selectApps(ids) {
  if (ids === undefined) return appsService.getAllApps({ includeArchived: false });
  const apps = await appsService.getAllApps();
  const wanted = new Set(ids.split(',').map(id => id.trim()).filter(Boolean));
  return apps.filter(app => wanted.has(app.id));
}

async function listBatch(req, res, readApp) {
  const { ids, refresh } = validateRequest(forgeBatchQuerySchema, req.query);
  const apps = await selectApps(ids);
  const options = { refresh: refresh === '1' || refresh === 'true' };
  const results = {};
  const errors = {};
  await mapWithConcurrency(apps, FORGE_BATCH_CONCURRENCY, async (app) => {
    const outcome = await readApp(app, options).then(
      payload => ({ payload }),
      err => ({ message: err?.message || 'Request failed' }),
    );
    if (outcome.payload) results[app.id] = { appId: app.id, appName: app.name, ...outcome.payload };
    else errors[app.id] = outcome.message;
  });
  res.json({ results, errors });
}

router.get('/pull-requests', asyncHandler(async (req, res) => {
  const reads = createActionStateReads();
  await listBatch(req, res, async (app, options) => {
    const { result } = await listWithActionState(app, {
      list: () => listAppPullRequestsCached(app, options),
      reads,
      refresh: options.refresh,
      interactive: true,
    });
    return result;
  });
}));

router.get('/issues', asyncHandler((req, res) => listBatch(req, res, (app, options) => listAppIssuesCached(app, options))));

export default router;
