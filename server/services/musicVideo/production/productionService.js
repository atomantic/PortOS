/**
 * Music Video — server-owned production run (#9066): the orchestrator that advances the run's next step until it must wait.
 *
 * Music Video — server-owned production run (#9066): the orchestrator over the
 * pure checkpoint in production.js, the pool rules in productionPool.js and
 * the browserless scene lanes in productionDispatch.js.
 *
 * `advanceProduction` derives the run's next step from the record and the
 * media queue and keeps taking steps until it has to wait — for generation
 * jobs, or for the auto-review run it handed the finished draft to. The
 * browser is never in the loop: frames, clips and the review's revised
 * sections are all dispatched by the production service, so closing the tab stalls nothing.
 *
 * What moves a run forward:
 *   - the director — Start, Resume;
 *   - completion events of work THIS run put in flight: a take landing on a
 *     scene (`scene-image` / `scene-video`), one of its jobs failing or being
 *     cancelled, and its review run handing out revised sections or ending.
 * Nothing at boot advances a run. A run is pinned to the process that started
 * or resumed it (`processId`), so after a restart its checkpoint loads and
 * late completion events still settle their steps, but nothing is dispatched
 * — and no provider is called — until the director resumes. Advances for one
 * run are coalesced in-process, and every dispatch reserves its step in a
 * serialized write first, so an event arriving mid-step cannot dispatch twice.
 */

import { ServerError } from '../../../lib/errorHandler.js';
import { requireProject } from '../requireProject.js';
import { codeFirstProductionAssets } from '../../../lib/musicVideo/musicVideoMediumPlan.js';
import { withAutopilotCutting } from '../composition/composition.js';
import { PRODUCTION_PROCESS_ID as PROCESS_ID } from '../processPins.js';
import { acceptProductionPilot, assertProductionPilotAcceptable, reserveProductionReview, quoteProductionSpend, assertProductionActive, cancelProductionOnProject, findProductionRun, normalizeProductionPool, remainingProductionGenerations, resumeProductionOnProject, startProductionOnProject, stopProductionOnProject } from './productionRun.js';
import { assertProductionStepOpen, collectableClipStep, liveSlotJob, productionTargets } from './productionPlan.js';
import { reconcileProductionSteps, recheckProductionStep } from './productionSteps.js';
import { assertPoolEligible, poolPricing } from './productionPool.js';
import { advanceProduction, advanceProductionSafely, AUTO_REVIEW_MAX_GENERATIONS } from './productionAdvance.js';
import {
  mutateProjectRecord,
  track,
  short,
  publish,
  deps,
  response,
  liveJobs,
  cancelOwnedJobs,
  runningHere,
  ownedReviewIds,
  logReviewStopFailure,
  stopOwnedReviews,
} from './productionRunContext.js';
import { armJobListeners } from './productionEvents.js';

export {
  __setProductionDepsForTests,
  __settleProductionForTests,
  assertReviewerEligible,
  findFallbackReviewer,
} from './productionRunContext.js';

export function __advanceProductionForTests(projectId, runId) { return advanceProduction(projectId, runId); }

/** Read the newest record at the queue boundary, after provider preparation. */
export async function assertProductionSubmission(projectId, runId, stepKey, input) {
  const project = await requireProject(projectId);
  assertProductionStepOpen(project, runId, stepKey, { ...input, processId: PROCESS_ID });
}

export async function assertProductionContinuation(projectId, runId) {
  const project = await requireProject(projectId);
  const run = assertProductionActive(project, runId, PROCESS_ID);
  if (run.documentCheckpoint && run.documentCheckpoint.directory !== project.composition?.document?.directory) throw new ServerError('The selected document changed since this review began', { status: 409, code: 'COMPOSITION_DRAFT_STALE' });
  return run;
}

export async function chargeProductionReview(projectId, runId, input) {
  await mutateProjectRecord(projectId, (current) => quoteProductionSpend(current, runId, { kind: 'review', costUsd: input.costUsd }));
  return mutateProjectRecord(projectId, (current) => reserveProductionReview(current, runId, { ...input, processId: PROCESS_ID }));
}

function advanceInBackground(projectId, runId) {
  armJobListeners();
  return track(advanceProductionSafely(projectId, runId));
}

// ---- director actions -----------------------------------------------------------

/**
 * A project rendering clips from Supplied song audio binds that into the run's
 * own video routes, so each clip takes its shot's song window and a later
 * settings change cannot alter a running grant. It needs local video. LTX 2.5
 * References binds likewise onto the local video routes (hosted routes render as usual).
 */
