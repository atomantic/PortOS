/**
 * Video Gen — creative-surface backend pin → job params (#3135 / #3231 Phase 4).
 *
 * A Creative Director project can pin which backend renders its video
 * (`project.renderBackend.video = { mode, modelId }`), and a creative
 * commission is the main thing that sets it: the commission's
 * `generation.videoMode` / `.videoModelId` ride onto the project it mints each
 * fire (see creativeCommissions/abilityAdapters.js#buildRenderBackendPin).
 *
 * TWO different surfaces enqueue video for such a project, and both have to
 * honor that pin:
 *
 *   1. the PLAN-driven path — the planner LLM's `media_enqueueVideoJob` tool
 *      (`services/creative/tools/media.js#enforceRenderBackendPin`); and
 *   2. the TREATMENT/SCENE path — `creativeDirector/sceneRunner.js`, which
 *      renders each treatment scene directly, with no LLM in the loop. This is
 *      the path a commission's video actually travels most of the time.
 *
 * #3135 wired only (1). So a commission pinned to Grok still rendered every
 * scene on the local MLX runtime, and an install with no `imageGen.local
 * .pythonPath` failed the whole project up front even though Grok was
 * configured, enabled, and explicitly pinned. This module is the ONE place the
 * resolution ladder and backend job shapes live, so the two surfaces cannot
 * drift apart again.
 *
 * The helpers take `settings` rather than reading them, so the callers keep
 * their existing single settings read per enqueue.
 */

import { isDefaultA2vLoraStages } from '../../lib/video/videoLoraStageValidation.js';

import { RENDER_TARGET, normalizeRenderPinValue } from '../../lib/renderTargets.js';
import { grokVideoClipParams } from '../../lib/grokVideoClip.js';
import { nearestReactorAspect } from '../../lib/reactorVideoClip.js';
import { getRunwayVideoModel } from '../../lib/runwayVideoModels.js';
import { getHiggsfieldVideoModel } from '../../lib/higgsfieldVideoModels.js';
import { GOOGLE_DEFAULT_VIDEO_MODEL, getGoogleVideoModel } from '../../lib/googleVideoModels.js';
import { getVivixVideoModel } from '../../lib/video/vivixVideoModels.js';
import { GEMINI_WEB_ASPECTS, geminiWebRendersCanvas } from '../../lib/geminiWebVideo.js';
import { GENERATION_MODE_LABELS, VIDEO_BACKENDS_WITHOUT_NEGATIVE_PROMPT } from '../../lib/generationModes.js';
import { resolveImageInputPath } from '../../lib/pathSafety.js';
import { ServerError } from '../../lib/errorHandler.js';
import { renderTargetDefaults } from '../imageGen/cloudProviderConfig.js';
import { VIDEO_GEN_MODE, VIDEO_GEN_MODES, resolveVideoMode, hasVideoPin, isVideoModeUsable } from './modes.js';

const PIN_MODEL_BY_MODE = Object.freeze({
  [VIDEO_GEN_MODE.FAL]: id => id,
  [VIDEO_GEN_MODE.RUNWAY]: id => getRunwayVideoModel(id)?.id ?? null,
  [VIDEO_GEN_MODE.HIGGSFIELD]: id => getHiggsfieldVideoModel(id)?.id ?? null,
  [VIDEO_GEN_MODE.GOOGLE]: id => getGoogleVideoModel(id)?.id ?? null,
  [VIDEO_GEN_MODE.VIVIX]: id => getVivixVideoModel(id)?.id ?? null,
});

/** Why this install cannot render video on a chosen backend, or null when it can. */
export const videoBackendIssue = (settings, mode) => (isVideoModeUsable(settings, mode)
  ? null
  : `The selected ${GENERATION_MODE_LABELS[mode] ?? mode} video backend is unavailable. Enable it and configure its credentials in Settings, or choose another video backend.`);

/** Refuses a chosen backend this install cannot use, instead of rendering on another one. */
export function assertVideoBackendUsable(settings, mode) {
  const issue = videoBackendIssue(settings, mode);
  if (issue) throw new ServerError(issue, { status: 409, code: 'VIDEO_BACKEND_UNAVAILABLE' });
}

