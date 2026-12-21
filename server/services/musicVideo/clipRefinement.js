/**
 * Music Video Refine clip (#25120): edit a shot's saved clip with explicitly chosen images, never shot defaults.
 *
 * The shared contract is in services/videoGen/clipRefinement.js; the result lands as an unselected take
 * (`selectOnComplete: false`).
 */
import { ServerError } from '../../lib/errorHandler.js';
import { resolveGalleryImage, resolveImageInputPath } from '../../lib/pathSafety.js';
import { musicVideoClipReferenceChoices, musicVideoOfferedReferences } from '../../lib/musicVideo/musicVideoConditioning.js';
import { assertMusicVideoMedia } from '../../lib/musicVideo/musicVideoMediaPolicy.js';
import { musicVideoGenerationAllowance, musicVideoNoVideoMessage } from '../../lib/musicVideo/musicVideoMediumPlan.js';
import { getSettings } from '../settings.js';
import { getHistoryItem } from '../videoGen/history.js';
import {
  clipRefinementPreview, enqueueClipRefinement, planClipRefinement, presentClipRefinementModels, refinementSource,
} from '../videoGen/clipRefinement.js';
import { loadSceneCastMedia } from './cast/castGuideMedia.js';
import { requireProject } from './requireProject.js';

async function requireClip(projectId, sceneId, sourceId) {
  const project = await requireProject(projectId);
  const scene = project.scenes?.find((shot) => shot.sceneId === sceneId);
  if (!scene || (scene.videoHistoryId !== sourceId && !scene.takes?.some((take) => take.kind === 'video' && take.assetId === sourceId))) {
    throw new ServerError('This clip is no longer a take on this shot.', { status: 404, code: 'NOT_FOUND' });
  }
  assertMusicVideoMedia(project, 'video', 'generation');
  const source = await refinementSource(await getHistoryItem(sourceId));
  const take = scene.takes?.find((entry) => entry.kind === 'video' && entry.assetId === sourceId);
  return { project, scene, source, take };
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
  const [{ project, scene, source, take }, settings] = await Promise.all([requireClip(projectId, sceneId, sourceId), getSettings()]);
  const references = await refinementReferences(project, scene, take?.greyboxMotion);
  return {
    source: { id: sourceId, filename: source.filename, duration: source.durationSec, ...(take?.use === 'motion-reference' ? { motionReference: true } : {}) },
    revision: source.revision,
    models: presentClipRefinementModels(settings),
    references: [...references.values()].map(({ path: _path, ...ref }) => ref),
  };
}

async function planShotRefinement(projectId, sceneId, sourceId, input) {
  const [{ project, scene, source, take }, settings] = await Promise.all([requireClip(projectId, sceneId, sourceId), getSettings()]);
  // Refining generates new footage, so it answers to the same allowance as Board dispatch
  // (submissionGuards.js); the media mode alone (requireClip) misses a zero allowance or a toolless brief.
  const allowance = musicVideoGenerationAllowance(project);
  if (!allowance.video) throw new ServerError(musicVideoNoVideoMessage(allowance, { remedy: true }), { status: 409, code: 'MUSIC_VIDEO_NO_VIDEO_TOOL' });
  const plan = await planClipRefinement({
    settings, source, input, loadReferences: () => refinementReferences(project, scene, take?.greyboxMotion),
  });
  return { plan, project };
}

/** Dry run of `refineClip` with the same body: nothing is uploaded or queued. */
export async function previewClipRefinement(projectId, sceneId, sourceId, input) {
  const { plan } = await planShotRefinement(projectId, sceneId, sourceId, input);
  return clipRefinementPreview(plan);
}

export async function refineClip(projectId, sceneId, sourceId, input) {
  const { plan, project } = await planShotRefinement(projectId, sceneId, sourceId, input);
  return enqueueClipRefinement(plan, {
    musicVideo: { projectId, sceneId, selectOnComplete: false },
    ...(project.castAndSets?.catalogCheckin?.basis ? { musicVideoCatalogBasis: project.castAndSets.catalogCheckin.basis } : {}),
  }, { matchesDestination: (job) => job.params.musicVideo?.projectId === projectId && job.params.musicVideo?.sceneId === sceneId });
}
