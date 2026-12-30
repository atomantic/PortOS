/**
 * Hosted preparation policy and provider-specific queue fields. Configuration
 * is read from this submission's live settings; fal/Reactor credentials never
 * enter prepared output or persisted params (their workers resolve them).
 */

import { isDefaultA2vLoraStages } from '../../lib/video/videoLoraStageValidation.js';
import { basename } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { resolveGalleryImage } from '../../lib/fileUtils.js';
import { probeVideoDuration } from '../../lib/ffmpeg.js';
import { FAL_DEFAULT_IMAGE_VIDEO_MODEL, FAL_DEFAULT_TEXT_VIDEO_MODEL, buildFalVideoRequest, getFalVideoModel } from '../../lib/falVideoModels.js';
import { RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, RUNWAY_FORM_REFERENCE_LABEL, getRunwayVideoModel, runwayModelTakesText } from '../../lib/runwayVideoModels.js';
import { isDefaultI2vReferenceMode } from '../../lib/video/videoReferenceModes.js';
import { VIDEO_GEN_MODE, isVideoModeUsable } from './modes.js';
import { getRunwaySpecialVideoModel, buildRunwaySpecialVideoRequest } from '../../lib/runwaySpecialVideoModels.js';
import { validateRunwayVideoInput } from './runwayVideoInputs.js';
import { storyboardGuidanceJobParams } from './storyboardGuidance.js';
import { referenceImageUploadFiles, videoReferenceImageSlots } from './requestFields.js';
import { GEMINI_OMNI_WEB_MODEL } from '../../lib/geminiWebVideo.js';
import { HIGGSFIELD_DEFAULT_VIDEO_MODEL, buildHiggsfieldVideoRequest } from '../../lib/higgsfieldVideoModels.js';
import { GOOGLE_DEFAULT_VIDEO_MODEL, getGoogleVideoModel, buildGoogleVideoRequest } from '../../lib/googleVideoModels.js';
import { VIVIX_AVATAR_MODEL, VIVIX_DEFAULT_VIDEO_MODEL, buildVivixVideoRequest, isVivixAvatarModel } from '../../lib/video/vivixVideoModels.js';
import { resolveGoogleConfig, googleExpressModeRefusal } from '../googleCloudApi.js';
import { getSettings } from '../settings.js';
import { hostedClipRequest } from '../../lib/hostedVideoClipFields.js';
import { grokVideoClipParams } from '../../lib/grokVideoClip.js';

// Every hosted backend anchors a reference image as frame one, so a loose
// reference mode is a local-runtime promise it can never keep. Submission
// refuses it up front (prepareParams); a retry replays persisted params past
// that gate, so the same refusal has to be stated here (#4874).
const assertAnchoredReference = (backend, params) => {
  if (!isDefaultA2vLoraStages(params.a2vLoraStageStrengths)) {
    throw new ServerError('Hosted video cannot honor per-stage user LoRA strengths.', { status: 400, code: 'A2V_LORA_STAGES_UNSUPPORTED' });
  }
  if (isDefaultI2vReferenceMode(params.i2vReferenceMode)) return;
  throw new ServerError(
    `The ${backend} backend always anchors a reference image as frame one — retry this job with the Anchor reference mode, or render it locally on LTX-2.5.`,
    { status: 400, code: 'I2V_REFERENCE_MODE_UNSUPPORTED' },
  );
};

// Reactor takes no staged inputs beyond the source frame the caller already owns.
const NO_STAGED_INPUTS = async () => ({});

function refuseValidation(message, code) {
  throw new ServerError(message, { status: 400, code: code || 'VALIDATION_ERROR' });
}

// Resolve gallery reference picks and durably stage any one-off uploaded
// reference images (`referenceImageUpload0..7`), keeping only staged uploads in
// `uploadedTempPaths` so the worker deletes temps without touching gallery files.
async function stageHostedReferenceImages({ galleryFiles, uploads, stageUploadDurable, onMissing }) {
  const paths = [];
  const uploadedTempPaths = [];
  for (const file of galleryFiles) {
    const path = resolveGalleryImage(file);
    if (!path) onMissing(file);
    paths.push(path);
  }
  for (const file of referenceImageUploadFiles(uploads)) {
    const path = await stageUploadDurable(file, 'reference');
    paths.push(path);
    uploadedTempPaths.push(path);
  }
  return { paths, uploadedTempPaths };
}

