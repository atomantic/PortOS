/**
 * CoS Task Schedule Routes
 */

import { Router } from '../lib/http/index.js';
import {
  cosScheduleTriggerBodySchema,
  cosScheduleUnparkBodySchema,
  branchReconcileRefreshBodySchema,
  branchReconcileOutcomesQuerySchema,
  heldCheckoutRetireBodySchema,
  scheduleTaskSettingsSchema,
  maintenanceRunStartSchema,
  maintenanceStepUpdateSchema,
  maintenanceRunArchiveSchema,
} from '../lib/cos/cosValidation.js';
import * as taskSchedule from '../services/taskSchedule.js';
import { logCosScheduleUpdate } from '../services/userActionScheduleLog.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { limitQuerySchema, parsePagination, paginationQuerySchema, isPaginationRequested, paginateArray } from '../lib/queryValidation.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';
import { assertHostControl } from '../services/authGate.js';
import { autopilotStandingGrantSchema } from '../lib/musicVideo/routeValidation/autopilot.js';
import { validateRequest } from '../lib/validateRequest.js';
import { setMaintenanceRunArchived, updateMaintenanceStep, listMaintenanceRuns, resumeMaintenanceRun, startMaintenanceRun, stopMaintenanceRun } from '../services/maintenanceRun.js';

const router = Router();

// GET /api/cos/schedule - Get full schedule status
router.get('/schedule', asyncHandler(async (req, res) => {
  const { annotateMissingCheckouts, compactBranchReconcileOutcomes } = await import('../services/branchReconcileOutcome.js');
  // Read-only and compact: prompt bodies and checkout inventories load on demand.
  // Checkout presence annotation spawns host fs/git probes: operator and delegated callers only (#24475).
  const status = await taskSchedule.getScheduleStatus();
  res.json(compactBranchReconcileOutcomes(requestHasHostControl(req) ? await annotateMissingCheckouts(status) : status));
}));

// GET /api/cos/schedule/branch-reconcile[?appId=] - full per-app checkout inventories
router.get('/schedule/branch-reconcile', asyncHandler(async (req, res) => {
  const { appId } = validateRequest(branchReconcileOutcomesQuerySchema, req.query);
  const { getBranchReconcileOutcomes } = await import('../services/branchReconcileOutcome.js');
  res.json({ outcomes: await getBranchReconcileOutcomes({ appId }) });
}));

// GET /api/cos/schedule/task/:taskType/prompt - prompt bodies the list payload omits
router.get('/schedule/task/:taskType/prompt', asyncHandler(async (req, res) => {
  const detail = await taskSchedule.getTaskPromptDetail(req.params.taskType);
  if (!detail) throw new ServerError('Task type not found', { status: 404, code: 'TASK_TYPE_NOT_FOUND' });
  res.json(detail);
}));

// GET /api/cos/upcoming - Get upcoming tasks preview
router.get('/upcoming', asyncHandler(async (req, res) => {
  const { limit } = parsePagination(validateRequest(limitQuerySchema, req.query), { defaultLimit: 10, maxLimit: 500 });
  // getUpcomingTasks now rejects (rather than returning a partial []) when an
  // app inventory/override/readiness read fails (#7527) — surface that as a
  // real failure instead of a misleading 200 with incomplete deadlines.
  const upcoming = await taskSchedule.getUpcomingTasks(limit).catch((err) => {
    throw new ServerError(`Upcoming tasks unavailable: ${err?.message || err}`, {
      status: 503,
      code: 'UPCOMING_TASKS_UNAVAILABLE'
    });
  });
  res.json(upcoming);
}));

// PUT /api/cos/schedule/task/:taskType - Update interval for a task type (unified)
router.put('/schedule/task/:taskType', asyncHandler(async (req, res) => {
  const { taskType } = req.params;
  const settings = validateRequest(scheduleTaskSettingsSchema(taskType), req.body);
  const autopilot = settings.taskMetadata?.musicVideoAutopilot;
  if (taskType === 'music-video-autopilot' && (autopilot?.autoApprove.length || autopilot?.orchestrator)) {
    assertHostControl(req);
    const auth = req.portosAuthContext;
    autopilot.standingGrant = validateRequest(autopilotStandingGrantSchema, {
      authorizedBy: auth.enabled ? { kind: 'session', sessionId: auth.sessionId } : { kind: 'local' },
      authorizedAt: new Date().toISOString(),
    });
  }
  const result = await taskSchedule.updateTaskInterval(taskType, settings, { existingOnly: true });
  // The persisted interval is only half of the response the Schedule page
  // needs. `status.nextRunAt` is derived from the cron expression and the
  // user's timezone, so return its post-write value instead of making the
  // client keep the old countdown after a schedule edit.
  const hasActiveTask = await taskSchedule.loadActiveTypeCheck();
  const verdict = await taskSchedule.shouldRunTask(taskType, null, { hasActiveTask });
  // The same status the schedule read shows, or a save would flip the card back.
  const status = await taskSchedule.viewedScheduleStatus(taskType, result, verdict, { hasActiveTask });
  await logCosScheduleUpdate({
    target: taskType,
    patch: settings,
    source: { route: `${req.baseUrl}${req.route?.path ?? ''}`, method: req.method },
  });
  res.json({ success: true, taskType, interval: result, status });
}));

