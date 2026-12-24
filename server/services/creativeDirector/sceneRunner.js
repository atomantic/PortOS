/**
 * Creative Director — server-side scene render orchestrator.
 *
 * Render submission, last-frame extraction, and queue-completion handling
 * are all mechanical operations — no LLM cognition required. We do them
 * directly here instead of paying for a Claude task that would just shell
 * out to the same HTTP endpoints. Once the render lands, we hand off to
 * an `evaluate` agent task whose ONLY job is the cognitive step (read the
 * thumbnail, score it against the style spec + scene intent, accept or
 * request a re-render).
 *
 * Lifecycle for a single scene:
 *   1. updateScene(status='rendering', renderedJobId=null)
 *   2. resolve sourceImageFile (extract last-frame of prior scene if
 *      `useContinuationFromPrior`; else use scene.sourceImageFile if any;
 *      else text-to-video).
 *   3. enqueueJob into mediaJobQueue with owner=`cd:<projectId>:<sceneId>`.
 *   4. listen for mediaJobEvents 'completed'/'failed' for that jobId.
 *   5a. on 'completed': updateScene(renderedJobId, status='evaluating')
 *       and enqueue evaluate agent task.
 *   5b. on 'failed': sceneRetryPolicy.js decides. Retry with the same prompt
 *       within the limit, hold the scene for the user and pause the project
 *       when a retry could pay twice, or updateScene(status='failed') and let
 *       completionHook decide what to do next.
 *
 * Each call sets up its own event listeners and detaches them on settle.
 * Multiple concurrent runners are not expected (the queue serializes
 * renders) but the listener is jobId-scoped so concurrent calls would be
 * isolated anyway.
 */

import { maintenance } from '../../lib/maintenanceAdmission.js';

import { join } from 'node:path';
import { PATHS, resolveGalleryImage } from '../../lib/fileUtils.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { verifyVideoPlayable } from '../../lib/ffmpeg.js';
import { isUncertainRenderError } from '../../lib/provider/remoteMediaJobPoll.js';
import { musicVideoClipReferenceCapacity } from '../../lib/musicVideo/musicVideoConditioning.js';
import { presetToRenderParams } from '../../lib/creative/creativeDirectorPresets.js';
import { fitVideoParamsToModel } from '../../lib/video/fitVideoParams.js';
import { decideSceneRetry, isMeteredBackend, sceneRetryLimit } from './sceneRetryPolicy.js';
import { holdScene } from './sceneHolds.js';
import { extractLastFrame, sampleEvaluationFrames } from '../videoGen/frameExtraction.js';
import { VIDEO_GEN_MODE } from '../videoGen/modes.js';
import { videoBackendJobParams, resolveVideoBackendPin } from '../videoGen/backendPin.js';
import { mediaJobEvents, getJob } from '../mediaJobQueue/index.js';
import { enqueueUnattendedMediaJob, hasConfiguredMediaRoute } from '../federatedMedia/defaultRouting.js';
import { getSettings } from '../settings.js';
import { updateScene, updateProject, getProject } from './local.js';
import { dispatchSceneEvaluation } from './sceneEvaluator.js';
import { videoAudioIsDisabled } from './videoAudio.js';
import { logFailureWithStack } from '../../lib/failureLogging.js';
import { addItem } from '../mediaCollections.js';

// Default image strength when an i2v continuation scene has no explicit
// per-scene `imageStrength`. Anchors the next clip to the prior last-frame
// hard enough to preserve scene geometry (subject, camera, palette) while
// still allowing motion. Lower values let the model drift; higher values
// can cause near-still frames. 0.85 lands near the sweet spot in practice.
export const DEFAULT_CONTINUATION_IMAGE_STRENGTH = 0.85;

const sceneRenderCleanups = new Map();

export function clearSceneRenderListeners(projectId) {
  for (const cleanup of sceneRenderCleanups.get(projectId) || []) cleanup();
}

export function resolveImageStrength({ explicit, isContinuation }) {
  if (explicit != null) return explicit;
  if (isContinuation) return DEFAULT_CONTINUATION_IMAGE_STRENGTH;
  return null;
}

function revisionPatch(workRevision) {
  return workRevision === undefined ? {} : { expectedWorkRevision: workRevision };
}

function failScene(projectId, sceneId, notes, workRevision) {
  return updateScene(projectId, sceneId, {
    ...revisionPatch(workRevision),
    status: 'failed',
    evaluation: {
      accepted: false,
      notes,
      sampledAt: new Date().toISOString(),
    },
  });
}

