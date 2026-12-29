/**
 * Media-domain creative tools (#2183). Conductor wrappers over the media job
 * queue. Each enqueue tags the job's `owner` back to the calling project so the
 * orchestration's renders are attributable via `listJobs({ owner })`.
 */

import { loadLateBoundService } from '../../../lib/lateBoundServices.js';
import { COMMISSION_IMAGE_MODEL_MODES } from '../../../lib/creative/commissionProduction.js';
import { z } from '../../../lib/schema/index.js';
import { enqueueUnattendedMediaJob, hasConfiguredMediaRoute } from '../../federatedMedia/defaultRouting.js';
import { ASPECT_PRESETS, QUALITY_PRESETS, presetToRenderParams } from '../../../lib/creative/creativeDirectorPresets.js';
import { getSettings } from '../../settings.js';
import { IMAGE_GEN_MODE, resolveQueueImageMode } from '../../imageGen/modes.js';
import { renderTargetDefaults } from '../../imageGen/cloudProviderConfig.js';
import { RENDER_TARGET } from '../../../lib/renderTargets.js';
import { resolveImageCleaners } from '../../../lib/image/imageCleanDefaults.js';
import { requestTakesInputImages, maxInputImages, IMAGE_REFERENCE_REQUEST_LIMIT } from '../../../lib/image/imageGenCapabilities.js';
import { CLOUD_VIDEO_GEN_MODES, VIDEO_GEN_MODE } from '../../videoGen/modes.js';
import { videoBackendJobParams, resolveVideoBackendPin } from '../../videoGen/backendPin.js';
import { getDefaultVideoModelId, getImageModels, getVideoModels, isEditOnly } from '../../../lib/mediaModels.js';
import { localImageInputLimits } from '../../../lib/localImageInputRules.js';
import { chosenLengthSeconds, directorChoosesLength, hostedLengthChoices } from '../../../lib/creative/creativeDirectorVideoCompiler.js';
import { REACTOR_MAX_PROMPT_LENGTH } from '../../../lib/reactorVideoClip.js';
import { hostedPromptOverLimit } from '../../../lib/hostedVideoClipOptions.js';
import { GENERATION_MODE_LABELS } from '../../../lib/generationModes.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { coveringLength } from '../../../lib/hostedVideoClipRules.js';
import { fitVideoParamsToModel } from '../../../lib/video/fitVideoParams.js';
import { FRAME_OPTIONS } from '../../../lib/video/videoFrameOptions.js';
import { commissionSkipReason } from '../../../lib/creative/commissionSkipReasons.js';
import { COST_RENDER, resolveOwner } from './shared.js';

// No renderer takes a longer single clip: local models end here, and a peer refuses more than 1024 frames.
const LONGEST_CLIP_FRAMES = FRAME_OPTIONS.at(-1);

const paramsSchema = z.object({ params: z.record(z.any()).default({}), owner: z.string().optional() });

/** No video backend reads `style`, so the look the planner wrote there becomes the last sentence of the prompt. */
function foldStyleIntoPrompt({ style, ...params }) {
  const look = typeof style === 'string' ? style.trim() : '';
  const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
  if (!look || !prompt || prompt.includes(look)) return params;
  return { ...params, prompt: `${prompt}${/[.!?…]$/.test(prompt) ? '' : '.'} ${look}` };
}

/**
 * Force a video render's dimensions + quality knobs onto the project's LOCKED
 * preset, overriding whatever the planner LLM authored.
 *
 * The planner (cd-plan) writes `media_enqueueVideoJob` params freehand and has
 * historically guessed an `aspectRatio` string (e.g. "16:9") that the video
 * worker doesn't even read — `generateVideo` consumes `width`/`height`, not
 * `aspectRatio`, and defaults to a 768×512 box when they're absent. That silently
 * dropped the project's chosen 9:16. A project's aspect ratio / quality / target
 * duration are locked at creation (see creativeDirectorPresets.js), so resolve
 * them deterministically here rather than trusting the LLM to reproduce them.
 *
 * The planner still owns the CREATIVE params (`prompt`, `negativePrompt`,
 * `style`). A commission's length is the form's, unless the user left it to the
 * Creative Director; a general CD project may use shorter per-step beats. Only
 * render controls are enforced. An
 * unrecognized aspect/quality (hand-edited/legacy project) falls through to the
 * LLM's params untouched — best-effort, never throws.
 */
