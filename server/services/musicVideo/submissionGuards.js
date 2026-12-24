/**
 * Music Video's last checks before a video submission is queued: gates, prompt, timing and action guards, dependency capture and cost stamp.
 *
 * Music Video checks a video submission runs as its last steps before the queue
 * write: the production and brief gates, the shot prompt, timing and action
 * contract guards, dependency capture and the board cost stamp. Staging and
 * FableLoom compilation can take real time, so everything here re-reads the
 * project and refuses a submission whose scene or song moved meanwhile.
 * Loaded on demand by `videoGen/submitJob.js`, only for a tagged submission.
 */
import { basename } from 'node:path';
import { musicVideoAspect } from '../../lib/musicVideo/musicVideoAspect.js';
import { ServerError } from '../../lib/errorHandler.js';
import { musicVideoGenerationAllowance, musicVideoNoVideoMessage } from '../../lib/musicVideo/musicVideoMediumPlan.js';
import { assertShotActionContract, withShotActionPrompt } from '../../lib/musicVideo/musicVideoActionContract.js';
import { captureClipReferenceDependency, captureTakeDependencies, musicVideoDependencyChanges } from '../../lib/musicVideo/musicVideoDependencies.js';
import { clipCastInputs } from '../../lib/musicVideo/musicVideoCharacterReferenceAge.js';
import { silentMotionPrompt } from '../../lib/musicVideo/musicVideoMotion.js';
import { musicVideoCreativeContext } from '../../lib/musicVideo/musicVideoCreativeContext.js';
import { musicVideoShotModelInput } from '../../lib/musicVideo/musicVideoShotPrompt.js';
import { slotTakeNote } from '../../lib/musicVideo/musicVideoTakeNote.js';
import { isLayeredComposition, sceneVisualLayer } from '../../lib/musicVideo/musicVideoLayers.js';
import { clipLengthShortfall, falSceneTake, runwaySceneTake, sceneRenderShot } from '../../lib/musicVideo/musicVideoShotTiming.js';
import { withMusicVideoHouseRules } from '../productionRules/houseRules.js';
import { VIDEO_GEN_MODE } from '../videoGen/modes.js';
import { hostedClipBodyFields, hostedClipRequest } from '../../lib/hostedVideoClipFields.js';

const SONG_SAMPLE_RATE = 48000;

const refuse = (status, code, message) => { throw new ServerError(message, { status, code }); };

/** A Music Video motion prompt for a take that hears no audio, with the project's look clauses removed. */
async function silentMusicVideoMotionPrompt(prompt, project, scene) {
  const { visualDirection } = await import('./handoff.js');
  return silentMotionPrompt(prompt, { styleParts: [project?.concept?.style, musicVideoCreativeContext(project?.concept, { moodBoard: false }),
    visualDirection(project?.visualSpec)].filter(Boolean), keep: [scene?.direction?.motionClause] });
}

/** Rewrites `params.prompt` for the shot, the owner's house rules last, and returns the labeled additions put around it. */
export async function composeShotPrompt(input) {
  const { body, params, scene } = input;
  const promptAdditions = await composeShotText(input);
  const ruled = await withMusicVideoHouseRules({ prompt: params.prompt, promptAdditions }, {
    kind: 'clip', projectId: body.musicVideo.projectId, scene, off: body.musicVideo.houseRules === false,
  });
  params.prompt = ruled.prompt;
  return ruled.promptAdditions;
}

