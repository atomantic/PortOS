/** Decide the next eligible production operation from the project, run and job state. */

import { plateRequirementBasis, selectedPlatePasses, selectedPlateTake } from '../../../lib/musicVideo/musicVideoPlateEvidence.js';
import { musicVideoDependencyChanges, musicVideoTakeChanges } from '../../../lib/musicVideo/musicVideoDependencies.js';
import { canonicalSnapshotChecksum } from '../../../lib/snapshotChecksum.js';
import { isNonBlankStr } from '../../../lib/textUtils.js';
import { isLayeredComposition, isSelfDrawnLayer, sceneVisualLayer } from '../../../lib/musicVideo/musicVideoLayers.js';
import { isContinuingScene } from '../../../lib/musicVideo/musicVideoSourceTake.js';
import { codeFirstProductionAssets, normalizeMusicVideoProductionPolicy, summarizeMusicVideoMediumPlan } from '../../../lib/musicVideo/musicVideoMediumPlan.js';
import { projectAutoReviews } from './autoReview.js';
import { castAndSetsSettled } from '../cast/castAndSets.js';
import { assertProductionApproval } from '../productionReview.js';
import {
  currentPilotPass,
  pilotClass,
  pilotInputBasis,
  pilotRepair,
  stalePilotSlot,
} from './productionPilot.js';
import { isTransientProviderError } from '../../../lib/provider/providerTransientRetry.js';
import { selectSceneTake } from '../takes.js';
import {
  findProductionRun,
  productionError,
  productionBasisRevision,
  routeKey,
  poolHasRoute,
  LIVE_JOB,
  assertProductionActive,
  mutateRun,
  LIVE_STEP,
  stalePlateReason,
} from './productionRun.js';

/** Final submission guard, called after provider preparation and before queueing. */
export function assertProductionStepOpen(project, runId, stepKey, { sceneId, kind, processId }) {
  const run = findProductionRun(project, runId);
  const step = run.steps.find((entry) => entry.key === stepKey);
  if (step?.kind !== 'checkin') assertProductionApproval(project, 'storyboard');
  if (run.status !== 'running' || run.processId !== processId || !step || step.status !== 'reserved' || step.sceneId !== sceneId
    || JOB_KIND[step.kind] !== kind) {
    throw productionError(409, 'PRODUCTION_STEP_CLOSED', 'The production step was stopped or changed before submission');
  }
  if (productionBasisRevision(project, run.basis.version || 1) !== run.basis.revision) {
    throw productionError(409, 'PRODUCTION_BASIS_CHANGED', 'The production policy or approved plan changed before submission');
  }
  if (['image', 'video'].includes(kind) && run.pilot && (!run.pilot.scenes
    || (!run.pilot.scenes.some((pilot) => pilot.sceneId === sceneId)
      && !run.pilot.scenes.every((pilot) => currentPilotPass(project, pilot))))) {
    throw productionError(409, 'PRODUCTION_PILOT_REQUIRED', 'The pilot evidence changed before bulk submission');
  }
  if (['image', 'video'].includes(kind) && run.pilot?.scenes?.length
    && !run.pilot.scenes.some(pilot => pilot.sceneId === sceneId)) assertProductionApproval(project);
  assertProductionPilotRoute(project, run, sceneId, step.kind, step.route);
  if (normalizeMusicVideoProductionPolicy(project?.productionPolicy).strategy === 'code-first') {
    const plan = summarizeMusicVideoMediumPlan(project);
    const medium = project.treatment?.shotDirections?.find((direction) => direction.sceneId === sceneId)?.medium;
    if (plan.blocked || (kind === 'video' && medium !== 'generated-footage')
      || (kind === 'image' && !['still', 'generated-footage'].includes(medium))) {
      throw productionError(409, 'PRODUCTION_MEDIUM_CONFLICT', 'The approved medium plan or generated-video allowance no longer permits this submission');
    }
    if (kind !== 'code' && step.submissionBasis !== productionSceneBasis(project, sceneId)) throw productionError(409, 'PRODUCTION_BASIS_CHANGED', 'This shot changed while its provider request was being prepared');
  }
  if (kind === 'video' && step.plateAdmission) {
    const scene = project.scenes.find((entry) => entry.sceneId === sceneId);
    if (!scene || scene.referenceImageId !== step.plateAdmission.assetId || plateRequirementBasis(scene, 'start', project) !== step.plateAdmission.basis || !selectedPlatePasses(scene, runId, project)
      || musicVideoTakeChanges(project, scene, selectedPlateTake(scene)).length) throw productionError(409, 'PRODUCTION_PLATE_CHANGED', 'The selected plate or its requirements changed before animation');
  }
  if (kind === 'image' && step.stillRepair) {
    const scene = project.scenes.find((entry) => entry.sceneId === sceneId);
    const repair = pendingStillRepair(scene);
    if (!repair || repair.at !== step.stillRepair.at || repair.replaces !== step.stillRepair.replaces) {
      throw productionError(409, 'PRODUCTION_PLATE_CHANGED', 'The selected frame changed before its repair was submitted');
    }
  }
  if (step.kind === 'frame' && !step.stillRepair && !step.plateRepairBasis && !step.revisionId
    && isNonBlankStr(project.scenes.find((entry) => entry.sceneId === sceneId)?.referenceImageId)) {
    throw productionError(409, 'PRODUCTION_PLATE_CHANGED', 'This shot got a frame before its generation was submitted');
  }
  return step;
}