async function resolveVideoWorkspaceTarget(project, scene) {
  const { videoReviewAllowsDispatch } = await import('./videoReview.js');
  if (!await videoReviewAllowsDispatch(project.id, ['script-shot-plan', 'references'])) return null;
  const { effectiveVideoProject } = await import('./videoExecution.js');
  const refreshedProject = effectiveVideoProject(await getProject(project.id));
  const refreshedScene = refreshedProject.treatment?.scenes?.find(value => value.sceneId === scene.sceneId);
  if (!refreshedScene || refreshedScene.status !== 'pending') return null;
  return { project: refreshedProject, scene: refreshedScene };
}

async function resolveContinuationSource(projectId, scene) {
  // Resolve the source image:
  //  - useContinuationFromPrior=true → extract the prior accepted scene's
  //    last frame and use that as the source.
  //  - else if scene.sourceImageFile set → use that file.
  //  - else → text-to-video (no source).
  //
  // `continuationFellBack` records that the scene asked for i2v continuation
  // but we couldn't honor it (prior scene's last frame missing/unextractable
  // or no accepted prior scene at all) and silently degraded to text-to-
  // video. The autoAccept path uses this to fail the scene instead of
  // accepting a render that proves nothing about the i2v chaining mechanics
  // — otherwise the smoke test would report green even when continuation is
  // broken.
  let sourceImageFile = scene.sourceImageFile || null;
  let continuationFellBack = false;
  // Track whether `sourceImageFile` was assigned via the continuation
  // branch (vs. being a user-supplied scene.sourceImageFile). If it
  // was, and the path-resolution step below later drops it as missing
  // or invalid, we need to flag continuationFellBack — otherwise the
  // smoke-test autoAccept path silently reports a green render even
  // though the actual i2v chaining never engaged.
  let continuationSourceFromExtract = false;
  if (scene.useContinuationFromPrior) {
    const fresh = await getProject(projectId);
    const priorScene = (fresh?.treatment?.scenes || [])
      .filter((s) => s.order < scene.order && s.status === 'accepted')
      .sort((a, b) => b.order - a.order)[0];
    if (priorScene?.renderedJobId) {
      const lf = await extractLastFrame(priorScene.renderedJobId).catch((e) => {
        console.log(`⚠️ CD last-frame for ${priorScene.renderedJobId} failed: ${e.message}`);
        return null;
      });
      if (lf?.filename) {
        sourceImageFile = lf.filename;
        continuationSourceFromExtract = true;
      } else {
        console.log(`⚠️ CD scene ${scene.sceneId} requested continuation but last-frame extract failed — falling back to text-to-video`);
        continuationFellBack = true;
      }
    } else {
      console.log(`⚠️ CD scene ${scene.sceneId} requested continuation but no prior accepted scene exists — falling back`);
      continuationFellBack = true;
    }
  }

  const sourceImagePath = sourceImageFile ? resolveGalleryImage(sourceImageFile) : null;
  if (sourceImageFile && !sourceImagePath) {
    console.log(`⚠️ CD scene ${scene.sceneId} sourceImageFile rejected or missing on disk: ${sourceImageFile}`);
  }
  // If the continuation branch above produced a sourceImageFile but the
  // path-resolution step just dropped it (file missing, dot-segment, or
  // outside PATHS.images), the render will silently fall through to
  // text-to-video. Surface that as a continuation fallback so the
  // smoke-test autoAccept guard still catches it — otherwise the test
  // could report a green render that proves nothing about i2v chaining.
  if (continuationSourceFromExtract && !sourceImagePath) {
    console.log(`⚠️ CD scene ${scene.sceneId} continuation last-frame resolved to no file — flagging as fallback`);
    continuationFellBack = true;
  }

  return {
    sourceImagePath,
    continuationFellBack,
    isContinuation: continuationSourceFromExtract && !!sourceImagePath,
  };
}

