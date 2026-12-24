/**
 * Creative Director: scenes that wait for the user (#25880).
 *
 * Writes the holds that sceneRetryPolicy.js decides on, pauses the project with
 * the reason, and applies the user's answer: Check again, Render again, Skip
 * this scene, or Use this clip.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { logFailureWithStack } from '../../lib/failureLogging.js';
import { heldScenesReason, isHeldScene, resumeBlockedByHeldScenes } from '../../lib/creative/creativeDirectorHeldScenes.js';
import { PROJECT_TERMINAL_STATUSES } from '../../lib/creative/creativeDirectorPresets.js';
import { FAL_DEFAULT_IMAGE_VIDEO_MODEL, FAL_DEFAULT_TEXT_VIDEO_MODEL, estimateFalVideoCostUsd } from '../../lib/falVideoModels.js';
import { RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, estimateRunwayVideoCostUsd } from '../../lib/runwayVideoModels.js';
import { addItem } from '../mediaCollections.js';
import { getSettings } from '../settings.js';
import { resolveVideoBackendPin } from '../videoGen/backendPin.js';
import { VIDEO_GEN_MODE } from '../videoGen/modes.js';
import { getProject, updateProject, updateScene } from './local.js';
import { decideSceneRetry, renderHold, sceneName } from './sceneRetryPolicy.js';

/** The backend a scene of this project would render on now. */
export async function nextRenderBackend(project) {
  return resolveVideoBackendPin(project, await getSettings()).mode;
}

/** The list price of sending `params` again, or null when it is not known. */
function requestPriceUsd(params) {
  const { mode, duration: seconds, width, height, sourceImagePath } = params;
  if (mode === VIDEO_GEN_MODE.FAL) {
    const modelId = params.modelId || (sourceImagePath ? FAL_DEFAULT_IMAGE_VIDEO_MODEL : FAL_DEFAULT_TEXT_VIDEO_MODEL);
    return estimateFalVideoCostUsd({ modelId, seconds, width, height });
  }
  if (mode === VIDEO_GEN_MODE.RUNWAY) {
    return estimateRunwayVideoCostUsd({ modelId: params.modelId || RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, seconds, inputImages: sourceImagePath ? 1 : 0 });
  }
  return null;
}

/** What the finished clip cost, which is what the same request costs again on the same backend. */
async function clipPriceUsd(scene, jobId, backend) {
  if (!jobId || scene.renderAttempt?.backend !== backend) return null;
  const { getHistoryItem } = await import('../videoGen/history.js');
  const clip = await getHistoryItem(jobId).catch((e) => {
    console.log(`⚠️ CD clip ${jobId.slice(0, 8)}: price not read: ${e.message}`);
    return null;
  });
  return clip?.estimatedCostUsd ?? null;
}

/** Pause a project for the user. A finished project keeps its status. */
export async function pauseProjectForHold(project, reason) {
  if (PROJECT_TERMINAL_STATUSES.has(project.status)) return;
  await updateProject(project.id, { status: 'paused', failureReason: reason });
  console.log(`⏸️  CD project ${project.id} paused: ${reason}`);
}

/**
 * Keep a scene for the user. A hold about the provider (`uncertain`, `blocked`)
 * pauses the project at once; a rejected clip (`review`) lets the other scenes
 * go on, and the project pauses when nothing else can run.
 */
export async function holdScene(project, scene, { kind, reason, backend, jobId = null, params = null, evaluation, refinedPrompt, imageStrength }) {
  const nextPrompt = refinedPrompt?.trim();
  const priceUsd = kind === 'review' ? await clipPriceUsd(scene, jobId, backend) : params && requestPriceUsd(params);
  await updateScene(project.id, scene.sceneId, {
    status: kind === 'blocked' ? 'pending' : 'failed',
    evaluation: evaluation ?? { accepted: false, notes: reason, sampledAt: new Date().toISOString() },
    renderHold: renderHold({
      kind, reason, jobId,
      ...(Number.isFinite(priceUsd) ? { priceUsd } : {}),
      // The picture check's changes for the next take. They apply only when the user renders again.
      ...(nextPrompt ? { nextPrompt } : {}),
      ...(imageStrength !== undefined ? { nextImageStrength: imageStrength } : {}),
    }),
  });
  if (kind === 'review') {
    console.log(`👁️ CD scene ${scene.sceneId} on ${project.id} waits for the user: the picture check rejected a billed clip`);
    return;
  }
  await pauseProjectForHold(project, reason);
}

/**
 * The evaluate agent reports a rejected clip through the scene route. Returns true
 * when the clip was held for the user instead, so the caller must not store the patch.
 */
