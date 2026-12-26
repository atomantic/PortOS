/**
 * The queue params a hosted video submission writes (fal, Runway, Higgsfield,
 * Google, Gemini, Grok, Reactor), built from the prepared inputs. The submit
 * lane and the Music Video shot preview (musicVideoShotPreview.js) both call
 * this, so a preview names the references and fields the render queues.
 */
import { basename } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { FAL_DEFAULT_IMAGE_VIDEO_MODEL, getFalVideoModel } from '../../lib/falVideoModels.js';
import { HIGGSFIELD_DEFAULT_VIDEO_MODEL, getHiggsfieldVideoModel, buildHiggsfieldVideoRequest } from '../../lib/higgsfieldVideoModels.js';
import { RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, getRunwayVideoModel } from '../../lib/runwayVideoModels.js';
import { VIVIX_DEFAULT_VIDEO_MODEL, buildVivixVideoRequest, getVivixVideoModel } from '../../lib/video/vivixVideoModels.js';
import { musicVideoAspect } from '../../lib/musicVideo/musicVideoAspect.js';
import { musicVideoClipReferenceCapacity } from '../../lib/musicVideo/musicVideoConditioning.js';
import { getProject } from '../musicVideo/projects/projects.js';
import { VIDEO_GEN_MODE } from './modes.js';

const musicVideoProjectAspect = async (projectId) => musicVideoAspect(await getProject(projectId));

// The tags a hosted or local job carries to its record.
export const submissionTagParams = (body) => ({
  ...(body.musicVideo ? { musicVideo: body.musicVideo } : {}),
  ...(body.fableLoom ? { fableLoom: body.fableLoom } : {}),
  ...(body.filmShot ? { filmShot: body.filmShot } : {}),
  // Set by the sketch set after validation; a request body cannot carry it.
  ...(body.creativeSketch ? { creativeSketch: body.creativeSketch } : {}),
  ...(body.musicVideoProjectId ? { musicVideoProjectId: body.musicVideoProjectId } : {}),
  ...(body.collectionName ? { collectionName: body.collectionName } : {}),
  ...(body.visualConditioning ? { visualConditioning: body.visualConditioning } : {}),
});

export const hostedPerformanceParams = (performance) => ({
  modelId: performance.modelId,
  // The output length follows the submitted audio window; a clip-length pin
  // would contradict it, so none is sent.
  duration: undefined,
  audioFilePath: performance.audioFilePath,
  // The lip-sync route's own output resolution (a cutaway resolution pin
  // names another model's alphabet, so the performance plan resolves it).
  resolution: performance.resolution,
  generateAudio: undefined,
  lipSync: { enableTranscription: performance.enableTranscription },
  shotInstruction: performance.shotInstruction,
});

/**
 * Returns `{ params, references }`: the job params to enqueue, and the
 * references riding with the clip beside its start frame, in send order, as
 * `{ path, label, role? }`.
 */
