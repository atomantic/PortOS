/**
 * Per-app task-type overrides + read-only work-tracker config resolution.
 *
 *   PUT  /bulk-task-type/:taskType   → { success, appsUpdated }  (all active apps)
 *   GET  /:id/task-types             → { taskTypeOverrides }
 *   GET  /:id/work-tracker           → { tracker info }
 *   GET  /:id/work-items             → { tracker, items, reason }
 *   GET  /:id/claim-reviewers        → { source, reviewers, csv, … }
 *   GET  /:id/quality-schedule                 → { checks, capabilities, plan, busySources }
 *   POST /:id/quality-schedule/preview         → { checks, capabilities, plan, busySources }
 *   POST /:id/quality-schedule/apply           → { success, plan, applied, disabled }
 *   PUT  /:id/task-types/all         → { success, taskTypeOverrides }
 *   PUT  /:id/task-types/:taskType   → { success, taskTypeOverrides }
 *
 * ORDER-SENSITIVE: `/:id/task-types/all` MUST be registered before
 * `/:id/task-types/:taskType`, otherwise `all` is captured as a taskType param.
 */

import { Router } from '../../lib/http/index.js';
import { defaultsQuerySchema, workItemsQuerySchema } from '../../lib/queryValidation.js';
import { logCosScheduleUpdate } from '../../services/userActionScheduleLog.js';
import * as appsService from '../../services/apps.js';
import { qualitySchedulePlanSchema } from '../../lib/cos/cosValidation.js';
import { ISSUE_AUTHOR_FILTERS } from '../../lib/cos/cosTaskMetadata.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { buildQualitySchedulePlan, applyQualitySchedulePlan } from '../../services/appQualitySchedule.js';
import { listWorkItems } from '../../services/workItems.js';
import { resolveClaimWorkMetadata, resolveClaimAuthorFilter, resolveAppClaimReviewers } from '../../services/cos/cosTaskClaimWork.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { SELF_IMPROVEMENT_TASK_TYPES } from '../../services/taskScheduleRegistry.js';
import { loadApp } from './shared.js';
import { appTaskTypeToggleBodySchema, appTaskTypeOverrideBodySchema } from '../../lib/appValidation.js';

const router = Router();

// PUT /api/apps/bulk-task-type/:taskType - Enable/disable a task type for all active apps
router.put('/bulk-task-type/:taskType', asyncHandler(async (req, res) => {
  const { enabled } = validateRequest(appTaskTypeToggleBodySchema, req.body);
  if (!SELF_IMPROVEMENT_TASK_TYPES.includes(req.params.taskType)) {
    throw new ServerError(`Unknown task type '${req.params.taskType}'`, { status: 400, code: 'INVALID_TASK_TYPE' });
  }

  const result = await appsService.bulkUpdateAppTaskTypeOverride(req.params.taskType, { enabled });
  await logCosScheduleUpdate({
    target: req.params.taskType,
    patch: { enabled },
    source: { route: `${req.baseUrl}${req.route?.path ?? ''}`, method: req.method },
    extra: { bulk: true, appsUpdated: result.count },
  });
  console.log(`📋 Bulk ${enabled ? 'enabled' : 'disabled'} task type ${req.params.taskType} for ${result.count} apps`);
  res.json({ success: true, taskType: req.params.taskType, enabled, appsUpdated: result.count });
}));

// GET /api/apps/:id/task-types - Get per-app task type overrides
router.get('/:id/task-types', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;
  const overrides = await appsService.getAppTaskTypeOverrides(app.id);
  res.json({ appId: app.id, appName: app.name, taskTypeOverrides: overrides });
}));

// GET /api/apps/:id/work-tracker - Resolve where this app's autonomous work
// items live (PLAN.md / GitHub / GitLab / JIRA). 'auto' resolves from the git
// origin host; see server/lib/workTracker.js. Read-only — the value itself is
// saved through the generic PUT /api/apps/:id (appUpdateSchema.workTracker).
router.get('/:id/work-tracker', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;
  const info = await appsService.getAppWorkTracker(app.id);
  res.json({ appId: app.id, appName: app.name, ...info });
}));

// GET /api/apps/:id/work-items - The work items a `/do:next` run could claim for
// this app, from whichever tracker it resolves to. Backs the "pick a specific
// item" mode of the app-overview `/do:next` drawer; the agent-picks default needs
// no call. Scanned with the SAME author filter the claim agent will apply
// (`?issueAuthorFilter=` overrides it for the preview) so the list can't advertise
// items the run would then skip. Read-only: no LLM call, no claim markers set.
router.get('/:id/work-items', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;
  const { issueAuthorFilter: requested } = validateRequest(workItemsQuerySchema, req.query);
  const explicit = ISSUE_AUTHOR_FILTERS.includes(requested) ? requested : undefined;
  // `issueExcludeLabels` has no query-param override (unlike the author
  // filter) — the drawer preview always reflects the app's configured value,
  // same as the claim agent will see, so the metadata read always happens.
  const claimMetadata = (await resolveClaimWorkMetadata(app)).metadata;
  const issueAuthorFilter = explicit ?? resolveClaimAuthorFilter(undefined, claimMetadata);
  const issueExcludeLabels = claimMetadata?.issueExcludeLabels ?? [];
  const result = await listWorkItems(app, { issueAuthorFilter, issueExcludeLabels });
  res.json({ appId: app.id, appName: app.name, issueAuthorFilter, ...result });
}));