export async function holdRejectedClip(project, scene, { evaluation, prompt, imageStrength }) {
  const decision = decideSceneRetry({ project, scene, cause: 'clip-rejected', backend: await nextRenderBackend(project) });
  if (decision.action !== 'hold') return false;
  await holdScene(project, scene, { ...decision, jobId: scene.renderedJobId || null, evaluation, refinedPrompt: prompt, imageStrength });
  return true;
}

const HELD_SCENE_ANSWERS = Object.freeze({
  'render-again': ({ renderHold: hold }) => ({
    status: 'pending', retryCount: 0,
    ...(hold.nextPrompt ? { prompt: hold.nextPrompt } : {}),
    ...(hold.nextImageStrength !== undefined ? { imageStrength: hold.nextImageStrength } : {}),
  }),
  skip: (scene) => ({ status: 'failed', evaluation: { ...scene.evaluation, accepted: false, notes: 'Skipped by the user.', sampledAt: new Date().toISOString() } }),
  'use-clip': (scene) => ({ status: 'accepted', evaluation: { ...scene.evaluation, accepted: true, notes: 'Accepted by the user.', sampledAt: new Date().toISOString() } }),
});

// One answer at a time per project: a double click on Render again must not queue two paid renders.
const answering = new Set();

/** Apply the user's answer to a held scene and let the project go on. Returns the updated project. */
export async function answerHeldScene(projectId, sceneId, action) {
  const busy = () => new ServerError('This scene is already being updated.', { status: 409, code: 'SCENE_ACTION_BUSY' });
  if (answering.has(projectId)) throw busy();
  answering.add(projectId);
  try {
    const project = await getProject(projectId);
    if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
    const scene = project.treatment?.scenes?.find((s) => s.sceneId === sceneId);
    if (!scene) throw new ServerError('Scene not found', { status: 404, code: 'NOT_FOUND' });
    if (!scene.renderHold) {
      throw new ServerError(`${sceneName(scene)} is not waiting for a decision.`, { status: 409, code: 'SCENE_NOT_HELD' });
    }
    if (action === 'use-clip' && scene.renderHold.kind !== 'review') {
      throw new ServerError(`${sceneName(scene)} has no finished clip to use.`, { status: 409, code: 'SCENE_HAS_NO_CLIP' });
    }
    if (action === 'check-again') {
      const [{ getJob }, { retryMediaJob }] = await Promise.all([import('../mediaJobQueue/index.js'), import('../mediaJobRetry/retryMediaJob.js')]);
      const job = getJob(scene.renderHold.jobId);
      if (!job) throw new ServerError(`The paid clip of ${sceneName(scene)} is no longer in the Render Queue.`, { status: 409, code: 'CLIP_NOT_COLLECTABLE' });
      // The Render Queue's Retry: it gives the scene back its render and lets the project go on.
      await retryMediaJob(job, { collectOnly: true });
      return await getProject(projectId);
    }
    await updateScene(projectId, sceneId, { ...HELD_SCENE_ANSWERS[action](scene), renderHold: null });
    if (action === 'use-clip' && project.collectionId && scene.renderedJobId) {
      await addItem(project.collectionId, { kind: 'video', ref: scene.renderedJobId })
        .catch((e) => console.log(`⚠️ CD collection add failed for ${scene.renderedJobId}: ${e.message}`));
    }
    // A project the user paused or stopped stays so, unless the answer asks for a render.
    const pausedForScene = project.failureReason?.includes(scene.renderHold.reason);
    if (project.status === 'paused' && action !== 'render-again' && !pausedForScene) return await getProject(projectId);
    return await continueAfterAnswer(await getProject(projectId));
  } finally {
    answering.delete(projectId);
  }
}

async function continueAfterAnswer(project) {
  const scenes = project.treatment.scenes;
  // Still nothing to run: stay paused on what is left, without a second notice.
  const blockedReason = resumeBlockedByHeldScenes(project);
  if (project.status === 'paused' && blockedReason) {
    await updateProject(project.id, { status: 'paused', failureReason: blockedReason });
    return getProject(project.id);
  }
  // A live scene re-fires the advance loop when it settles; a second pass now would render beside it.
  const live = project.status !== 'paused' && scenes.some((s) => s.status === 'rendering' || s.status === 'evaluating');
  if (live) return project;
  await updateProject(project.id, { status: 'rendering', failureReason: null });
  const { advanceAfterSceneSettled } = await import('./completionHook.js');
  advanceAfterSceneSettled(project.id)
    .catch((e) => logFailureWithStack(`❌ CD advance after a scene decision failed for ${project.id}`, e));
  return getProject(project.id);
}

/** Pause for every scene that waits for the user. False when none does. */
export async function pauseForHeldScenes(project, scenes) {
  if (!scenes.some(isHeldScene)) return false;
  await pauseProjectForHold(project, heldScenesReason(scenes));
  return true;
}