// Grok's and Gemini's supporting reference images: gallery picks (`referenceImageFiles`,
// unless owned by storyboard guidance or a Music Video shot), one-off uploads
// (`referenceImageUpload0..7`), and legacy labeled uploads (`referenceImage1..3`).
async function stageCastReferenceImages({ body, uploads, stageUploadDurable }) {
  const castReferences = [];
  const ownedExternally = Boolean(body.guidanceImageFile || body.musicVideo);
  const galleryFiles = ownedExternally ? [] : body.referenceImageFiles || [];
  const staged = await stageHostedReferenceImages({
    galleryFiles,
    uploads: ownedExternally ? {} : uploads,
    stageUploadDurable,
    onMissing: (file) => refuseValidation(`The reference image ${file} could not be found in the gallery.`),
  });
  for (const path of staged.paths) {
    castReferences.push({ path, label: RUNWAY_FORM_REFERENCE_LABEL, role: 'visual' });
  }
  const uploadedTempPaths = [...staged.uploadedTempPaths];
  for (const { file, label } of videoReferenceImageSlots(uploads, body)) {
    const path = await stageUploadDurable(file, 'reference');
    castReferences.push({ path, label });
    uploadedTempPaths.push(path);
  }
  return castReferences.length
    ? { castReferences, ...(uploadedTempPaths.length ? { uploadedTempPaths } : {}) }
    : {};
}

// Gemini web renders from a prompt, a start frame (optionally paired with an
// end frame attached as image 2) and any cast/uploaded reference images.
async function stageGeminiInputs(ctx) {
  const { body, uploads, sourceImagePath } = ctx;
  const hasEndFrame = !!uploads.lastImage || !!body.lastImageFile;
  if (hasEndFrame && !sourceImagePath) {
    refuseValidation('An end frame needs a start frame — supply a source image.');
  }
  const cast = await stageCastReferenceImages(ctx);
  if (!hasEndFrame) return cast;
  const endFrame = await stageEndFrame(ctx);
  const uploadedTempPaths = [...(cast.uploadedTempPaths || []), ...(endFrame.owned ? [endFrame.path] : [])];
  return {
    ...cast,
    lastImagePath: endFrame.path,
    ...(uploadedTempPaths.length ? { uploadedTempPaths } : {}),
  };
}

// fal end frame: refuse a model whose catalog entry takes none, then delegate
// durable upload staging or gallery resolution to `stageEndFrame`. Throws leave
// cleanup to the caller's rollback guard, as the inlined block did.
async function stageFalEndFrame(ctx) {
  const { body, uploads, sourceImagePath } = ctx;
  if (!uploads.lastImage && !body.lastImageFile) return null;
  const modelId = body.falModelId || (sourceImagePath ? FAL_DEFAULT_IMAGE_VIDEO_MODEL : FAL_DEFAULT_TEXT_VIDEO_MODEL);
  const model = getFalVideoModel(modelId);
  if (!model?.endImage) {
    refuseValidation(model ? `${model.label} takes no end frame` : 'End frames require a fal.ai model with catalogued end-frame support');
  }
  return stageEndFrame(ctx);
}

// Stage an end frame durably (an upload) or resolve a gallery pick.
async function stageEndFrame({ body, uploads, stageUploadDurable }) {
  if (uploads.lastImage) return { path: await stageUploadDurable(uploads.lastImage, 'last'), owned: true };
  const resolved = resolveGalleryImage(body.lastImageFile);
  if (!resolved) refuseValidation('The end frame is missing or could not be resolved.');
  return { path: resolved, owned: false };
}

