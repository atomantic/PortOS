/** Reuse the visible edge of a neighboring shot as a selected frame take. */
import { join } from 'path';
import { existsSync } from 'fs';
import { ServerError } from '../../lib/errorHandler.js';
import { ensureDir, PATHS } from '../../lib/fileUtils.js';
import { findFfmpeg, probeVideoGeometry, runFfmpegProcess, safeUnder } from '../../lib/ffmpeg.js';
import { nextShot, previousShot, sceneClipInFrameSec, sceneClipOutFrameSec, shotHandoffSource } from '../../lib/musicVideo/musicVideoHandoffFrame.js';
import { isLayeredComposition, sceneVisualLayer } from '../../lib/musicVideo/musicVideoLayers.js';
import { songScenes } from '../../lib/musicVideo/musicVideoColdOpen.js';
import { getHistoryItem } from '../videoGen/history.js';
import { writeLocalImageSidecarIfMissing } from '../imageGen/imageRecords.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { useSceneHandoffFrame } from './projects/projectBoardEdits.js';
import { requireProject } from './requireProject.js';

const refuse = (message, code, status = 409) => new ServerError(message, { status, code });

/**
 * Extract the previous shot's on-screen out-frame and make it `sceneId`'s
 * start frame. Returns `{ scene, frame: { imageId, atSec, fromSceneId }, edit }`; `edit` is the board edit result (editResult.js).
 */
export async function continueFromPreviousShot(projectId, sceneId, { keepStillAsEnd = false } = {}) {
  return useNeighborFrame(projectId, sceneId, { keepStillAsEnd });
}

export async function endFromNextShot(projectId, sceneId) {
  return useNeighborFrame(projectId, sceneId, { fromNext: true });
}

async function useNeighborFrame(projectId, sceneId, { fromNext = false, keepStillAsEnd = false }) {
  const project = await requireProject(projectId);
  const scene = project.scenes?.find((s) => s.sceneId === sceneId);
  if (!scene) throw refuse('Scene not found', 'NOT_FOUND', 404);
  const neighbor = fromNext ? nextShot(project, sceneId) : previousShot(project, sceneId);
  const direction = fromNext ? 'next' : 'previous';
  const side = fromNext ? 'starts' : 'ends';
  const edge = fromNext ? 'start' : 'end';
  const kind = fromNext ? 'endImage' : 'image';
  if (!neighbor) throw refuse(`There is no ${direction} shot to take a frame from`, `MUSIC_VIDEO_NO_${direction.toUpperCase()}_SHOT`);
  const clipErrorCode = `MUSIC_VIDEO_${direction.toUpperCase()}_CLIP`;
  const useFrame = async (imageId, atSec, prompt) => {
    const { scene: updated, edit } = await useSceneHandoffFrame(projectId, sceneId, { imageId, prompt, kind, keepStillAsEnd });
    return { scene: updated, frame: { imageId, atSec, fromSceneId: neighbor.sceneId }, edit };
  };
  let fps = 24;
  if (!fromNext && isLayeredComposition(project) && project.composition?.mode !== 'document' && neighbor.visualLayer === 'still'
    && neighbor.photoSequence && neighbor.photoSequence.enabled !== false) {
    const lead = songScenes(project).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .find(s => s.videoHistoryId && sceneVisualLayer(s, { layered: true }) === 'footage');
    if (lead) {
      const entry = await getHistoryItem(lead.videoHistoryId);
      const path = entry?.filename ? safeUnder(PATHS.videos, entry.filename) : null;
      if (!path || !existsSync(path)) throw refuse('Could not read the render frame rate for this photo sequence', 'MUSIC_VIDEO_PREVIOUS_CLIP_UNREADABLE', 422);
      const geometry = entry.numFrames && entry.fps && entry.width && entry.height ? entry : { ...entry, ...(await probeVideoGeometry(path)) };
      if (!Number.isFinite(geometry.fps) || geometry.fps <= 0) throw refuse('Could not read the render frame rate for this photo sequence', 'MUSIC_VIDEO_PREVIOUS_CLIP_UNREADABLE', 422);
      fps = geometry.fps;
    }
  }
  const source = shotHandoffSource(project, neighbor, { fps, edge });
  if (source?.imageId) return useFrame(source.imageId, null, `The picture the ${direction} shot ${side} on`);
  const entry = source?.clip ? await getHistoryItem(source.videoHistoryId ?? neighbor.videoHistoryId) : null;
  const videoPath = entry?.filename ? safeUnder(PATHS.videos, entry.filename) : null;
  if (!videoPath || !existsSync(videoPath)) {
    throw refuse(`The ${direction} shot has no selected clip or still to take a frame from`, `${clipErrorCode}_MISSING`);
  }
  const geometry = await probeVideoGeometry(videoPath);
  const frameTime = fromNext ? sceneClipInFrameSec : sceneClipOutFrameSec;
  const atSec = frameTime(neighbor, geometry?.durationSec, geometry?.fps, source?.edit);
  if (atSec == null) throw refuse(`Could not read where the ${direction} shot ${side} in its clip`, `${clipErrorCode}_UNREADABLE`, 422);

  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) throw refuse('ffmpeg not found on PATH', 'FFMPEG_MISSING', 500);
  await ensureDir(PATHS.images);
  // Keyed by clip and time, so the same handoff is extracted once.
  const imageId = `handoff-${entry.id}-${Math.round(atSec * 1000)}.png`;
  const outPath = join(PATHS.images, imageId);
  // One lease from the ffmpeg write through the owner stamp, so a backup snapshot never holds the frame without its sidecar.
  await withBackupAssetPublication(async () => {
    const extracting = !existsSync(outPath);
    if (extracting) {
      const result = await runFfmpegProcess({
        bin: ffmpeg,
        args: ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(atSec), '-i', videoPath, '-frames:v', '1', outPath],
      });
      if (!result.ok || !existsSync(outPath)) {
        throw refuse(`Could not extract the ${direction} shot's ${edge} frame: ${result.reason || 'ffmpeg failed'}`, 'MUSIC_VIDEO_HANDOFF_FRAME_FAILED', 500);
      }
    }
    // Name this machine as the frame's owner so deleting it reaches peers. A frame
    // re-extracted under a reused name replaces any stale sidecar with a new createdAt.
    await writeLocalImageSidecarIfMissing(imageId, { replace: extracting });
  });
  console.log(`🎞️ Handoff frame for ${sceneId}: ${neighbor.sceneId} clip at ${atSec}s of ${geometry.durationSec.toFixed(2)}s`);

  return useFrame(imageId, atSec, `${fromNext ? 'In-frame' : 'Out-frame'} of the ${direction} shot at ${atSec}s of its clip`);
}