/** A newly chosen backend or changed operation needs its own passing pilot. */
export function assertProductionPilotRoute(project, run, sceneId, kind, route) {
  if (!['frame', 'clip'].includes(kind) || !run.pilot?.scenes
    || run.pilot.scenes.some((pilot) => pilot.sceneId === sceneId)) return;
  const scene = project.scenes?.find((s) => s.sceneId === sceneId);
  const representative = scene && run.pilot.scenes.find((pilot) => pilot.operation === pilotClass(scene, project));
  const tested = representative && run.steps.findLast((s) => s.sceneId === representative.sceneId && s.kind === kind && s.status === 'completed');
  if (!representative || !currentPilotPass(project, representative) || !tested || routeKey(tested.route) !== routeKey(route)
    || tested.providerBasis !== productionProviderBasis(project, kind)) {
    throw productionError(409, 'PRODUCTION_PILOT_REQUIRED', 'This provider operation has no accepted pilot. Keep the tested route or start a new run to pilot the changed route.');
  }
}

// ---- deriving the next step -------------------------------------------------

const SLOT = Object.freeze({ frame: 'referenceImageId', clip: 'videoHistoryId' });
const JOB_KIND = Object.freeze({ frame: 'image', clip: 'video', author: 'code', plate: 'plate' });

/** A still repair remains pending only while the reviewed frame is selected. */
export const pendingStillRepair = (scene) => (scene?.stillFixes?.pending === true
  && scene.stillFixes.replaces && scene.referenceImageId === scene.stillFixes.replaces ? scene.stillFixes : null);

export const productionSceneBasis = (project, sceneId) => canonicalSnapshotChecksum({
  scene: (project.scenes || []).find((scene) => scene.sceneId === sceneId) || null,
  videoSettings: project.videoSettings || null,
});
export const productionProviderBasis = (project, kind) => canonicalSnapshotChecksum(kind === 'clip'
  ? { videoSettings: project.videoSettings || null }
  : { visualSpec: project.visualSpec || null, styleReferences: project.styleReferences || null });

// A retry is a new provider operation only when its actual inputs changed.
// Take history, review timestamps and UI labels must not clear a terminal refusal.
export const productionRetryBasis = (project, sceneId, kind) => {
  const scene = (project.scenes || []).find((entry) => entry.sceneId === sceneId) || {};
  return canonicalSnapshotChecksum({
    kind,
    framePrompt: scene.framePrompt ?? null,
    prompt: scene.prompt ?? null,
    direction: scene.direction ?? null,
    shotMode: scene.shotMode ?? null,
    startSec: scene.startSec ?? null,
    endSec: scene.endSec ?? null,
    ...(kind === 'clip' ? { referenceImageId: scene.referenceImageId ?? null } : {}),
    concept: project.concept ?? null,
    treatment: project.treatment ?? null,
    sectionIndex: scene.sectionIndex ?? null,
    visualSpec: project.visualSpec ?? null,
    castAndSets: project.castAndSets?.direction?.songMap ?? null,
    lyricCues: kind === 'clip' ? project.lyricCues ?? null : null,
    phrases: kind === 'clip' ? project.phrases ?? null : null,
    audioAnalysis: kind === 'clip' ? project.audioAnalysis ?? null : null,
    styleReferences: project.styleReferences ?? null,
    videoSettings: project.videoSettings ?? null,
  });
};

