/**
 * Builds the local, hosted, and federated video-generation request bodies from validated form state,
 * including prompt envelopes and empty-value wire sentinels.
 */

import { supportsLtxDiffusionDecoder } from '../../../server/lib/ltxVideoDecoder.js';
import { IC_LORA_MODES } from '../../../server/lib/icLoraRegistry.js';
import { MAX_REFERENCE_IMAGE_UPLOADS } from '../../../server/lib/video/videoGenRequestFields.js';
import { isDefaultA2vLoraStages } from './videoLoraStages.js';
import { composeStyledPrompt, stylePromptAdditions } from './composeStyledPrompt';
import { videoCuePresets } from '../../../server/lib/video/videoPromptCues.js';
import { universeStylePreset, withUniverseLabel } from './universeStylePreset.js';
import { isLtx2FamilyRuntime } from './runnerFamilies';
import { isDefaultI2vReferenceMode } from './videoReferenceModes';
import { clampImageEdge } from './imageGenResolutions';
import {
  isMiniMaxH3SpeedProfile, VIDEO_EDGE_BOUNDS,
  videoEdgeBoundsForModel,
  supportsVideoAudioControls,
  supportsVideoAudioPromptControls,
  normalizeTextEncoderForModel,
  STOCK_TEXT_ENCODER_ID,
  selectedSpeedProfile,
  videoChainChunkModes,
  selectedContextFramesForModel,
} from './videoGenParams.js';
import { isDefaultVideoStreamingMode } from './videoStreamingMode.js';
import { HIGGSFIELD_DEFAULT_VIDEO_MODEL, getHiggsfieldVideoModel } from './higgsfieldVideoModels.js';
import { falExtraReferenceLimit, getFalVideoModel } from './falVideoModels.js';
import { GOOGLE_DEFAULT_VIDEO_MODEL, getGoogleVideoModel } from './googleVideoModels.js';
import { VIVIX_DEFAULT_VIDEO_MODEL, getVivixVideoModel, isVivixAvatarModel } from './vivixVideoModels.js';
import { GEMINI_WEB_CLIP_REFERENCE_LIMIT } from '../../../server/lib/geminiWebVideo.js';
import { GROK_CLIP_REFERENCE_LIMIT } from './grokVideoClip.js';
import { RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, getRunwayVideoModel } from './runwayVideoModels.js';
import { hostedClipBodyFields, hostedClipSetFields } from './hostedVideoClipFields.js';

// Universe, then the legacy style preset, then the opt-in Look/Motion cues (#25115) that apply to `mode`.
const stylePresetsFor = (selectedUniverse, stylePreset, videoCues, mode) => [
  selectedUniverse ? withUniverseLabel(universeStylePreset(selectedUniverse)) : null,
  stylePreset,
  ...videoCuePresets(videoCues, mode),
].filter(Boolean);

/**
 * The prompt the cloud lanes actually submit: the user's text with any universe
 * / style-preset prompt folded in front of it. Exported because reactor.inc caps
 * the SUBMITTED prompt at 800 characters — the form's counter has to measure the
 * same string this module builds, not the raw textarea, or a preset silently
 * pushes a "safe" prompt over the cap.
 */
export const styledVideoPrompt = (text, { negativePrompt, stylePreset, selectedUniverse, videoCues, mode } = {}) =>
  composeStyledPrompt(text, negativePrompt, stylePresetsFor(selectedUniverse, stylePreset, videoCues, mode)).prompt;

export function envelopVideoPrompt(text, {
  currentModel, negativePrompt, stylePreset, selectedUniverse, videoCues, mode, noMusic, disableAudio,
}) {
  const composed = composeStyledPrompt(text, negativePrompt, stylePresetsFor(selectedUniverse, stylePreset, videoCues, mode));
  return addsNoMusic(composed.prompt, { currentModel, noMusic, disableAudio })
    ? `${composed.prompt}\n\n${NO_MUSIC_LINE}`
    : composed.prompt;
}

const NO_MUSIC_LINE = 'no music, no soundtrack';