async function composeShotText({ body, params, project, scene, prepared, performance, backend, greybox }) {
  const { musicVideo } = body;
  // A take that hears nothing (no lip-sync or supplied song audio) gets plain physical
  // motion: the model would act out song cues and look words instead of reading them.
  const hearsAudio = !!(performance || prepared.audio || params.audioConditioning || params.audioFilePath);
  const offsetSec = performance?.shotInstruction?.edit?.inSec || 0;
  if (musicVideo.compose) {
    // The director's text plus each labeled block PortOS adds (#11317), from the same
    // composer the shot card shows; a take that hears nothing gets no look or song timing.
    const composed = musicVideoShotModelInput(project, scene, {
      greybox, authored: params.prompt, asTyped: musicVideo.promptAsTyped === true, hears: hearsAudio, backend,
      audioReactive: musicVideo.audioReactive === true, offsetSec, fixes: body._clipFixes || '',
      // The director's note on the last clip take, unless the card switched it off for this render.
      takeNote: musicVideo.takeNote === false ? '' : slotTakeNote(scene, 'clip'),
      // The "People in frame" addition, unless the card switched it off for this render.
      castLock: musicVideo.castLock !== false,
      // A music-driven take on a reference model hears the song slice as "Audio 1" / @Audio1.
      audioReferenceModelId: backend === VIDEO_GEN_MODE.FAL ? performance?.modelId || null : null,
    });
    params.prompt = composed.prompt;
    return composed.promptAdditions;
  }
  // A client from before the composer sends its prompt already composed.
  // A shot card's prompt is sent as shown, its shot actions included; only a performance
  // take re-times them to its padded song slice.
  if (!musicVideo.promptAsTyped || performance) {
    params.prompt = withShotActionPrompt(params.prompt, project, scene, { offsetSec });
  }
  if (!hearsAudio && !musicVideo.promptAsTyped) params.prompt = await silentMusicVideoMotionPrompt(params.prompt, project, scene);
  if (greybox) {
    params.prompt = [params.prompt, ...greybox.promptAdditions.map((a) => a.text)].filter(Boolean).join('\n');
    return greybox.promptAdditions;
  }
  return [];
}

function assertShotTiming({ params, scene, performance, prepared }) {
  if (params.audioConditioning && Math.round(scene?.startSec * SONG_SAMPLE_RATE) !== params.audioConditioning.startSample) {
    refuse(409, 'MUSIC_VIDEO_SHOT_TIMING_CHANGED', 'Scene timing changed while source audio was prepared');
  }
  const interval = performance?.shotInstruction?.songInterval || prepared.audio?.songInterval;
  if (interval && (interval.startSec !== scene?.startSec || interval.endSec !== scene?.endSec)) {
    refuse(409, 'MUSIC_VIDEO_SHOT_TIMING_CHANGED', 'The shot timing changed while its performance audio was prepared — submit again');
  }
}

/** Refuses a provider clip too short for the shot's last action, and stamps the contract on the take. */
function applyActionContract({ params, scene, performance }) {
  const contract = scene?.direction?.actionContract;
  if (contract == null) return;
  const offsetSec = performance?.shotInstruction?.edit?.inSec || 0;
  const requestedSec = performance?.shotInstruction?.audioWindow?.durationSec ?? params.duration
    ?? (Number.isFinite(params.numFrames) ? (params.numFrames - 1) / (params.fps || 24) : null);
  const lastEventSec = Math.max(0, ...['actions', 'reactions'].flatMap((key) => (contract[key] || []).map((event) => event.endSec))) + offsetSec;
  if (Number.isFinite(requestedSec) && lastEventSec > requestedSec) {
    refuse(422, 'MUSIC_VIDEO_ACTION_CONTRACT_INVALID', 'Shot actions do not fit inside the requested provider clip — increase its duration');
  }
  params.shotInstruction = {
    ...(params.shotInstruction || { version: 1, shotMode: scene.shotMode || 'cutaway', songInterval: { startSec: scene.startSec, endSec: scene.endSec } }),
    actionContract: structuredClone(contract),
  };
}

async function assertSourceAudioCurrent({ project, prepared }) {
  if (!prepared.audio) return;
  if (musicVideoDependencyChanges(project, prepared.audio.audioDependencies).length) {
    refuse(409, 'MUSIC_VIDEO_AUDIO_SOURCE_CHANGED', 'The source song changed while supplied audio was prepared');
  }
  const { assertCurrentSourceAudioWindow } = await import('../federatedMedia/sourceAudio.js');
  await assertCurrentSourceAudioWindow(project, prepared.audio.audioConditioning);
}