// With no route given, only a refusal by a route still in the pool counts: a
// resume that swapped that route out (#10473) lets the slot go to the new one.
export const terminalRefusal = (project, run, sceneId, kind, route = null) =>
  run.steps.find((step) => step.sceneId === sceneId && step.kind === kind && step.retryBlocked
    && step.retryBasis === productionRetryBasis(project, sceneId, kind)
    && (route ? routeKey(step.route) === routeKey(route) : poolHasRoute(run, step.route)));

/** The scenes that need a still frame and a clip, per the project's render mode. */
export function productionTargets(project) {
  const assets = codeFirstProductionAssets(project);
  if (assets) {
    const ids = (action) => new Set(assets.steps.filter((step) => step.action === action).map((step) => step.sceneId));
    const frames = ids('generate-image');
    const clips = ids('generate-video');
    const kept = (scene) => !isContinuingScene(scene);
    return {
      frame: project.scenes.filter((scene) => frames.has(scene.sceneId) && kept(scene)),
      clip: project.scenes.filter((scene) => clips.has(scene.sceneId) && kept(scene)),
    };
  }
  const layered = isLayeredComposition(project);
  const scenes = Array.isArray(project?.scenes) ? project.scenes : [];
  return {
    frame: scenes.filter((s) => !isContinuingScene(s) && (sceneVisualLayer(s, { layered }) === 'still' || (!isSelfDrawnLayer(sceneVisualLayer(s, { layered })) && (!s.videoHistoryId || pendingStillRepair(s))))),
    clip: scenes.filter((s) => !isContinuingScene(s) && sceneVisualLayer(s, { layered }) === 'footage'),
  };
}

/** A live media job generating this scene slot — ours, a revision's, or the director's own. */
export function liveSlotJob(jobs, projectId, sceneId, stepKind) {
  return (jobs || []).find((job) => job?.kind === JOB_KIND[stepKind] && LIVE_JOB.has(job.status)
    && job.params?.musicVideo?.projectId === projectId && job.params.musicVideo.sceneId === sceneId) || null;
}

export const slotSteps = (run, sceneId, stepKind, revisionId = null) => run.steps
  .filter((s) => s.sceneId === sceneId && s.kind === stepKind && (s.revisionId || null) === revisionId);

/**
 * The take a clip step rendered, while no review of this run has judged it.
 * Job IDs also link takes on runs saved before the step recorded its take ID.
 */
function unreviewedStepTake(project, run, scene, step) {
  const take = scene.takes?.find((entry) => entry.kind === 'video' && entry.status === 'candidate'
    && ((step.takeId && entry.takeId === step.takeId) || (step.jobId && entry.jobId === step.jobId)));
  if (!take || take.use === 'motion-reference' || project.assetMarks?.[`video:${take.assetId}`] === 'bad') return null;
  const reviewed = projectAutoReviews(project).some((review) => review.productionRunId === run.id
    && review.attempts?.some(({ review: result }) => result && result.verdict !== 'inconclusive'
      && result.dependencies?.references?.some((ref) => ref.role === 'clip' && ref.sceneId === scene.sceneId && ref.assetId === take.assetId)));
  return reviewed ? null : take;
}

/** A rendered take that still matches the shot and its inputs, to review before paying for another. */
function renderedClipCandidate(project, run, scene, missingClipTakes) {
  const basis = productionRetryBasis(project, scene.sceneId, 'clip');
  for (const step of slotSteps(run, scene.sceneId, 'clip').reverse()) {
    if (!['completed', 'failed'].includes(step.status) || step.retryBasis !== basis) continue;
    const take = unreviewedStepTake(project, run, scene, step);
    if (take && !missingClipTakes?.has(take.takeId) && !musicVideoTakeChanges(project, scene, take).length) return { step, take };
  }
  return null;
}

/**
 * Why the slot's latest clip landed unselected: it no longer matches the shot.
 * Dispatching again on its own can repeat that without end (#20700), so only an
 * explicit Resume moves on. Empty when nothing holds the slot.
 */