// Shared cutaway staging for Runway, Higgsfield, Vivix, and Google: refuse
// unsupported source audio, optionally skip form references owned by Music Video
// shots at queue time (Runway/Google; Higgsfield and Vivix stage explicit picks
// and uploads because hostedLaneParams.js disables shot-derived refs when
// explicit picks are present), run provider-specific pre-staging checks, stage
// remaining references and any end frame, and merge queue-owned temp paths.
async function stageCutawayInputs(ctx, { audioError, skipMusicVideoReferences = false, validate }) {
  const { body, uploads, sourceImagePath } = ctx;
  if (audioError && uploads.audioFile) refuseValidation(audioError);
  const hasEndFrame = !!uploads.lastImage || !!body.lastImageFile;
  const skipReferences = Boolean(skipMusicVideoReferences && body.musicVideo);
  const pickedReferences = skipReferences ? [] : body.referenceImageFiles || [];
  const uploadedReferences = skipReferences ? [] : referenceImageUploadFiles(uploads);
  const totalReferences = pickedReferences.length + uploadedReferences.length;
  if (validate) validate({ body, uploads, sourceImagePath, hasEndFrame, totalReferences });
  const { paths: referenceImagePaths, uploadedTempPaths: refTempPaths } = await stageHostedReferenceImages({
    galleryFiles: pickedReferences,
    uploads: skipReferences ? {} : uploads,
    stageUploadDurable: ctx.stageUploadDurable,
    onMissing: (file) => refuseValidation(`The reference image ${file} could not be found in the gallery.`),
  });
  const references = referenceImagePaths.length ? { referenceImagePaths } : {};
  if (!hasEndFrame) return { ...references, ...(refTempPaths.length ? { uploadedTempPaths: refTempPaths } : {}) };
  const endFrame = await stageEndFrame(ctx);
  const uploadedTempPaths = [...refTempPaths, ...(endFrame.owned ? [endFrame.path] : [])];
  return { ...references, lastImagePath: endFrame.path, ...(uploadedTempPaths.length ? { uploadedTempPaths } : {}) };
}

// Runway renders from a start frame (an end frame on the models that take one),
// or from text alone on a model with a text-to-video rule.
async function stageRunwayInputs(ctx) {
  const { body, uploads, sourceImagePath } = ctx;
  if (uploads.audioFile) refuseValidation('Runway renders cutaways only; it takes no source audio.');
  const special = getRunwaySpecialVideoModel(body.runwayModelId);
  if (special) {
    if ((uploads.sourceImage || body.sourceImageFile) && !sourceImagePath) refuseValidation('The requested Runway guidance or character image could not be resolved.');
    buildRunwaySpecialVideoRequest({
      modelId: special.id, videoMode: body.mode, prompt: body.prompt, negativePrompt: body.negativePrompt,
      videoUri: uploads.runwayVideo ? 'pending:video' : null,
      characterVideoUri: uploads.runwayCharacterVideo ? 'pending:character' : null,
      imageUri: sourceImagePath, endImageUri: uploads.lastImage || body.lastImageFile,
      bodyControl: body.runwayBodyControl, expressionIntensity: body.runwayExpressionIntensity,
      targetAspectRatio: body.runwayTargetAspect, ratio: body.runwayRatio, seed: body.runwaySeed,
    });
    const runwayVideoPath = await ctx.stageUploadDurable(uploads.runwayVideo, 'runway-video');
    await validateRunwayVideoInput(runwayVideoPath, special);
    const runwayCharacterVideoPath = uploads.runwayCharacterVideo ? await ctx.stageUploadDurable(uploads.runwayCharacterVideo, 'runway-character') : null;
    if (runwayCharacterVideoPath) await validateRunwayVideoInput(runwayCharacterVideoPath, special, { character: true });
    return { runwayVideoPath, runwayCharacterVideoPath, uploadedTempPaths: [runwayVideoPath, runwayCharacterVideoPath].filter(Boolean) };
  }
  return stageCutawayInputs(ctx, {
    skipMusicVideoReferences: true,
    validate: ({ hasEndFrame, totalReferences }) => {
      if (uploads.runwayVideo || uploads.runwayCharacterVideo || !['text', 'image', undefined].includes(body.mode)) refuseValidation('Choose the Runway model matching these video inputs.');
      const model = getRunwayVideoModel(body.runwayModelId || RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL);
      if (!model) refuseValidation(`"${body.runwayModelId}" is not a Runway model PortOS offers`);
      if (!sourceImagePath && !runwayModelTakesText(model)) refuseValidation(`${model.label} renders from a start frame — supply a source image.`);
      if (!sourceImagePath && hasEndFrame) refuseValidation('An end frame needs a start frame — supply a source image.');
      if (hasEndFrame && !model.endImage) refuseValidation(`${model.label} takes no end frame`);
      if (totalReferences) {
        if (!model.referenceImages) refuseValidation(`${model.label} takes no reference images.`);
        if (!sourceImagePath) refuseValidation('Reference images need a start frame — supply a source image.');
        if (hasEndFrame && !model.referenceImages.keepsFrames) refuseValidation(`${model.label} cannot combine an end frame with reference images. Turn one of them off.`);
        if (totalReferences + (hasEndFrame ? 2 : 1) > model.referenceImages.max) refuseValidation(`${model.label} takes at most ${model.referenceImages.max} images, its frames included.`);
      }
    },
  });
}