// POST /api/cos/schedule/task/:taskType/unpark - Clear one failure park without running it
router.post('/schedule/task/:taskType/unpark', asyncHandler(async (req, res) => {
  const { taskType } = req.params;
  const { appId = null } = validateRequest(cosScheduleUnparkBodySchema, req.body ?? {});
  const unparked = await taskSchedule.clearTaskTypeFailurePark(taskType, appId || null);
  if (unparked) {
    await logCosScheduleUpdate({
      target: taskType,
      patch: { unpark: appId || 'global' },
      source: { route: `${req.baseUrl}${req.route?.path ?? ''}`, method: req.method },
    });
  }
  res.json({ success: true, taskType, appId: appId || null, unparked });
}));

// POST /api/cos/schedule/trigger - Trigger an on-demand task
router.post('/schedule/trigger', asyncHandler(async (req, res) => {
  const {
    taskType, appId, provider, model, effort, executionOptions, targetModels, targetPullRequest,
  } = validateRequest(cosScheduleTriggerBodySchema, req.body);

  const request = await taskSchedule.triggerOnDemandTask(taskType, appId, {
    provider,
    model,
    effort,
    executionOptions,
    targetModels: targetModels ?? null,
    targetPullRequest,
  });
  if (request?.error) {
    throw new ServerError(request.error, { status: 409, code: 'TRIGGER_REJECTED' });
  }
  res.json({ success: true, request });
}));

// Scan without changing Git state or scheduling provider work.
router.post('/schedule/branch-reconcile/refresh', asyncHandler(async (req, res) => {
  const { appId } = validateRequest(branchReconcileRefreshBodySchema, req.body);
  const { refreshBranchReconcileInventory } = await import('../services/branchReconcileRefresh.js');
  res.json(await refreshBranchReconcileInventory(appId));
}));

const refuseRetirement = result => {
  throw new ServerError(`Checkout kept: ${result.reason}`, {
    status: result.reason === 'app-not-found' ? 404 : 409, code: 'CHECKOUT_RETIREMENT_REFUSED', context: { reason: result.reason },
  });
};

// POST /api/cos/schedule/branch-reconcile/checkouts/retire - single-step retirement of
// one held checkout from the last branch-reconcile inventory (#12002, #16016)
router.post('/schedule/branch-reconcile/checkouts/retire', asyncHandler(async (req, res) => {
  const { appId, ...release } = validateRequest(heldCheckoutRetireBodySchema, req.body);
  const { retireInventoriedCheckout } = await import('../services/heldCheckoutRecovery.js');
  const result = await retireInventoriedCheckout({ appId, release });
  if (!result.ok) refuseRetirement(result);
  res.json(result);
}));

// POST /api/cos/schedule/branch-reconcile/checkouts/retire-superseded - a person's
// explicit "Back up and retire" of a dirty checkout whose edits a fresh SUPERSEDED
// verdict covers (#21425). The backup is written before removal.
router.post('/schedule/branch-reconcile/checkouts/retire-superseded', asyncHandler(async (req, res) => {
  const { appId, ...release } = validateRequest(heldCheckoutRetireBodySchema, req.body);
  const { retireInventoriedCheckout } = await import('../services/heldCheckoutRecovery.js');
  const result = await retireInventoriedCheckout({ appId, release, superseded: true });
  if (!result.ok) refuseRetirement(result);
  res.json(result);
}));

// Manual maintenance runs — the Schedule tab's "Run maintenance now"; see
// services/maintenanceRun.js for why this is not a quota burn.
router.get('/schedule/maintenance-runs', asyncHandler(async (req, res) => {
  const page = validateRequest(paginationQuerySchema, req.query);
  const runs = await listMaintenanceRuns();
  if (!isPaginationRequested(page)) return res.json({ runs });
  res.json(paginateArray(runs, page, { maxLimit: 500 }));
}));

router.post('/schedule/maintenance-runs', asyncHandler(async (req, res) => {
  const body = validateRequest(maintenanceRunStartSchema, req.body || {});
  res.status(201).json(await startMaintenanceRun(body));
}));

router.patch('/schedule/maintenance-runs/:id/steps/:stepId', asyncHandler(async (req, res) => {
  const body = validateRequest(maintenanceStepUpdateSchema, req.body || {});
  const run = await updateMaintenanceStep(req.params.id, req.params.stepId, body);
  if (!run) throw new ServerError('Maintenance run or stage not found', { status: 404 });
  res.json({ run });
}));

router.patch('/schedule/maintenance-runs/:id/archive', asyncHandler(async (req, res) => {
  const body = validateRequest(maintenanceRunArchiveSchema, req.body || {});
  const run = await setMaintenanceRunArchived(req.params.id, body);
  if (!run) throw new ServerError('Maintenance run not found for this app', { status: 404, code: 'NOT_FOUND' });
  res.json({ run });
}));

router.post('/schedule/maintenance-runs/:id/stop', asyncHandler(async (req, res) => {
  const run = await stopMaintenanceRun(req.params.id);
  if (!run) throw new ServerError('Maintenance run not found', { status: 404, code: 'NOT_FOUND' });
  res.json({ run });
}));

router.post('/schedule/maintenance-runs/:id/resume', asyncHandler(async (req, res) => {
  const resumed = await resumeMaintenanceRun(req.params.id);
  if (!resumed) throw new ServerError('Maintenance run not found', { status: 404, code: 'NOT_FOUND' });
  res.json(resumed);
}));

export default router;