function staleLandedClipChanges(project, run, scene) {
  const step = slotSteps(run, scene.sceneId, 'clip').at(-1);
  if (step?.status !== 'completed' || run.retryAcknowledged?.includes(step.key)) return [];
  const take = unreviewedStepTake(project, run, scene, step);
  return take ? musicVideoTakeChanges(project, scene, take) : [];
}

/** Put the existing candidate on the board for the normal pilot/draft review. */
export function retryRenderedProductionClip(project, runId, { sceneId, stepKey, takeId, processId, missingClipTakes }, now = new Date().toISOString()) {
  const run = assertProductionActive(project, runId, processId);
  const scene = project.scenes.find((entry) => entry.sceneId === sceneId);
  const candidate = scene && !scene.videoHistoryId && renderedClipCandidate(project, run, scene, missingClipTakes);
  // A shot or selection can change while the service is checking the file.
  if (!candidate || candidate.step.key !== stepKey || candidate.take.takeId !== takeId) return { project, run };
  const selected = selectSceneTake(project, sceneId, takeId, { expectedSelectedAssetId: null });
  return mutateRun(selected.project, runId, () => ({ nextSpend: null,
    steps: run.steps.map((step) => step.key === stepKey ? { ...step, takeId, reviewRetry: true } : step),
  }), now);
}

// Failures of the machine around a generation (a backup holding publication
// admission, a lost queue record, an idle watchdog), not of its inputs.
const TRANSIENT_FAILURE = /backup publication admission|BACKUP_SNAPSHOT_BUSY|no longer in the queue history|watchdog timeout|awaiting storage recovery/i;
/** Retries per slot a run takes on its own for transient failures before it parks. */
export const PRODUCTION_TRANSIENT_RETRIES = 2;

/**
 * The failed frame/clip steps a run may retry without the director: every
 * unacknowledged failure is transient and no slot spent its retries. Null
 * otherwise, so an input-caused or repeated failure still halts. A check of an
 * accepted clip (`step.checks`) counts as a retry.
 */
export function transientProductionRetry(run) {
  // A provider still busy after its lane's own retries is transient too.
  const transient = (step) => step.status === 'failed' && (TRANSIENT_FAILURE.test(step.error || '') || isTransientProviderError(step.error || ''));
  const failed = (run?.steps || []).filter((s) => s.status === 'failed' && !(run.retryAcknowledged || []).includes(s.key));
  if (!failed.length || !failed.every((s) => ['frame', 'clip'].includes(s.kind) && transient(s))) return null;
  const attempts = (s) => slotSteps(run, s.sceneId, s.kind, s.revisionId || null)
    .reduce((n, step) => n + (transient(step) ? 1 : 0) + (step.checks || 0), 0);
  return failed.some((s) => attempts(s) > PRODUCTION_TRANSIENT_RETRIES) ? null : failed;
}

/**
 * The newest clip step of a shot when it failed but its accepted clip can still be
 * collected, so Resume does not pay for a second one. Changed inputs or a route
 * that left the pool ask for a new render.
 */
export function collectableClipStep(project, run, sceneId, jobs, canCheckAgain) {
  const step = slotSteps(run, sceneId, 'clip').at(-1);
  return step?.status === 'failed' && step.retryBasis === productionRetryBasis(project, sceneId, 'clip') && poolHasRoute(run, step.route)
    && jobs.some((job) => job.id === step.jobId && canCheckAgain(job)) ? step : null;
}

/** Failed steps of slots still to fill that Resume would send again although their provider may have billed them. */
export const possiblyBilledFailures = (project, run) => (run.steps || []).filter((step) => {
  if (step.status !== 'failed' || run.retryAcknowledged?.includes(step.key) || !/may be billed/i.test(step.error || '')) return false;
  const scene = project.scenes?.find((entry) => entry.sceneId === step.sceneId);
  return Boolean(scene) && (!scene[SLOT[step.kind]] || (step.kind === 'frame' && Boolean(pendingStillRepair(scene))));
});

/**
 * The attached full-song review's verdict on the run, or null when no review
 * is attached. A passing review still needs its dependencies unchanged; a
 * code-first run then renders the reviewed document before completing.
 */
