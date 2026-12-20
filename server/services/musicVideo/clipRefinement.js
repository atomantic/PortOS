/** Shot-local video edits use a saved clip and explicitly chosen images, never shot-generation defaults. */
import { lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { FAL_CLIP_REFINEMENT_MODEL, FAL_KLING_O3_EDIT_MODEL, getFalVideoModel } from '../../lib/falVideoModels.js';
import { PATHS } from '../../lib/paths.js';
import { resolveGalleryImage, resolveImageInputPath } from '../../lib/pathSafety.js';
import { GEMINI_OMNI_WEB_MODEL, GEMINI_WEB_REFINEMENT_REFERENCE_LIMIT } from '../../lib/geminiWebVideo.js';
import { musicVideoClipReferenceChoices, musicVideoOfferedReferences } from '../../lib/musicVideo/musicVideoConditioning.js';
import { assertMusicVideoMedia } from '../../lib/musicVideo/musicVideoMediaPolicy.js';
import { musicVideoGenerationAllowance, musicVideoNoVideoMessage } from '../../lib/musicVideo/musicVideoMediumPlan.js';
import { getSettings } from '../settings.js';
import { getHistoryItem } from '../videoGen/history.js';
import { isVideoModeUsable } from '../videoGen/modes.js';
import { loadSceneCastMedia } from './cast/castGuideMedia.js';
import { requireProject } from './requireProject.js';

const FAL_REFINEMENT_MODELS = Object.freeze({
  'fal-kling-o3': FAL_KLING_O3_EDIT_MODEL,
  fal: FAL_CLIP_REFINEMENT_MODEL,
});

function refinementModels(settings) {
  const kling = getFalVideoModel(FAL_KLING_O3_EDIT_MODEL);
  const fal = getFalVideoModel(FAL_CLIP_REFINEMENT_MODEL);
  const falEnabled = isVideoModeUsable(settings, 'fal');
  return [
    { id: 'gemini', label: GEMINI_OMNI_WEB_MODEL.label, limit: GEMINI_WEB_REFINEMENT_REFERENCE_LIMIT,
      maxPromptChars: 5000, enabled: isVideoModeUsable(settings, 'gemini'), note: 'Uses your signed-in Gemini account and video allowance. Upload availability can depend on the account and region.' },
    { id: 'fal-kling-o3', label: 'Kling O3 Pro (edit) · fal.ai', limit: kling?.referenceImages?.max ?? 0,
      maxPromptChars: kling?.promptMaxChars ?? 2500, enabled: Boolean(kling?.clipRefinement) && falEnabled, note: 'Dedicated fal.ai video-to-video edit (~$0.17/s, 3–15s, 720p+). Refer to the clip as @Video1 and optional images as @Image1–@Image4.' },
    { id: 'fal', label: 'Seedance 2.5 · fal.ai', limit: fal?.referenceImages?.max ?? 0,
      maxPromptChars: fal?.promptMaxChars ?? 5000, enabled: Boolean(fal?.clipRefinement) && falEnabled, note: 'Billable fal.ai video edit at 720p. Use @Video1 and @Image1, @Image2, … to refer to inputs.' },
  ];
}

function requireClipName(clip) {
  const name = clip?.filename;
  if (typeof name !== 'string' || basename(name) !== name || /[\\/]/.test(name) || !/\.(mp4|mov)$/i.test(name)) {
    throw new ServerError('This take needs a local MP4 or MOV file before it can be refined.',
      { status: 422, code: 'CLIP_REFINEMENT_SOURCE_UNAVAILABLE' });
  }
  return name;
}

async function requireClip(projectId, sceneId, sourceId) {
  const project = await requireProject(projectId);
  const scene = project.scenes?.find((shot) => shot.sceneId === sceneId);
  if (!scene || (scene.videoHistoryId !== sourceId && !scene.takes?.some((take) => take.kind === 'video' && take.assetId === sourceId))) {
    throw new ServerError('This clip is no longer a take on this shot.', { status: 404, code: 'NOT_FOUND' });
  }
  assertMusicVideoMedia(project, 'video', 'generation');
  const clip = await getHistoryItem(sourceId);
  const sourceFilename = requireClipName(clip);
  const sourcePath = join(PATHS.videos, sourceFilename);
  const file = await lstat(sourcePath).catch(() => null);
  if (!file?.isFile() || !file.size) throw new ServerError('The source clip is not available on this machine.',
    { status: 404, code: 'CLIP_REFINEMENT_SOURCE_UNAVAILABLE' });
  const take = scene.takes?.find((entry) => entry.kind === 'video' && entry.assetId === sourceId);
  return { project, scene, sourcePath, sourceFilename, clip, take };
}

async function refinementReferences(project, scene, guide) {
  const castMedia = await loadSceneCastMedia(scene, { project });
  const savedFrames = [
    { imageId: scene.referenceImageId, label: 'Shot start frame' },
    { imageId: scene.endImageId, label: 'Shot end frame' },
    { imageId: guide?.firstFrameId, label: 'Motion guide first frame' },
    { imageId: guide?.lastFrameId, label: 'Motion guide last frame' },
    ...(scene.takes ?? []).filter((take) => take.kind === 'image' || take.kind === 'endImage')
      .map((take) => ({ imageId: take.assetId, label: take.originalName || 'Shot frame take' })),
  ];
  const references = musicVideoOfferedReferences(musicVideoClipReferenceChoices(project, scene, castMedia));
  const files = new Map();
  for (const ref of [...savedFrames, ...references]) {
    if (!ref.imageId || files.has(ref.imageId)) continue;
    const path = (ref.castGuide || ref.linkedCast || ref.catalogSubjectId)
      ? resolveImageInputPath(ref.imageId) : resolveGalleryImage(ref.imageId);
    if (!path) continue;
    files.set(ref.imageId, { id: ref.imageId, imageId: ref.imageId, label: ref.label, role: ref.role, path });
  }
  return files;
}

export async function getClipRefinementOptions(projectId, sceneId, sourceId) {
  const [{ project, scene, clip, sourceFilename, take }, settings] = await Promise.all([requireClip(projectId, sceneId, sourceId), getSettings()]);
  const references = await refinementReferences(project, scene, take?.greyboxMotion);
  return {
    source: { id: sourceId, filename: sourceFilename, duration: clip.durationSec ?? clip.duration ?? null, ...(take?.use === 'motion-reference' ? { motionReference: true } : {}) },
    models: refinementModels(settings),
    references: [...references.values()].map(({ path: _path, ...ref }) => ref),
  };
}

export async function refineClip(projectId, sceneId, sourceId, { backend, prompt, referenceImages }) {
  const [{ project, scene, sourcePath, sourceFilename, take }, settings] = await Promise.all([requireClip(projectId, sceneId, sourceId), getSettings()]);
  // Refining generates new footage, so it answers to the same allowance as Board dispatch
  // (submissionGuards.js); the media mode alone (requireClip) misses a zero allowance or a toolless brief.
  const allowance = musicVideoGenerationAllowance(project);
  if (!allowance.video) throw new ServerError(musicVideoNoVideoMessage(allowance, { remedy: true }),
    { status: 409, code: 'MUSIC_VIDEO_NO_VIDEO_TOOL' });
  const model = refinementModels(settings).find((entry) => entry.id === backend);
  if (!model?.enabled) throw new ServerError('Enable the selected video backend in Settings before refining clips.',
    { status: 409, code: 'VIDEO_BACKEND_UNAVAILABLE' });
  if (prompt.length > model.maxPromptChars) throw new ServerError(`${model.label} accepts a prompt of at most ${model.maxPromptChars} characters.`,
    { status: 422, code: 'CLIP_REFINEMENT_PROMPT_LIMIT' });
  if (referenceImages.length > model.limit) throw new ServerError(`${model.label} accepts up to ${model.limit} reference images with a clip.`,
    { status: 422, code: 'CLIP_REFINEMENT_REFERENCE_LIMIT' });
  const references = referenceImages.length ? await refinementReferences(project, scene, take?.greyboxMotion) : null;
  const castReferences = referenceImages.map((id) => {
    const ref = references.get(id);
    if (!ref) throw new ServerError('A selected image is no longer available for this shot. Reopen Refine clip and pick it again.',
      { status: 409, code: 'CLIP_REFINEMENT_REFERENCE_UNAVAILABLE' });
    return { path: ref.path, label: ref.label || '' };
  });
  const falModelId = FAL_REFINEMENT_MODELS[backend] || null;
  if (falModelId) {
    const { verifyFalRefinementSource } = await import('../videoGen/fal.js');
    await verifyFalRefinementSource(sourcePath, { sourceFilename, modelId: falModelId });
  }
  const { enqueueJob } = await import('../mediaJobQueue/index.js');
  return enqueueJob({
    kind: 'video',
    params: {
      mode: falModelId ? 'fal' : backend, prompt, sourceVideoPath: sourcePath, castReferences,
      refinement: { sourceId, sourceFilename },
      modelId: falModelId || GEMINI_OMNI_WEB_MODEL.id,
      musicVideo: { projectId, sceneId, selectOnComplete: false },
      ...(project.castAndSets?.catalogCheckin?.basis ? { musicVideoCatalogBasis: project.castAndSets.catalogCheckin.basis } : {}),
    },
  });
}