function buildSceneParams({
  project,
  scene,
  renderParams,
  sourceImagePath,
  effectiveImageStrength,
  useLocal,
  pythonPath,
  isVideoWorkspace,
}) {
  // Creative params are backend-agnostic; the render knobs are not. Grok has no
  // frames/steps/guidance/LoRA dials (it takes a prose brief and a clip length),
  // so passing the local geometry through would be noise the worker ignores —
  // build only what each lane reads. `width`/`height` DO carry over: grok.js
  // derives its base-image aspect ratio from them, which is how a 9:16 project
  // stays 9:16 instead of falling back to the install's configured ratio.
  return {
    prompt: scene.prompt,
    negativePrompt: scene.negativePrompt || '',
    width: renderParams.width,
    height: renderParams.height,
    sourceImagePath,
    creativeDirector: { projectId: project.id, sceneId: scene.sceneId },
    // Video projects have their own frozen audio contract. The top-level flag
    // predates the Video workspace and defaults to true on legacy records, so
    // reading it here made a native Video choice look like audio-disabled
    // output to cloud backends such as Reactor. Preserve that flag for legacy
    // Creative Director projects, where it remains the public contract.
    disableAudio: isVideoWorkspace
      ? videoAudioIsDisabled(project)
      : project.disableAudio === true,
    ...(useLocal ? {
      pythonPath,
      modelId: project.modelId,
      numFrames: renderParams.numFrames,
      fps: renderParams.fps,
      steps: renderParams.steps,
      guidanceScale: renderParams.guidanceScale,
      tiling: 'auto',
      mode: sourceImagePath ? 'image' : 'text',
      imageStrength: effectiveImageStrength,
    } : {}),
  };
}

async function buildContinuityRenderParams({ project, scene, settings, videoPin, useLocal, sceneParams }) {
  const { applyContinuityText, continuityClipId, continuityFactsHash, continuityForRender, verifiedPreviousFrame } = await import('../continuityAudit/renderInputs.js');
  const shot = { kind: 'creative-director', id: project.id, shotId: scene.sceneId };
  const continuity = await continuityForRender(shot, { settings: true });
  if (!continuity) {
    return videoBackendJobParams(settings, videoPin, sceneParams, { durationSeconds: scene.durationSeconds });
  }
  const continuitySettings = continuity.settings;
  const continuityChips = continuity.chips ?? [];
  const previousFrame = continuitySettings ? await verifiedPreviousFrame(continuity.previousShot) : null;
  let inputs = sceneParams;
  const wantsAnchor = Boolean(previousFrame && continuitySettings.usePreviousFrame && !inputs.sourceImagePath);
  const needsModel = useLocal && (wantsAnchor || Boolean(inputs.sourceImagePath && continuityChips.length));
  const continuityModel = needsModel
    ? (await (await import('../videoGen/modelSelection.js')).resolveVideoModelSelection(project.modelId)).model
    : null;
  const supportsAnchor = useLocal
    ? Boolean(continuityModel?.supportedModes?.includes('image'))
    : ['grok', 'gemini'].includes(videoPin.mode);
  if (wantsAnchor && supportsAnchor) {
    const { continuityAnchorAddition, installVerifiedAnchor } = await import('../continuityAudit/videoInputs.js');
    inputs = {
      ...inputs,
      sourceImagePath: resolveGalleryImage(await installVerifiedAnchor(previousFrame)),
      ...(useLocal ? { mode: 'image' } : {}),
      promptAdditions: [...(inputs.promptAdditions ?? []), continuityAnchorAddition(previousFrame)],
    };
  }
  const capacity = inputs.sourceImagePath && continuityChips.length
    ? musicVideoClipReferenceCapacity(videoPin.mode, continuityModel)
    : 0;
  const references = capacity > 0
    ? (await import('../continuityAudit/videoInputs.js')).addContinuityCastReferences(continuityChips, [], capacity)
    : { files: [], cast: [] };
  inputs = applyContinuityText(inputs, continuityChips, references.files);
  const params = videoBackendJobParams(settings, videoPin, inputs, { durationSeconds: scene.durationSeconds });
  if (inputs.promptAdditions?.length) params.promptAdditions = inputs.promptAdditions;
  if (references.cast.length) {
    if (useLocal) params.referenceImagePaths = references.cast.map(ref => ref.path);
    else params.castReferences = references.cast;
  }
  if (continuitySettings && continuityChips.length) {
    params.continuityAudit = {
      shot, settings: continuitySettings, chips: continuityChips, factsHash: continuityFactsHash(continuityChips),
      previousFrame, previousAssetId: continuityClipId(continuity.previousShot),
    };
  }
  return params;
}

