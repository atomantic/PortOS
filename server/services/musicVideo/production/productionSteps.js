/** Reserve, settle and reconcile production step accounting. */

import { plateRequirementBasis } from '../../../lib/musicVideo/musicVideoPlateEvidence.js';
import { isNonBlankStr, trimTo } from '../../../lib/textUtils.js';
import { currentPilotPass } from './productionPilot.js';
import {
  mutateRun,
  productionError,
  assertProductionActive,
  poolHasRoute,
  LIVE_STEP,
  routeKey,
  MAX_RUN_STEPS,
  MAX_ERROR_LEN,
  findProductionRun,
  LIVE_JOB,
  RESERVATION_LEASE_MS,
} from './productionRun.js';
import {
  assertProductionPilotRoute,
  terminalRefusal,
  slotSteps,
  pendingStillRepair,
  productionRetryBasis,
  productionProviderBasis,
  productionSceneBasis,
} from './productionPlan.js';

// ---- dispatch accounting ------------------------------------------------------

/**
 * Reserve (and charge) one generation step BEFORE its job is enqueued. Throws
 * 409 when the run is not running in this process, the slot already has a
 * live step (a concurrent advance or a double submit), or a limit would be
 * exceeded — so a job past the budget is refused before it is paid for.
 * `costUsd` is the step's own estimate when the caller can price the scene
 * (a fal take); absent, the route's start-time price applies.
 * Returns `{ project, run, step }`.
 */