// The "No music" toggle's line, added only on a model that takes audio prompt
// controls while its audio is on, and only once.
const addsNoMusic = (composedPrompt, { currentModel, noMusic, disableAudio }) => {
  const effectiveDisableAudio = supportsVideoAudioControls(currentModel) && disableAudio;
  return supportsVideoAudioPromptControls(currentModel) && noMusic && !effectiveDisableAudio && !/no music/i.test(composedPrompt);
};

/** Everything the form adds around the typed prompt, as labeled chips (#11317). */
export function videoPromptAdditions({ prompt, negativePrompt, stylePreset, selectedUniverse, videoCues, mode, currentModel, noMusic, disableAudio, isLocal = true }) {
  const presets = stylePresetsFor(selectedUniverse, stylePreset, videoCues, mode);
  const composed = composeStyledPrompt(prompt, negativePrompt, presets);
  return [
    ...stylePromptAdditions(presets),
    ...(isLocal && addsNoMusic(composed.prompt, { currentModel, noMusic, disableAudio })
      ? [{ id: 'no-music', label: 'No music', text: NO_MUSIC_LINE }] : []),
  ];
}

// Hosted lanes (Grok, fal, reactor, Runway, Gemini, Higgsfield, Google, Vivix) take only text or image mode, and the
// source pair is meaningful only in image mode. '' is the wire value otherwise.
const hostedImageFields = (mode, sourceImageFile, sourceImageUpload) => {
  const isImage = mode === 'image';
  return {
    mode: isImage ? 'image' : 'text',
    sourceImageFile: isImage ? (sourceImageFile || '') : '',
    sourceImage: isImage ? (sourceImageUpload || '') : '',
  };
};

const clampedSize = (width, height, bounds = VIDEO_EDGE_BOUNDS) => ({
  width: clampImageEdge(width, bounds),
  height: clampImageEdge(height, bounds),
});

// The form's clip picks for `backend` as request fields. The picker holds a
// length as a string; an unset pick ('', audio off) leaves the provider's default.
const pickedClipFields = (backend, clip = {}) => hostedClipSetFields(backend, {
  ...clip, duration: clip.duration ? Number(clip.duration) : undefined,
});

// A seed of 0 is a real value; only an unset seed is omitted.
const omitReactorSeed = (reactorSeed) => (
  reactorSeed === '' || reactorSeed === null || reactorSeed === undefined ? undefined : reactorSeed
);

// Split ordered reference image entries (gallery filenames and one-off Blob/File
// uploads) into the wire fields `referenceImageFiles` + `referenceImageUpload0..N`.
const isUploadBlob = (entry) => entry instanceof Blob;

function splitReferenceImages(entries = [], max = Infinity) {
  const capped = (entries || []).filter(Boolean).slice(0, max);
  const files = [];
  const uploads = [];
  for (const entry of capped) {
    if (isUploadBlob(entry)) uploads.push(entry);
    else if (typeof entry === 'string') files.push(entry);
  }
  const uploadFields = Object.fromEntries(
    uploads.slice(0, MAX_REFERENCE_IMAGE_UPLOADS).map((blob, i) => [`referenceImageUpload${i}`, blob]),
  );
  return {
    files,
    uploads,
    uploadFields,
    payloadFields: {
      ...(files.length ? { referenceImageFiles: files } : {}),
      ...uploadFields,
    },
  };
}

function grokVideoSubmission({
  composed, grokDuration, referenceImageFiles = [], width, height, mode, sourceImageFile, sourceImageUpload,
}) {
  const refs = mode === 'image' ? splitReferenceImages(referenceImageFiles, GROK_CLIP_REFERENCE_LIMIT) : null;
  return {
    backend: 'grok',
    prompt: composed.prompt,
    negativePrompt: composed.negativePrompt,
    grokDuration,
    ...(refs ? refs.payloadFields : {}),
    ...clampedSize(width, height),
    ...hostedImageFields(mode, sourceImageFile, sourceImageUpload),
  };
}

