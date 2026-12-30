/**
 * Extend a hosted clip (#16150): continue a clip PortOS rendered on a fal model whose catalog row declares an
 * `extend` endpoint (Veo or Seedance). `dryRun` returns the exact body and price without sending anything; the
 * submit hosts the source clip on fal's CDN and queues one paid job. The preview and the submit build the
 * request with the same code. The new history row records `extendedFrom`; a Music Video caller names the take
 * it extends, and the hook files the result as an unselected child take (musicVideoSceneVideoHook.js). A Film
 * caller names the shot whose take it is, and the film take hook files the result as another take on it.
 */

import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS } from '../../lib/fileUtils.js';
import { probeVideoGeometry, safeUnder } from '../../lib/ffmpeg.js';
import { buildFalVideoRequest, falExtendModel, falExtendSourceProblem } from '../../lib/falVideoModels.js';
import { withFilmHouseRules, withMusicVideoHouseRules } from '../productionRules/houseRules.js';
import { verifyFalRefinementSource } from './falSourceClip.js';
import { getHistoryItem } from './history.js';

const refuse = (status, code, message) => { throw new ServerError(message, { status, code }); };

// The one aspect the endpoint takes that matches the source clip.
const sourceAspect = ({ width, height }) => (width >= height ? '16:9' : '9:16');

/** Check a Music Video take names this clip on a real shot, so a child never files against the wrong one. */
async function assertTakeOwnsClip({ projectId, sceneId, takeId }, historyId) {
  const { requireProject } = await import('../musicVideo/requireProject.js');
  const project = await requireProject(projectId);
  const scene = project.scenes?.find((entry) => entry.sceneId === sceneId);
  if (!scene) refuse(404, 'NOT_FOUND', 'Scene not found');
  const { musicVideoGenerationAllowance, musicVideoNoVideoMessage } = await import('../../lib/musicVideo/musicVideoMediumPlan.js');
  const allowance = musicVideoGenerationAllowance(project);
  if (!allowance.video) refuse(409, 'MUSIC_VIDEO_NO_VIDEO_TOOL', musicVideoNoVideoMessage(allowance, { remedy: true }));
  const take = scene.takes?.find((entry) => entry.takeId === takeId);
  if (take?.kind !== 'video' || take.assetId !== historyId) refuse(409, 'EXTEND_TAKE_MISMATCH', 'That take is not this clip on this shot');
  return { take, scene };
}

/** Check the clip is a saved, unrejected video take of this shot in the film's active draft. */
async function assertShotOwnsClip({ workId, draftId, shotId }, filename) {
  const [{ getWorkWithBody }, { filmScript, stableFilmShotIds }] = await Promise.all([
    import('../writersRoom/workManifest.js'), import('../../lib/film/filmScript.js'),
  ]);
  const { manifest, body } = await getWorkWithBody(workId);
  if (manifest.activeDraftVersionId !== draftId) refuse(409, 'EXTEND_DRAFT_CHANGED', 'The film is on another version now. Reload it and preview again.');
  const { scenes } = filmScript(body);
  const shot = scenes.find((scene) => scene.sceneId === shotId);
  if (!shot || !stableFilmShotIds(scenes).has(shotId)) refuse(404, 'NOT_FOUND', 'This shot is not a named [[SHOT]] in the saved script.');
  if (!shot.takes.some((take) => take.video && take.filename === filename && take.review !== 'rejected')) {
    refuse(409, 'EXTEND_TAKE_MISMATCH', 'This clip is not a saved take on this shot, or it is rejected.');
  }
}

// What a Film clip render adds to its prompt (submitJob.js), in the same order: house rules, then continuity facts.
async function withFilmAdditions(prompt, filmShot) {
  const { applyContinuityText, continuityForRender, renderContinuityShot } = await import('../continuityAudit/renderInputs.js');
  const ruled = await withFilmHouseRules({ prompt }, { kind: 'clip', filmShot });
  const continuity = await continuityForRender(renderContinuityShot({ filmShot }));
  return applyContinuityText(ruled, continuity?.chips);
}

/**
 * Plan (and with `dryRun: false`, queue) one extension of history row `historyId`.
 * `musicVideo`: `{ projectId, sceneId, takeId, houseRules? }`, optional; the shot's house rules follow `prompt`.
 * `filmShot`: `{ workId, draftId, shotId, houseRules? }`, instead of `musicVideo`; a Film send needs the `reviewedPlan` of its preview.
 */
