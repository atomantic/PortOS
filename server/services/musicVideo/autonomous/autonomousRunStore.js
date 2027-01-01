/** The autonomous run record, process ownership and lazy execution dependencies. */

import {
  approveProductionReview,
  reverifyProductionAlignment,
  addProductionFeedback,
  closeProductionFeedback,
  reviseProductionFromFeedback,
} from '../production/productionReviewService.js';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AUTONOMOUS_PROCESS_ID as PROCESS_ID,
  __autonomousProcessId,
  presentAutonomousRun,
  presentProjectAutonomousRun,
} from '../processPins.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { probeVideoDuration } from '../../../lib/ffmpeg.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { getProject, mutateProjectRecord as mutateRecord, createProject, updateProject } from '../projects/projects.js';
import { requireProject } from '../requireProject.js';
import { musicVideoEvents } from '../events.js';
import { getTrack } from '../../tracks/index.js';
import { resolveGalleryImage } from '../../../lib/pathSafety.js';
import { supportsSourceAudioWindow } from '../../federatedMedia/sourceAudio.js';
import { AUTONOMOUS_MAINTENANCE_STEP, autonomousRunHoldsIdea } from '../../../lib/musicVideo/musicVideoAutonomous.js';
import { maintenance, maintenanceEnded } from '../../../lib/maintenanceAdmission.js';

export const mutateProjectRecord = (id, transform) => mutateRecord(id, transform, { source: 'orchestrator' });

export { PROCESS_ID, presentAutonomousRun, presentProjectAutonomousRun, __autonomousProcessId };

export const short = (id) => String(id).slice(0, 8);