/** Listen to a render that outlived the process that queued it (boot recovery), so it is neither lost nor paid for twice. */
export function adoptSceneRender(project, scene, jobId) {
  attachRenderJobListeners({
    projectId: project.id, sceneId: scene.sceneId, jobId, replaySettled: true,
    workRevision: project.workspace === 'video' ? scene.workRevision || 0 : undefined,
  });
}

function attachRenderJobListeners({
  projectId,
  sceneId,
  jobId,
  videoAttemptId,
  replaySettled,
  workRevision,
  continuationFellBack,
}) {
  // Wire one-shot listeners scoped to this jobId so we can hand off to the
  // evaluator on success or schedule a retry on failure. mediaJobEvents
  // fires `completed`, `failed`, and `canceled` from the queue's runJob /
  // cancelJob handlers — we MUST listen for all three or a user-initiated
  // cancel via the Render Queue UI would leave the scene stuck in
  // `rendering` forever and leak listeners.
  const settleReceipt = (status) => videoAttemptId
    ? import('./videoExecution.js').then(({ settleVideoAttempt }) => settleVideoAttempt(projectId, videoAttemptId, { status }))
    : Promise.resolve();
  let settled = false;
  const onCompleted = (job) => {
    if (settled || job.id !== jobId) return;
    cleanup();
    maintenance.continueSettlement(() => settleReceipt('completed').then(() => handleRenderCompleted(projectId, sceneId, jobId, { continuationFellBack, workRevision })))
      .catch(error => console.error(`❌ CD render completion failed: ${error.message}`));
  };
  const onFailed = (job) => {
    if (settled || job.id !== jobId) return;
    cleanup();
    maintenance.continueSettlement(() => settleReceipt(isUncertainRenderError(job.error) ? 'uncertain' : 'failed').then(() => handleRenderFailed(projectId, sceneId, job.error || 'render failed', { workRevision, job })))
      .catch(error => console.error(`❌ CD render failure handling failed: ${error.message}`));
  };
  const onCanceled = (job) => {
    if (settled || job.id !== jobId) return;
    detach();
    // Treat user-initiated cancel as a terminal stop for this scene — do
    // NOT route through handleRenderFailed (which would retry up to
    // CD_MAX_SCENE_RETRIES); the user explicitly stopped this. Mark the scene
    // failed and let the completionHook flag the project so the user can
    // resume from the UI.
    // Keep the cleanup registered until the callback finishes so Stop can
    // invalidate a cancellation already waiting on the receipt or project read.
    const isCurrent = () => cleanups.has(cleanup);
    maintenance.continueSettlement(() => settleReceipt(job.params?.videoProduction?.submissionUncertain ? 'uncertain' : 'canceled').then(() => handleRenderCanceled(projectId, sceneId, workRevision, isCurrent)))
      .catch(error => {
        if (error.code !== 'VIDEO_WORK_STALE') console.error(`❌ CD render cancellation handling failed: ${error.message}`);
      })
      .finally(cleanup);
  };
  const cleanups = sceneRenderCleanups.get(projectId) || new Set();
  cleanups.add(cleanup);
  sceneRenderCleanups.set(projectId, cleanups);
  function cleanup() {
    if (!cleanups.delete(cleanup)) return;
    if (!cleanups.size) sceneRenderCleanups.delete(projectId);
    detach();
  }
  function detach() {
    if (settled) return;
    settled = true;
    mediaJobEvents.off('completed', onCompleted);
    mediaJobEvents.off('failed', onFailed);
    mediaJobEvents.off('canceled', onCanceled);
  }
  mediaJobEvents.on('completed', onCompleted);
  mediaJobEvents.on('failed', onFailed);
  mediaJobEvents.on('canceled', onCanceled);
  if (replaySettled) {
    const settledJob = getJob(jobId);
    if (settledJob?.status === 'completed') onCompleted(settledJob);
    if (settledJob?.status === 'failed') onFailed(settledJob);
    if (settledJob?.status === 'canceled') onCanceled(settledJob);
  }
}

/**
 * Kick off a render for a single scene. Returns the jobId; the caller does
 * not need to await completion — the listener installed here will spawn
 * the evaluate task or schedule a retry.
 */