// Higgsfield renders a cutaway from a prompt, a start frame (optionally with an
// end frame) or reference images. The catalog dry run refuses a
// combination the chosen family cannot take before anything is staged.
async function stageHiggsfieldInputs(ctx) {
  return stageCutawayInputs(ctx, {
    audioError: 'Use the shot’s Song audio control for a Higgsfield song reference.',
    validate: ({ body, sourceImagePath, hasEndFrame, totalReferences }) => {
      try {
        buildHiggsfieldVideoRequest({
          modelId: body.higgsfieldModelId || HIGGSFIELD_DEFAULT_VIDEO_MODEL, prompt: body.prompt, negativePrompt: body.negativePrompt,
          imageUrl: sourceImagePath ? 'pending:image' : null, endImageUrl: hasEndFrame ? 'pending:end-image' : null,
          referenceImageUrls: Array.from({ length: totalReferences }, (_, i) => `pending:reference-${i + 1}`),
        });
      } catch (err) {
        refuseValidation(err.message, err.code);
      }
    },
  });
}

// Vivix renders a cutaway from a prompt, keyframes (start and/or end frame) or
// reference images. The catalog dry run refuses a combination W1.2 cannot take
// (an end frame beside references) before anything is staged.
async function stageVivixInputs(ctx) {
  const { body, uploads, sourceImagePath } = ctx;
  // A1 avatar: the start frame and one voice or song clip; nothing else rides along.
  if (isVivixAvatarModel(body.vivixModelId)) {
    if (!sourceImagePath) refuseValidation(`${VIVIX_AVATAR_MODEL.label} needs a start frame of the character.`);
    if (uploads.lastImage || body.lastImageFile) refuseValidation(`${VIVIX_AVATAR_MODEL.label} takes no end frame.`);
    if ((body.referenceImageFiles || []).length || referenceImageUploadFiles(uploads).length) refuseValidation(`${VIVIX_AVATAR_MODEL.label} takes no reference images; its start frame is the character.`);
    const audioFilePath = ctx.falSourceAudio ? await stageFalSourceAudio(ctx) : null;
    return audioFilePath ? { audioFilePath, uploadedTempPaths: [audioFilePath] } : {};
  }
  return stageCutawayInputs(ctx, {
    audioError: 'Use the shot’s Song audio control for a Vivix song reference.',
    validate: ({ hasEndFrame, totalReferences }) => {
      try {
        buildVivixVideoRequest({
          modelId: body.vivixModelId || VIVIX_DEFAULT_VIDEO_MODEL, prompt: body.prompt, negativePrompt: body.negativePrompt,
          imageUrl: sourceImagePath ? 'pending:image' : null, endImageUrl: hasEndFrame ? 'pending:end-image' : null,
          referenceImageUrls: Array.from({ length: totalReferences }, (_, i) => `pending:reference-${i + 1}`),
        });
      } catch (err) {
        refuseValidation(err.message, err.code);
      }
    },
  });
}

export function googleVideoProjectError(settings, modelId) {
  const config = resolveGoogleConfig(settings);
  const model = getGoogleVideoModel(modelId || GOOGLE_DEFAULT_VIDEO_MODEL);
  const message = model && googleExpressModeRefusal(config, model);
  return message ? new ServerError(message, { status: 400, code: 'GOOGLE_PROJECT_REQUIRED' }) : null;
}

// Veo renders from a prompt, a start frame (optionally with an end frame) or,
// on Veo 3.1, asset reference images. The catalog dry run refuses a
// combination the chosen model cannot take before anything is staged.
async function stageGoogleInputs(ctx) {
  const { body, sourceImagePath } = ctx;
  const clip = hostedClipRequest(VIDEO_GEN_MODE.GOOGLE, body);
  const projectError = googleVideoProjectError(ctx.settings || await getSettings().catch(() => null), clip.modelId);
  if (projectError) {
    throw projectError;
  }
  return stageCutawayInputs(ctx, {
    audioError: 'Google Veo takes no source audio; turn on Provider audio instead.',
    skipMusicVideoReferences: true,
    validate: ({ hasEndFrame, totalReferences }) => {
      const placeholder = { mimeType: 'image/png', data: '' };
      try {
        buildGoogleVideoRequest({
          modelId: clip.modelId || GOOGLE_DEFAULT_VIDEO_MODEL, prompt: body.prompt, negativePrompt: body.negativePrompt,
          seconds: clip.duration,
          image: sourceImagePath ? placeholder : null, lastImage: hasEndFrame ? placeholder : null,
          referenceImages: Array.from({ length: totalReferences }, () => placeholder),
        });
      } catch (err) {
        refuseValidation(err.message, err.code);
      }
    },
  });
}

