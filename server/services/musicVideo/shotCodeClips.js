/**
 * The clips drawn from the code of a Music Video shot. A verified current
 * replacement retires unused earlier code renders across versions; the code
 * itself and any actual source/shared/saved-cut references stay.
 */
import { saveUploadedGalleryVideoFile } from '../videoUpload.js';
import { deleteHistoryItem } from '../videoGen/historyOps.js';
import { musicVideoEvents } from './events.js';
import { deleteSceneTakeMedia } from './mediaPoolDelete.js';
import { appendSceneTakes } from './projects/projectBoardEdits.js';
import { shotCodeVersionId, shotCodeVersions } from '../../lib/musicVideo/musicVideoShotCode.js';
import { holdShotCode } from './shotCodeStore.js';
import { readShotCodeStamps } from './shotCodeStamp.js';
import { retireEarlierCodeRenders } from './shotCodeRetention.js';
import { verifiedRenderFile, renderProofCurrent, sameDecodedRender } from './render/renderReplacementProof.js';
import { safeUnder } from '../../lib/ffmpeg.js';
import { PATHS } from '../../lib/paths.js';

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

async function matchesCurrentCode(project, scene, code) {
  if (!scene || shotCodeVersionId(scene.code) !== code.version) return false;
  const version = shotCodeVersions(scene.code).find(item => item.id === code.version);
  if (!version) return false;
  const stamps = await readShotCodeStamps(project, { fresh: true });
  const current = stamps({ code: version, startSec: scene.startSec, endSec: scene.endSec });
  return current.files === code.files && current.shared === code.shared;
}

/** Put a finished movie on its shot. The real renderer requests verification
 * of the filed bytes and live code stamp. A late stale render remains a candidate,
 * never the authority to retire another file.
 */
export async function fileShotCodeClip(projectId, sceneId, { movie, title, code }) {
  const source = await verifiedRenderFile(movie);
  if (!source) throw new Error('The generated code movie could not be verified.');
  const video = await saveUploadedGalleryVideoFile(movie, title);
  let attached = false;
  try {
    const append = async (selectIf = null) => {
      const result = await appendSceneTakes(projectId, sceneId, [
        { kind: 'video', assetId: video.id, source: 'code', provider: 'portos', code },
      ], { selectIf });
      attached = true;
      return result;
    };
    const path = safeUnder(PATHS.videos, video.filename);
    const proof = await verifiedRenderFile(path);
    if (!sameDecodedRender(source.geometry, proof?.geometry) || !await renderProofCurrent(source)) {
      throw new Error('The filed code movie could not be verified.');
    }
    const { take, scene: now } = await holdShotCode(projectId, async () => {
      const current = async (project, scene) => {
        const duration = scene?.endSec - scene?.startSec;
        return Number.isFinite(duration) && duration > 0
          && proof.geometry.durationSec >= duration - 1 / proof.geometry.fps - 0.001
          && proof.geometry.numFrames >= Math.round(duration * proof.geometry.fps) - 1
          && await renderProofCurrent(proof) && await matchesCurrentCode(project, scene, code)
          && await renderProofCurrent(proof);
      };
      const { scene: saved, appended: [take] } = await append(current);
      const next = saved.videoHistoryId === video.id ? await retireEarlierCodeRenders(projectId, saved, take, current)
        .catch(error => { console.log(`⏭️ Music Video code: earlier generated clips retained (${error.code || 'RETIREMENT_FAILED'})`); return saved; }) : saved;
      return { take, scene: next };
    });
    musicVideoEvents.emit('scene-video', {
      projectId, sceneId, videoHistoryId: now.videoHistoryId ?? null, takes: now.takes, takeId: take.takeId,
      lastFailure: now.lastFailure ?? null, codeClip: now.codeClip === true,
    });
    return video;
  } catch (error) {
    // If filing itself failed, the shot/version never acquired the movie.
    if (!attached) await deleteHistoryItem(video.id, { forgetInMusicVideos: false }).catch(failure => console.error(`❌ Music Video code: could not remove the clip ${video.id} that no shot wanted: ${failure.message}`));
    throw error;
  }
}