function enforceVideoRenderPreset(params, project) {
  // Only a directive-driven CD project locks a preset; a bare enqueue (no
  // recognized aspect/quality) keeps the caller's params as-is.
  if (!project || !ASPECT_PRESETS[project.aspectRatio] || !QUALITY_PRESETS[project.quality]) {
    return params;
  }
  // The planner may legitimately ask for a shorter beat than the project target,
  // so a positive per-step durationSeconds wins; otherwise use the project's.
  const targetAbility = project.directive?.constraints?.targetAbility;
  const isCommission = targetAbility === 'video' || targetAbility === 'music-video';
  const stepDuration = Number(params?.durationSeconds);
  let durationSeconds = project.targetDurationSeconds || 10;
  if (directorChoosesLength(project)) {
    durationSeconds = Math.min(chosenLengthSeconds(project, stepDuration), LONGEST_CLIP_FRAMES / QUALITY_PRESETS[project.quality].fps);
  } else if (!isCommission && stepDuration > 0) durationSeconds = stepDuration;
  const preset = presetToRenderParams({
    aspectRatio: project.aspectRatio,
    quality: project.quality,
    durationSeconds,
  });
  // Drop the worker-ignored `aspectRatio` key so a stale value can't mislead, and
  // force the locked geometry + quality-derived knobs.
  const { aspectRatio: _ignored, ...rest } = params || {};
  // A hosted backend reads these before `durationSeconds`, and the last one buys several clips.
  if (isCommission) for (const key of ['duration', 'seconds', 'chainDurations']) delete rest[key];
  return {
    ...rest,
    durationSeconds,
    width: preset.width,
    height: preset.height,
    fps: preset.fps,
    numFrames: preset.numFrames,
    steps: preset.steps,
    guidanceScale: preset.guidanceScale,
  };
}

function enforceImageRenderPreset(params, project) {
  if ((!project?.commissionProduction && project?.directive?.constraints?.targetAbility !== 'image')
      || !ASPECT_PRESETS[project.aspectRatio] || !QUALITY_PRESETS[project.quality]) {
    return params;
  }
  const aspect = ASPECT_PRESETS[project.aspectRatio];
  const quality = QUALITY_PRESETS[project.quality];
  const { aspectRatio: _ignored, ...rest } = params || {};
  return {
    ...rest,
    width: aspect.width,
    height: aspect.height,
    steps: quality.steps,
    guidance: quality.guidance,
    cfgScale: quality.guidance,
  };
}

export function reconcileVideoParamsWithModel(params, project, models = getVideoModels()) {
  const locked = enforceVideoRenderPreset(params, project);
  if (locked === params) return params;
  const requestedModelId = locked.modelId || project.modelId || getDefaultVideoModelId();
  const model = models.find((entry) => entry.id === requestedModelId) || null;
  const aspectValue = locked.width / locked.height;
  const resolution = Array.isArray(model?.resolutionOptions) && model.resolutionOptions.length
    ? model.resolutionOptions.reduce((best, option) => {
      const distance = Math.abs((Number(option.w) / Number(option.h)) - aspectValue);
      return !best || distance < best.distance ? { option, distance } : best;
    }, null)?.option
    : null;
  const fitted = fitVideoParamsToModel({
    ...locked,
    modelId: requestedModelId,
    width: Number(resolution?.w) || locked.width,
    height: Number(resolution?.h) || locked.height,
  }, model);
  return { ...fitted, durationSeconds: fitted.numFrames / fitted.fps };
}

/**
 * Tag a planner-enqueued audio job so the durable `creativeDirectorMusicBedHook`
 * files the finished track onto the owning project's `musicBed` field (#2772).
 *
 * Without this, a `music` commission's plan step enqueues an audio job that
 * completes with only a job id — `project.musicBed` stays null and the run has
 * no surfaced, rateable output. The first-pass music flow
 * (creativeDirector/firstPassMusicGen.js) already stamps this exact tag; the
 * planner path did not, so the hook never fired for planner-driven audio.
 *
 * Only tags inside a CD project context (`ctx.projectId`) — a bare enqueue with
 * no owning project keeps its params untouched. An explicit
 * `creativeDirectorMusicBed` already on the params (a caller that set its own
 * destination) wins and is left as-is.
 */