export async function runSceneRender(initialProject, initialScene) {
  let project = initialProject;
  let scene = initialScene;
  if (project.workspace === 'video') {
    const target = await resolveVideoWorkspaceTarget(project, scene);
    if (!target) return null;
    ({ project, scene } = target);
  }
  const isVideoWorkspace = project.workspace === 'video';
  const workRevision = isVideoWorkspace ? scene.workRevision || 0 : undefined;
  console.log(`🎞️  CD scene render starting: ${project.id} / ${scene.sceneId} (order ${scene.order}, attempt ${(scene.retryCount || 0) + 1}/${sceneRetryLimit(project) + 1})`);

  await updateScene(project.id, scene.sceneId, {
    ...revisionPatch(workRevision),
    status: 'rendering',
    renderedJobId: null,
    ...(scene.renderHold ? { renderHold: null } : {}),
    ...(scene.renderAttempt ? { renderAttempt: null } : {}),
  });

  const settings = await getSettings();
  // Which backend renders this scene (#3135 gap): the project's own
  // `renderBackend.video` pin — which is how a creative commission's
  // `generation.videoMode` / `.videoModelId` reach the render — then the
  // creative-agent render default, then the install-wide video pin, else local.
  // Shared verbatim with the planner's enqueue tool via videoGen/backendPin.js.
  //
  // Before this, the scene path was unconditionally local: a commission pinned
  // to Grok still rendered every scene on the MLX runtime, and the pythonPath
  // guard below failed the whole project even when Grok was the pinned backend.
  const videoPin = resolveVideoBackendPin(project, settings);
  const useLocal = videoPin.mode === VIDEO_GEN_MODE.LOCAL;

  const pythonPath = settings.imageGen?.local?.pythonPath || null;
  // Fail fast when local video gen isn't configured. Without this guard the
  // job would be enqueued, fail inside `generateVideo`, retry up to
  // CD_MAX_SCENE_RETRIES, and pollute the persisted queue with N doomed entries
  // — none of which can ever succeed without operator intervention. Mark
  // the scene failed and let advanceAfterSceneSettled flag the project so
  // the user can configure pythonPath and Resume from the UI. Only the local
  // lane needs this runtime — cloud backends provision/use their own execution
  // path (the media-job queue gates local readiness the same way).
  // A routed video render never touches local Python — on a machine that
  // routes precisely BECAUSE it cannot render locally, this gate would fail
  // every scene the provider was going to handle (#4348).
  if (useLocal && !pythonPath && !(await hasConfiguredMediaRoute('video'))) {
    // A pin that named a cloud backend but resolved to local means the ladder
    // degraded it (the backend's `enabled` toggle is off). Say so — otherwise
    // the user reads "configure Python" on a project they explicitly pinned to
    // Grok and has no way to tell that their pin was the thing that lapsed.
    const lapsedPin = videoPin.requested;
    const detail = lapsedPin && lapsedPin !== videoPin.mode
      ? ` This project is pinned to '${lapsedPin}', but that backend is not enabled, so the render fell back to local.`
      : '';
    console.error(`❌ CD scene ${scene.sceneId}: local video gen not configured (settings.imageGen.local.pythonPath missing)${detail}`);
    await failScene(
      project.id,
      scene.sceneId,
      `Local video generation is not configured — set settings.imageGen.local.pythonPath in Media Gen Settings → Local.${detail}`,
      workRevision,
    );
    const { advanceAfterSceneSettled } = await import('./completionHook.js');
    await advanceAfterSceneSettled(project.id);
    return null;
  }

  const { sourceImagePath, continuationFellBack, isContinuation } = await resolveContinuationSource(project.id, scene);

  const renderParams = presetToRenderParams({
    aspectRatio: project.aspectRatio,
    quality: project.quality,
    durationSeconds: scene.durationSeconds,
  });

  // Resolve effective image strength. Continuation renders that don't pin a
  // strength tend to drift hard from the seed (a "blue ball" continuation
  // generates a totally new scene that loosely starts from the seed) — so
  // anchor i2v continuation scenes at 0.85 by default. Explicit per-scene
  // values from the treatment / evaluator override the default; null
  // outside continuation lets the renderer apply its own default.
  const effectiveImageStrength = resolveImageStrength({
    explicit: scene.imageStrength,
    isContinuation,
  });

  const sceneParams = buildSceneParams({
    project,
    scene,
    renderParams,
    sourceImagePath,
    effectiveImageStrength,
    useLocal,
    pythonPath,
    isVideoWorkspace,
  });

  const owner = `cd:${project.id}:${scene.sceneId}`;
  // The scene is ALREADY persisted as 'rendering' by this point, and the
  // failure/retry listeners below are not wired until after a jobId exists. A
  // routed enqueue can throw where a local one could not — the provider is
  // busy, stale, unauthorized, or refuses the conditioning — so an unhandled
  // throw here leaves the scene stuck in 'rendering' forever with nothing to
  // advance the project. Settle it through the normal failure path instead.
  let jobId;
  let videoAttemptId;
  let renderAttempt = null;
  try {
    let params = await buildContinuityRenderParams({ project, scene, settings, videoPin, useLocal, sceneParams });
    // A routed render is negotiated with the machine that makes it, not fitted to this machine's model.
    if (useLocal && !(await hasConfiguredMediaRoute('video'))) {
      const { resolveVideoModelSelection } = await import('../videoGen/modelSelection.js');
      const { model } = await resolveVideoModelSelection(params.modelId);
      params = fitVideoParamsToModel(params, model, { coverSeconds: scene.durationSeconds });
    }
    if (isVideoWorkspace) {
      const { enqueueVideoProductionJob } = await import('./videoExecution.js');
      const queued = await enqueueVideoProductionJob(project, { params, sceneId: scene.sceneId, workRevision });
      if (!queued) {
        await updateScene(project.id, scene.sceneId, { ...revisionPatch(workRevision), status: 'pending' });
        return null;
      }
      jobId = queued.jobId;
      videoAttemptId = queued.attemptId;
      await updateScene(project.id, scene.sceneId, { ...revisionPatch(workRevision), renderedJobId: jobId });
    } else {
      if (isMeteredBackend(videoPin.mode)) {
        // Recovery and Stop read this record: a paid render that reached the queue is never
        // submitted again just because its listener is gone. Written before the enqueue too,
        // so an earlier attempt's job is not mistaken for this one.
        renderAttempt = { backend: videoPin.mode, startedAt: new Date().toISOString() };
        await updateScene(project.id, scene.sceneId, { renderAttempt });
      }
      ({ jobId } = await enqueueUnattendedMediaJob({ kind: 'video', params, owner }));
    }
  } catch (error) {
    console.error(`❌ CD scene ${scene.sceneId}: could not queue the render: ${error.message}`);
    if (isVideoWorkspace) {
      const { pauseVideoExecution } = await import('./videoExecution.js');
      await updateScene(project.id, scene.sceneId, { ...revisionPatch(workRevision), status: 'pending' });
      await pauseVideoExecution(project.id, error.message);
      return null;
    }
    await handleRenderFailed(project.id, scene.sceneId, error.message || 'could not queue the render', {
      retry: error.code !== 'VIDEO_BACKEND_INPUT_UNSUPPORTED' && error.code !== 'VIDEO_BACKEND_UNSUPPORTED',
    });
    return null;
  }

  attachRenderJobListeners({
    projectId: project.id,
    sceneId: scene.sceneId,
    jobId,
    videoAttemptId,
    replaySettled: isVideoWorkspace,
    workRevision,
    continuationFellBack,
  });
  if (renderAttempt) {
    // The job is queued and listened to: a failed write here must not reach the enqueue
    // catch above, which would queue a second paid render.
    await updateScene(project.id, scene.sceneId, { renderAttempt: { ...renderAttempt, jobId } })
      .catch((e) => console.log(`⚠️ CD scene ${scene.sceneId}: render job ${jobId.slice(0, 8)} was not recorded on the scene: ${e.message}`));
  }

  return jobId;
}