// A standalone fal source-audio take: stage the audio clip durably like the frame. The queue removes
// it if the job fails, is cancelled or is lost to a restart (uploadedTempPaths); the fal worker
// removes it once the take is published.
async function stageFalSourceAudio({ body, uploads, sourceImagePath, stageUploadDurable }) {
  if (!uploads.audioFile) return null;
  if (!sourceImagePath) {
    refuseValidation('A fal.ai source-audio render needs a reference frame (sourceImage or sourceImageFile).');
  }
  const audioPath = await stageUploadDurable(uploads.audioFile, 'audio');
  // A paid route: refuse a clip fal would reject (unreadable, or outside the model's window)
  // before anything is submitted.
  const window = body.backend === VIDEO_GEN_MODE.VIVIX
    ? { minSec: VIVIX_AVATAR_MODEL.minAudioSec, maxSec: VIVIX_AVATAR_MODEL.maxAudioSec }
    : getFalVideoModel(body.falModelId)?.audioInput || {};
  const clipSec = await probeVideoDuration(audioPath).catch(() => null);
  if (clipSec == null) {
    throw new ServerError('Could not read the voice clip\'s duration. Upload a valid WAV, MP3, M4A, AAC, FLAC, OGG or WebM file.',
      { status: 400, code: 'VIDEO_GEN_AUDIO_DURATION_UNREADABLE' });
  }
  if ((window.minSec != null && clipSec < window.minSec) || (window.maxSec != null && clipSec > window.maxSec)) {
    throw new ServerError(`The voice clip is ${clipSec.toFixed(2)} s; this model takes ${window.minSec}–${window.maxSec} s (pad a short line with silence).`,
      { status: 400, code: 'VIDEO_GEN_AUDIO_LENGTH' });
  }
  return audioPath;
}

// Gallery reference images for a fal reference-to-video model, in the order the model names them
// (@Image1..N). A storyboard-guided render owns its references (storyboardGuidance.js) and a Music
// Video clip resolves its own at queue time, so neither passes through here. The dry run refuses a
// count over the model's cap (its start frame included) before anything is staged or paid for.
async function stageFalReferenceImages({ body, uploads, sourceImagePath, stageUploadDurable }) {
  const ownedExternally = Boolean(body.guidanceImageFile || body.musicVideo);
  const picks = ownedExternally ? [] : body.referenceImageFiles || [];
  const totalReferences = picks.length + (ownedExternally ? 0 : referenceImageUploadFiles(uploads).length);
  if (!totalReferences) return { paths: [], uploadedTempPaths: [] };
  try {
    buildFalVideoRequest({
      modelId: body.falModelId, prompt: body.prompt, negativePrompt: body.negativePrompt,
      imageUrl: sourceImagePath ? 'pending:image' : null,
      referenceImageUrls: Array.from({ length: totalReferences }, (_, i) => `pending:reference-${i + 1}`),
    });
  } catch (err) {
    refuseValidation(err.message);
  }
  return stageHostedReferenceImages({
    galleryFiles: picks,
    uploads: ownedExternally ? {} : uploads,
    stageUploadDurable,
    onMissing: (file) => refuseValidation(`The reference image ${file} could not be found in the gallery.`),
  });
}

// Stage fal's extra inputs (references, end frame, then source audio — the order matters
// for rollback). Returns the provider fields plus every queue-owned path.
async function stageFalInputs(ctx) {
  const { paths: referenceImagePaths, uploadedTempPaths: refTempPaths } = await stageFalReferenceImages(ctx);
  const endFrame = await stageFalEndFrame(ctx);
  const audioFilePath = ctx.falSourceAudio ? await stageFalSourceAudio(ctx) : null;
  const uploadedTempPaths = [...refTempPaths, ...(endFrame?.owned ? [endFrame.path] : []), ...(audioFilePath ? [audioFilePath] : [])];
  return {
    ...(referenceImagePaths.length ? { referenceImagePaths } : {}),
    ...(endFrame ? { lastImagePath: endFrame.path } : {}),
    ...(audioFilePath ? { audioFilePath } : {}),
    ...(uploadedTempPaths.length ? { uploadedTempPaths } : {}),
  };
}