function bindSuppliedAudio(pool, project) {
  if (project.videoSettings?.generationMode === 'ltxReferences') {
    return pool.map((route) => (route.kind === 'video' && route.mode === 'local' ? { ...route, references: 'ltx' } : route));
  }
  if (project.videoSettings?.generationMode !== 'suppliedAudio') return pool;
  if (pool.some((route) => route.kind === 'video' && route.mode !== 'local')) {
    throw new ServerError('Supplied song audio needs Local video; remove the other video routes or use Prompt motion', { status: 409, code: 'MUSIC_VIDEO_RENDER_POOL_UNAVAILABLE' });
  }
  return pool.map((route) => (route.kind === 'video' ? { ...route, audio: 'supplied' } : route));
}

/**
 * Start a run (explicit director request). Every pool route must be eligible
 * now. Returns `{ project, run }`; the run advances in the background.
 */
export async function startProduction(projectId, { directive, pool: requested, limits, reviewer, authoring: requestedAuthoring, stopBefore }) {
  const project = await requireProject(projectId);
  if (project.videoSettings?.renderPool && project.videoSettings.renderPool.mode !== 'local') {
    throw new ServerError('Production runs require This Mac until immutable run pools support peer placement', { status: 409, code: 'MUSIC_VIDEO_RENDER_POOL_UNAVAILABLE' });
  }
  const assets = codeFirstProductionAssets(project);
  const authoring = assets ? await deps.resolveAuthoring(requestedAuthoring) : null;
  await deps.assertReviewerEligible(reviewer);
  const pool = bindSuppliedAudio(normalizeProductionPool(requested, { allowEmpty: !!assets }), project);
  await assertPoolEligible(pool, await deps.loadEnv());
  // The autopilot cuts on the song (#9290) unless the director chose how it
  // cuts — set before the run captures its creative-setup basis.
  const out = await mutateProjectRecord(projectId, (current) => startProductionOnProject(withAutopilotCutting(current), {
    directive, pool, limits, reviewer, authoring, processId: PROCESS_ID, pricing: poolPricing(pool, current), stopBefore,
  }));
  console.log(`🎬 Music Video production ${short(out.run.id)} started: ${out.run.pool.length} allowed route(s), ≤${out.run.limits.maxGenerations} generations, ≤${out.run.limits.maxReviewAttempts} reviews`);
  publish(projectId, out.project, out.run, { type: 'started' });
  advanceInBackground(projectId, out.run.id);
  return response(out.project, out.run);
}

/** Check the accepted clips of failed steps again instead of paying for new ones. A shot that changed since then gets a new clip. */
async function collectAcceptedClips(projectId, runId, jobs) {
  const queue = await deps.queue();
  const project = await requireProject(projectId);
  const run = findProductionRun(project, runId);
  for (const { sceneId, videoHistoryId } of productionTargets(project).clip) {
    const step = !videoHistoryId && !liveSlotJob(jobs, projectId, sceneId, 'clip') && collectableClipStep(project, run, sceneId, jobs, queue.canCheckAgain);
    if (!step) continue;
    const { assertMusicVideoRetryCurrent } = await import('../submissionGuards.js');
    const current = await assertMusicVideoRetryCurrent(jobs.find((job) => job.id === step.jobId)).then(() => true, (err) => {
      if (err.status !== 409) throw err;
      return false;
    });
    if (!current) continue;
    // The step waits first: a check can fail at once, and a step that is still failed would not hear of it.
    await mutateProjectRecord(projectId, (latest) => recheckProductionStep(latest, runId, step.key));
    await queue.checkRemoteRequestAgain(step.jobId);
  }
}

/**
 * Resume a run: settle its steps against the queue, re-pin it to this process
 * (optionally raising limits / accepting a changed creative setup / replacing
 * its pool, e.g. a refused video model, #10473), check accepted clips that never
 * arrived again, resume its paused review, and continue. A replacement pool is validated exactly like Start's.
 * Returns `{ project, run }`.
 */