function falVideoSubmission({
  composed, hostedClips = {}, referenceImageFiles = [], width, height, mode, sourceImageFile, sourceImageUpload,
}) {
  const clip = hostedClips.fal || {};
  const falModel = getFalVideoModel(clip.modelId);
  // A model without reference images never gets the rows a previous pick left behind (its panel is hidden).
  const refs = splitReferenceImages(referenceImageFiles, falExtraReferenceLimit(falModel, mode));
  return {
    backend: 'fal',
    prompt: composed.prompt,
    ...(falModel?.negativePrompt ? { negativePrompt: composed.negativePrompt } : {}),
    // fal's length goes as picked, '' included; the schema reads '' as unset.
    ...hostedClipBodyFields('fal', { duration: clip.duration }),
    ...pickedClipFields('fal', { ...clip, duration: undefined }),
    ...refs.payloadFields,
    ...clampedSize(width, height),
    ...hostedImageFields(mode, sourceImageFile, sourceImageUpload),
  };
}

// Gemini's web composer has no length control and only two aspect ratios, which the size picks between.
function geminiVideoSubmission({ composed, referenceImageFiles = [], width, height, mode, sourceImageFile, sourceImageUpload }) {
  const refs = mode === 'image' ? splitReferenceImages(referenceImageFiles, GEMINI_WEB_CLIP_REFERENCE_LIMIT) : null;
  return {
    backend: 'gemini',
    prompt: composed.prompt,
    ...(refs ? refs.payloadFields : {}),
    ...clampedSize(width, height),
    ...hostedImageFields(mode, sourceImageFile, sourceImageUpload),
  };
}

// Higgsfield picks its endpoint from the inputs: a start frame (Image mode),
// reference images (Text mode on a family that takes them), or the prompt alone.
// The negative prompt is sent; the server folds it in as a visible "Avoid:" line.
function higgsfieldVideoSubmission({
  composed, hostedClips = {}, referenceImageFiles = [], width, height, mode, sourceImageFile, sourceImageUpload,
}) {
  const clip = hostedClips.higgsfield || {};
  // A family without a reference route never gets the rows a previous pick left behind (its panel is hidden).
  const family = getHiggsfieldVideoModel(clip.modelId) || getHiggsfieldVideoModel(HIGGSFIELD_DEFAULT_VIDEO_MODEL);
  const refs = mode === 'image' || !family.maxReferenceImages ? null : splitReferenceImages(referenceImageFiles, family.maxReferenceImages);
  return {
    backend: 'higgsfield',
    prompt: composed.prompt,
    negativePrompt: composed.negativePrompt,
    ...pickedClipFields('higgsfield', clip),
    ...(refs ? refs.payloadFields : {}),
    ...clampedSize(width, height),
    ...hostedImageFields(mode, sourceImageFile, sourceImageUpload),
  };
}

// Veo renders from a start frame (Image mode), asset reference images (Text mode
// on a model that takes them) or the prompt alone. The negative prompt is sent
// natively.
function googleVideoSubmission({
  composed, hostedClips = {}, referenceImageFiles = [], width, height, mode, sourceImageFile, sourceImageUpload,
}) {
  const clip = hostedClips.google || {};
  // A model without reference images never gets the rows a previous pick left behind (its panel is hidden).
  const model = getGoogleVideoModel(clip.modelId) || getGoogleVideoModel(GOOGLE_DEFAULT_VIDEO_MODEL);
  const refs = mode === 'image' || !model.maxReferenceImages ? null : splitReferenceImages(referenceImageFiles, model.maxReferenceImages);
  return {
    backend: 'google',
    prompt: composed.prompt,
    negativePrompt: composed.negativePrompt,
    ...pickedClipFields('google', clip),
    ...(refs ? refs.payloadFields : {}),
    ...clampedSize(width, height),
    ...hostedImageFields(mode, sourceImageFile, sourceImageUpload),
  };
}

// Vivix W1.2 renders from text, a start frame, reference images, or a start
// frame plus references (the server sends the frame as reference 1). The A1
// avatar takes a start frame plus the audio it performs, and no references.
function vivixVideoSubmission({
  composed, hostedClips = {}, referenceImageFiles = [], width, height, mode, sourceImageFile, sourceImageUpload, audioFile,
}) {
  const clip = hostedClips.vivix || {};
  if (isVivixAvatarModel(clip.modelId)) {
    return {
      backend: 'vivix',
      prompt: composed.prompt,
      ...pickedClipFields('vivix', clip),
      audioFile: audioFile || '',
      ...clampedSize(width, height),
      ...hostedImageFields('image', sourceImageFile, sourceImageUpload),
    };
  }
  const model = getVivixVideoModel(clip.modelId) || getVivixVideoModel(VIVIX_DEFAULT_VIDEO_MODEL);
  const refs = splitReferenceImages(referenceImageFiles, model.maxReferenceImages - (mode === 'image' ? 1 : 0));
  return {
    backend: 'vivix',
    prompt: composed.prompt,
    negativePrompt: composed.negativePrompt,
    ...pickedClipFields('vivix', clip),
    ...refs.payloadFields,
    ...clampedSize(width, height),
    ...hostedImageFields(mode, sourceImageFile, sourceImageUpload),
  };
}