function reviewRunDisposition(project, run) {
  if (!run.reviewRunId) return null;
  const review = projectAutoReviews(project).find((r) => r.id === run.reviewRunId);
  if (!review) return { type: 'halt', status: 'needs-human', reason: 'The review run is gone — watch the draft yourself' };
  if (review.status === 'running') {
    const attempt = review.attempts?.[review.attempts.length - 1];
    if (run.authoring && attempt?.review?.verdict === 'revise') return { type: 'revise-document', reviewRunId: review.id, attemptN: attempt.n };
    return { type: 'wait', on: 'review' };
  }
  if (review.status === 'passed') {
    const evidence = review.attempts?.at(-1)?.review?.dependencies;
    if (musicVideoDependencyChanges(project, evidence).length) return { type: 'halt', status: 'needs-human', reason: 'The passing review has changed or unrecorded dependencies — rebuild and review the current draft' };
    if (!run.authoring) return { type: 'halt', status: 'completed', reason: null };
    if (run.documentCheckpoint?.directory !== project.composition?.document?.directory) return { type: 'halt', status: 'needs-replan', reason: 'The selected document changed after review — start a fresh run' };
    if (!run.finalRender) return { type: 'render-document' };
    if (run.finalRender.status === 'completed') return { type: 'halt', status: 'completed', reason: null };
    if (run.finalRender.status === 'failed') return { type: 'halt', status: 'blocked', reason: run.finalRender.error || 'The final document render failed — resume to retry' };
    return { type: 'wait', on: 'final-render' };
  }
  if (review.status === 'stopped' || review.status === 'limit-reached') {
    return { type: 'halt', status: review.status === 'limit-reached' ? 'limit-reached' : 'stopped', reason: `The review paused: ${review.stopReason || review.status}` };
  }
  return { type: 'halt', status: 'needs-human', reason: review.stopReason || `The review ended ${review.status}` };
}

/**
 * A pilot review that must hold the run before any more generation: one still
 * running, paused, or a current failing verdict. Returns null when none blocks.
 * Opening a pilot's review is NOT decided here — that waits until its media
 * exists, after generation (see nextProductionStep).
 */
function blockingPilotReview(project, run, pendingPilots) {
  for (const pilot of pendingPilots) {
    const review = projectAutoReviews(project).find((r) => r.id === pilot.reviewRunId);
    if (review?.status === 'running') return { type: 'wait', on: 'pilot-review' };
    if (review && ['stopped', 'limit-reached'].includes(review.status)) return { type: 'halt', status: review.status, reason: review.stopReason || 'Pilot review paused; resume to continue' };
    const result = review?.attempts?.at(-1)?.review;
    const changes = result && musicVideoDependencyChanges(project, result.dependencies);
    if (result && (changes.some((change) => change.role === 'unknown')
      || (pilot.inputBasis === pilotInputBasis(project, pilot.sceneId) && !changes.length))) {
      if (result.verdict === 'inconclusive' && result.reviewedAt < run.resumedAt) continue;
      const exhausted = ['PRODUCTION_REVIEW_LIMIT', 'PRODUCTION_BUDGET_EXHAUSTED'].includes(result.providerErrorCode);
      const scene = (project.scenes || []).find((s) => s.sceneId === pilot.sceneId);
      return { type: 'halt', status: exhausted ? 'limit-reached' : 'blocked', reason: `Pilot ${pilot.sceneId}: ${result.reason || result.verdict}. ${pilotRepair(result, scene, project).reason}` };
    }
  }
  return null;
}

/**
 * The next frame/clip slot to generate (`dispatch`), a `halt` before a charge
 * that should not repeat, `{ waiting: true }` while slots are in flight, or
 * null when every target slot is filled. While pilots are pending, only their
 * scenes are considered.
 */
