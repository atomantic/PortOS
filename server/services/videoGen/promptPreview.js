/**
 * Compose-time preview of what a Video Gen render sends to its model (#11317):
 * the same backend resolution and the same per-backend prompt builders the
 * render runs, without staging uploads or queueing anything. An upload the form
 * holds is represented by a placeholder in place of its staged path.
 */
import { applyContinuityText } from '../continuityAudit/renderInputs.js';
import { basename } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { resolveGalleryImage } from '../../lib/fileUtils.js';
import { carriedPromptAdditions, sentPromptRecord } from '../../lib/modelInput.js';
import { isDirectTextVideo, planDirectTextVideoCanvas } from '../../lib/mediaModels/videoCanvas.js';
import { withFilmHouseRules } from '../productionRules/houseRules.js';
import { getSettings } from '../settings.js';
import { VIDEO_GEN_MODE } from './modes.js';
import { assertReactorNegativePromptSupported } from './negativePrompt.js';
import { googleVideoProjectError, HOSTED_VIDEO_SUBMISSIONS } from './hostedSubmission.js';
import { RUNWAY_FORM_REFERENCE_LABEL } from '../../lib/runwayVideoModels.js';
import { hostedReferenceInputsError, referenceImageUploadsError, resolveRequestedVideoBackend, selectPreparationModel } from './prepareParams.js';
import { VIDEO_GEN_LOCAL_ONLY_FIELD_NAMES, PREVIEW_UPLOAD_FIELDS, REFERENCE_IMAGE_UPLOAD_FIELDS, videoReferenceImageSlots } from './requestFields.js';
import { grokVideoSentPrompt } from './grok.js';
import { grokVideoClipParams } from '../../lib/grokVideoClip.js';
import { detectGrokCatalog } from '../imageGen/grokCatalog.js';
import { musicVideoFrameGenSize } from '../../lib/musicVideo/musicVideoAspect.js';
import { resolveStoryboardGuidanceInputs, storyboardGuidanceRequestError } from './storyboardGuidance.js';
import { falVideoSentPrompt } from './fal.js';
import { musicVideoClipReferenceCapacity } from '../../lib/musicVideo/musicVideoConditioning.js';
import { hostedClipRequest } from '../../lib/hostedVideoClipFields.js';

export { PREVIEW_UPLOAD_FIELDS };
const UPLOADED_SOURCE_IMAGE = '(uploaded image)';

const asWritten = (body, extra = {}) => ({
  ...extra,
  ...sentPromptRecord({
    sentPrompt: body.prompt || '', sentNegativePrompt: body.negativePrompt || null,
    carried: carriedPromptAdditions(body),
  }),
});