// Runway renders from a start frame (Image mode) or, on a model with a
// text-to-video rule, from the prompt alone (Text mode). The negative prompt is sent; the server passes it
// natively or as an "Avoid:" line, listed as a chip in the sent-prompt view.
function runwayVideoSubmission({
  composed, hostedClips = {}, runwayInputs = {}, referenceImageFiles = [],
  width, height, mode, sourceImageFile, sourceImageUpload,
}) {
  const clip = hostedClips.runway || {};
  if (mode === 'video-edit' || mode === 'character-performance') return {
    backend: 'runway', mode, ...hostedClipBodyFields('runway', { modelId: clip.modelId }),
    prompt: mode === 'character-performance' ? '' : composed.prompt,
    negativePrompt: mode === 'character-performance' ? '' : composed.negativePrompt,
    runwayVideo: runwayInputs.video || '',
    runwayCharacterVideo: mode === 'character-performance' ? runwayInputs.characterVideo || '' : '',
    sourceImageFile: runwayInputs.characterVideo ? '' : sourceImageFile || '',
    sourceImage: runwayInputs.characterVideo ? '' : sourceImageUpload || '',
    ...(runwayInputs.targetAspectRatio ? { runwayTargetAspect: runwayInputs.targetAspectRatio } : {}),
    ...(runwayInputs.ratio ? { runwayRatio: runwayInputs.ratio } : {}),
    ...(mode === 'character-performance' ? { runwayBodyControl: runwayInputs.bodyControl ?? true, runwayExpressionIntensity: runwayInputs.expressionIntensity ?? 3 } : {}),
    ...hostedClipSetFields('runway', { seed: runwayInputs.seed == null || runwayInputs.seed === '' ? undefined : Number(runwayInputs.seed) }),
  };
  // The limit counts the start frame. A model without references never gets the
  // rows a previous pick left behind (its panel is hidden).
  const maxImages = getRunwayVideoModel(clip.modelId || RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL)?.referenceImages?.max || 0;
  const refs = mode === 'image' && maxImages ? splitReferenceImages(referenceImageFiles, maxImages - 1) : null;
  return {
    backend: 'runway',
    prompt: composed.prompt,
    negativePrompt: composed.negativePrompt,
    ...pickedClipFields('runway', clip),
    ...(refs ? refs.payloadFields : {}),
    ...clampedSize(width, height),
    ...hostedImageFields(mode, sourceImageFile, sourceImageUpload),
  };
}

function reactorVideoSubmission({
  composed, reactorClipId, reactorSeconds, reactorSeed, reactorAspect,
  mode, sourceImageFile, sourceImageUpload,
}) {
  return {
    backend: 'reactor',
    prompt: composed.prompt,
    // No negativePrompt: fast-h3's enqueue command has no such field (same as
    // the fal lane above).
    // The clip id chains this render onto a previous reactor clip via
    // continue_from_clip_id; the picker only offers ids off completed reactor
    // history records. Dropped in Image mode because continuation and a
    // starting frame are exclusive — the service rejects a request carrying
    // both, and the picker is already disabled there.
    reactorClipId: (mode === 'image' ? '' : reactorClipId) || undefined,
    reactorSeconds: reactorSeconds || undefined,
    // Unlike a hosted clip's length or model, a seed of 0 is a real, meaningful
    // value — `|| undefined` would silently drop it.
    reactorSeed: omitReactorSeed(reactorSeed),
    // No width/height: fast-h3's resolution is its session CANVAS, and every
    // canvas holds a 768px short edge, so the aspect string is the whole
    // choice. '' is the picker's Auto entry — sending nothing asks the server
    // to derive the canvas from the starting frame instead of opening the
    // 16:9 session that squeezed a portrait image into a landscape render.
    reactorAspect: reactorAspect || undefined,
    ...hostedImageFields(mode, sourceImageFile, sourceImageUpload),
  };
}