// Backends that offer only some output formats, and would quietly answer the others with the nearest one.
const LIMITED_FORMATS = Object.freeze({
  [VIDEO_GEN_MODE.GEMINI]: GEMINI_WEB_ASPECTS,
  [VIDEO_GEN_MODE.GOOGLE]: getGoogleVideoModel(GOOGLE_DEFAULT_VIDEO_MODEL).aspectRatios,
});

/** Why a backend cannot render an output format such as '1:1', or null when it can. */
export const videoFormatIssue = (mode, aspectRatio) => (!LIMITED_FORMATS[mode] || LIMITED_FORMATS[mode].includes(aspectRatio)
  ? null
  : `${GENERATION_MODE_LABELS[mode]} renders ${LIMITED_FORMATS[mode].join(' or ')} video only, not ${aspectRatio}. Change the output format or choose another video backend.`);

/**
 * Resolve the video backend for a CD project through the pin ladder: the
 * project's own `renderBackend.video` pin (per-record, wins) → the surface's
 * `renderDefaults[target].videoMode` pin → the install-wide
 * `settings.videoGen.mode` pin → LOCAL. Every rung is usability-gated by
 * `resolveVideoMode`, so a pin naming a backend whose toggle has since been
 * switched off degrades to local rather than bricking a nightly commission.
 *
 * `pinned` reports whether ANY rung named a backend (presence only, no
 * usability gating) — it's what lets a caller with a "byte-identical when
 * nothing is pinned" contract (enforceRenderBackendPin) return the caller's
 * params untouched instead of re-deriving them.
 *
 * `modelId` belongs to the resolved backend: local catalog pins follow the
 * existing project → target precedence; hosted model ids come only from
 * an explicit project pin for that backend. Grok and Reactor use their renderer's own model.
 */
export function resolveVideoBackendPin(project, settings, { target = RENDER_TARGET.CREATIVE_AGENT } = {}) {
  const raw = project?.renderBackend?.video || null;
  // Normalize the project's own pin through the SAME rule the settings rungs
  // use (`normalizeRenderPinValue`): the `'auto'` sentinel and blank strings
  // mean "no pin — fall through". A bare truthiness check would read a stored
  // `{ mode: 'auto' }` as a real pin and cost the caller its byte-identical
  // passthrough. Commissions never persist `auto` (buildRenderBackendPin drops
  // it), but a hand-made or peer-synced project can carry the sentinel.
  const mode = normalizeRenderPinValue(raw?.mode);
  const targetDefaults = renderTargetDefaults(settings, target);
  const strictMode = mode || normalizeRenderPinValue(targetDefaults.videoMode) || normalizeRenderPinValue(settings?.videoGen?.mode) || VIDEO_GEN_MODE.LOCAL;
  if (project?.workspace === 'video') assertVideoBackendUsable(settings, strictMode);
  const resolvedMode = project?.workspace === 'video' ? strictMode : resolveVideoMode(mode, settings, { target });
  const hasHostedModel = Object.hasOwn(PIN_MODEL_BY_MODE, mode);
  // A disabled hosted API pin must not pass its model id into the legacy local fallback.
  const cloudModelPin = hasHostedModel || mode === VIDEO_GEN_MODE.REACTOR;
  const requestedModel = normalizeRenderPinValue(raw?.modelId);
  let modelId = null;
  if (resolvedMode === VIDEO_GEN_MODE.LOCAL) {
    modelId = (!cloudModelPin && requestedModel) || targetDefaults.videoModel || null;
  } else if (resolvedMode === mode && hasHostedModel) {
    modelId = PIN_MODEL_BY_MODE[mode](requestedModel);
  }
  return {
    // A model pin counts as a pin even with no mode beside it. Naming a local
    // video model IS a configured choice, and the resolved mode for an
    // otherwise-unpinned lane is LOCAL — the one backend that consumes a model
    // id — so there is always something for it to apply to. Gating `pinned` on
    // the mode alone made the two surfaces disagree: the scene path reads
    // `modelId` unconditionally and would honor it, while the planner path
    // takes its byte-identical early return and drops it. Nothing configured
    // still yields `pinned: false`, so the auto-is-byte-identical contract is
    // intact — the only jobs that change are ones the user asked to change.
    pinned: !!mode || !!modelId || hasVideoPin(settings, { target }),
    // What the project ASKED for, normalized — null when it pinned nothing.
    // Distinct from `mode` (what it GOT): when the two disagree, the ladder
    // degraded an unusable pin, and only the caller has the context to decide
    // whether that's worth reporting.
    requested: mode,
    mode: resolvedMode,
    modelId,
  };
}

