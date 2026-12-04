/**
 * CoS Task Schedule Routes
 */

import { Router } from '../lib/http/index.js';
import {
  effortUpdateSchema,
  taskDataInputsSchema,
  cosScheduleTriggerBodySchema,
  cosScheduleUnparkBodySchema,
  heldCheckoutRetireBodySchema,
  promptSourceSchema,
  PROMPT_SOURCES,
  scheduleExecutionFieldsSchema,
  scheduleLabelsSchema,
  suggestedAfterSchema,
  maintenanceRunStartSchema,
  maintenanceRunArchiveSchema,
} from '../lib/cos/cosValidation.js';
import * as taskSchedule from '../services/taskSchedule.js';
import { logCosScheduleUpdate } from '../services/userActionScheduleLog.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { limitQuerySchema, parsePagination, paginationQuerySchema, isPaginationRequested, paginateArray } from '../lib/queryValidation.js';
import { assertHostControl } from '../services/authGate.js';
import { autopilotGrantInputSchema, autopilotStandingGrantSchema } from '../lib/musicVideo/routeValidation/autopilot.js';
import { sanitizeTaskMetadata } from '../lib/cos/cosTaskMetadata.js';
import { validateRequest } from '../lib/validateRequest.js';
import { EFFORT_LEVELS } from '../lib/provider/providerModels.js';
import { INTERVAL_TYPES, decodeIntervalType, isCronExpression, isKnownIntervalType } from '../services/taskScheduleConstants.js';
import { normalizeSuggestedAfter, SUGGESTED_AFTER_MAX } from '../lib/scheduleRunOrder.js';
import { findCronExpressionError } from '../lib/cronValidation.js';
import { setMaintenanceRunArchived, updateMaintenanceStep, listMaintenanceRuns, resumeMaintenanceRun, startMaintenanceRun, stopMaintenanceRun } from '../services/maintenanceRun.js';

const router = Router();

const SCHEDULE_FIELDS = ['type', 'autoStart', 'perpetual', 'enabled', 'intervalMs', 'cronExpression', 'providerId', 'model', 'effort', 'executionOptions', 'prompt', 'description', 'labels', 'dataInputs', 'taskMetadata', 'runAfter',
  // Advisory run order — which OTHER scheduled tasks a user should generally run
  // first. Editable and unenforced; `runAfter` above is the enforced gate.
  'suggestedAfter',
  // Perpetual (drain-until-done) recheck cadence: after a perpetual task drains
  // its backlog and parks, it re-probes its work-detector on this cadence.
  // `recheckCron` (5-field) takes precedence over `recheckIntervalMs`.
  'recheckCron', 'recheckIntervalMs',
  // Skip Saturdays and Sundays in the user's timezone. Several task types ship
  // with it on (pr-reviewer, code-reviewer), so the route must accept it or
  // the user can never turn it off.
  'weekdaysOnly',
  // Provenance of the stored prompt ('user' | 'legacy-inferred' | null). An
  // explicit prompt write re-stamps it below in updateTaskInterval, so a body
  // carrying it only matters when the prompt itself is not being changed.
  'promptSource'];

/**
 * Pick only defined values from body for schedule settings updates. `taskType`
 * is the row being written, so a field that must not name itself (the advisory
 * `suggestedAfter`) can be cleaned here rather than again at the call site.
 */
