/**
 * Forge issue listing for a managed app's Issues tab.
 *
 *   GET /:id/issues → { appId, appName, forge, fullName, issues, reason, transient, remedy }
 *
 * Read-only: it shells out to `gh`/`glab` to LIST open issues and nothing more —
 * no claim markers, no labels written, no LLM call. Claiming one goes through the
 * existing `POST /api/cos/tasks/slashdo` (`command: 'next'`, `target: <number>`),
 * which is what keeps the button honest about the app's Work Tracker config.
 */

import { Router } from '../../lib/http/index.js';
import { listAppIssues } from '../../services/appIssues.js';
import { pinAppForkOperation, resolvePinnedForkOperationApp } from '../../services/managedAppRepositories.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { loadApp } from './shared.js';

const router = Router();

// GET /api/apps/:id/issues - Every OPEN issue on the forge this app's git origin
// points at (github.* → gh, gitlab.* → glab). Unlike /work-items — which answers
// "what could /do:next claim?" and filters accordingly — this is the unfiltered
// tracker view the user reads before claiming.
router.get('/:id/issues', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;
  const result = await listAppIssues(app, { interactive: true });
  res.json({ appId: app.id, appName: app.name, ...result });
}));

// Explicitly selected fork scope: verify the writable fork, never change app settings.
router.get('/:id/fork-issues', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;
  const authority = await pinAppForkOperation(app);
  const scopedApp = await resolvePinnedForkOperationApp(app, authority);
  const result = await listAppIssues(scopedApp, { interactive: true });
  res.json({ appId: app.id, appName: app.name, repositoryScope: 'origin', ...result });
}));

// Explicit upstream scope cannot silently fall back after an app policy change.
router.get('/:id/upstream-issues', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;
  if (app.contributionMode !== 'upstream') throw new ServerError('Upstream contribution is not configured for this app.', { status: 409, code: 'CONTRIBUTION_TARGET_UNVERIFIED' });
  const result = await listAppIssues(app, { interactive: true });
  res.json({ appId: app.id, appName: app.name, repositoryScope: 'upstream', ...result });
}));

export default router;