function captureDependencies({ body, params, scene, prepared, project }) {
  if (!scene) return;
  // A style-break end frame (#11173) is a dependency too, so changing it stales the clip.
  const endImageId = body.lastImageFile && body.lastImageFile === scene.endImageId ? scene.endImageId : null;
  params.musicVideoDependencies = captureTakeDependencies(scene, prepared.sourceImagePath ? basename(prepared.sourceImagePath) : null, endImageId);
  if (body.mode === 'ic-ingredients-25') params.musicVideoDependencies.references.push(captureClipReferenceDependency(project, scene));
  if (prepared.audio) params.musicVideoDependencies.references.push(...prepared.audio.audioDependencies.references);
  // The character references this clip is sent (#16473), so its take can say when one changed after it.
  // A clip sent no reference images carries none; its look comes from its start frame.
  const castInputs = clipCastInputs(project, scene, [...(params.referenceImagePaths || []), ...(params.icReferencePaths || [])]
    .filter((path) => typeof path === 'string').map((path) => basename(path)));
  if (castInputs) params.musicVideoCastInputs = castInputs;
}

/**
 * A shot with a hand-set source clip length never renders shorter: a lane or
 * model that cannot reach it is refused with the lengths it delivers, not clamped.
 */
function assertClipLength({ body, scene, backend, project }) {
  const modelId = hostedClipRequest(backend, body).modelId ?? null;
  const short = clipLengthShortfall(scene, backend, body, modelId, project?.scenes);
  if (!short) return;
  const lengths = `This model renders ${short.supported.join(', ')} s.`;
  throw new ServerError(`A ${short.requestedSec} s source clip is longer than this render delivers. ${lengths} Pick another model or shorten the source clip length.`,
    { status: 422, code: 'MUSIC_VIDEO_CLIP_LENGTH_UNSUPPORTED', context: { requestedSec: short.requestedSec, supportedSec: short.supported } });
}

// The model, length and size a request body pins on `backend`.
const clipPins = (backend, body) => {
  const { modelId, duration, resolution } = hostedClipRequest(backend, body);
  return { modelId, duration, resolution };
};

// The priced hosted backends: each quotes the take it would render for a scene.
const SCENE_TAKE_BY_BACKEND = {
  [VIDEO_GEN_MODE.RUNWAY]: ({ body, scene, project }) => runwaySceneTake({
    scene,
    scenes: project.scenes,
    videoSettings: hostedClipBodyFields(VIDEO_GEN_MODE.RUNWAY, clipPins(VIDEO_GEN_MODE.RUNWAY, body)),
  }),
  [VIDEO_GEN_MODE.FAL]: ({ body, scene, project, performance }) => {
    const pins = clipPins(VIDEO_GEN_MODE.FAL, body);
    return falSceneTake({
      scene,
      scenes: project.scenes,
      videoSettings: {
        falMusicModelId: (performance?.shotInstruction?.performanceStyle === 'music' ? performance.modelId : null)
          ?? project.videoSettings?.falMusicModelId ?? null,
        ...hostedClipBodyFields(VIDEO_GEN_MODE.FAL, pins),
        falLipSyncResolution: pins.resolution, falMusicResolution: pins.resolution,
      },
      songDurationSec: project.audioAnalysis?.durationSec ?? null,
    });
  },
};

/**
 * #10157: a board-started (manual or auto-review) hosted clip records the
 * estimate it was priced at so project spend counts it. A production-run step
 * is already charged to the run's own usage, so it is skipped.
 */
function stampSceneTakeCost({ body, params, scene, project, performance, backend }) {
  const quote = SCENE_TAKE_BY_BACKEND[backend];
  if (!scene || !quote || body.musicVideo.productionRunId) return;
  const { costUsd, modelId } = quote({ body, scene, project, performance });
  // The H3 output rate does not include shape-dependent reference-image fees.
  if (modelId === 'minimax/h3-max/reference-to-video' && params.referenceImagePaths?.length) return;
  if (Number.isFinite(costUsd)) Object.assign(params, { musicVideoCostUsd: costUsd, musicVideoCostModelId: modelId });
}

/**
 * Applies a tagged submission's guards to the job `params` about to be queued:
 * rewrites the prompt, stamps the shot instruction, dependencies and cost, and
 * throws a coded `ServerError` when the project no longer matches what was
 * prepared. Returns the labeled prompt additions the composer produced.
 */
