/**
 * The clips drawn from the code of a Music Video shot. A version of the code has one clip: a new one takes the
 * place of the one before, whose file goes to the Trash, because the code can draw it again.
 */
import { saveUploadedGalleryVideoFile } from '../videoUpload.js';
import { deleteHistoryItem } from '../videoGen/historyOps.js';
import { musicVideoEvents } from './events.js';
import { deleteSceneTakeMedia } from './mediaPoolDelete.js';
import { appendSceneTakes } from './projects/projectBoardEdits.js';

/**
 * Delete the clips that `version` drew, except the take `keep`. One that something else uses, such as a saved cut,
 * stays. Answers the shot as it is then.
 */
export async function dropShotCodeClips(projectId, scene, version, keep = null) {
  let now = scene;
  for (const take of scene.takes || []) {
    if (take.kind !== 'video' || take.code?.version !== version || take.takeId === keep) continue;
    const { scene: after } = await deleteSceneTakeMedia(projectId, scene.sceneId, take.takeId).catch((error) => {
      console.log(`⏭️ Music Video code: the earlier clip ${take.assetId} stays: ${error.message}`);
      return {};
    });
    now = after || now;
  }
  return now;
}

/**
 * Put a finished movie on its shot as the clip of the version that drew it (`code`: `{ version, files, shared }`).
 * It plays there while that version is in use. Answers the library's entry of the clip.
 */
export async function fileShotCodeClip(projectId, sceneId, { movie, title, code }) {
  const video = await saveUploadedGalleryVideoFile(movie, title);
  const { scene, appended: [take] } = await appendSceneTakes(projectId, sceneId, [
    { kind: 'video', assetId: video.id, source: 'code', provider: 'portos', code },
  ]).catch(async (error) => {
    // The shot or the version was deleted meanwhile, so nothing would lead to the clip.
    await deleteHistoryItem(video.id, { forgetInMusicVideos: false }).catch((failure) => console.error(`❌ Music Video code: could not remove the clip ${video.id} that no shot wanted: ${failure.message}`));
    throw error;
  });
  const now = await dropShotCodeClips(projectId, scene, code.version, take.takeId);
  musicVideoEvents.emit('scene-video', {
    projectId, sceneId, videoHistoryId: now.videoHistoryId ?? null, takes: now.takes, takeId: take.takeId,
    lastFailure: now.lastFailure ?? null, codeClip: now.codeClip === true,
  });
  return video;
}