export async function resumeProduction(projectId, runId, { limits, acceptBasis = false, pool: requested, stopBefore, directive, reviewer } = {}) {
  const before = await requireProject(projectId);
  const prior = findProductionRun(before, runId);
  const priorReviewId = prior.reviewRunId;
  if (reviewer) await deps.assertReviewerEligible(reviewer);
  const pool = requested ? bindSuppliedAudio(normalizeProductionPool(requested, { allowEmpty: !!prior.authoring }), before) : null;
  if (pool) await assertPoolEligible(pool, await deps.loadEnv());
  const jobs = await liveJobs();
  await mutateProjectRecord(projectId, (current) => reconcileProductionSteps(current, runId, jobs));
  const out = await mutateProjectRecord(projectId, (current) => resumeProductionOnProject(current, runId, {
    limits, acceptBasis, processId: PROCESS_ID, stopBefore, directive, reviewer, ...(pool ? { pool, pricing: poolPricing(pool, current) } : {}),
  }));
  armJobListeners();
  await collectAcceptedClips(projectId, runId, jobs);
  publish(projectId, out.project, out.run, { type: 'idle' });
  if (pool) console.log(`🎬 Music Video production ${short(runId)} resumed with a replaced pool: ${pool.length} allowed route(s)`);
  if (priorReviewId && !out.run.reviewRunId) {
    const oldReview = before.autoReviews?.find((entry) => entry.id === priorReviewId);
    if (oldReview && ['running', 'stopped', 'limit-reached'].includes(oldReview.status)) await (await deps.autoReview()).cancelAutoReview(projectId, priorReviewId);
  }
  const owned = ownedReviewIds(out.run);
  for (const review of (out.project.autoReviews || []).filter((r) => owned.has(r.id)
    && ['running', 'stopped', 'limit-reached'].includes(r.status))) {
    const { resumeAutoReview } = await deps.autoReview();
    const headroom = Math.min(AUTO_REVIEW_MAX_GENERATIONS, review.usage.generations + remainingProductionGenerations(out.run));
    await resumeAutoReview(projectId, review.id, {
      reviewer,
      limits: {
        maxAttempts: Math.max(review.limits.maxAttempts, out.run.limits.maxReviewAttempts),
        maxGenerations: Math.max(review.limits.maxGenerations, headroom),
      },
    }).catch((err) => console.warn(`⚠️ Music Video production ${short(runId)} could not resume its review: ${err.message}`));
  }
  advanceInBackground(projectId, runId);
  const fresh = await requireProject(projectId);
  return response(fresh, findProductionRun(fresh, runId));
}

/** Stop: nothing new is dispatched and queued owned jobs are cancelled; running ones land. */
export async function stopProduction(projectId, runId) {
  const out = await mutateProjectRecord(projectId, (current) => stopProductionOnProject(current, runId));
  await cancelOwnedJobs(runId);
  await stopOwnedReviews(projectId, out.project, out.run);
  const fresh = await requireProject(projectId);
  const run = findProductionRun(fresh, runId);
  publish(projectId, fresh, run, { type: 'idle' });
  return response(fresh, run);
}

/** Cancel (terminal): every owned job still live is cancelled, and the review with its revision. */
export async function cancelProduction(projectId, runId) {
  const out = await mutateProjectRecord(projectId, (current) => cancelProductionOnProject(current, runId));
  await cancelOwnedJobs(runId, { includeRunning: true });
  if (out.run.finalRender?.jobId) (await deps.render()).cancelRender(out.run.finalRender.jobId);
  const owned = ownedReviewIds(out.run);
  for (const review of (out.project.autoReviews || []).filter((r) => owned.has(r.id) && ['running', 'stopped', 'limit-reached'].includes(r.status))) {
    const { cancelAutoReview } = await deps.autoReview();
    await cancelAutoReview(projectId, review.id).catch((err) => logReviewStopFailure('cancel', projectId, review.id, err));
  }
  const fresh = await requireProject(projectId);
  const run = findProductionRun(fresh, runId);
  publish(projectId, fresh, run, { type: 'idle' });
  return response(fresh, run);
}

/**
 * A director accepts a pilot they watched with audio, whatever the review model
 * said about it. Records `reviewer` on the pilot; nothing is dispatched for a
 * halted run until the director resumes it.
 */
export async function acceptDirectorPilot(projectId, runId, sceneId, { reviewRunId, note, reviewer }) {
  const out = await mutateProjectRecord(projectId, (current) => {
    assertProductionPilotAcceptable(current, runId, sceneId, reviewRunId);
    return acceptProductionPilot(current, runId, sceneId, { by: reviewer, note });
  });
  console.log(`✅ Music Video production ${short(runId)} pilot ${sceneId} accepted by a director`);
  // Other open boards learn of the decision from the run event.
  publish(projectId, out.project, out.run, { type: 'idle' });
  if (runningHere(out.run)) advanceInBackground(projectId, runId);
  return response(out.project, out.run);
}