export async function extendHistoryClip(historyId, { prompt: written, dryRun = false, musicVideo = null, filmShot = null, direction = 'after', reviewedPlan = null } = {}) {
  const row = await getHistoryItem(historyId);
  if (!row) refuse(404, 'NOT_FOUND', 'Video not found');
  const model = falExtendModel(row.modelId);
  if (!model) refuse(409, 'EXTEND_UNSUPPORTED', 'This clip was not rendered by a model that can extend it');
  if (direction !== 'after' && !(direction === 'before' && model.bidirectionalExtension)) {
    refuse(400, 'EXTEND_DIRECTION_UNSUPPORTED', 'This clip cannot be extended in that direction');
  }
  const sourcePath = row.filename ? safeUnder(PATHS.videos, row.filename) : null;
  if (!sourcePath || !existsSync(sourcePath)) refuse(409, 'EXTEND_SOURCE_MISSING', 'The source clip file is missing');
  const geometry = model.bidirectionalExtension
    ? await verifyFalRefinementSource(sourcePath, { sourceFilename: row.filename, modelId: model.id, extensionDirection: direction })
    : await probeVideoGeometry(sourcePath);
  if (!model.bidirectionalExtension) {
    const problem = falExtendSourceProblem(model, geometry || {});
    if (problem) refuse(400, 'EXTEND_SOURCE_UNSUITABLE', problem);
  }
  const parent = musicVideo ? await assertTakeOwnsClip(musicVideo, historyId) : null;
  if (filmShot) await assertShotOwnsClip(filmShot, row.filename);
  const { prompt, promptAdditions = [] } = parent ? await withMusicVideoHouseRules({ prompt: written }, {
    kind: 'clip', projectId: musicVideo.projectId, scene: parent.scene, off: musicVideo.houseRules === false,
  }) : filmShot ? await withFilmAdditions(written, filmShot) : { prompt: written };

  let built;
  try {
    built = buildFalVideoRequest({
      modelId: model.id, prompt, videoUrl: 'pending:video', aspectRatio: sourceAspect(geometry),
      ...(model.bidirectionalExtension ? { extensionDirection: direction, sourceSec: geometry.durationSec, width: geometry.width, height: geometry.height } : {}),
    });
  } catch (err) {
    if (err?.code !== 'FAL_MODEL_INPUT') throw err;
    return refuse(400, 'VALIDATION_ERROR', err.message);
  }
  const added = [built.directionAddition, ...promptAdditions].filter(Boolean);
  const plan = {
    sourceId: historyId,
    direction,
    ...(added.length ? { promptAdditions: added } : {}),
    modelId: model.id,
    modelLabel: model.label,
    sourceSec: geometry.durationSec,
    seconds: built.seconds,
    resolution: built.resolution,
    estimatedCostUsd: built.estimatedCostUsd,
    prompt: built.body.prompt,
    body: built.body,
  };
  // A file can be replaced, or its quote can change, while the director reviews a preview.
  if (model.bidirectionalExtension || filmShot) {
    plan.reviewedPlan = createHash('sha256').update(JSON.stringify([plan, geometry.identity, musicVideo ?? filmShot])).digest('hex');
  }
  if (filmShot && !dryRun && !reviewedPlan) refuse(409, 'EXTEND_PREVIEW_REQUIRED', 'Preview this extension and its price before you send it.');
  if (reviewedPlan && reviewedPlan !== plan.reviewedPlan) {
    refuse(409, 'EXTEND_PREVIEW_CHANGED', 'The extension request changed. Preview its current price before sending.');
  }
  if (dryRun) return { dryRun: true, ...plan };

  const { enqueueJob } = await import('../mediaJobQueue/index.js');
  const params = {
    mode: 'fal',
    videoMode: 'text',
    modelId: model.id,
    prompt,
    ...(promptAdditions.length ? { promptAdditions } : {}),
    negativePrompt: '',
    aspectRatio: built.body.aspect_ratio,
    sourceVideoPath: sourcePath,
    extendedFrom: historyId,
    ...(model.bidirectionalExtension ? {
      extension: { direction, sourceFilename: row.filename, sourceIdentity: geometry.identity },
      duration: built.seconds, resolution: built.resolution, width: geometry.width, height: geometry.height,
    } : {}),
    extendSourceSec: geometry.durationSec,
    ...(musicVideo ? {
      musicVideo: { projectId: musicVideo.projectId, sceneId: musicVideo.sceneId },
      // The child is stale against the same shot inputs its parent was made for.
      ...(parent.take.dependencies ? { musicVideoDependencies: parent.take.dependencies } : {}),
      musicVideoExtend: { parentTakeId: musicVideo.takeId, sourceSec: geometry.durationSec, extensionSec: built.seconds, ...(model.bidirectionalExtension ? { direction } : {}) },
    } : {}),
    // `expected.extendedFrom` keeps the clip batch from treating this job as the shot's clip render (filmShotJobs.js).
    ...(filmShot ? { filmShot: { ...filmShot, expected: { extendedFrom: row.filename } } } : {}),
    ...(Number.isFinite(built.estimatedCostUsd) ? { musicVideoCostUsd: built.estimatedCostUsd, musicVideoCostModelId: model.id } : {}),
  };
  const owner = musicVideo ? `music-video-extend:${musicVideo.projectId}` : filmShot ? `film-extend:${filmShot.workId}` : 'video-extend';
  const { jobId } = await enqueueJob({ kind: 'video', owner, params });
  console.log(`🎞️ extend ${historyId.slice(0, 8)} → ${model.id} ${built.seconds}s request ${jobId.slice(0, 8)}`);
  return { dryRun: false, jobId, generationId: jobId, ...plan };
}
