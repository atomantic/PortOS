/**
 * Compose-time "Sent to the model" preview of a Music Video shot's clip on
 * every renderer but Grok (whose preview stays in promptPreview.js). It is a
 * dry run of the submission: the same shot composer (submissionGuards.js), the
 * same queue params (hostedLaneParams.js) and the same sent-prompt projection a
 * queued job's retry preview uses (mediaJobRetryPreview.js). Inputs that would
 * be staged or sliced (the song window) are named by placeholders; nothing is
 * queued and no model is called.
 */
import { basename } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { resolveGalleryImage } from '../../lib/fileUtils.js';
import { isPerformanceScene } from '../../lib/musicVideo/musicVideoShotTiming.js';
import { VIDEO_GEN_MODE } from './modes.js';
import { SONG_REFERENCE_VIDEO_BACKENDS } from '../../lib/generationModes.js';
import { HOSTED_VIDEO_SUBMISSIONS } from './hostedSubmission.js';
import { hostedLaneParams, hostedPerformanceParams } from './hostedLaneParams.js';

const SONG_WINDOW = '(song window)';
const LTX_REFERENCES_MODE = 'ic-ingredients-25';

const fail = (message, code, status = 400) => { throw new ServerError(message, { status, code }); };

// The song window a shot hears, mirroring submitJob.js: a performance shot, a
// supplied-audio take on a model that hears it (or Higgsfield / Vivix), or a local audio-reactive take.
async function shotHearsSong({ body, backend, performance }) {
  if (performance) return true;
  if (SONG_REFERENCE_VIDEO_BACKENDS.includes(backend)) return body._suppliedAudio === true;
  if (backend !== VIDEO_GEN_MODE.LOCAL) return false;
  if (!body._suppliedAudio) return body.mode === 'a2v';
  const [{ resolveVideoModelSelection }, { supportsSourceAudioWindow }] = await Promise.all([
    import('./modelSelection.js'), import('../federatedMedia/sourceAudio.js'),
  ]);
  return supportsSourceAudioWindow((await resolveVideoModelSelection(body.modelId)).model);
}

const referenceImages = (references) => (references.length ? {
  referenceImages: references.map((ref) => ({
    filename: basename(ref.path), source: ref.label || ref.role || 'Clip reference', status: 'included',
  })),
} : {});

/**
 * `body` is the shot's render body after the render pool, `sourceImagePath` its resolved start frame and
 * `continuity` the shot's continuity inputs. Returns the sent-prompt record, with `referenceImages`
 * naming each clip reference in send order when the shot has any.
 */
export async function previewMusicVideoShot({ body, backend, sourceImagePath, continuity }) {
  const { musicVideo } = body;
  if (!sourceImagePath) fail('Music Video scene render needs a resolvable reference frame.', 'MUSIC_VIDEO_SOURCE_REQUIRED');
  const [{ getProject }, { loadMusicVideoGreybox }, { composeShotPrompt }, { preparePerformanceShot }, { applyContinuityText }] = await Promise.all([
    import('../musicVideo/projects/projects.js'), import('../musicVideo/greyboxReferences.js'), import('../musicVideo/submissionGuards.js'),
    import('../musicVideo/performanceShot.js'), import('../continuityAudit/renderInputs.js'),
  ]);
  const project = await getProject(musicVideo.projectId);
  const scene = project?.scenes?.find((entry) => entry.sceneId === musicVideo.sceneId);
  if (!scene) fail('The requested music video shot no longer exists.', 'MUSIC_VIDEO_SCENE_NOT_FOUND', 404);
  const greybox = await loadMusicVideoGreybox(project, scene);
  const performance = isPerformanceScene(scene) ? await preparePerformanceShot({
    musicVideo, backend, sourceImagePath, mode: body.mode, resolution: body.falResolution,
    musicModelId: backend === VIDEO_GEN_MODE.FAL ? body.falModelId || null : null, preview: true,
  }) : null;
  const hears = await shotHearsSong({ body, backend, performance });
  const songAudio = hears && !performance ? { audioFilePath: SONG_WINDOW } : {};

  let params;
  let references = [];
  if (backend === VIDEO_GEN_MODE.LOCAL) {
    params = { prompt: body.prompt, negativePrompt: body.negativePrompt || '', ...songAudio,
      loras: (body.loraFilenames || []).map((filename) => ({ filename })), musicVideo };
  } else {
    const lastImagePath = body.lastImageFile ? resolveGalleryImage(body.lastImageFile) : null;
    if (body.lastImageFile && !lastImagePath) fail('The end frame is missing or could not be resolved.', 'VALIDATION_ERROR');
    const prepared = {
      sourceImagePath, uploadedTempPath: null, ...(lastImagePath ? { lastImagePath } : {}), ...songAudio,
      ...((backend === VIDEO_GEN_MODE.HIGGSFIELD || backend === VIDEO_GEN_MODE.VIVIX) && body.referenceImageFiles?.length
        ? { referenceImagePaths: body.referenceImageFiles.map((file) => resolveGalleryImage(file) || file) } : {}),
    };
    ({ params, references } = await hostedLaneParams({
      body, prepared, backend, hosted: HOSTED_VIDEO_SUBMISSIONS[backend],
      performanceParams: performance ? hostedPerformanceParams(performance) : null, continuity,
    }));
  }

  const composed = await composeShotPrompt({ body, params, project, scene, prepared: {}, performance, backend, greybox });
  if (body.mode === LTX_REFERENCES_MODE) {
    // The reference sheet line a render prepends when the card did not already send it (submissionGuards.js).
    const { musicVideoClipReferences } = await import('../musicVideo/clipCastReferences.js');
    const current = await musicVideoClipReferences(musicVideo, 8, { project, excludePath: sourceImagePath, includePromptLabels: true });
    references = current;
    if (!Array.isArray(musicVideo.expectedClipReferenceLabels)) {
      params.prompt = `Reference sheet: ${current.map((ref) => ref.promptLabel).join(', ')}.\n\nGenerated video: ${params.prompt}`;
    }
  }
  const received = new Set([...(params.referenceImagePaths ?? []), ...(params.castReferences ?? []).map((ref) => ref.path)].map((path) => basename(path)));
  const continued = applyContinuityText({ prompt: params.prompt }, continuity.chips,
    continuity.chips.flatMap((chip) => chip.referenceImages).filter((file) => received.has(file)));
  params.prompt = continued.prompt;
  params.promptAdditions = [...(body.promptAdditions || []), ...composed, ...(continued.promptAdditions ?? [])];

  const { previewRetryModelInput } = await import('../mediaJobRetryPreview.js');
  const record = await previewRetryModelInput('video', params);
  // The queued job's own input list names files; the shot's clip references are named by label here.
  delete record.referenceImages;
  return { backend, ...record, ...referenceImages(references) };
}