// GET /api/apps/:id/claim-reviewers - The reviewers a `/do:next` claim will
// ACTUALLY run for this app. Resolved by `resolveAppClaimReviewers`, the same
// function `buildClaimWorkTask` fills the claim prompt's `{reviewers}` token
// from, so a preview cannot report a chain the run won't use.
//
// It exists because the two layers disagree in practice: a claim resolves the
// claim-work task metadata FIRST and only falls back to the install-wide Code
// Review Defaults, so a stale override there ran codex + claude long after the
// user had moved the panel to antigravity — while every reviewer control on
// screen, seeded from `GET /api/code-review/defaults`, showed antigravity.
// `source` names the layer that won so the UI can send the user to the right one.
//
// Read-only: metadata + settings reads, no claim markers, no LLM call.
router.get('/:id/claim-reviewers', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;
  const { overridden, reviewers, usernames, optionalReviewers, reviewerMaxRounds, reviewerModels, reviewerEfforts, csv, prCompletion } =
    await resolveAppClaimReviewers(app);
  // Spelled out rather than spread: `resolveClaimReviewerConfig` also carries
  // `stopMode` / `reviewerApplies`, which a claim flow has no flag string to put
  // them in — publishing them would advertise a contract this route can't keep.
  res.json({
    appId: app.id,
    appName: app.name,
    source: overridden ? 'task-override' : 'defaults',
    prCompletion,
    reviewers,
    usernames,
    optionalReviewers,
    reviewerMaxRounds,
    reviewerModels,
    reviewerEfforts,
    csv
  });
}));

// GET /api/apps/:id/quality-schedule - What the Quality tab's schedule form
// renders from: every audit check with its applicability verdict and current
// cadence, the repository shapes that verdict was derived from, the cron
// expressions the planner has to work around, and the plan the shipped
// defaults produce. Read-only — no LLM call, no schedule write.
router.get('/:id/quality-schedule', loadApp, asyncHandler(async (req, res) => {
  // Seed from the saved overrides so reopening the form shows what Apply wrote;
  // `?defaults=1` is the form's explicit "Reset to defaults".
  res.json(await buildQualitySchedulePlan(req.loadedApp, {}, { hydrate: validateRequest(defaultsQuerySchema, req.query).defaults !== '1' }));
}));

// POST /api/apps/:id/quality-schedule/preview - The same plan for a form the
// user has edited. A POST rather than a query string because the option bag
// carries a per-check delivery map; still a pure read, so it writes nothing.
router.post('/:id/quality-schedule/preview', loadApp, asyncHandler(async (req, res) => {
  const options = validateRequest(qualitySchedulePlanSchema, req.body || {});
  res.json(await buildQualitySchedulePlan(req.loadedApp, options));
}));

// POST /api/apps/:id/quality-schedule/apply - Write the plan as ordinary
// per-app task-type overrides. Every audit type is touched: the ones in the
// plan get their cron and delivery mode, and the ones left out are DISABLED,
// because the form is the whole picture of this app's quality cadence.
router.post('/:id/quality-schedule/apply', loadApp, asyncHandler(async (req, res) => {
  const options = validateRequest(qualitySchedulePlanSchema, req.body || {});
  const result = await applyQualitySchedulePlan(req.loadedApp, options);
  await logCosScheduleUpdate({
    target: req.loadedApp.id,
    patch: options,
    source: { route: `${req.baseUrl}${req.route?.path ?? ''}`, method: req.method },
    extra: { qualityPlan: true, applied: result.applied, disabled: result.disabled },
  });
  res.json({ success: true, ...result });
}));

// PUT /api/apps/:id/task-types/all - Toggle all task types for an app
router.put('/:id/task-types/all', loadApp, asyncHandler(async (req, res) => {
  const { enabled } = validateRequest(appTaskTypeToggleBodySchema, req.body);
  const result = await appsService.toggleAllAppTaskTypes(req.params.id, enabled);
  if (!result) {
    throw new ServerError('App not found', { status: 404, code: 'NOT_FOUND' });
  }
  await logCosScheduleUpdate({
    target: req.params.id,
    patch: { enabled },
    source: { route: `${req.baseUrl}${req.route?.path ?? ''}`, method: req.method },
    extra: { all: true },
  });
  console.log(`📋 ${enabled ? 'Enabled' : 'Disabled'} all task types for ${result.name}`);
  res.json({ success: true, appId: result.id, taskTypeOverrides: result.taskTypeOverrides || {} });
}));

// PUT /api/apps/:id/task-types/:taskType - Update a task type override for an app
router.put('/:id/task-types/:taskType', asyncHandler(async (req, res) => {
  if (!SELF_IMPROVEMENT_TASK_TYPES.includes(req.params.taskType)) {
    throw new ServerError(`Unknown task type '${req.params.taskType}'`, { status: 400, code: 'INVALID_TASK_TYPE' });
  }
  // A null intervalMs inherits the cadence. A null or empty providerId clears the pin.
  // appTaskTypeOverrideBodySchema normalizes interval and sanitizes taskMetadata.
  const { enabled, intervalMs, providerId, model, taskMetadata, interval } =
    validateRequest(appTaskTypeOverrideBodySchema, req.body);

  const override = { enabled, interval, intervalMs, providerId, model, taskMetadata };
  const result = await appsService.updateAppTaskTypeOverride(req.params.id, req.params.taskType, override);
  if (!result) {
    throw new ServerError('App not found', { status: 404, code: 'NOT_FOUND' });
  }
  await logCosScheduleUpdate({
    target: req.params.taskType,
    patch: override,
    source: { route: `${req.baseUrl}${req.route?.path ?? ''}`, method: req.method },
    extra: { appId: result.id },
  });

  const action = typeof enabled === 'boolean' ? (enabled ? 'Enabled' : 'Disabled') : 'Updated interval for';
  console.log(`📋 ${action} task type ${req.params.taskType} for ${result.name}`);
  res.json({ success: true, appId: result.id, taskType: req.params.taskType, enabled, interval, taskTypeOverrides: result.taskTypeOverrides || {} });
}));

export default router;