async function handleRenderCompleted(projectId, sceneId, jobId, opts = {}) {
  console.log(`✅ CD scene render done: ${projectId} / ${sceneId} → ${jobId.slice(0, 8)}`);
  const fresh = await getProject(projectId);
  if (!fresh) return;
  const scene = fresh.treatment?.scenes?.find((s) => s.sceneId === sceneId);
  if (!scene || (opts.workRevision !== undefined && opts.workRevision !== (scene.workRevision || 0))) return;
  // autoAcceptScenes — smoke-test path that bypasses the cognitive evaluator.
  // Mark the scene accepted with a synthetic evaluation, drop the rendered
  // video into the project's collection, and let the orchestrator advance.
  // No Claude task spawned, so a smoke run completes in render time only.
  if (fresh.autoAcceptScenes === true) {
    // If the scene asked for i2v continuation but the runner silently fell
    // back to text-to-video (prior render's last frame was missing or
    // unextractable), we MUST fail here. Otherwise the smoke test would
    // report green even when continuation chaining is broken — exactly the
    // regression this fixture is supposed to catch.
    //
    // Bypass handleRenderFailed: that function retries up to
    // CD_MAX_SCENE_RETRIES, and a broken last-frame extraction will fail the
    // same way every retry — burning three more full renders before
    // surfacing the regression. Mark terminal directly and let the
    // completion hook decide what to do next.
    if (opts.continuationFellBack && scene.useContinuationFromPrior) {
      const reason = `scene ${sceneId} requested continuation but fell back to text-to-video`;
      console.error(`❌ CD auto-accept: ${reason} — failing the entire smoke project so the regression is visible immediately (one accepted scene + later failures would still stitch + complete and hide this).`);
      // Failing only the scene isn't enough: advanceAfterSceneSettled keeps
      // going as long as at least one scene was accepted, which would then
      // stitch the surviving clips into a `complete` project and report the
      // smoke run as green even though i2v chaining is provably broken.
      // Fail the whole project so the smoke fixture goes red.
      await failScene(projectId, sceneId, `Render failed: ${reason}`, opts.workRevision);
      await updateProject(projectId, {
        status: 'failed',
        failureReason: `i2v continuation regression detected: ${reason}`,
      }).catch((e) => logFailureWithStack(`❌ CD updateProject(failed) for ${projectId} failed`, e));
      return;
    }
    const videoPath = join(PATHS.videos, `${jobId}.mp4`);
    const playable = await verifyVideoPlayable(videoPath);
    if (!playable.ok) {
      const reason = playable.reason || 'video file unplayable';
      console.error(`❌ CD auto-accept: video unplayable for ${jobId.slice(0, 8)}: ${reason} — failing smoke project directly (retrying would waste renders; a broken render must not produce a green smoke result).`);
      await failScene(projectId, sceneId, `Render failed: ${reason}`, opts.workRevision);
      await updateProject(projectId, {
        status: 'failed',
        failureReason: `unplayable render detected: ${reason}`,
      }).catch((e) => logFailureWithStack(`❌ CD updateProject(failed) for ${projectId} failed`, e));
      return;
    }
    await updateScene(projectId, sceneId, {
      ...revisionPatch(opts.workRevision),
      status: 'accepted',
      renderedJobId: jobId,
      evaluation: {
        accepted: true,
        score: 1,
        notes: 'auto-accepted (autoAcceptScenes)',
        sampledAt: new Date().toISOString(),
      },
    });
    if (fresh.collectionId) {
      await addItem(fresh.collectionId, { kind: 'video', ref: jobId })
        .catch((e) => console.log(`⚠️ CD auto-accept addItem failed: ${e.message}`));
    }
    const { advanceAfterSceneSettled } = await import('./completionHook.js');
    await advanceAfterSceneSettled(projectId);
    return;
  }
  // Helper: persist the completed render and skip the evaluator. The
  // pause/fail-aware path keeps the scene in `evaluating` with the
  // renderedJobId set so resume can pick up evaluation directly without
  // re-rendering. completionHook#advanceAfterSceneSettled detects
  // orphaned `evaluating` scenes (renderedJobId set, no live evaluate
  // run in runs[]) and re-fires the evaluator — closing the loop without
  // wasting the rendered clip.
  const skipEvaluatorForPause = async (statusLabel, frames) => {
    await updateScene(projectId, sceneId, {
      ...revisionPatch(opts.workRevision),
      status: 'evaluating',
      renderedJobId: jobId,
      evaluationFrames: frames,
    });
    console.log(`⏸️  CD project ${projectId} is ${statusLabel} — render landed during pause; persisting renderedJobId on scene ${sceneId} and deferring evaluator to resume.`);
  };
  // Pre-frame-sample status check: a user pause that landed while the
  // render was in flight should short-circuit BEFORE we burn ffprobe +
  // ffmpeg cycles writing throwaway thumbnails. Frames will be sampled
  // on resume by advanceAfterSceneSettled instead.
  if (fresh.status === 'paused' || fresh.status === 'failed') {
    await skipEvaluatorForPause(fresh.status, []);
    return;
  }
  // The sampled `${jobId}-fN.jpg` frames and the scene row that names them are
  // one durable publication: hold backup admission from the first frame write
  // through that row, so a snapshot never dumps a row naming frames its file
  // copy missed. The evaluator dispatch below stays outside the lease. Resolves
  // null when a pause landed during sampling (its frames are persisted then).
  const evaluationFrames = await withBackupAssetPublication(async () => {
    const frames = await sampleEvaluationFrames(jobId).catch((err) => {
      console.error(`❌ CD sampleEvaluationFrames failed for ${jobId.slice(0, 8)}: ${err.message}`);
      return [];
    });
    // Re-check immediately before the agent-task enqueue. Single-user
    // single-instance app per AGENTS.md, but pause IS a real user action
    // and the API roundtrip can land between this read and the enqueue
    // below. The cost of one extra read is trivial vs. spending an agent
    // run on work the user explicitly canceled.
    const postFrames = await getProject(projectId);
    if (postFrames?.status === 'paused' || postFrames?.status === 'failed') {
      await skipEvaluatorForPause(postFrames.status, frames);
      return null;
    }
    await updateScene(projectId, sceneId, {
      ...revisionPatch(opts.workRevision),
      status: 'evaluating',
      renderedJobId: jobId,
      evaluationFrames: frames,
    });
    return frames;
  });
  if (!evaluationFrames) return;
  // Final pause guard: close the async gap between the postFrames check above
  // and the enqueue below. The scene is already persisted in 'evaluating' with
  // renderedJobId set, so advanceAfterSceneSettled's resume path will pick it
  // up correctly on the next Resume click — no further action needed here.
  const postUpdate = await getProject(projectId);
  if (postUpdate?.status === 'paused' || postUpdate?.status === 'failed') {
    console.log(`⏸️  CD project ${projectId} is ${postUpdate.status} — paused during updateScene; renderedJobId persisted on scene ${sceneId}, deferring evaluator to resume.`);
    return;
  }
  // Settle the render: evaluate on a local vision model server-side when one is
  // configured, otherwise fall back to the Opus CoS agent. dispatchSceneEvaluation
  // never throws (runs outside the request lifecycle).
  await dispatchSceneEvaluation(fresh, { ...scene, renderedJobId: jobId, status: 'evaluating', evaluationFrames });
}