// Lazy imports keep this module's static closure small: it is reached by the
// route table and the scheduled handler, and each dependency below pulls a
// whole subtree (LLM runner, mood board store, browser driver, production).
const defaults = {
  createProject: async (input) => createProject(input),
  updateProject: async (id, patch) => updateProject(id, patch),
  resolveLlm: async (pin) => (await import('../llmRoute.js')).resolveMusicVideoLlm(pin),
  recordRoute: async (projectId, stage, route) => (await import('../llmRoute.js')).recordLlmRoute(projectId, stage, route),
  draftCreativeBrief: async (args) => (await import('./autonomousBrief.js')).draftCreativeBrief(args),
  writeLyrics: async (args) => (await import('../../musicDesigner.js')).writeLyrics(args),
  reviewLyrics: async (args) => (await import('../../musicDesigner.js')).reviewLyrics(args),
  createMoodBoard: async (spec, opts) => (await import('./autonomousBoard.js')).createAutonomousMoodBoard(spec, opts),
  trimSunoMaster: async (...args) => (await import('./autonomousSongWindow.js')).trimSunoMaster(...args),
  generateSunoSong: async (fields, opts) => (await import('./autonomousSuno.js')).generateSunoSong(fields, opts),
  submitSunoSong: async (fields, opts) => (await import('./autonomousSuno.js')).submitSunoSongOnly(fields, opts),
  generateLocalSong: async (args) => (await import('./autonomousLocalSong.js')).generateLocalSong(args),
  cancelLocalSong: async (jobId) => (await import('../../mediaJobQueue/index.js')).cancelJob(jobId),
  getTrack: async (id) => getTrack(id).catch(() => null),
  createTrack: async (input) => (await import('../../trackAlbumMembership.js')).createTrackWithAlbum(input).then((r) => r.track),
  attachAudio: async (trackId, filename, take) => (await import('../../trackAudioAttach.js')).attachAudioAsRender(trackId, filename, take),
  probeDuration: (filename) => probeVideoDuration(join(PATHS.music, filename)).catch(() => null),
  analyzeSong: async (projectId) => (await import('../projects/projectAudio.js')).analyzeProjectSong(projectId),
  transcribeMidi: async (project) => (await import('../projects/projectMidi.js')).transcribeProjectMidi(project),
  designCoverArt: async (projectId, input) => (await import('../coverArt.js')).designCoverArt(projectId, input),
  compileTreatment: async (...args) => (await import('../treatmentService.js')).compileTreatment(...args),
  assertReviewerEligible: async (reviewer) => (await import('../production/productionService.js')).assertReviewerEligible(reviewer),
  findFallbackReviewer: async () => (await import('../production/productionService.js')).findFallbackReviewer(),
  startProduction: async (...args) => (await import('../production/productionService.js')).startProduction(...args),
  mediaQueue: async () => import('../../mediaJobQueue/index.js'),
  resumeProduction: async (...args) => (await import('../production/productionService.js')).resumeProduction(...args),
  stopProduction: async (...args) => (await import('../production/productionService.js')).stopProduction(...args),
  cancelProduction: async (...args) => (await import('../production/productionService.js')).cancelProduction(...args),
  generateDocument: async (...args) => (await import('../composition/documentGeneration.js')).generateMixedMediaDocument(...args),
  acceptDocument: async (...args) => (await import('../composition/documentGeneration.js')).acceptMixedMediaDocument(...args),
  generateCode: async (...args) => (await import('../composition/codeGeneration.js')).generateMusicVideoCode(...args),
  renderVideo: async (...args) => (await import('../render/render.js')).renderMusicVideo(...args),
  activeRenderJobId: async (projectId) => (await import('../render/render.js')).getActiveRenderJobId(projectId),
  cancelRender: async (jobId) => (await import('../render/render.js')).cancelRender(jobId),
  // An interrupted (previous process) Cast & Sets stage re-pins to this one; true when it did.
  resumeInterruptedCastAndSets: async (project) => {
    const { presentProjectCastAndSets, resumeCastAndSets } = await import('../cast/castAndSetsService.js');
    if (!presentProjectCastAndSets(project).castAndSets?.interrupted) return false;
    await resumeCastAndSets(project.id);
    return true;
  },
  // The review persistence path; session authority was checked on start/resume.
  approveProductionReview: async (...args) => approveProductionReview(...args),
  // Orchestrated mode: the reviewer call, and the edits a reviewer makes by hand.
  orchestrate: async (args) => (await import('../production/orchestratorReview.js')).askOrchestrator(args),
  // Time the words against the isolated vocal (separating first), as the prepared path does; a
  // host the forced aligner cannot run on keeps the full-mix speech-to-text alignment.
  alignLyrics: async (projectId, { isCancelled } = {}) => {
    const { alignProjectLyrics } = await import('../lyrics/lyricAlign.js');
    try {
      return await alignProjectLyrics(projectId, { separateVocals: true, isCancelled });
    } catch (err) {
      if (err?.code !== 'LYRIC_ALIGN_CTC_UNSUPPORTED_PLATFORM') throw err;
      return alignProjectLyrics(projectId, { isCancelled });
    }
  },
  verifyAlignment: async (...args) => reverifyProductionAlignment(...args),
  addFeedback: async (...args) => addProductionFeedback(...args),
  closeFeedback: async (...args) => closeProductionFeedback(...args),
  reviseFromFeedback: async (...args) => reviseProductionFromFeedback(...args),
  guideImagePath: async (artifact) => (await import('../devArtifactStore.js')).resolveDevArtifactFile(artifact.file),
  // Can this local video model take a shot's song window (an LTX a2v model)?
  localVideoTakesSongAudio: async (modelId) => {
    const { resolveVideoModelSelection } = await import('../../videoGen/modelSelection.js');
    return supportsSourceAudioWindow((await resolveVideoModelSelection(modelId || undefined)).model);
  },
  // A gallery image (a Cast & Sets plate, a production still) the orchestrator looks at.
  galleryImagePath: async (filename) => resolveGalleryImage(filename),
  finalReviewFrames: async (jobId) => (await import('../production/orchestratorReview.js')).captureFinalReviewFrames(jobId),
  // The overlay text pass before a final render: resolves the finished check.
  checkOverlayText: async (projectId) => (await import('../overlayTextService.js')).startOverlayTextCheck(projectId).then((started) => started.done),
  // The final-video revision of footage: a board-owned auto-review over the flagged window.
  startAutoReview: async (...args) => (await import('../production/autoReviewService.js')).startAutoReview(...args),
  cancelAutoReview: async (...args) => (await import('../production/autoReviewService.js')).cancelAutoReview(...args),
  stopAutoReview: async (...args) => (await import('../production/autoReviewService.js')).stopAutoReview(...args),
  resumeAutoReview: async (...args) => (await import('../production/autoReviewService.js')).resumeAutoReview(...args),
  linkIdea: async (args) => (await import('../../brain/developIdea.js')).developIdea(args),
  unlinkIdea: async (args) => (await import('../../brain/developIdea.js')).undevelopIdea(args),
  wait: (ms) => delay(ms),
};
export let deps = { ...defaults };
export function __setAutonomousDepsForTests(overrides) { deps = { ...defaults, ...overrides }; }