export async function applyMusicVideoSubmissionGuards({ body, params, prepared, performance, backend }) {
  const { musicVideo } = body;
  if (musicVideo.productionRunId) {
    const { assertProductionSubmission } = await import('./production/productionService.js');
    await assertProductionSubmission(musicVideo.projectId, musicVideo.productionRunId,
      musicVideo.productionStepKey, { sceneId: musicVideo.sceneId, kind: 'video' });
  }
  const { getProject } = await import('./projects/projects.js');
  let project = await getProject(musicVideo.projectId);
  if (project?.castAndSets?.source === 'catalog') {
    const { requireCatalogRenderReady, assertCatalogReferenceFiles, assertCatalogInputBasis } = await import('./clipCastReferences.js');
    project = await requireCatalogRenderReady(project);
    assertCatalogInputBasis(project, musicVideo.catalogBasis, {
      required: !!(body.referenceImageFiles?.length || body.icReferenceImageFiles?.length),
    });
    params.musicVideoCatalogBasis = project.castAndSets.catalogCheckin.basis;
    assertCatalogReferenceFiles(project, [
      prepared.sourceImagePath, prepared.lastImagePath, params.lastImagePath,
      ...(params.referenceImagePaths || []), ...(params.icReferencePaths || []),
      ...(params.castReferences || []).map(ref => ref.path),
    ].filter(Boolean).map(file => basename(file)));
  }
  const run = musicVideo.productionRunId && project?.productionRuns?.find((entry) => entry.id === musicVideo.productionRunId);
  if (run?.limits?.spendCapUsd != null && backend === VIDEO_GEN_MODE.FAL
    && params.modelId === 'minimax/h3-max/reference-to-video' && params.referenceImagePaths?.length) {
    refuse(409, 'PRODUCTION_COST_UNKNOWN', 'The selected H3 reference-image cost is unknown, so this run\'s dollar cap cannot price the clip.');
  }
  // The second line of defense behind the planner: a project whose generation allowance
  // rules out video (media mode, brief tools or a zero allowance) never dispatches generated
  // footage; an approved plan or sheet stays as saved until the director replans.
  const allowance = project && musicVideoGenerationAllowance(project);
  if (allowance && !allowance.video) {
    refuse(409, 'MUSIC_VIDEO_NO_VIDEO_TOOL', musicVideoNoVideoMessage(allowance, { remedy: true }));
  }
  const scene = project?.scenes?.find((entry) => entry.sceneId === musicVideo.sceneId);
  let referencePromptPrefix = null;
  if (body.mode === 'ic-ingredients-25' && scene) {
    // Resolve against this exact project snapshot, then capture dependencies
    // from it below. An earlier resolver may have seen an older selection.
    const { musicVideoClipReferences } = await import('./clipCastReferences.js');
    const current = await musicVideoClipReferences(musicVideo, 8, { project, excludePath: prepared.sourceImagePath || null, includePromptLabels: true });
    const labels = current.map((ref) => ref.promptLabel);
    const prefix = `Reference sheet: ${labels.join(', ')}.\n\nGenerated video: `;
    const expectedLabels = musicVideo.expectedClipReferenceLabels;
    if (JSON.stringify(current.map((ref) => ref.path)) !== JSON.stringify(params.icReferencePaths || [])
      || (Array.isArray(expectedLabels) && (JSON.stringify(labels) !== JSON.stringify(expectedLabels)
        || !params.prompt.startsWith(prefix)))) {
      refuse(409, 'MUSIC_VIDEO_CLIP_REFERENCES_CHANGED', 'The clip references changed while preparing the render. Review them and submit again.');
    }
    if (!Array.isArray(expectedLabels)) referencePromptPrefix = prefix;
  }
  if (Array.isArray(musicVideo.expectedClipReferenceFiles)) {
    const actual = backend === VIDEO_GEN_MODE.GROK || backend === VIDEO_GEN_MODE.GEMINI ? (params.castReferences || []).map((ref) => basename(ref.path))
      : (body.mode === 'ic-ingredients-25' ? (params.icReferencePaths || []) : (params.referenceImagePaths || []))
        .map((path) => basename(path));
    if (JSON.stringify(actual) !== JSON.stringify(musicVideo.expectedClipReferenceFiles)) {
      refuse(409, 'MUSIC_VIDEO_CLIP_REFERENCES_CHANGED', 'The clip references changed or could not be loaded. Review them and render again.');
    }
  }
  if (musicVideo.expectedShot) {
    const preparedShot = !performance ? 'cutaway' : performance.shotInstruction?.performanceStyle === 'music' ? 'music' : 'lipsync';
    if (sceneRenderShot(scene) !== musicVideo.expectedShot || preparedShot !== musicVideo.expectedShot) {
      refuse(409, 'MUSIC_VIDEO_SHOT_TYPE_CHANGED', 'The shot type changed or has not saved yet — save it and submit again');
    }
  }
  if (musicVideo.storyboardStill && (scene?.referenceImageId !== musicVideo.storyboardStill
    || sceneVisualLayer(scene, { layered: isLayeredComposition(project) }) !== 'footage')) {
    refuse(409, 'MUSIC_VIDEO_STORYBOARD_STALE', 'The storyboard still or shot layer changed — submit the clip again');
  }
  assertShotActionContract(scene);
  const { loadMusicVideoGreybox } = await import('./greyboxReferences.js');
  const greybox = await loadMusicVideoGreybox(project, scene);
  // A clip from a start frame carries no plate (greyboxReferences.js).
  if (greybox && !body.sourceImageFile && !params.referenceImagePaths?.some((p) => basename(p) === greybox.reference.imageId)) {
    refuse(409, 'MUSIC_VIDEO_GREYBOX_CHANGED', 'The greybox capture changed while the shot was prepared. Submit again.');
  }
  // The shot's own text, so a later Resume can tell whether this clip is still the one it asks for.
  params.musicVideoAuthoredPrompt = body.prompt;
  const composedAdditions = await composeShotPrompt({ body, params, project, scene, prepared, performance, backend, greybox });
  if (referencePromptPrefix) params.prompt = referencePromptPrefix + params.prompt;
  assertShotTiming({ params, scene, performance, prepared });
  // A candidate take from Image Gen / Video Gen is a free-form render, not the shot's planned clip.
  if (!musicVideo.candidate) applyActionContract({ params, scene, performance });
  await assertSourceAudioCurrent({ project, prepared });
  captureDependencies({ body, params, scene, prepared, project });
  if (!musicVideo.candidate) assertClipLength({ body, scene, backend, project });
  stampSceneTakeCost({ body, params, scene, project, performance, backend });
  if (scene?.imageTreatments?.length) {
    const { applyVideoImageTreatments } = await import('./imageTreatments.js');
    await applyVideoImageTreatments(scene, params, musicVideoAspect(project));
  }
  return composedAdditions;
}