function nextOpenGeneration(project, run, jobs, { pendingPilots, targets, missingClipTakes, canCheckAgain }) {
  let waiting = false;
  for (const stepKind of run.stopBefore === 'clips' ? ['frame'] : ['frame', 'clip']) {
    for (const scene of targets[stepKind]) {
      if (pendingPilots.length && !pendingPilots.some((pilot) => pilot.sceneId === scene.sceneId)) continue;
      if (scene[SLOT[stepKind]] && !(stepKind === 'frame' && pendingStillRepair(scene))) continue;
      // A clip is generated from the scene's frame; wait for it.
      if (stepKind === 'clip' && !scene.referenceImageId) { waiting = true; continue; }
      const steps = slotSteps(run, scene.sceneId, stepKind);
      if (steps.some((s) => LIVE_STEP.has(s.status)) || liveSlotJob(jobs, project.id, scene.sceneId, stepKind)) { waiting = true; continue; }
      const candidate = stepKind === 'clip' && renderedClipCandidate(project, run, scene, missingClipTakes);
      if (candidate) {
        // A take left unselected on completion still needs explicit Resume before it can enter review.
        if (run.retryAcknowledged && candidate.step.settledAt <= run.resumedAt) {
          return { type: 'retry-clip-review', sceneId: scene.sceneId, stepKey: candidate.step.key, takeId: candidate.take.takeId, assetId: candidate.take.assetId };
        }
        return { type: 'halt', status: 'blocked', reason: `A rendered clip for "${scene.label || scene.sceneId}" is ready to review. Resume to retry review of this take.` };
      }
      const stale = stepKind === 'clip' ? staleLandedClipChanges(project, run, scene) : [];
      if (stale.length) {
        return { type: 'halt', status: 'blocked', reason: stale.some((change) => change.role === 'frame') ? stalePlateReason(scene)
          : `"${scene.label || scene.sceneId}": The rendered clip no longer matches this shot (${[...new Set(stale.map((change) => change.reason))].join('; ')}). Resume to render it again.` };
      }
      const refused = terminalRefusal(project, run, scene.sceneId, stepKind);
      if (refused) return { type: 'halt', status: 'blocked', reason: `"${scene.label || scene.sceneId}" has a terminal ${stepKind} refusal (${refused.errorCode}). Change its inputs or resume with another supported route; Resume will not repeat it.` };
      // A paid failure is not evidence that the same operation will work next
      // time. Pause before another charge; explicit Resume permits a transient retry.
      const failed = steps.find((s) => s.status === 'failed' && !(run.retryAcknowledged || []).includes(s.key));
      if (failed && stepKind === 'clip' && collectableClipStep(project, run, scene.sceneId, jobs, canCheckAgain)) {
        return { type: 'halt', status: 'blocked', reason: `The provider accepted the clip for "${scene.label || scene.sceneId}", but it did not arrive. Resume checks the paid clip again and does not pay for a new one, unless you change the shot first.` };
      }
      if (failed) return { type: 'halt', status: 'blocked', reason: `"${scene.label || scene.sceneId}" failed to generate its ${stepKind}. Inspect the failure and repair its inputs, or resume explicitly to retry.` };
      return { type: 'dispatch', kind: stepKind, sceneId: scene.sceneId };
    }
  }
  return waiting ? { waiting: true } : null;
}

/**
 * Pure: what the run should do next, from the record and the queue alone:
 *   `cast-and-sets` — the board is empty and no Cast & Sets check-in exists:
 *                start one (it runs before the plan; see castAndSetsService.js);
 *   `plan`     — the board is empty: seed it (one planner call, first time only);
 *   `dispatch` — generate `kind` (frame|clip) for `sceneId`;
 *   `retry-clip-review` — reuse a rendered take before charging for another;
 *   `author-document` / `revise-document` — author the approved document or
 *                just the failed song sections, without changing its assets;
 *   `render-document` — encode the chosen document after continuous review;
 *   `refresh-pilot` — a pilot's inputs changed after its review: clear the
 *                reviewed take so the pilot is generated again from them;
 *   `review`   — every scene holds its media: hand the continuous excerpt
 *                `[startSec, endSec)` to an auto-review run;
 *   `wait`     — work in flight (generation jobs, or the review run);
 *   `halt`     — stop now with `status` + `reason`;
 *   `idle`     — not running, or pinned to another process (restart).
 */