// A job's clip options as each provider adapter reads them: it resolves the
// model, length and size against its catalog; provider audio is off unless asked for.
function clipJobParams(backend, body) {
  const { modelId, duration, resolution, generateAudio, seed } = hostedClipRequest(backend, body);
  return {
    modelId, duration,
    ...(resolution ? { resolution } : {}),
    ...(generateAudio === true ? { generateAudio: true } : {}),
    ...(seed != null ? { seed } : {}),
  };
}

// A requested Grok length: the first clip's duration (absent leaves Grok's
// default), plus the chain when the length takes more than one clip.
const grokLengthParams = (seconds) => (seconds == null ? { duration: undefined } : grokVideoClipParams(seconds));

const hostedMediaTail = (body, prepared, {
  includeEndFrame = true,
  aspectRatio = body.visualConditioning?.render?.parameters?.aspectRatio,
} = {}) => ({
  ...(includeEndFrame && prepared.lastImagePath ? { lastImagePath: prepared.lastImagePath } : {}),
  ...(prepared.uploadedTempPaths?.length ? { uploadedTempPaths: prepared.uploadedTempPaths } : {}),
  aspectRatio,
  width: body.width,
  height: body.height,
});

const standardClipBuildParams = (mode) => (body, prepared) => ({
  ...clipJobParams(mode, body),
  ...(prepared.referenceImagePaths?.length ? { referenceImagePaths: prepared.referenceImagePaths } : {}),
  ...hostedMediaTail(body, prepared),
});

function createHostedSubmission(mode, {
  prepare = (settings) => ({ usable: isVideoModeUsable(settings, mode), extras: {} }),
  stageInputs = NO_STAGED_INPUTS,
  validateRetry = (params) => assertAnchoredReference(mode, params),
  errorCode,
  errorMessage,
  buildParams = standardClipBuildParams(mode),
}) {
  return { prepare, stageInputs, validateRetry, errorCode, errorMessage, buildParams };
}