async function configureMusicJob(params, ctx, project) {
  if (!ctx?.projectId) return params;
  if ((ctx.targetAbility === 'music' || ctx.targetAbility === 'music-video') && !project) {
    throw new Error('commission-project-unavailable');
  }
  const { getCommissionMusicContextForProject } = await import('../../creativeCommissions/store.js');
  // Do not collapse a failed local provenance lookup into "not a taste run".
  // That would let planner-authored renderer/prompt guesses escape onto an
  // opted-in commission precisely when the local store is unavailable.
  const context = await getCommissionMusicContextForProject(ctx.projectId);
  if (!context) {
    const targetAbility = project?.directive?.constraints?.targetAbility;
    if (targetAbility !== 'music' && targetAbility !== 'music-video') {
      if (params?.creativeDirectorMusicBed) return params;
      return { ...params, creativeDirectorMusicBed: { projectId: ctx.projectId } };
    }
    const {
      engine: _plannerEngine,
      modelId: _plannerModel,
      repo: _plannerRepo,
      durationSec,
      durationMode: _plannerDurationMode,
      provenance: _plannerProvenance,
      ...rest
    } = params || {};
    const { resolveMusicEngineSelection } = await import('../../musicEngineCatalog.js');
    const { selection, reason } = await resolveMusicEngineSelection({
      seconds: directorChoosesLength(project) ? chosenLengthSeconds(project, durationSec) : project.targetDurationSeconds,
    });
    if (!selection) throw new Error(commissionSkipReason(reason));
    return { ...rest, ...selection, creativeDirectorMusicBed: { projectId: ctx.projectId } };
  }
  if (typeof context.prompt !== 'string' || !context.prompt.trim()) {
    throw new Error('taste-commission-prompt-unavailable');
  }
  const {
    engine: _plannerEngine,
    modelId: _plannerModel,
    repo: _plannerRepo,
    durationSec: _plannerDuration,
    durationMode: _plannerDurationMode,
    provenance: _plannerProvenance,
    ...rest
  } = params || {};
  return {
    ...rest,
    prompt: context.prompt,
    ...context.musicGeneration,
    creativeDirectorMusicBed: { projectId: ctx.projectId },
    provenance: {
      kind: 'creative-commission-music-taste',
      commissionId: context.commissionId,
      runId: context.runId,
      recipeVersion: context.tasteRecipe.version,
      sourceHash: context.tasteRecipe.sourceHash,
    },
  };
}

/**
 * The image backend for one commission render, or null when nothing names one (the job then keeps
 * its `mode`, or none, which the queue renders locally). Project pin → creative-agent
 * renderDefaults pin → for a plan step that names no backend, the saved `imageGen.mode`. Each is
 * usability-laddered so a disabled backend degrades instead of failing a nightly commission;
 * External remains exact when pinned and accepts text only. Only a SAVED mode counts, never a
 * derived default, so an install that saved none gets no hosted backend nobody picked. The
 * request's own input images and the project's style references (attached to a local render below)
 * are its input images (#23018).
 */
function resolveCommissionImageRoute(settings, params, project) {
  const pinned = project?.renderBackend?.image?.mode
    || renderTargetDefaults(settings, RENDER_TARGET.CREATIVE_AGENT).imageMode
    || (params.mode === IMAGE_GEN_MODE.EXTERNAL ? params.mode : null);
  if (!pinned && (params.mode || !settings.imageGen?.mode)) return null;
  const needsInputImages = requestTakesInputImages(params) || Boolean(project?.styleReferenceImages?.length);
  return { mode: resolveQueueImageMode(pinned, settings, { needsInputImages }), needsInputImages };
}

/**
 * Picks the model one local commission render names, or null to leave the plan step's params as they
 * are. Project pin → creative-agent render default → the plan step's own → the install's saved local
 * model. Only the project pin is taken on trust: the rest are passed over when this machine's
 * catalog cannot run them on this request.
 */