export function nextProductionStep(project, run, { jobs = [], processId = null, missingClipTakes = null, canCheckAgain = () => false } = {}) {
  if (run.status !== 'running') return { type: 'idle' };
  if (!processId || run.processId !== processId) return { type: 'idle', interrupted: true };
  if (productionBasisRevision(project, run.basis.version || 1) !== run.basis.revision) {
    return { type: 'halt', status: 'needs-replan', reason: 'The creative setup changed since Start — review it, then resume against the new setup' };
  }
  if (run.authoring) {
    const assets = codeFirstProductionAssets(project);
    if (!assets || assets.conflicts.length) return { type: 'halt', status: 'needs-replan', reason: assets?.conflicts.join(' ') || 'The code-first policy changed' };
    if (run.documentCheckpoint && (run.documentCheckpoint.directory !== project.composition?.document?.directory
      || run.documentCheckpoint.scenesRevision !== canonicalSnapshotChecksum(project.scenes || []))) return { type: 'halt', status: 'needs-replan', reason: 'The selected document changed — review and resume against the new setup' };
  }
  if (project.castAndSets?.source === 'catalog') {
    const gate = castAndSetsGate(project, run);
    if (gate) return gate;
  }
  const disposition = reviewRunDisposition(project, run);
  if (disposition) return disposition;
  const scenes = Array.isArray(project.scenes) ? project.scenes : [];
  if (!scenes.length) {
    if (run.planned) return { type: 'halt', status: 'blocked', reason: 'Planning produced no scenes — check the song analysis' };
    const gate = castAndSetsGate(project, run);
    if (gate) return gate;
    return { type: 'plan' };
  }
  const targets = productionTargets(project);
  if (run.pilot && !run.pilot.scenes) return { type: 'plan-pilots' };
  const pilots = run.pilot?.scenes || [];
  const pendingPilots = pilots.filter((pilot) => !currentPilotPass(project, pilot));
  const blocking = blockingPilotReview(project, run, pendingPilots);
  if (blocking) return blocking;
  const stale = pendingPilots.find((pilot) => stalePilotSlot(project, pilot));
  if (stale) return { type: 'refresh-pilot', sceneId: stale.sceneId };
  if (run.authoring && targets.frame.some((scene) => scene.shotMode === 'performance')) {
    const gate = castAndSetsGate(project, run);
    if (gate) return { type: 'halt', status: 'blocked', reason: 'This selected performance shot needs the reviewed Cast & Sets references. Build and approve that check-in, then resume; production will not start an unbudgeted image batch.' };
  }
  const generation = nextOpenGeneration(project, run, jobs, { pendingPilots, targets, missingClipTakes, canCheckAgain });
  if (generation?.waiting) return { type: 'wait', on: 'generation' };
  if (generation) return generation;
  if (run.stopBefore === 'clips') return { type: 'halt', status: 'awaiting-video', reason: 'Every shot has its still. Resume to make the clips.' };
  if (pendingPilots.length) {
    const pilot = pendingPilots[0];
    const scene = scenes.find((s) => s.sceneId === pilot.sceneId);
    if (!scene || !(scene.startSec >= 0) || !(scene.endSec > scene.startSec)) return { type: 'halt', status: 'blocked', reason: 'A pilot needs a timed song window before bulk production' };
    return { type: 'pilot-review', sceneId: scene.sceneId, startSec: scene.startSec, endSec: scene.endSec };
  }
  if (run.authoring && !run.documentCheckpoint) return { type: 'author-document' };
  const spans = scenes.filter((s) => typeof s.startSec === 'number' && typeof s.endSec === 'number' && s.endSec > s.startSec);
  if (!spans.length) return { type: 'halt', status: 'blocked', reason: 'No scene is timed on the song, so there is no excerpt to review' };
  return {
    type: 'review',
    startSec: Math.min(...spans.map((s) => s.startSec)),
    endSec: Math.max(...spans.map((s) => s.endSec)),
  };
}

/**
 * The Cast & Sets check-in runs before the plan. Returns the step it needs,
 * or null once it is approved or skipped.
 */
function castAndSetsGate(project, run) {
  const stage = project?.castAndSets || null;
  if (stage?.source === 'catalog') {
    if (stage.catalogCheckin?.approved) return null;
    return { type: 'halt', status: 'blocked', reason: 'Review and approve the current catalog Cast & Sets links before continuing production.' };
  }
  if (castAndSetsSettled(stage)) return null;
  if (!stage) {
    return run.castAndSetsStarted
      ? { type: 'halt', status: 'blocked', reason: 'The Cast & Sets check-in did not start — start it from the Autopilot panel, or skip it' }
      : { type: 'cast-and-sets' };
  }
  if (stage.status === 'review') return { type: 'wait', on: 'checkin' };
  if (stage.status === 'failed') {
    return { type: 'halt', status: 'blocked', reason: `The Cast & Sets check-in failed: ${stage.stopReason || 'unknown error'} — resume or skip it, then resume the run` };
  }
  return { type: 'wait', on: 'cast-and-sets' };
}