export function reserveProductionStep(project, runId, {
  kind, sceneId, revisionId = null, route, rationale = '', processId, costUsd: stepCostUsd = undefined, costModelId = null, plateRepairBasis = null, stillRepair = null,
}, now = new Date().toISOString()) {
  let step = null;
  const out = mutateRun(project, runId, (run) => {
    if (run.status !== 'running') throw productionError(409, 'PRODUCTION_NOT_RUNNING', `This production run is ${run.status}`);
    if (run.processId !== processId) throw productionError(409, 'PRODUCTION_INTERRUPTED', 'The server restarted since this run was started — resume it first');
    assertProductionActive(project, runId, processId);
    if (['frame', 'clip'].includes(kind) && run.pilot
      && (!run.pilot.scenes || (!run.pilot.scenes.some((pilot) => pilot.sceneId === sceneId)
        && !run.pilot.scenes.every((pilot) => currentPilotPass(project, pilot))))) {
      throw productionError(409, 'PRODUCTION_PILOT_REQUIRED', 'Review current pilot evidence before submitting the bulk wave');
    }
    assertProductionPilotRoute(project, run, sceneId, kind, route);
    const author = kind === 'author';
    const plate = kind === 'plate';
    const plateRoute = plate && route?.kind === 'plate' && (!run.reviewer?.providerId || route.mode === run.reviewer.providerId) && (!run.reviewer?.model || route.model === run.reviewer.model);
    const authorRoute = author && run.authoring && route?.kind === 'code' && route.mode === run.authoring.providerId && route.model === run.authoring.model;
    if (!(authorRoute || plateRoute || (!author && !plate && poolHasRoute(run, route)))) throw productionError(409, 'PRODUCTION_ROUTE_NOT_ALLOWED', `${route?.kind} ${route?.mode} is not in this run's allowed pool`);
    if (!author && run.authoring) {
      const medium = project.treatment?.shotDirections?.find((d) => d.sceneId === sceneId)?.medium;
      if ((kind === 'clip' && medium !== 'generated-footage') || (kind === 'frame' && !['still', 'generated-footage'].includes(medium))) throw productionError(409, 'PRODUCTION_MEDIUM_CONFLICT', 'This shot does not permit the requested generation');
    }
    if (terminalRefusal(project, run, sceneId, kind, route)) throw productionError(409, 'PRODUCTION_TERMINAL_REFUSAL', 'This route already refused these inputs; repair them or start a run with a supported route');
    const existing = slotSteps(run, sceneId, kind, revisionId);
    if (existing.some((s) => LIVE_STEP.has(s.status))) {
      throw productionError(409, 'PRODUCTION_STEP_IN_FLIGHT', 'This scene is already generating for the production run', { sceneId });
    }
    if (run.usage.generations >= run.limits.maxGenerations) {
      throw productionError(409, 'PRODUCTION_SPEND_LIMIT', `This production run reached its ${run.limits.maxGenerations}-generation limit`);
    }
    // A scene-specific estimate (a fal take priced by its own length and
    // resolution) wins over the route's flat start-time price.
    const price = stepCostUsd !== undefined ? stepCostUsd : run.pricing?.[routeKey(route)];
    const costUsd = typeof price === 'number' && Number.isFinite(price) && price >= 0 ? price : null;
    if (run.limits.spendCapUsd !== null) {
      if (costUsd === null) throw productionError(409, 'PRODUCTION_COST_UNKNOWN', 'This route has no known price, so the dollar cap cannot bound it');
      if (run.usage.spentUsd + costUsd > run.limits.spendCapUsd + 1e-9) {
        throw productionError(409, 'PRODUCTION_BUDGET_EXHAUSTED', `The next generation would exceed the $${run.limits.spendCapUsd} cap`);
      }
    }
    if (run.steps.length >= MAX_RUN_STEPS) throw productionError(409, 'PRODUCTION_STEP_LIMIT', 'This run recorded its maximum number of steps');
    const scene = (project.scenes || []).find((entry) => entry.sceneId === sceneId);
    // A shot deleted mid-production must refuse cleanly, not fault the run with a TypeError below.
    // Only frame and clip steps are shot-bound: Cast & Sets check-ins key their step by asset, not scene.
    if (!scene && ['frame', 'clip'].includes(kind)) throw productionError(409, 'PRODUCTION_SCENE_MISSING', 'This shot no longer exists in the project');
    if (stillRepair && (kind !== 'frame' || pendingStillRepair(scene)?.at !== stillRepair.at || scene.referenceImageId !== stillRepair.replaces)) {
      throw productionError(409, 'PRODUCTION_PLATE_CHANGED', 'The selected frame changed before its repair was reserved');
    }
    // The director can pick a frame after dispatch inspected the scene; a fresh frame is then unpaid-for work.
    if (kind === 'frame' && !stillRepair && !plateRepairBasis && !revisionId && isNonBlankStr(scene?.referenceImageId)) {
      throw productionError(409, 'PRODUCTION_PLATE_CHANGED', 'This shot got a frame before its generation was reserved');
    }
    step = {
      key: `${kind}:${sceneId}:${revisionId || 'base'}:${existing.length + 1}`,
      kind,
      sceneId,
      revisionId,
      route: { kind: route.kind, mode: route.mode, model: route.model || null },
      rationale: trimTo(rationale, MAX_ERROR_LEN) || '',
      costUsd,
      ...(costUsd !== null && isNonBlankStr(costModelId) ? { costModelId: trimTo(costModelId, 200) } : {}),
      ...(['frame', 'clip'].includes(kind) ? { retryBasis: productionRetryBasis(project, sceneId, kind) } : {}),
      ...(['frame', 'clip'].includes(kind) ? { providerBasis: productionProviderBasis(project, kind) } : {}),
      ...(kind === 'clip' && scene?.referenceImageId ? { plateAdmission: { assetId: scene.referenceImageId, basis: plateRequirementBasis(scene, 'start', project) } } : {}),
      ...(plateRepairBasis ? { plateRepairBasis } : {}),
      ...(stillRepair ? { stillRepair } : {}),
      ...(run.authoring && !author ? { submissionBasis: productionSceneBasis(project, sceneId) } : {}),
      ...(run.authoring && kind === 'clip' ? { editInterval: (({ startSec, endSec }) => ({ startSec, endSec }))(scene) } : {}),
      status: 'reserved',
      jobId: null,
      error: null,
      reservedAt: now,
      settledAt: null,
    };
    return {
      usage: { ...run.usage, generations: run.usage.generations + 1, spentUsd: run.usage.spentUsd + (costUsd || 0) },
      steps: [...run.steps, step],
      nextSpend: null,
    };
  }, now);
  return { ...out, step };
}

const refund = (run, step) => ({
  ...run.usage,
  generations: Math.max(0, run.usage.generations - 1),
  spentUsd: Math.max(0, run.usage.spentUsd - (step.costUsd || 0)),
});

/**
 * Settle a step. `queued` links its job; `completed`/`failed`/`canceled` end
 * it; `refused` ends a step whose submission never reached the queue and
 * refunds its charge. Idempotent: a step already in a terminal state is left
 * untouched (duplicate completion events), and only a reserved step can be
 * refused — a charge whose job reached the queue stays spent.
 * Returns `{ project, run, step, changed }`.
 */