export async function hostedLaneParams({ body, prepared, backend, hosted, performanceParams, continuity }) {
  const { sourceImagePath, uploadedTempPath } = prepared;
  // A Music Video fal clip renders at its project's aspect: requested where
  // the model takes an aspect ratio, and its frames cropped to it where the
  // output follows the start frame (falFrameAspect.js). An explicit
  // visual-conditioning aspect (FableLoom) still wins.
  const projectAspect = (backend === VIDEO_GEN_MODE.FAL || backend === VIDEO_GEN_MODE.RUNWAY || backend === VIDEO_GEN_MODE.GEMINI || backend === VIDEO_GEN_MODE.HIGGSFIELD || backend === VIDEO_GEN_MODE.GOOGLE || backend === VIDEO_GEN_MODE.VIVIX) && body.musicVideo && !body.visualConditioning?.render?.parameters?.aspectRatio
    ? await musicVideoProjectAspect(body.musicVideo.projectId)
    : null;
  // A Music Video shot animated on Grok or Gemini carries its cast sheets beside the still,
  // so people stay recognizable once the clip moves past the opening frame.
  // A shot set to frameRoute 'image' renders plain image-to-video from its frame, leaving the sheets out.
  const frameOnlyRoute = body.musicVideo?.frameRoute === 'image';
  const carriesCast = backend === VIDEO_GEN_MODE.GROK || backend === VIDEO_GEN_MODE.GEMINI;
  const useCastReferences = carriesCast && !frameOnlyRoute;
  const startFrameLayout = backend === VIDEO_GEN_MODE.GROK && (body.grokOpening === 'layout' || body.musicVideo?.startFrameLayout === true);
  const castReferenceLimit = musicVideoClipReferenceCapacity(backend, null, {
    startFrameLayout,
    endFrame: backend === VIDEO_GEN_MODE.GEMINI && !!prepared.lastImagePath,
  });
  const musicVideoReferences = useCastReferences && body.musicVideo && sourceImagePath && !prepared.guidanceImagePath
    ? await import('../musicVideo/clipCastReferences.js').then((mod) => (backend === VIDEO_GEN_MODE.GROK
      ? mod.musicVideoClipCastReferences(body.musicVideo, { startFrameLayout })
      : mod.musicVideoClipReferences(body.musicVideo, castReferenceLimit)))
    : [];
  // Caller-uploaded reference images (staged by the lane) follow any Music Video
  // sheets, in upload order. Only a render with a source frame uses them.
  let castReferences = [...musicVideoReferences, ...(carriesCast && sourceImagePath ? prepared.castReferences || [] : [])];
  if (castReferences.length > castReferenceLimit) {
    throw new ServerError(`${backend === VIDEO_GEN_MODE.GROK ? 'Grok' : 'Gemini'} can send at most ${castReferenceLimit} combined clip references.`,
      { status: 400, code: 'VIDEO_REFERENCE_IMAGES_TOO_MANY' });
  }
  if (useCastReferences && sourceImagePath && !prepared.guidanceImagePath && continuity.chips.length) {
    const { addContinuityCastReferences } = await import('../continuityAudit/videoInputs.js');
    ({ cast: castReferences } = addContinuityCastReferences(continuity.chips, castReferences, castReferenceLimit));
  }
  const falModel = backend === VIDEO_GEN_MODE.FAL
    ? getFalVideoModel(performanceParams?.modelId || body.falModelId || FAL_DEFAULT_IMAGE_VIDEO_MODEL) : null;
  const runwayModel = backend === VIDEO_GEN_MODE.RUNWAY
    ? getRunwayVideoModel(body.runwayModelId || RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL) : null;
  const higgsfieldModel = backend === VIDEO_GEN_MODE.HIGGSFIELD ? getHiggsfieldVideoModel(body.higgsfieldModelId || HIGGSFIELD_DEFAULT_VIDEO_MODEL) : null;
  // A Vivix performance take renders on A1 (performanceParams), which takes no references.
  const vivixModel = backend === VIDEO_GEN_MODE.VIVIX && !performanceParams ? getVivixVideoModel(body.vivixModelId || VIVIX_DEFAULT_VIDEO_MODEL) : null;
  const clipReferenceModel = falModel || runwayModel || higgsfieldModel || vivixModel;
  // Higgsfield and Vivix send the start frame as the first reference when the shot carries references.
  const frameAsReferenceModel = higgsfieldModel || vivixModel;
  // A shot set to frameRoute 'image' renders plain image-to-video from its frame, leaving the sheets out.
  const frameOnly = Boolean(clipReferenceModel && frameOnlyRoute);
  const useClipReferences = Boolean(!frameOnly && (clipReferenceModel?.referenceImages || frameAsReferenceModel?.maxReferenceImages) && !(frameAsReferenceModel && body.referenceImageFiles?.length) && body.musicVideo && sourceImagePath && !prepared.guidanceImagePath
    // A Vivix end frame is a keyframe, which cannot ride with references.
    && !(vivixModel && prepared.lastImagePath));
  let clipReferences = useClipReferences
    ? await (await import('../musicVideo/clipCastReferences.js')).musicVideoClipReferences(body.musicVideo,
      (higgsfieldModel ? Infinity : musicVideoClipReferenceCapacity(backend, clipReferenceModel, { endFrame: backend === VIDEO_GEN_MODE.RUNWAY && !!prepared.lastImagePath })), { excludePath: sourceImagePath })
    : [];
  if (useClipReferences && continuity.chips.length) {
    const { addContinuityCastReferences } = await import('../continuityAudit/videoInputs.js');
    const capacity = musicVideoClipReferenceCapacity(backend, clipReferenceModel, { endFrame: !!prepared.lastImagePath });
    ({ cast: clipReferences } = addContinuityCastReferences(continuity.chips, clipReferences, capacity));
  }
  if (higgsfieldModel) buildHiggsfieldVideoRequest({
    modelId: higgsfieldModel.id, prompt: body.prompt, negativePrompt: body.negativePrompt,
    imageUrl: sourceImagePath ? 'pending:image' : null,
    endImageUrl: prepared.lastImagePath ? 'pending:end-image' : null,
    audioUrls: prepared.audioFilePath ? ['pending:audio'] : [],
    referenceImageUrls: (useClipReferences ? clipReferences : prepared.referenceImagePaths || []).map((_, i) => `pending:reference-${i}`),
  });
  if (vivixModel) buildVivixVideoRequest({
    modelId: vivixModel.id, prompt: body.prompt, negativePrompt: body.negativePrompt,
    imageUrl: sourceImagePath ? 'pending:image' : null,
    endImageUrl: prepared.lastImagePath ? 'pending:end-image' : null,
    audioUrls: prepared.audioFilePath ? ['pending:audio'] : [],
    referenceImageUrls: (useClipReferences ? clipReferences : prepared.referenceImagePaths || []).map((_, i) => `pending:reference-${i}`),
  });
  const params = {
    // Hosted jobs use mode for queue dispatch and videoMode for text/image.
    mode: backend,
    videoMode: body.mode || (sourceImagePath ? 'image' : 'text'),
    prompt: body.prompt,
    negativePrompt: backend === VIDEO_GEN_MODE.REACTOR ? '' : body.negativePrompt || '',
    sourceImagePath,
    uploadedTempPath,
    ...submissionTagParams(body),
    ...hosted.buildParams(body, prepared),
    ...(castReferences.length ? { castReferences, ...(startFrameLayout ? { startFrameLayout } : {}) } : {}),
    ...(useClipReferences ? {
      referenceImagePaths: clipReferences.map((ref) => ref.path),
      clipReferenceLabels: clipReferences.map(({ label, role }) => ({ label, ...(role ? { role } : {}) })),
    } : {}),
    ...(projectAspect ? { aspectRatio: projectAspect, frameAspect: projectAspect } : {}),
    // standalone fal lip sync: the uploaded voice clip (a Music Video performance shot overrides below)
    ...(prepared.audioFilePath ? { audioFilePath: prepared.audioFilePath, uploadedTempPaths: prepared.uploadedTempPaths, lipSync: { enableTranscription: false } } : {}),
    ...performanceParams,
  };
  const references = useClipReferences ? clipReferences
    : castReferences.length ? castReferences
      : (prepared.referenceImagePaths || []).map((path) => ({ path, label: basename(path) }));
  return { params, references };
}