async function commissionLocalModelPicker(settings, params, project) {
  const pin = project?.renderBackend?.image;
  const pinned = (!pin?.mode || pin.mode === IMAGE_GEN_MODE.LOCAL) && pin?.modelId;
  if (pinned) return () => ({ id: pinned });
  const { preferredLocalImageModel } = await import('../../imageGen/prepareParams.js');
  const hasSource = Boolean(params.initImagePath || params.initImageFile);
  return (targetModelIds = []) => preferredLocalImageModel(
    settings, [...targetModelIds, params.modelId], (model) => hasSource || !isEditOnly(model),
  );
}

// A length the planner chose buys one clip: the shortest choice that covers it, or the longest there is.
// A model whose catalog names no length keeps the project's.
function oneClipSeconds(videoPin, params, project) {
  const lengths = hostedLengthChoices(videoPin, Boolean(params.sourceImagePath || params.sourceImageFile));
  return coveringLength(lengths, params.durationSeconds) ?? project.targetDurationSeconds;
}

/**
 * Force an image/video render onto the project's PINNED render backend (#3135),
 * overriding whatever `mode` the planner LLM authored, and give an unpinned image
 * render the saved Media Gen defaults (#26735).
 *
 * Backend dispatch in the media job queue is purely `job.params.mode`-driven
 * (`mediaJobQueue/execution.js#getGenModuleForJob`). The planner writes these params
 * freehand and — before #3135 — never set `mode` at all, so every plan-driven
 * render silently landed on local diffusion regardless of the user's intent. A
 * creative commission can now pin the backend per commission
 * (`generation.imageMode` / `.videoMode`); `buildRenderBackendPin` carries it onto
 * the project as `renderBackend`, and this is where it beats the LLM.
 *
 * The queue does NOT apply the install default: a job without a `mode` renders on
 * the local runtime with its built-in model. So an unpinned image step that names
 * no backend takes the saved `imageGen.mode` here, and a local one takes the saved
 * local model. With neither a pin nor a saved default, `params` change only
 * by a Clean C2PA or Denoise setting that is on. (The video ladder reads its own saved default in
 * `resolveVideoBackendPin`.)
 *
 * A pin is re-resolved against LIVE settings rather than trusted verbatim: the
 * cloud backends are gated on their `imageGen.<mode>.enabled` toggle, which the
 * user can flip off long after pinning. `resolveQueueImageMode` /
 * `resolveVideoMode` degrade an unusable pin to a usable backend (never throw) —
 * a nightly commission must still produce something rather than failing every
 * fire because a toggle moved. Cloud modes additionally need their provider knob
 * bundle (`codexPath`/`model`/`effort`, `grokPath`/`aspectRatio`) in the job
 * params, since the queue dispatches straight to the provider module and skips
 * the imageGen dispatcher that would otherwise assemble them.
 */
async function enforceRenderBackendPin(kind, params, project) {
  const settings = await getSettings().catch(() => null);
  if (!settings && project?.commissionProduction) throw new Error('Cannot read the render settings for this commission.');
  if (!settings) return params;

  // Each lane has a ladder (#3231): the project's own renderBackend pin
  // (per-record, wins) → the install-wide creative-agent renderDefaults pin
  // → the install-wide saved default (`videoGen.mode` / `imageGen.mode`).
  if (kind === 'video') {
    // The video ladder is shared verbatim with the scene-render path via
    // videoGen/backendPin.js, so the two enqueue surfaces resolve identically.
    const videoPin = resolveVideoBackendPin(project, settings);
    const requested = project?.renderBackend?.video;
    if (project?.commissionProduction && requested && (requested.mode !== videoPin.mode || (requested.modelId && requested.modelId !== videoPin.modelId))) {
      throw new Error('The selected video renderer is unavailable. Check Media Gen Settings before resuming.');
    }
    if (!videoPin.pinned) return params;
    if (directorChoosesLength(project) && videoPin.mode !== VIDEO_GEN_MODE.LOCAL) {
      params = { ...params, durationSeconds: oneClipSeconds(videoPin, params, project) };
    }
    return videoBackendJobParams(settings, videoPin, params, {
      durationSeconds: project?.targetDurationSeconds,
    });
  }

  const route = resolveCommissionImageRoute(settings, params, project);
  if (!route) {
    const cleaners = Object.entries(resolveImageCleaners(params, settings, params.mode || IMAGE_GEN_MODE.LOCAL));
    const cleaned = { ...params, ...Object.fromEntries(cleaners.filter(([, on]) => on)) };
    if (params.mode && params.mode !== IMAGE_GEN_MODE.LOCAL) return cleaned;
    const model = (await commissionLocalModelPicker(settings, params, project))();
    return model ? { ...cleaned, modelId: model.id } : cleaned;
  }
  const pin = project?.renderBackend?.image;
  if (project?.commissionProduction && pin && route.mode !== pin.mode) {
    throw new Error('The selected image renderer is unavailable. Check Media Gen Settings before resuming.');
  }
  const { imageJob, resolveQueueableImage } = await import('../../imageGen/queueableParams.js');
  const target = await resolveQueueableImage(settings, {
    ...route,
    target: RENDER_TARGET.CREATIVE_AGENT,
    ...(pin?.modelId && COMMISSION_IMAGE_MODEL_MODES.includes(pin.mode) && pin.mode !== IMAGE_GEN_MODE.LOCAL
      ? { pin } : {}),
    // Only a local render asks, so a local model never reaches a cloud backend.
    pickLocalModel: await commissionLocalModelPicker(settings, params, project),
    // A configured peer may render this job, so this machine's runtime cannot refuse it.
    checkLocalRuntime: false,
  }, null);
  const job = await imageJob(target, params);
  // The resolved backend and its settings win over anything the planner wrote.
  return { ...job.params, ...target.cloud?.jobParams, mode: job.mode };
}