export const runError = (status, code, message, context) =>
  new ServerError(message, { status, code, ...(context ? { context } : {}) });

export const projectAutonomousRun = (project) => project?.autonomousRun || null;
export const ownsRunningRun = (current, run) => current?.id === run.id && current.status === 'running' && current.processId === PROCESS_ID;

export async function requireRun(projectId) {
  const project = await requireProject(projectId);
  const run = projectAutonomousRun(project);
  if (!run) throw runError(404, 'NO_AUTONOMOUS_RUN', 'This project has no autonomous run');
  return { project, run };
}

export function publish(project, run) {
  musicVideoEvents.emit('autonomous', { projectId: project.id, runId: run.id, run: presentAutonomousRun(run), project: { ...project, autonomousRun: presentAutonomousRun(run) } });
}

/**
 * The Brain idea a run started from is linked to its video while the run is alive or done, and open
 * again once the run failed, was stopped or was canceled. Best effort: the run does not depend on it.
 */
export async function syncRunIdea(projectId, run) {
  const id = run.brief?.origin?.ideaId;
  if (!id) return;
  const source = { kind: 'brain.idea', id };
  await (autonomousRunHoldsIdea(run.status)
    ? deps.linkIdea({ source, target: 'music-video', targetId: projectId })
    : deps.unlinkIdea({ source, ref: { kind: 'music-video', id: projectId } })
  ).catch((err) => console.error(`❌ Autonomous music video ${short(run.id)} could not update its Brain idea: ${err.message}`));
}

/** One serialized write of the run record; `fn` returns the patch to merge. */
export async function patchRun(projectId, fn) {
  const now = new Date().toISOString();
  const out = await mutateProjectRecord(projectId, (current) => {
    const run = projectAutonomousRun(current);
    if (!run) throw runError(404, 'NO_AUTONOMOUS_RUN', 'This project has no autonomous run');
    const patch = fn(run, current) || {};
    const next = {
      ...run,
      ...patch,
      stages: { ...run.stages, ...(patch.stages || {}) },
      output: { ...run.output, ...(patch.output || {}) },
      updatedAt: now,
    };
    return { project: { ...current, autonomousRun: next }, run: next, heldIdea: autonomousRunHoldsIdea(run.status) };
  });
  publish(out.project, out.run);
  if (out.heldIdea !== autonomousRunHoldsIdea(out.run.status)) await syncRunIdea(projectId, out.run);
  return out;
}

export const stagePatch = (run, stage, patch) => ({ stages: { [stage]: { ...run.stages[stage], ...patch } } });

export const latestRun = async (projectId) => projectAutonomousRun(await getProject(projectId));

/** The run still waits on this production run (a stop or cancel during a settle releases it). */
export async function ownsProduction(projectId, productionRunId) {
  const latest = projectAutonomousRun(await getProject(projectId));
  return latest?.status === 'running' && latest.processId === PROCESS_ID && latest.output?.productionRunId === productionRunId;
}

export const RENDER_STEP = 'rendering';
export const CAST_STEP = 'cast-and-sets';

// projectId → the one continuation waiting for a maintenance hold to end. In memory only:
// after a restart the run reads interrupted, and only an explicit Resume continues it.
const maintenanceWaits = new Map();

export function dropMaintenanceWait(projectId) {
  maintenanceWaits.get(projectId)?.abort();
  maintenanceWaits.delete(projectId);
}

/** Run `resume` when the hold ends, replacing any earlier wait. `resume` rechecks the run. */
function resumeAfterMaintenance(projectId, resume) {
  dropMaintenanceWait(projectId);
  const controller = new AbortController();
  maintenanceWaits.set(projectId, controller);
  console.log(`⏸️ Autonomous music video for ${short(projectId)} waits for maintenance to end`);
  maintenanceEnded(maintenance, controller.signal).then(async (ended) => {
    if (!ended) return;
    maintenanceWaits.delete(projectId);
    await resume();
  }).catch((err) => parkReconcileFailure(projectId, err, 'could not continue after maintenance'));
}