function pickScheduleSettings(body, executionFields, taskType) {
  const settings = {};
  for (const key of SCHEDULE_FIELDS) {
    if (body[key] !== undefined) settings[key] = body[key];
  }
  Object.assign(settings, executionFields);
  if (settings.enabled !== undefined && typeof settings.enabled !== 'boolean') {
    throw new ServerError('enabled must be a boolean', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (settings.autoStart !== undefined && typeof settings.autoStart !== 'boolean') {
    throw new ServerError('autoStart must be a boolean', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (settings.weekdaysOnly !== undefined && typeof settings.weekdaysOnly !== 'boolean') {
    throw new ServerError('weekdaysOnly must be a boolean', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (settings.perpetual !== undefined && typeof settings.perpetual !== 'boolean') {
    throw new ServerError('perpetual must be a boolean', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (settings.type !== undefined) {
    // Reject an unrecognized string outright — decoding it would silently make
    // an unreadable cadence 'on-demand', i.e. quietly stop the task running.
    if (!isKnownIntervalType(settings.type)) {
      throw new ServerError(`type must be one of ${Object.values(INTERVAL_TYPES).join(', ')}`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    // A client still on the previous release (or a peer machine mid-upgrade)
    // may send a retired cadence name. Rewrite it onto the two-variant model
    // rather than 400-ing, so an older UI keeps working through the upgrade.
    const decoded = decodeIntervalType(settings.type, { intervalMs: settings.intervalMs });
    settings.type = decoded.type;
    if (decoded.perpetual && settings.perpetual === undefined) settings.perpetual = true;
    if (decoded.type === INTERVAL_TYPES.CRON && !isCronExpression(settings.cronExpression) && decoded.cronExpression) {
      settings.cronExpression = decoded.cronExpression;
    }
  }
  // Field RANGES, not just the 5-token shape: an out-of-range expression saved
  // on an enabled schedule would be silently dropped by the walker and never
  // fire (#6634).
  if (settings.cronExpression !== undefined && settings.cronExpression !== null) {
    const cronError = findCronExpressionError(settings.cronExpression);
    if (cronError) {
      throw new ServerError(`cronExpression is invalid: ${cronError}`, { status: 400, code: 'VALIDATION_ERROR' });
    }
  }
  if (settings.labels !== undefined) {
    const parsed = scheduleLabelsSchema.safeParse(settings.labels);
    if (!parsed.success) {
      throw new ServerError('labels must be at most 20 non-empty strings of at most 40 characters', { status: 400, code: 'VALIDATION_ERROR' });
    }
    settings.labels = parsed.data;
  }
  if (settings.description !== undefined) {
    if (settings.description !== null && typeof settings.description !== 'string') {
      throw new ServerError('description must be a string or null', { status: 400, code: 'VALIDATION_ERROR' });
    }
    const description = settings.description == null ? '' : settings.description.trim();
    if (description.length > 240) {
      throw new ServerError('description must be 240 characters or fewer', { status: 400, code: 'VALIDATION_ERROR' });
    }
    settings.description = description || null;
  }
  if (settings.intervalMs !== undefined && settings.intervalMs !== null && (typeof settings.intervalMs !== 'number' || settings.intervalMs < 0)) {
    throw new ServerError('intervalMs must be a non-negative number or null', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (settings.recheckIntervalMs !== undefined && settings.recheckIntervalMs !== null && (typeof settings.recheckIntervalMs !== 'number' || settings.recheckIntervalMs < 0)) {
    throw new ServerError('recheckIntervalMs must be a non-negative number or null', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (settings.recheckCron !== undefined && settings.recheckCron !== null) {
    if (typeof settings.recheckCron !== 'string') {
      throw new ServerError('recheckCron must be a cron string or null', { status: 400, code: 'VALIDATION_ERROR' });
    }
    const trimmed = settings.recheckCron.trim();
    // Empty string clears it; otherwise require a 5-field cron expression.
    if (trimmed === '') {
      settings.recheckCron = null;
    } else {
      // An invalid recheck cron does not merely 'not fire' —
      // computePerpetualRecheckAt silently falls back to another cadence — so
      // reject it here with the same shared validator (#6634).
      const recheckError = findCronExpressionError(trimmed);
      if (recheckError) {
        throw new ServerError(`recheckCron is invalid: ${recheckError}`, { status: 400, code: 'VALIDATION_ERROR' });
      }
      settings.recheckCron = trimmed;
    }
  }
  if (settings.taskMetadata !== undefined && settings.taskMetadata !== null) {
    if (typeof settings.taskMetadata !== 'object' || Array.isArray(settings.taskMetadata)) {
      throw new ServerError('taskMetadata must be an object or null', { status: 400, code: 'VALIDATION_ERROR' });
    }
    const sanitized = sanitizeTaskMetadata(settings.taskMetadata);
    if (sanitized === null) {
      throw new ServerError('Invalid taskMetadata: unrecognized keys or values', { status: 400, code: 'VALIDATION_ERROR' });
    }
    settings.taskMetadata = sanitized;
  }
  if (settings.dataInputs !== undefined) {
    const parsed = taskDataInputsSchema.safeParse(settings.dataInputs);
    if (!parsed.success) {
      throw new ServerError('dataInputs must contain only registered task data input ids', { status: 400, code: 'VALIDATION_ERROR' });
    }
    settings.dataInputs = parsed.data;
  }
  if (settings.promptSource !== undefined) {
    const parsed = promptSourceSchema.safeParse(settings.promptSource);
    if (!parsed.success) {
      throw new ServerError(`promptSource must be one of ${PROMPT_SOURCES.join(', ')} or null`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    settings.promptSource = parsed.data ?? null;
  }
  if (settings.effort !== undefined) {
    // The provider picker's "default" is '' on the wire; effortUpdateSchema normalizes it to null (clear).
    const parsed = effortUpdateSchema.safeParse(settings.effort);
    if (!parsed.success) {
      throw new ServerError(`effort must be one of ${EFFORT_LEVELS.join(', ')} or null`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    settings.effort = parsed.data ?? null;
  }
  // Advisory ordering. `normalizeSuggestedAfter` owns the shape rules (self,
  // blanks, duplicates, cap) and why an emptied list stays `[]` rather than
  // becoming null the way `runAfter` does.
  if (settings.suggestedAfter !== undefined) {
    const parsed = suggestedAfterSchema.safeParse(settings.suggestedAfter ?? []);
    if (!parsed.success) {
      throw new ServerError(`suggestedAfter must be at most ${SUGGESTED_AFTER_MAX} task type strings, or null`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    settings.suggestedAfter = normalizeSuggestedAfter(parsed.data, taskType);
  }
  if (settings.runAfter !== undefined && settings.runAfter !== null) {
    if (!Array.isArray(settings.runAfter)) {
      throw new ServerError('runAfter must be an array of task type strings or null', { status: 400, code: 'VALIDATION_ERROR' });
    }
    if (!settings.runAfter.every(v => typeof v === 'string')) {
      throw new ServerError('runAfter entries must be strings', { status: 400, code: 'VALIDATION_ERROR' });
    }
    if (settings.runAfter.length === 0) {
      settings.runAfter = null;
    }
  }
  return settings;
}

// GET /api/cos/schedule - Get full schedule status
router.get('/schedule', asyncHandler(async (req, res) => {
  const { annotateMissingCheckouts } = await import('../services/branchReconcileOutcome.js');
  res.json(await annotateMissingCheckouts(await taskSchedule.getScheduleStatus()));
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

// GET /api/cos/schedule/task/:taskType - Get interval for a task type (unified)
router.get('/schedule/task/:taskType', asyncHandler(async (req, res) => {
  const { taskType } = req.params;
  const interval = await taskSchedule.getTaskInterval(taskType);
  const shouldRun = await taskSchedule.shouldRunTask(taskType);
  res.json({ taskType, interval, shouldRun });
}));

// PUT /api/cos/schedule/task/:taskType - Update interval for a task type (unified)
router.put('/schedule/task/:taskType', asyncHandler(async (req, res) => {
  const { taskType } = req.params;
  const executionFields = validateRequest(scheduleExecutionFieldsSchema, req.body);
  const autopilotInput = req.body.taskMetadata?.musicVideoAutopilot;
  if (taskType === 'music-video-autopilot' && autopilotInput !== undefined) {
    validateRequest(autopilotGrantInputSchema, autopilotInput);
  }
  const settings = pickScheduleSettings(req.body, executionFields, taskType);
  const autopilot = settings.taskMetadata?.musicVideoAutopilot;
  if (taskType === 'music-video-autopilot' && (autopilot?.autoApprove.length || autopilot?.orchestrator)) {
    assertHostControl(req);
    const auth = req.portosAuthContext;
    autopilot.standingGrant = validateRequest(autopilotStandingGrantSchema, {
      authorizedBy: auth.enabled ? { kind: 'session', sessionId: auth.sessionId } : { kind: 'local' },
      authorizedAt: new Date().toISOString(),
    });
  }
  // Filter self-references from runAfter to prevent permanent blocking
  if (Array.isArray(settings.runAfter)) {
    settings.runAfter = settings.runAfter.filter(dep => dep !== taskType);
    if (settings.runAfter.length === 0) settings.runAfter = null;
  }
  const result = await taskSchedule.updateTaskInterval(taskType, settings, { existingOnly: true });
  // The persisted interval is only half of the response the Schedule page
  // needs. `status.nextRunAt` is derived from the cron expression and the
  // user's timezone, so return its post-write value instead of making the
  // client keep the old countdown after a schedule edit.
  const status = await taskSchedule.shouldRunTask(taskType);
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
  const { appId } = validateRequest(heldCheckoutRetireBodySchema.pick({ appId: true }).strict(), req.body);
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
  const body = validateRequest(maintenanceRunStartSchema.pick({ providerId: true, model: true, effort: true, executionOptions: true }), req.body || {});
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