export const HOSTED_VIDEO_SUBMISSIONS = {
  [VIDEO_GEN_MODE.GROK]: createHostedSubmission(VIDEO_GEN_MODE.GROK, {
    prepare: (settings) => {
      const grok = settings.imageGen?.grok || {};
      return { usable: grok.enabled, extras: { grok } };
    },
    stageInputs: stageCastReferenceImages,
    errorCode: 'GROK_IMAGEGEN_DISABLED',
    errorMessage: 'Grok Imagegen is disabled — enable it in Media Gen Settings first',
    buildParams: (body, prepared) => ({
      ...grokLengthParams(body.grokDuration),
      grokPath: prepared.grok.grokPath,
      ...hostedMediaTail(body, prepared, {
        includeEndFrame: false,
        aspectRatio: body.visualConditioning?.render?.parameters?.aspectRatio || prepared.grok.aspectRatio,
      }),
      ...storyboardGuidanceJobParams(prepared),
    }),
  }),
  [VIDEO_GEN_MODE.FAL]: createHostedSubmission(VIDEO_GEN_MODE.FAL, {
    stageInputs: stageFalInputs,
    errorCode: 'FAL_NOT_CONFIGURED',
    errorMessage: 'No fal.ai API key configured — set it in Settings → Credentials (or the FAL_KEY env var) first',
    // The model, resolution and audio flag are resolved against the curated
    // catalog by videoGen/fal.js (an unsupported resolution falls back to the
    // model's default there); provider audio is off unless asked for.
    buildParams: (body, prepared) => ({
      ...clipJobParams(VIDEO_GEN_MODE.FAL, body),
      ...(prepared.referenceImagePaths?.length && !prepared.guidanceImagePath ? {
        referenceImagePaths: prepared.referenceImagePaths,
        clipReferenceLabels: prepared.referenceImagePaths.map((path) => ({ label: basename(path) })),
      } : {}),
      ...hostedMediaTail(body, prepared),
      ...storyboardGuidanceJobParams(prepared),
    }),
  }),
  [VIDEO_GEN_MODE.RUNWAY]: createHostedSubmission(VIDEO_GEN_MODE.RUNWAY, {
    stageInputs: stageRunwayInputs,
    errorCode: 'RUNWAY_NOT_CONFIGURED',
    errorMessage: 'No Runway API key configured — set it in Settings → Credentials (or the RUNWAYML_API_SECRET env var) first',
    // The model, length and size are resolved against the curated catalog by videoGen/runway.js.
    buildParams: (body, prepared) => ({
      ...clipJobParams(VIDEO_GEN_MODE.RUNWAY, body),
      videoMode: body.mode,
      ...(prepared.runwayVideoPath ? { runwayVideoPath: prepared.runwayVideoPath, runwayCharacterVideoPath: prepared.runwayCharacterVideoPath } : {}),
      targetAspectRatio: body.runwayTargetAspect, ratio: body.runwayRatio,
      bodyControl: body.runwayBodyControl, expressionIntensity: body.runwayExpressionIntensity,
      ...(prepared.referenceImagePaths?.length ? {
        referenceImagePaths: prepared.referenceImagePaths,
        clipReferenceLabels: prepared.referenceImagePaths.map(() => ({ label: RUNWAY_FORM_REFERENCE_LABEL })),
      } : {}),
      ...hostedMediaTail(body, prepared),
    }),
  }),
  // The family/model, length, size and audio flag for HIGGSFIELD, GOOGLE, and VIVIX
  // are resolved against their respective catalogs by each provider adapter.
  [VIDEO_GEN_MODE.HIGGSFIELD]: createHostedSubmission(VIDEO_GEN_MODE.HIGGSFIELD, {
    stageInputs: stageHiggsfieldInputs,
    errorCode: 'HIGGSFIELD_NOT_CONFIGURED',
    errorMessage: 'No Higgsfield credential configured — add it in Settings → Credentials (or the HIGGSFIELD_API_KEY env var) first',
  }),
  [VIDEO_GEN_MODE.GOOGLE]: createHostedSubmission(VIDEO_GEN_MODE.GOOGLE, {
    stageInputs: stageGoogleInputs,
    errorCode: 'GOOGLE_NOT_CONFIGURED',
    errorMessage: 'No Google credential configured — add it in Settings → Credentials (Google Cloud (Agent Platform)) or the GOOGLE_CLOUD_API_KEY env var first',
  }),
  [VIDEO_GEN_MODE.VIVIX]: createHostedSubmission(VIDEO_GEN_MODE.VIVIX, {
    stageInputs: stageVivixInputs,
    errorCode: 'VIVIX_NOT_CONFIGURED',
    errorMessage: 'No Vivix API key configured — add it in Settings → Credentials (or the VIVIX_API_KEY env var) first',
  }),
  [VIDEO_GEN_MODE.GEMINI]: createHostedSubmission(VIDEO_GEN_MODE.GEMINI, {
    stageInputs: stageGeminiInputs,
    errorCode: 'GEMINI_WEB_UNAVAILABLE',
    errorMessage: 'Gemini video renders in the PortOS Browser and is not available on this install',
    buildParams: (body, prepared) => ({
      modelId: GEMINI_OMNI_WEB_MODEL.id,
      ...hostedMediaTail(body, prepared),
    }),
  }),
  [VIDEO_GEN_MODE.REACTOR]: createHostedSubmission(VIDEO_GEN_MODE.REACTOR, {
    errorCode: 'REACTOR_NOT_CONFIGURED',
    errorMessage: 'No reactor.inc API key configured — set it in Settings → Credentials (or the REACTOR_API_KEY env var) first',
    buildParams: (body) => ({
      continueFromClipId: body.reactorClipId,
      seconds: body.reactorSeconds,
      seed: body.reactorSeed,
      aspect: body.reactorAspect,
    }),
  }),
};

/**
 * Retry validator for a persisted hosted video job, or null for a local job.
 * Hosted retries replay provider params the local model catalog knows nothing
 * about (a fal provider id, Reactor's seconds/seed), so they are validated by
 * the backend's own `validateRetry` and never by the local validator. Own-key
 * lookup: `params.mode` is persisted data, so `constructor`/`__proto__` must
 * not resolve to an inherited member.
 */
export const hostedVideoRetryValidator = (mode) => (
  typeof mode === 'string' && Object.hasOwn(HOSTED_VIDEO_SUBMISSIONS, mode)
    ? HOSTED_VIDEO_SUBMISSIONS[mode].validateRetry
    : null
);