export async function previewVideoPrompt({ previewUploads = [], ...body }) {
  // FableLoom scenes rebuild their prompt on their own surface; a shot is previewed as its card sends it.
  if (body.fableLoom || (body.musicVideo && (!body.musicVideo.compose || !body.musicVideo.promptAsTyped))) {
    throw new ServerError('Prompt preview covers only a Music Video shot sent as its card sends it (musicVideo.compose and musicVideo.promptAsTyped); preview FableLoom scenes from their own card', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (body.musicVideo) {
    const { applyProjectRenderPool } = await import('../musicVideo/render/renderPool.js');
    body = await applyProjectRenderPool(body);
  }
  if (body.filmShot?.shotId) body = await withFilmHouseRules(body, { kind: 'clip', filmShot: body.filmShot });
  const uploads = Object.fromEntries(previewUploads.map((field) => [field, {}]));
  const settings = await getSettings();
  const continuity = body.continuityShot || body.musicVideo?.sceneId || body.filmShot?.shotId
    ? await (await import('../continuityAudit/videoInputs.js')).prepareContinuityVideo(body, uploads, { preview: true, settings })
    : { body, chips: [] };
  body = continuity.body;
  const applyContinuity = (input) => applyContinuityText(input, continuity.chips, continuity.files);
  const backend = resolveRequestedVideoBackend({ body, uploads, settings, localOnlyParamKeys: VIDEO_GEN_LOCAL_ONLY_FIELD_NAMES });
  // Reactor renders no Music Video shot; its card shows the typed prompt alone.
  if (body.musicVideo && backend === VIDEO_GEN_MODE.REACTOR) return { backend, shotPreviewUnavailable: true };
  // A federated provider receives the prompt as written; its own backend may add lines there.
  if (body.mediaProviderPeerId) return asWritten(applyContinuity(body), { backend: 'remote', remote: true });
  assertReactorNegativePromptSupported(backend, body.negativePrompt);

  const hosted = HOSTED_VIDEO_SUBMISSIONS[backend];
  // The same refusal POST /video-gen gives a backend that is off or has no key.
  if (hosted && !hosted.prepare(settings).usable) {
    throw new ServerError(hosted.errorMessage, { status: 400, code: hosted.errorCode });
  }
  if (body.musicVideo && backend !== VIDEO_GEN_MODE.GROK) {
    const sourceImagePath = continuity.anchor?.filename ?? (body.sourceImageFile ? resolveGalleryImage(body.sourceImageFile) : null);
    return (await import('./musicVideoShotPreview.js')).previewMusicVideoShot({ body, backend, sourceImagePath, continuity });
  }
  const hasSourceImage = !!uploads.sourceImage || !!body.sourceImageFile;
  const sourceImagePath = continuity.anchor?.filename ?? (uploads.sourceImage ? UPLOADED_SOURCE_IMAGE
    : body.sourceImageFile ? resolveGalleryImage(body.sourceImageFile) : null);
  let prompt = body.prompt;
  let promptAdditions = carriedPromptAdditions(body);
  const guidanceError = storyboardGuidanceRequestError({ body, uploads, backend });
  if (guidanceError) throw guidanceError;
  // A storyboard panel and its references, named by gallery path as the render names them.
  const guidance = resolveStoryboardGuidanceInputs(body, { lenient: true });

  const referenceUploadsError = referenceImageUploadsError({ backend, body, uploads });
  if (referenceUploadsError) throw referenceUploadsError;

  if (backend === VIDEO_GEN_MODE.GROK) {
    let castReferences = [];
    let shotProject = null;
    const startFrameLayout = body.grokOpening === 'layout' || body.musicVideo?.startFrameLayout === true;
    if (body.musicVideo) {
      if (!sourceImagePath) throw new ServerError('Music Video scene render needs a resolvable reference frame.', { status: 400, code: 'MUSIC_VIDEO_SOURCE_REQUIRED' });
      const [{ getProject }, { loadMusicVideoGreybox }, { composeShotPrompt }, { musicVideoClipCastReferences }] = await Promise.all([
        import('../musicVideo/projects/projects.js'), import('../musicVideo/greyboxReferences.js'),
        import('../musicVideo/submissionGuards.js'), import('../musicVideo/clipCastReferences.js'),
      ]);
      const project = await getProject(body.musicVideo.projectId);
      shotProject = project;
      const scene = project?.scenes?.find((entry) => entry.sceneId === body.musicVideo.sceneId);
      if (!scene) throw new ServerError('The requested music video shot no longer exists.', { status: 404, code: 'MUSIC_VIDEO_SCENE_NOT_FOUND' });
      const referenceError = hostedReferenceInputsError({ backend, body, uploads });
      if (referenceError) throw referenceError;
      const greybox = await loadMusicVideoGreybox(project, scene);
      const params = { prompt };
      const additions = await composeShotPrompt({ body, params, project, scene, prepared: {}, performance: null, backend, greybox });
      prompt = params.prompt;
      promptAdditions = [...promptAdditions, ...additions];
      if (!guidance.guidanceImagePath) castReferences = await musicVideoClipCastReferences(body.musicVideo, { startFrameLayout });
    }
    if (!body.musicVideo) {
      const referenceError = hostedReferenceInputsError({ backend, body, uploads });
      if (referenceError) throw referenceError;
    }
    const uploadedRefFields = !guidance.guidanceImagePath && !body.musicVideo && sourceImagePath
      ? REFERENCE_IMAGE_UPLOAD_FIELDS.filter((field) => uploads[field])
      : [];
    const galleryReferences = !guidance.guidanceImagePath && !body.musicVideo && sourceImagePath
      ? (body.referenceImageFiles || []).map((file) => ({ path: file, label: RUNWAY_FORM_REFERENCE_LABEL, role: 'visual' }))
      : [];
    // Gallery supporting images and uploaded reference images follow, named in place of their staged paths.
    castReferences = [
      ...castReferences,
      ...galleryReferences,
      ...uploadedRefFields.map((field) => ({ path: `(uploaded ${field})`, label: RUNWAY_FORM_REFERENCE_LABEL, role: 'visual' })),
      ...videoReferenceImageSlots(uploads, body).map(({ field, label }) => ({ path: `(uploaded ${field})`, label })),
    ];
    const castReferenceLimit = musicVideoClipReferenceCapacity('grok', null, { startFrameLayout });
    if (castReferences.length > castReferenceLimit) {
      throw new ServerError(`Grok can send at most ${castReferenceLimit} combined clip references.`,
        { status: 400, code: 'VIDEO_REFERENCE_IMAGES_TOO_MANY' });
    }
    let files = continuity.files;
    if (sourceImagePath && !guidance.guidanceImagePath && continuity.chips.length) {
      const { addContinuityCastReferences } = await import('../continuityAudit/videoInputs.js');
      ({ cast: castReferences, files } = addContinuityCastReferences(continuity.chips, castReferences, castReferenceLimit));
    }
    ({ prompt, promptAdditions } = applyContinuityText({ prompt, promptAdditions }, continuity.chips, files));
    // The size submission gives an unsized shot (prepareParams), so the preview names the same resolution.
    const grokSize = body.width == null && body.height == null && shotProject
      ? musicVideoFrameGenSize(shotProject) : { width: body.width, height: body.height };
    const catalog = await detectGrokCatalog({ bin: settings.imageGen?.grok?.grokPath });
    return { backend, ...grokVideoSentPrompt({ startFrameLayout, catalog,
      prompt, negativePrompt: body.negativePrompt,
      aspectRatio: settings.imageGen?.grok?.aspectRatio, ...grokSize,
      // A chained length previews its first clip, the one this prompt starts.
      duration: body.grokDuration == null ? undefined : grokVideoClipParams(body.grokDuration).duration, sourceImagePath, promptAdditions, castReferences, ...guidance,
    }).record };
  }
  body = applyContinuity(body);
  promptAdditions = carriedPromptAdditions(body);
  const clip = hostedClipRequest(backend, body);
  const uploadedRefFields = REFERENCE_IMAGE_UPLOAD_FIELDS.filter((field) => uploads[field]);
  const totalFormRefCount = (body.referenceImageFiles || []).length + uploadedRefFields.length;
  if (backend === VIDEO_GEN_MODE.FAL) {
    return { backend, ...falVideoSentPrompt({
      modelId: clip.modelId, prompt: body.prompt, negativePrompt: body.negativePrompt,
      seconds: clip.duration, width: body.width, height: body.height, resolution: clip.resolution,
      generateAudio: clip.generateAudio === true, promptAdditions,
      hasImage: hasSourceImage, hasEndImage: !!uploads.lastImage || !!body.lastImageFile, hasAudio: !!uploads.audioFile,
      guidanceReferences: body.guidanceImageFile ? (body.referenceImageFiles || []).length : null,
      // Plain references are named @ImageN in the order given (hostedSubmission.js).
      ...(!body.guidanceImageFile && !body.musicVideo && totalFormRefCount ? {
        referenceCount: totalFormRefCount,
        clipReferenceLabels: [
          ...(body.referenceImageFiles || []).map((file) => ({ label: basename(file) })),
          ...uploadedRefFields.map(() => ({ label: UPLOADED_SOURCE_IMAGE })),
        ],
      } : {}),
    }).record };
  }
  if (backend === VIDEO_GEN_MODE.RUNWAY) {
    const { runwayVideoSentPrompt } = await import('./runway.js');
    return { backend, ...runwayVideoSentPrompt({
      modelId: clip.modelId, prompt: body.prompt, negativePrompt: body.negativePrompt,
      videoMode: body.mode, hasVideo: !!uploads.runwayVideo, hasCharacterVideo: !!uploads.runwayCharacterVideo,
      targetAspectRatio: body.runwayTargetAspect, ratio: body.runwayRatio,
      bodyControl: body.runwayBodyControl, expressionIntensity: body.runwayExpressionIntensity, seed: clip.seed,
      seconds: clip.duration, width: body.width, height: body.height, resolution: clip.resolution, promptAdditions,
      hasImage: hasSourceImage, hasEndImage: !!uploads.lastImage || !!body.lastImageFile,
      clipReferenceLabels: Array.from({ length: totalFormRefCount }, () => ({ label: RUNWAY_FORM_REFERENCE_LABEL })),
    }).record };
  }
  if (backend === VIDEO_GEN_MODE.HIGGSFIELD) {
    const { higgsfieldVideoSentPrompt } = await import('./higgsfield.js');
    return { backend, ...higgsfieldVideoSentPrompt({
      modelId: clip.modelId, prompt: body.prompt, negativePrompt: body.negativePrompt,
      seconds: clip.duration, width: body.width, height: body.height, resolution: clip.resolution,
      generateAudio: clip.generateAudio === true, promptAdditions,
      hasImage: hasSourceImage, hasEndImage: !!uploads.lastImage || !!body.lastImageFile,
      referenceCount: totalFormRefCount,
    }).record };
  }
  if (backend === VIDEO_GEN_MODE.VIVIX) {
    const { vivixVideoSentPrompt } = await import('./vivix.js');
    return { backend, ...vivixVideoSentPrompt({
      modelId: clip.modelId, prompt: body.prompt, negativePrompt: body.negativePrompt,
      seconds: clip.duration, width: body.width, height: body.height, resolution: clip.resolution, seed: clip.seed, promptAdditions,
      hasImage: hasSourceImage, hasEndImage: !!uploads.lastImage || !!body.lastImageFile, hasAudio: !!uploads.audioFile,
      referenceCount: totalFormRefCount,
    }).record };
  }
  if (backend === VIDEO_GEN_MODE.GOOGLE) {
    const projectError = googleVideoProjectError(settings, clip.modelId);
    if (projectError) throw projectError;
    const { googleVideoSentPrompt } = await import('./google.js');
    return { backend, ...googleVideoSentPrompt({
      modelId: clip.modelId, prompt: body.prompt, negativePrompt: body.negativePrompt,
      seconds: clip.duration, width: body.width, height: body.height, resolution: clip.resolution,
      generateAudio: clip.generateAudio === true, promptAdditions,
      hasImage: hasSourceImage, hasEndImage: !!uploads.lastImage || !!body.lastImageFile,
      referenceCount: totalFormRefCount,
    }).record };
  }
  // Gemini's composer takes the prompt as written unless an end frame adds its image-order guide.
  if (backend === VIDEO_GEN_MODE.GEMINI) {
    const referenceError = hostedReferenceInputsError({ backend, body, uploads });
    if (referenceError) throw referenceError;
    const hasEndImage = !!uploads.lastImage || !!body.lastImageFile;
    if (hasEndImage && !hasSourceImage) {
      throw new ServerError('An end frame needs a start frame — supply a source image.', { status: 400, code: 'VALIDATION_ERROR' });
    }
    const { geminiWebVideoSentPrompt } = await import('./geminiWeb.js');
    const galleryReferences = hasSourceImage && !body.musicVideo
      ? (body.referenceImageFiles || []).map(() => ({ label: RUNWAY_FORM_REFERENCE_LABEL, role: 'visual' }))
      : [];
    const uploadedRefs = hasSourceImage && !body.musicVideo
      ? uploadedRefFields.map(() => ({ label: RUNWAY_FORM_REFERENCE_LABEL, role: 'visual' }))
      : [];
    const castReferences = hasSourceImage
      ? [...galleryReferences, ...uploadedRefs, ...videoReferenceImageSlots(uploads, body).map(({ label }) => ({ label }))]
      : [];
    const castReferenceLimit = musicVideoClipReferenceCapacity('gemini', null, { endFrame: hasEndImage });
    if (castReferences.length > castReferenceLimit) {
      throw new ServerError(`Gemini can send at most ${castReferenceLimit} combined clip references.`, {
        status: 400, code: 'VIDEO_REFERENCE_IMAGES_TOO_MANY',
      });
    }
    return { backend, ...geminiWebVideoSentPrompt({
      prompt: body.prompt, hasImage: hasSourceImage, hasEndImage, castReferences, promptAdditions,
    }).record };
  }
  if (backend === VIDEO_GEN_MODE.LOCAL) {
    // Declared inputs stand in for queued paths. Even an unresolved gallery
    // filename or a held upload makes the canvas dependent on media inputs.
    const canvasParams = {
      ...body,
      sourceImagePath: body.sourceImageFile,
      lastImagePath: body.lastImageFile,
      extendFromVideoPath: body.extendFromVideoId,
      icReferencePaths: body.icReferenceVideoIds ?? body.icReferenceImageFiles,
      referenceImagePaths: body.referenceImageFiles,
      referenceVideoPaths: body.referenceVideoIds,
    };
    const canPreviewCanvas = !previewUploads.length && isDirectTextVideo(canvasParams);
    const loraFilenames = body.loraFilenames || [];
    const model = canPreviewCanvas || loraFilenames.length
      ? (await selectPreparationModel(body.modelId, () => settings)).model : null;
    // The render's own LoRA refusals (missing file, not a video LoRA), minus
    // its one-time effect probe, which spawns Python and is cached for the render.
    if (loraFilenames.length) {
      const { resolveVideoLoras } = await import('./renderArgs.js');
      await resolveVideoLoras(loraFilenames.map((filename) => ({ filename })), { runtime: model?.runtime ?? null });
    }
    const canvas = canPreviewCanvas && model ? planDirectTextVideoCanvas(model, canvasParams) : undefined;
    // Kept dynamic: statically loading generateVideo pulls renderArgs, which breaks suites that partially mock videoGen/runtimes.js.
    const { localVideoSentPrompt } = await import('./generateVideo.js');
    return { backend, ...(await localVideoSentPrompt({
      prompt: body.prompt, negativePrompt: body.negativePrompt, loraFilenames, promptAdditions,
    })).record, ...(canvas ? { canvas } : {}) };
  }
  // Reactor submits the trimmed prompt and has no negative-prompt field.
  return { backend, ...sentPromptRecord({ sentPrompt: body.prompt.trim(), carried: promptAdditions }) };
}