/**
 * The Grok-lane job params for a video render.
 *
 * `mode: 'grok'` is the media-job queue's backend discriminator (it dispatches
 * to videoGen/grok.js on exactly this key); the t2v/i2v semantic that the local
 * lane keeps in `mode` travels as `videoMode` instead, matching what
 * routes/videoGen.js enqueues. videoGen/grok.js reads the same
 * `settings.imageGen.grok` slice the image path does — one CLI, one config.
 *
 * Clip length crosses a contract boundary here. Other surfaces author a
 * duration in continuous seconds, while Grok delivers 6, 10, or 15 seconds
 * (see lib/grokVideoClip.js). A request that fits in one clip rounds up.
 * A longer request, such as a 30s video commission, is `chainDurations`:
 * each later clip starts from the previous clip's last frame and the clips
 * are stitched. `duration` stays the first clip's length.
 *
 * Returns only the keys that are grok-specific, so a caller merges it over its
 * own params rather than being handed a whole job. That matters for geometry:
 * both callers already carry the project's `width`/`height`, and grok.js
 * derives its base-image aspect ratio from those in preference to the
 * configured `imageGen.grok.aspectRatio` — so this must not restate (or drop)
 * them, only supply the ratio fallback for a caller that has no geometry.
 */
export function grokVideoJobParams(settings, { sourceImagePath = null, durationSeconds } = {}) {
  const grok = settings?.imageGen?.grok || {};
  return {
    mode: VIDEO_GEN_MODE.GROK,
    videoMode: sourceImagePath ? 'image' : 'text',
    grokPath: grok.grokPath,
    ...grokVideoClipParams(durationSeconds),
    ...(grok.aspectRatio ? { aspectRatio: grok.aspectRatio } : {}),
  };
}

/**
 * Apply a resolved creative video pin to the queue's renderer contract. Both
 * planner tools and direct scenes use this boundary so cloud backend tokens
 * cannot fall into local text/image mode or local-model reconciliation.
 *
 * Local params keep their semantic mode and conditioning intact. Cloud workers
 * accept a first frame, not local keyframe/audio/LoRA machinery; refuse those
 * requests before enqueue instead of producing an unconditioned paid clip.
 * Backend workers retain their own duration/prompt validation before submission
 * (in particular Reactor's shared short-clip limits, never a project-length clip).
 *
 * This is also where planner output crosses to a third party: a hosted worker
 * reads the files its params name and sends them to its provider, and the
 * planner writes those params freehand. So the start frame is re-anchored to
 * the approved image roots (`resolveImageInputPath`, the rule the cloud image
 * tools and the federated uploader apply) and refused when it resolves to
 * nothing, and every other path-bearing input is refused outright: neither
 * creative surface stages uploads or builds cast sheets, so one here was never
 * resolved by this server.
 */