function remoteVideoSubmission({
  composed, remoteSubmissionFields, width, height, numFrames, fps, steps, guidanceScale, seed,
}) {
  return {
    backend: 'local',
    mode: 'text',
    prompt: composed.prompt,
    negativePrompt: composed.negativePrompt,
    ...clampedSize(width, height),
    numFrames,
    fps,
    steps: steps || '',
    guidanceScale: guidanceScale || '',
    seed: seed ?? '',
    ...remoteSubmissionFields,
  };
}

const attachesStartFrame = (mode, runtime, legacyFflf) => (
  mode === 'image' || mode === 'a2v' || mode === 'ic-ingredients-25' || legacyFflf
  || (mode === 'extend' && !isLtx2FamilyRuntime(runtime))
);

// The inline-upload half of the start frame: an extend on a non-LTX-2 runtime
// reuses a stored file only, so it never carries an upload.
const attachesStartUpload = (mode, legacyFflf) => mode === 'image' || mode === 'a2v' || mode === 'ic-ingredients-25' || legacyFflf;

// LTX-2 extends continue a prior render by id instead of a start frame.
const attachesExtendSource = (mode, runtime) => mode === 'extend' && isLtx2FamilyRuntime(runtime);

function frameSourceFields({
  mode, runtime, legacyFflf, sourceImageFile, sourceImageUpload,
  lastImageFile, lastImageUpload, extendFromVideoId, audioFile,
}) {
  return {
    sourceImageFile: attachesStartFrame(mode, runtime, legacyFflf) ? (sourceImageFile || '') : '',
    sourceImage: attachesStartUpload(mode, legacyFflf) ? (sourceImageUpload || '') : '',
    lastImageFile: legacyFflf ? (lastImageFile || '') : '',
    lastImage: legacyFflf ? (lastImageUpload || '') : '',
    extendFromVideoId: attachesExtendSource(mode, runtime) ? (extendFromVideoId || '') : '',
    audioFile: mode === 'a2v' ? (audioFile || '') : '',
  };
}

// IC-LoRA references: a video reference (file wins over a stored video id) and
// image references are mutually exclusive by `icImageKind`.
function icReferenceFields({
  icModeActive, icImageKind, icReferenceFile, icReferenceVideoId,
  icReferenceImageFiles, icStrength, icSkipStage2,
}) {
  const videoKind = icModeActive && !icImageKind;
  return {
    icReference: videoKind ? (icReferenceFile || '') : '',
    icReferenceVideoIds: (videoKind && !icReferenceFile) ? (icReferenceVideoId || '') : '',
    icReferenceImageFiles: icImageKind ? icReferenceImageFiles.filter(Boolean) : undefined,
    icStrength: icModeActive ? icStrength : '',
    icSkipStage2: icModeActive && icSkipStage2 ? 'true' : '',
  };
}

// Extra reference stills for a reference-to-video model. Sent only when the
// selected model takes them, so a stale list from a previous model never rides
// along to one that would reject it.
function referenceImageFields({ currentModel, referenceImageFiles = [], referenceVideoIds = [], referenceAudioFiles = [] }) {
  const max = Number(currentModel?.maxReferenceImages) || 0;
  const refs = max > 1 ? splitReferenceImages(referenceImageFiles, max - 1) : null;
  const clips = referenceVideoIds.filter(Boolean).slice(0, Number(currentModel?.maxReferenceVideos) || 0);
  const voices = referenceAudioFiles.slice(0, Number(currentModel?.maxReferenceAudios) || 0);
  return {
    ...(refs ? refs.payloadFields : {}),
    ...(clips.length ? { referenceVideoIds: clips } : {}),
    // The streaming parser keeps one file per field name, hence indexed slots.
    ...Object.fromEntries(voices.map((file, i) => [`referenceAudio${i}`, file])),
  };
}