/**
 * Re-checks, read-only, that a failed Music Video render still matches its shot before it is queued
 * again with its archived params: the run it belongs to still runs, the project may still generate
 * it, the shot exists and is the one the render was made for. Refuses with 409 `MUSIC_VIDEO_RETRY_STALE`
 * (or the allowance's own code) so a retry never renders footage a fresh submit would refuse.
 */
export async function assertMusicVideoRetryCurrent(job) {
  const { musicVideo, shotInstruction, musicVideoDependencies } = job.params;
  if (musicVideo.coverArt) return;
  const stale = () => refuse(409, 'MUSIC_VIDEO_RETRY_STALE', 'This shot changed since the render failed. Render it again from its card.');
  const { getProject } = await import('./projects/projects.js');
  const project = await getProject(musicVideo.projectId);
  if (!project) return stale();
  if (musicVideo.productionRunId && project.productionRuns?.find((entry) => entry.id === musicVideo.productionRunId)?.status !== 'running') return stale();
  const isVideo = job.kind === 'video';
  const allowance = musicVideoGenerationAllowance(project);
  if (isVideo && !allowance.video) refuse(409, 'MUSIC_VIDEO_NO_VIDEO_TOOL', musicVideoNoVideoMessage(allowance, { remedy: true }));
  const scene = musicVideo.sceneId ? project.scenes?.find((entry) => entry.sceneId === musicVideo.sceneId) : null;
  if (musicVideo.sceneId && !scene) return stale();
  if (musicVideoDependencies && musicVideoDependencyChanges(project, musicVideoDependencies).length) return stale();
  if (!isVideo || !scene) return;
  const interval = shotInstruction?.songInterval;
  if ((musicVideo.expectedShot && sceneRenderShot(scene) !== musicVideo.expectedShot)
    || (musicVideo.storyboardStill && (scene.referenceImageId !== musicVideo.storyboardStill
      || sceneVisualLayer(scene, { layered: isLayeredComposition(project) }) !== 'footage'))
    || (interval && (interval.startSec !== scene.startSec || interval.endSec !== scene.endSec))) stale();
}