export function settleProductionStep(project, runId, stepKey, { status, jobId = null, error = null, errorCode = null, retryBlocked = false }, now = new Date().toISOString()) {
  const run = findProductionRun(project, runId);
  const step = run.steps.find((s) => s.key === stepKey);
  if (!step) return { project, run, step: null, changed: false };
  const allowed = status === 'queued' ? step.status === 'reserved'
    : status === 'refused' ? step.status === 'reserved'
      : LIVE_STEP.has(step.status);
  if (!allowed) return { project, run, step, changed: false };
  const take = step.kind === 'clip' && jobId && ['completed', 'failed'].includes(status)
    && project.scenes.find((scene) => scene.sceneId === step.sceneId)?.takes?.find((entry) => entry.kind === 'video' && entry.jobId === jobId);
  const settled = {
    ...step,
    status,
    jobId: jobId || step.jobId,
    ...(take ? { takeId: take.takeId } : {}),
    error: error ? trimTo(String(error), MAX_ERROR_LEN) : step.error,
    ...(errorCode ? { errorCode: trimTo(String(errorCode), 100) } : {}),
    ...(status === 'refused' && retryBlocked ? { retryBlocked: true } : {}),
    settledAt: status === 'queued' ? null : now,
  };
  const out = mutateRun(project, runId, (r) => ({
    steps: r.steps.map((s) => (s.key === stepKey ? settled : s)),
    ...(status === 'refused' ? { usage: refund(r, step) } : {}),
  }), now);
  return { ...out, step: settled, changed: true };
}

/**
 * Wait again for the job of a failed clip step whose accepted render is checked once more. Nothing is charged: the
 * step paid for that render. Its failure counts again when this check fails too.
 */
export const recheckProductionStep = (project, runId, stepKey, now = new Date().toISOString()) =>
  mutateRun(project, runId, (run) => ({
    retryAcknowledged: (run.retryAcknowledged || []).filter((key) => key !== stepKey),
    steps: run.steps.map((step) => (step.key === stepKey
      ? { ...step, status: 'queued', checks: (step.checks || 0) + 1, error: null, settledAt: null } : step)),
  }), now);

/** The step a media job belongs to (by its tag, then by job id). */
export function stepForJob(run, job) {
  const tag = job?.params?.musicVideo;
  return run.steps.find((s) => (tag?.productionStepKey && s.key === tag.productionStepKey) || (job?.id && s.jobId === job.id)) || null;
}

/**
 * Reconcile the run's live steps against the queue (resume, after a restart):
 * a step whose job is found adopts its state; a reserved step with no job
 * after the lease never reached the queue and is refunded. Returns
 * `{ project, run }`.
 */
export function reconcileProductionSteps(project, runId, jobs = [], nowMs = Date.now(), now = new Date(nowMs).toISOString()) {
  const run = findProductionRun(project, runId);
  let usage = run.usage;
  const steps = run.steps.map((step) => {
    if (!LIVE_STEP.has(step.status)) return step;
    // A direct provider call is not a queue job: after interruption its reserved
    // budget stays spent, and explicit Resume may retry with another charge.
    if (step.kind === 'author' || step.kind === 'plate') return { ...step, status: 'failed', error: 'Provider call interrupted — resume explicitly to retry', settledAt: now };
    const job = (jobs || []).find((j) => (step.jobId && j.id === step.jobId)
      || (j.params?.musicVideo?.productionRunId === runId && j.params.musicVideo.productionStepKey === step.key));
    if (job) {
      if (LIVE_JOB.has(job.status)) return { ...step, status: 'queued', jobId: job.id };
      if (job.status === 'completed') return { ...step, status: 'completed', jobId: job.id, settledAt: now };
      return { ...step, status: job.status === 'canceled' ? 'canceled' : 'failed', jobId: job.id, error: trimTo(String(job.error || job.status), MAX_ERROR_LEN), settledAt: now };
    }
    if (step.status === 'reserved' && nowMs - Date.parse(step.reservedAt) >= RESERVATION_LEASE_MS) {
      usage = refund({ usage }, step);
      return { ...step, status: 'refused', error: 'The submission never reached the queue', settledAt: now };
    }
    // A queued step whose job left the queue's history: the take (if any)
    // already landed; count it settled without guessing the outcome.
    if (step.status === 'queued') return { ...step, status: 'failed', error: 'The job is no longer in the queue history', settledAt: now };
    return step;
  });
  return mutateRun(project, runId, () => ({ steps, usage }), now);
}