function chunkFields({ chainingActive, chunks, beats, contextFrames, currentModel }) {
  const selectedContext = selectedContextFramesForModel(currentModel, contextFrames);
  return {
    chunks: chainingActive ? chunks : '',
    chunkPrompts: beats.some((beat) => beat.trim()) ? JSON.stringify(beats) : '',
    contextFrames: chainingActive ? String(selectedContext) : '',
    continuityStrategy: chainingActive ? (selectedContext > 0 ? 'window' : 'frame') : undefined,
  };
}

// Request-only knobs whose absence (undefined) means "server default".
function localOptionalFields({
  currentModel, textEncoderId, speedProfileId, streamingMode, ltxVideoDecoder,
  mode, chainingActive, contextFrames,
}) {
  return {
    textEncoderId: normalizeTextEncoderForModel(textEncoderId, currentModel) === STOCK_TEXT_ENCODER_ID
      ? undefined
      : textEncoderId,
    speedProfileId: currentModel?.speedProfiles?.some((p) => p.id === speedProfileId && isMiniMaxH3SpeedProfile(p))
      ? speedProfileId : selectedSpeedProfile(speedProfileId, currentModel, videoChainChunkModes({
      model: currentModel, mode, chaining: chainingActive, contextFrames,
    }))?.id,
    // Block-streaming request (#6499). Sent only when it is both a real
    // choice (this model's runtime is LTX-2/2.5 MLX — every other runtime
    // ignores the flag by construction, so sending it there would just be a
    // stale value the server logs and drops) and a non-default one — a
    // model switch away from LTX2 or back to Auto both leave the payload
    // absent, so an unswapped render stays byte-identical.
    ltxVideoDecoder: ltxVideoDecoder === 'diffusion' && supportsLtxDiffusionDecoder(currentModel, mode, { chaining: chainingActive })
      ? ltxVideoDecoder : undefined,
    streamingMode: (isLtx2FamilyRuntime(currentModel?.runtime) && !isDefaultVideoStreamingMode(streamingMode))
      ? streamingMode
      : undefined,
  };
}

function loraFields({ loraFamily, selectedLoras }) {
  const hasLoras = loraFamily && selectedLoras.length;
  return {
    loraFilenames: hasLoras ? selectedLoras.map((lora) => lora.filename) : undefined,
    loraScales: hasLoras ? selectedLoras.map((lora) => lora.scale) : undefined,
  };
}

function conditioningFields({ mode, imageStrength, i2vReferenceMode, keyframesActive, keyframes }) {
  return {
    mode,
    imageStrength: imageStrength || '',
    i2vReferenceMode: isDefaultI2vReferenceMode(i2vReferenceMode) ? '' : i2vReferenceMode,
    keyframes: keyframesActive ? JSON.stringify(keyframes) : '',
  };
}