/**
 * Condition an image render on the owning project's style reference
 * images (#8724) — the universe / mood-board images a Creative Commission's
 * style source resolved at fire time.
 *
 * Runs after the backend ladder, so `params.mode` and `params.modelId` are final:
 * an absent mode means the queue's local default. A model the catalog knows gets
 * only as many references as it takes.
 * Only a configured production supplies cloud image inputs. A planner that already chose its own
 * `referenceImagePaths` wins. A project without style references (every bare
 * CD project) returns `params` untouched.
 */
async function applyStyleReferenceImages(params, project) {
  if (!project?.styleReferenceImages?.length) return params;
  const cloud = params?.mode && params.mode !== IMAGE_GEN_MODE.LOCAL;
  if (cloud && !project.commissionProduction) return params;
  if (Array.isArray(params?.referenceImagePaths) && params.referenceImagePaths.length) return params;
  const { styleReferenceImagePaths } = await import('../../creativeStyleSources.js');
  const model = getImageModels().find((entry) => entry.id === params.modelId);
  const limit = cloud ? maxInputImages(params.mode, params.modelId || params.model) ?? IMAGE_REFERENCE_REQUEST_LIMIT
    : model ? localImageInputLimits(model).maxReferences : undefined;
  const referenceImagePaths = styleReferenceImagePaths(project.styleReferenceImages).slice(0, limit);
  return referenceImagePaths.length ? { ...params, referenceImagePaths } : params;
}

// Load the owning CD project ONCE per enqueue — both the video preset
// reconciliation and the render-backend pin read from it, and re-reading would
// double the store round-trips per plan step. Null outside a project context (a
// bare enqueue) or when the read fails: both forcing steps treat that as "no
// project locks anything" and pass the caller's params through.
async function loadOwningProject(ctx) {
  if (!ctx?.projectId) return null;
  const { getProject } = await import('../../creativeDirector/local.js');
  return getProject(ctx.projectId).catch(() => null);
}

