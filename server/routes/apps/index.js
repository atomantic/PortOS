/**
 * Apps Routes — assembled from domain-focused sub-routers, all mounted at the
 * same `/api/apps` base (mirrors the pipeline sub-router pattern). Splitting the
 * former ~1,380-line single file into these domains preserves the exact
 * `/api/apps` contract, the shared `loadApp` middleware, and the centralized
 * error behavior (every handler still throws `ServerError` to the middleware).
 *
 *   crud       — GET/POST/PUT/DELETE /, /:id, archive/unarchive, status enrichment
 *   lifecycle  — PM2 start/stop/restart, update, build, status, logs, refresh-config
 *   viteTls    — upgrade-tls, vite-host-check, fix-vite-hosts (config repair)
 *   xcode      — xcode-scripts/install
 *   icons      — icon serving + detection
 *   taskTypes  — per-app task-type overrides, work-tracker
 *   forgeBatch — cross-app GET /pull-requests and /issues for App Maintenance (mounted first)
 *   gitCheckouts — cross-app GET /git-checkouts and /:id/git-checkout for App Maintenance Git tab (mounted before crud)
 *   issues     — open GitHub/GitLab issues for the Issues tab
 *   pullRequests — open GitHub/GitLab PRs/MRs and review-loop actions
 *   upstreamScreen — safety check of an upstream repository, and the operator's decisions on it
 *   forgeAuth  — repair a forge token's missing OAuth scope via `gh auth refresh`
 *   launch     — open-editor, open-folder, open-xcode
 *   documents  — planning-doc read/list/commit
 *   agents     — recent CoS agent history
 *   repositorySources — checkout origin/upstream status and fork synchronization
 *   scopeAdherence — advisory PRD/GOALS alignment score for one issue or PR
 *
 * Route ordering is safe across sub-routers: every param route is either the
 * single-segment `/:id` or a deeper `/:id/...`, and the static routes
 * (`/bulk-task-type/:taskType`) differ from `/:id` by method or
 * segment count, so no sub-router can shadow another's routes. The only
 * order-sensitive pair (`/:id/task-types/all` before `/:id/task-types/:taskType`)
 * lives entirely inside `taskTypes.js`.
 */

import { Router } from '../../lib/http/index.js';
import crudRoutes from './crud.js';
import lifecycleRoutes from './lifecycle.js';
import setupRoutes from './setup.js';
import onboardingRoutes from './onboarding.js';
import viteTlsRoutes from './viteTls.js';
import xcodeRoutes from './xcode.js';
import iconRoutes from './icons.js';
import taskTypeRoutes from './taskTypes.js';
import forgeBatchRoutes from './forgeBatch.js';
import gitCheckoutsRoutes from './gitCheckouts.js';
import issueRoutes from './issues.js';
import pullRequestRoutes from './pullRequests.js';
import upstreamContributionRoutes from './upstreamContributions.js';
import upstreamScreenRoutes from './upstreamScreen.js';
import upstreamContributionFollowUpRoutes from './upstreamContributionFollowUp.js';
import forgeAuthRoutes from './forgeAuth.js';
import launchRoutes from './launch.js';
import launchVideoRoutes from './launchVideos.js';
import documentRoutes from './documents.js';
import agentRoutes from './agents.js';
import spriteBindingRoutes from './spriteBindings.js';
import repositorySourceRoutes from './repositorySources.js';
import scopeAdherenceRoutes from './scopeAdherence.js';

const router = Router();

// Before crud: its `GET /:id` would claim `/pull-requests`, `/issues` and `/git-checkouts` as app ids.
router.use(forgeBatchRoutes);
router.use(gitCheckoutsRoutes);
router.use(crudRoutes);
router.use(lifecycleRoutes);
router.use(setupRoutes);
router.use(onboardingRoutes);
router.use(viteTlsRoutes);
router.use(xcodeRoutes);
router.use(iconRoutes);
router.use(taskTypeRoutes);
router.use(issueRoutes);
router.use(pullRequestRoutes);
router.use(upstreamContributionRoutes);
router.use(upstreamScreenRoutes);
router.use(upstreamContributionFollowUpRoutes);
router.use(forgeAuthRoutes);
router.use(launchRoutes);
router.use(launchVideoRoutes);
router.use(documentRoutes);
router.use(agentRoutes);
router.use(spriteBindingRoutes);
router.use(repositorySourceRoutes);
router.use(scopeAdherenceRoutes);

export default router;