function localVideoSubmission(args, { composed, withEnvelope, effectiveDisableAudio, beats }) {
  const {
    prompt, width, height, mode, numFrames, fps, steps, guidanceScale, seed, batchSize = 1,
    currentModel, modelId, tiling, displaySleepEnabled, keyframesActive,
    chainingActive, chunks, contextFrames,
  } = args;
  const legacyFflf = mode === 'fflf' && !keyframesActive;
  const h3SpeedProfile = currentModel?.speedProfiles?.some((p) => p.id === args.speedProfileId && isMiniMaxH3SpeedProfile(p));
  // Supporting images picked right on the Image tab for LTX-2.5 ride through the
  // LTX 2.5 Ingredients IC-LoRA pipeline while preserving the starting frame.
  const ltx25Refs = mode === 'image' && currentModel?.runtime === 'ltx25'
    ? splitReferenceImages(args.referenceImageFiles, IC_LORA_MODES['ingredients-25'].maxReferences)
    : null;
  const hasLtx25SupportingRefs = Boolean(ltx25Refs && (ltx25Refs.files.length || ltx25Refs.uploads.length));
  const effectiveMode = hasLtx25SupportingRefs ? 'ic-ingredients-25' : mode;
  const effectiveChaining = hasLtx25SupportingRefs ? false : chainingActive;
  return {
    backend: 'local',
    prompt: withEnvelope(prompt),
    negativePrompt: currentModel?.supportsNegativePrompt === false ? '' : composed.negativePrompt,
    modelId,
    ...clampedSize(width, height, videoEdgeBoundsForModel(currentModel)),
    numFrames,
    fps,
    steps: h3SpeedProfile ? '' : (steps || ''),
    guidanceScale: h3SpeedProfile ? '' : (guidanceScale || ''),
    seed: seed ?? '',
    ...(currentModel?.supportsWarmBatch && !effectiveChaining && batchSize > 1 ? { batchSize } : {}),
    tiling: currentModel?.supportsTiling === false ? 'auto' : tiling,
    ...localOptionalFields({ ...args, mode: effectiveMode, chainingActive: effectiveChaining }),
    disableAudio: effectiveDisableAudio ? 'true' : 'false',
    // Only meaningful on a runtime the GPU-watchdog mitigation applies to —
    // absent otherwise so an unrelated model's render never carries a stale
    // choice.
    ...(currentModel?.sleepsDisplayDuringRender ? { displaySleep: displaySleepEnabled ? 'true' : 'false' } : {}),
    ...conditioningFields({
      ...args,
      mode: effectiveMode,
      i2vReferenceMode: hasLtx25SupportingRefs ? '' : args.i2vReferenceMode,
    }),
    ...loraFields(args),
    ...frameSourceFields({ ...args, mode: effectiveMode, runtime: currentModel?.runtime, legacyFflf }),
    ...(hasLtx25SupportingRefs
      ? {
          icReference: '',
          icReferenceVideoIds: '',
          icReferenceImageFiles: ltx25Refs.files.length ? ltx25Refs.files : undefined,
          ...ltx25Refs.uploadFields,
          icStrength: args.icStrength || '',
          icSkipStage2: '',
        }
      : icReferenceFields(args)),
    ...referenceImageFields(args),
    ...chunkFields({ chainingActive: effectiveChaining, chunks, beats, contextFrames, currentModel }),
  };
}

// The backing array is deliberately not truncated as chunks change. Only
// slice live chunks at the wire boundary.
const liveBeats = (chainingActive, chunkPrompts, chunks, withEnvelope) => (
  chainingActive
    ? chunkPrompts.slice(0, chunks).map((beat) => (beat?.trim() ? withEnvelope(beat) : ''))
    : []
);

// Keyed by the form's resolved `hostedLane` (null = local or federated).
const HOSTED_VIDEO_SUBMISSIONS = {
  grok: grokVideoSubmission,
  fal: falVideoSubmission,
  reactor: reactorVideoSubmission,
  runway: runwayVideoSubmission,
  gemini: geminiVideoSubmission,
  higgsfield: higgsfieldVideoSubmission,
  google: googleVideoSubmission,
  vivix: vivixVideoSubmission,
};

export function buildVideoGenPayload(args) {
  const {
    hostedLane, remoteSubmissionFields,
    prompt, negativePrompt, stylePreset, selectedUniverse, videoCues, mode,
    currentModel, disableAudio, noMusic, chainingActive, chunks, chunkPrompts,
  } = args;
  const composed = composeStyledPrompt(prompt, negativePrompt, stylePresetsFor(selectedUniverse, stylePreset, videoCues, mode));
  const withEnvelope = (text) => envelopVideoPrompt(text, {
    currentModel, negativePrompt, stylePreset, selectedUniverse, videoCues, mode, noMusic, disableAudio,
  });
  const shared = { ...args, composed };

  const isLocal = !hostedLane && !remoteSubmissionFields;
  const additions = hostedLane === 'runway' && args.mode === 'character-performance'
    ? [] : videoPromptAdditions({ ...args, isLocal });
  const payload = hostedLane ? HOSTED_VIDEO_SUBMISSIONS[hostedLane](shared)
    : remoteSubmissionFields ? remoteVideoSubmission(shared)
    : localVideoSubmission(args, {
      composed,
      withEnvelope,
      effectiveDisableAudio: supportsVideoAudioControls(currentModel) && disableAudio,
      beats: liveBeats(chainingActive, chunkPrompts, chunks, withEnvelope),
    });
  // Preserve an explicit schedule across backend/model switches: the server
  // must refuse unsupported execution instead of silently dropping this choice.
  if (!isDefaultA2vLoraStages(args.a2vLoraStageStrengths)) {
    payload.a2vLoraStageStrengths = JSON.stringify(args.a2vLoraStageStrengths);
  }
  return additions.length ? { ...payload, promptAdditions: additions } : payload;
}