const mediaTool = (kind, label) => ({
  name: `media_enqueue${label}Job`,
  description: `Enqueue a ${kind} media job. Long-running: returns a job handle; completion arrives via media-job events. Tags the job owner to the calling project.`,
  costClass: COST_RENDER,
  longRunning: true,
  schema: paramsSchema,
  parameters: {
    type: 'object',
    properties: {
      params: { type: 'object', description: `Job parameters for the ${kind} worker.` },
      owner: { type: 'string', description: 'Optional explicit owner tag (defaults to the calling project).' },
    },
    required: ['params'],
  },
  execute: async (args, ctx) => {
    let params = args.params || {};
    const owningProject = await loadOwningProject(ctx);
    let owningVideo = owningProject;
    if (owningVideo?.workspace === 'video') {
      if (kind !== 'video' || !ctx.videoStepId) throw new Error('Video production requires a bounded video plan step.');
      const { effectiveVideoProject } = await import('../../creativeDirector/videoExecution.js');
      owningVideo = effectiveVideoProject(owningVideo);
    } else owningVideo = null;
    if (kind === 'audio') {
      params = await configureMusicJob(params, ctx, owningProject);
    } else {
      // Image + video both consult the owning project: video for its locked
      // geometry preset, both for a pinned render backend (#3135).
      let project = owningVideo || owningProject;
      if (ctx.targetAbility && !project) throw new Error('commission-project-unavailable');
      if (project?.commissionProduction) {
        const { productionRender } = await import('../../creativeCommissions/productionRender.js');
        ({ project, params } = productionRender(project, ctx.commissionStepId, kind, params));
      }
      if (kind === 'video') {
        if (ctx.projectId) params = foldStyleIntoPrompt(params);
        params = enforceVideoRenderPreset(params, project);
      }
      if (kind === 'image') params = enforceImageRenderPreset(params, project);
      params = await enforceRenderBackendPin(kind, params, project);
      // Refused here, the planner reads why and writes a shorter one. A failed job on a paid backend would wait for the user as a possible bill.
      if (params.mode === VIDEO_GEN_MODE.REACTOR && params.prompt?.length > REACTOR_MAX_PROMPT_LENGTH) {
        throw new ServerError(`The prompt and style together are ${params.prompt.length} characters. Reactor takes at most ${REACTOR_MAX_PROMPT_LENGTH}, so shorten them.`, { status: 400, code: 'VIDEO_PROMPT_TOO_LONG' });
      }
      const over = kind === 'video' ? hostedPromptOverLimit(params) : null;
      if (over) {
        const parts = params.negativePrompt?.trim?.() ? 'The prompt, style and negative prompt' : 'The prompt and style';
        throw new ServerError(`${parts} together are ${over.length} characters. ${over.label} on ${GENERATION_MODE_LABELS[params.mode]} takes at most ${over.max}, so shorten them.`, { status: 400, code: 'VIDEO_PROMPT_TOO_LONG' });
      }
      if (kind === 'image') params = await applyStyleReferenceImages(params, project);
      // Resolve the selected local model AFTER the backend ladder has applied
      // project/install pins. The same model-catalog fields that drive Video
      // Gen's visible controls then snap the autonomous job onto that model's
      // canvas/FPS/frame options and remove controls the UI disables (for
      // example MiniMax H3's negative prompt and sampler knobs).
      //
      // SKIPPED for a routed job: the local model is not the one rendering, so
      // snapping to its catalog is meaningless — and actively harmful, because
      // it DELETES controls that model doesn't support. A dropped
      // `disableAudio: true` is invisible to the route's own guard, which would
      // then happily ship a job the peer renders with audio; a dropped
      // `negativePrompt` just silently changes the render.
      if (kind === 'video'
        && !CLOUD_VIDEO_GEN_MODES.includes(params?.mode)
        && !(await hasConfiguredMediaRoute('video'))) {
        params = reconcileVideoParamsWithModel(params, project);
      }
    }
    // Unattended jobs never name a peer — the planner is an LLM, and letting
    // it pick one is exactly the arbitrary-peer routing the provider contract
    // forbids. Routing comes from this instance's own settings instead, applied
    // by the shared unattended enqueue helper (which every autonomous render
    // path goes through, so a configured route can't apply to a project's
    // planner renders but not its scene renders). It resolves LAST, after the
    // project/install pin ladder above: a configured remote provider overrides
    // those local backend choices, and an unrouted job is unaffected.
    if (owningVideo) {
      const { enqueueVideoProductionJob } = await import('../../creativeDirector/videoExecution.js');
      const queued = await enqueueVideoProductionJob(owningVideo, { kind, params, stepId: ctx.videoStepId });
      if (!queued) throw new Error('Video production is paused or its execution limit is exhausted.');
      return queued;
    }
    if (owningProject?.commissionProduction) {
      const { fileCommissionCast } = await loadLateBoundService('commissionProduction');
      await fileCommissionCast(owningProject, ctx.checkCommissionActive);
      ctx.checkCommissionActive?.();
    }
    return enqueueUnattendedMediaJob({ kind, params, owner: resolveOwner(args, ctx) });
  },
});

export const MEDIA_TOOLS = [
  mediaTool('image', 'Image'),
  mediaTool('video', 'Video'),
  mediaTool('audio', 'Audio'),
];