export function videoBackendJobParams(settings, pin, params = {}, { durationSeconds } = {}) {
  if (pin.mode === VIDEO_GEN_MODE.LOCAL) {
    const base = VIDEO_GEN_MODES.includes(params.mode)
      ? (({ mode: _backend, ...rest }) => rest)(params)
      : params;
    return pin.modelId ? { ...base, modelId: pin.modelId } : base;
  }

  const semantic = VIDEO_GEN_MODES.includes(params.mode) ? params.videoMode : params.mode;
  const hasInput = (value) => Array.isArray(value) ? value.length > 0 : Boolean(value);
  const unsupported = [
    'keyframes', 'lastImagePath', 'lastImageFile', 'audioFilePath', 'audioFile',
    'extendFromVideoId', 'extendFromVideoPath', 'icReferencePaths',
    'icReferenceVideoIds', 'icReferenceImageFiles', 'referenceImageFiles', 'referenceImagePaths', 'referenceVideoIds', 'referenceVideoPaths', 'referenceAudioPaths', 'loras', 'loraPaths', 'loraFilenames',
    'castReferences', 'guidanceImagePath', 'sourceVideoPath', 'runwayVideoPath', 'runwayCharacterVideoPath', 'uploadedTempPath', 'uploadedTempPaths',
  ].filter((key) => hasInput(params[key]));
  const startFrame = hasInput(params.sourceImagePath) ? params.sourceImagePath : params.sourceImageFile;
  const sourceImagePath = hasInput(startFrame) ? resolveImageInputPath(startFrame) : null;
  if (hasInput(startFrame) && !sourceImagePath) unsupported.push('a start frame that is missing or outside the image library');
  if (!isDefaultA2vLoraStages(params.a2vLoraStageStrengths)) unsupported.push('per-stage user LoRA strengths');
  if (semantic && semantic !== 'text' && semantic !== 'image') unsupported.push(`mode ${semantic}`);
  if (Number(params.chunks) > 1) unsupported.push('chained chunks');
  if (Number(params.batchSize) > 1) unsupported.push('batched clips');
  if (params.disableAudio === true) unsupported.push('audio-disabled output');
  if (params.i2vReferenceMode && params.i2vReferenceMode !== 'anchor') unsupported.push('inspire reference mode');
  if (params.continueFromClipId && pin.mode !== VIDEO_GEN_MODE.REACTOR) unsupported.push('Reactor clip continuation');
  if (VIDEO_BACKENDS_WITHOUT_NEGATIVE_PROMPT.includes(pin.mode) && String(params.negativePrompt ?? '').trim()) {
    unsupported.push('a negative prompt');
  }
  if (pin.mode === VIDEO_GEN_MODE.GEMINI) {
    // The composer answers every unsupported shape with Landscape.
    if (!geminiWebRendersCanvas(params.frameAspect || params.aspectRatio, params.width, params.height)) {
      unsupported.push(`this canvas (it renders ${GEMINI_WEB_ASPECTS.join(' or ')} only)`);
    }
  }
  if (unsupported.length) {
    throw new ServerError(
      `The ${pin.mode} video backend cannot honor ${unsupported.join(', ')}. Remove those inputs or choose a compatible render backend.`,
      { status: 400, code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED' },
    );
  }

  // Keep attribution, geometry and source references, but never carry local
  // runtime/model knobs into a paid renderer with a different model namespace.
  const {
    modelId: _model, pythonPath: _python, numFrames: _frames, fps: _fps,
    steps: _steps, guidanceScale: _guidance, tiling: _tiling,
    imageStrength: _strength, disableAudio: _audio, sourceImageFile: _sourceFile, ...rest
  } = params;
  const base = sourceImagePath ? { ...rest, sourceImagePath } : rest;
  const duration = params.duration ?? params.durationSeconds ?? durationSeconds;
  if (pin.mode === VIDEO_GEN_MODE.GROK) {
    return { ...base, ...grokVideoJobParams(settings, { sourceImagePath, durationSeconds: duration }) };
  }
  const hostedParams = { ...base, mode: pin.mode, videoMode: sourceImagePath ? 'image' : 'text' };
  if (Object.hasOwn(PIN_MODEL_BY_MODE, pin.mode)) {
    return {
      ...hostedParams,
      ...(pin.modelId ? { modelId: pin.modelId } : {}),
      ...(duration != null ? { duration } : {}),
    };
  }
  // Gemini sets its own clip length and does not accept a model pin.
  if (pin.mode === VIDEO_GEN_MODE.GEMINI) return hostedParams;
  if (pin.mode === VIDEO_GEN_MODE.REACTOR) {
    const seconds = params.seconds ?? duration;
    const aspect = Number(params.width) > 0 && Number(params.height) > 0
      ? nearestReactorAspect(params.width, params.height)
      : params.aspect ?? params.aspectRatio;
    return {
      ...hostedParams,
      ...(seconds != null ? { seconds } : {}),
      ...(aspect ? { aspect } : {}),
    };
  }
  throw new ServerError('Unknown video backend; choose a configured render backend.', {
    status: 400, code: 'VIDEO_BACKEND_UNSUPPORTED',
  });
}