/**
 * Mark `stage` as waiting and run `resume` when the hold ends, unless `owns` says a stop or
 * cancel released the run. `heldStep` is what the stage was doing, for the continuation.
 */
export async function waitForMaintenance(projectId, owns, resume, { stage = 'produce', heldStep = null } = {}) {
  let waiting = false;
  await patchRun(projectId, (r) => {
    waiting = owns(r);
    return waiting ? stagePatch(r, stage, { status: 'running', error: null, step: AUTONOMOUS_MAINTENANCE_STEP, heldStep }) : {};
  });
  if (waiting) resumeAfterMaintenance(projectId, resume);
}

export function logParkedRun(run, status, error) {
  const log = status === 'failed' ? console.error : status === 'completed' ? console.log : console.warn;
  log(`${status === 'completed' ? '✅' : status === 'failed' ? '❌' : '⏸️'} Autonomous music video ${short(run.id)} ${status}${error ? `: ${error}` : ''}`);
}

export async function park(projectId, status, patch) {
  const out = await patchRun(projectId, () => ({ status, ...patch }));
  logParkedRun(out.run, status, patch.error);
  return out;
}

/**
 * Settle a failed background step (an advance-loop write, a reconcile callback) by
 * parking the run this process still owns as `failed`, so Resume is not refused with
 * 409 ALREADY_RUNNING. Best-effort and never throws: a run that was stopped,
 * canceled or already parked keeps its status.
 */
export async function parkReconcileFailure(projectId, err, label) {
  const message = err?.message || String(err);
  console.error(`❌ Autonomous music video ${label} for ${short(projectId)}: ${message}`);
  let owned = false;
  const out = await patchRun(projectId, (r) => {
    owned = r.status === 'running' && r.processId === PROCESS_ID;
    return owned ? { status: 'failed', error: message.slice(0, 500), errorCode: err?.code || 'ADVANCE_FAILED' } : {};
  }).catch((parkErr) => {
    console.error(`❌ Autonomous music video could not park ${short(projectId)} after a failure: ${parkErr.message}`);
    return null;
  });
  if (out && owned) logParkedRun(out.run, 'failed', out.run.error);
}

/**
 * Stop one delegated child after the run is already marked stopped/canceled. A 404/409 means
 * the child is gone or already terminal (benign); anything else is logged and recorded in
 * `failures` so the response can say work may still be running. Never throws.
 */
export async function settleChildStop(failures, projectId, run, action, childId, call) {
  try {
    await call();
  } catch (err) {
    if (err?.status === 404 || err?.status === 409) return;
    const message = err?.message || String(err);
    console.error(`❌ Autonomous music video ${short(run.id)} (project ${projectId}) could not ${action} ${childId}: ${message}`);
    failures.push({ kind: action, id: childId, error: message });
  }
}

/**
 * The LLM for one of a run's stages, resolved each time the stage runs: the
 * run's pin for that stage (`brief.llmStages[stage]`), else — for `authoring` —
 * its code-authoring pin, else its direction pin (`brief.llm`), else an
 * eligible TUI provider, else the active one (llmRoute.js). The resolved route
 * rides along (`route`) so the stage can record it on the run; a failed
 * registry read degrades to the plain pin rather than failing the stage.
 */
export async function llmOf(run, stage) {
  const { llm, llmStages, authoring } = run.brief;
  const own = llmStages?.[stage] || (stage === 'authoring' && authoring) || llm;
  const pin = { providerId: own?.providerId, model: own?.model || undefined, effort: own?.effort || undefined };
  const resolved = await deps.resolveLlm({
    stage,
    automation: { llm: llm || null, llmStages: llmStages || null },
    ...(stage === 'authoring' && authoring ? { authoring } : {}),
  }).catch((err) => {
    console.warn(`⚠️ Autonomous music video: LLM route resolution failed: ${err.message}`);
    return null;
  });
  const route = resolved?.route;
  if (!route) return { ...pin, route: null };
  return { providerId: route.providerId, model: route.model || undefined, effort: route.effort || undefined, route };
}