async function handleRenderCanceled(projectId, sceneId, workRevision, isCurrent) {
  const project = await getProject(projectId);
  const scene = project?.treatment?.scenes?.find((s) => s.sceneId === sceneId);
  if (!isCurrent() || scene?.status !== 'rendering' || (workRevision !== undefined && workRevision !== (scene.workRevision || 0))) return;
  console.log(`🛑 CD scene ${sceneId} render canceled by user`);
  await failScene(projectId, sceneId, 'Render canceled by user', workRevision);
  const { advanceAfterSceneSettled } = await import('./completionHook.js');
  await advanceAfterSceneSettled(projectId);
}

async function handleRenderFailed(projectId, sceneId, errorMsg, { retry = true, workRevision, job = null } = {}) {
  const fresh = await getProject(projectId);
  if (!fresh) return;
  const scene = fresh.treatment?.scenes?.find((s) => s.sceneId === sceneId);
  if (!scene || (workRevision !== undefined && workRevision !== (scene.workRevision || 0))) return;
  const decision = decideSceneRetry({ project: fresh, scene, cause: 'render-failed', error: errorMsg, job });
  if (decision.action === 'hold') {
    if (fresh.workspace === 'video') {
      const { pauseVideoExecution } = await import('./videoExecution.js');
      await pauseVideoExecution(projectId, decision.reason);
      return;
    }
    await holdScene(fresh, scene, { ...decision, jobId: job.id, params: job.params });
    return;
  }
  if (retry && decision.action === 'retry') {
    const { nextRetry, limit } = decision;
    console.log(`🔁 CD scene ${sceneId} render failed (${errorMsg}) — retry ${nextRetry}/${limit}`);
    await updateScene(projectId, sceneId, { ...revisionPatch(workRevision), status: 'pending', retryCount: nextRetry });
    const updated = { ...scene, retryCount: nextRetry };
    await runSceneRender(fresh, updated);
    return;
  }
  console.error(`❌ CD scene ${sceneId} render failed terminally: ${errorMsg}`);
  await failScene(projectId, sceneId, `Render failed: ${errorMsg}`, workRevision);
  // The completionHook will be triggered when the evaluate-step is skipped;
  // here we delegate by directly invoking the hook's logic via a synthetic
  // re-evaluation of project state. Simplest: import and call.
  const { advanceAfterSceneSettled } = await import('./completionHook.js');
  await advanceAfterSceneSettled(projectId);
}
