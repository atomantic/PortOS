/**
 * Film "Start from previous shot" (#24998): the last frame the cut shows of the previous shot's clip,
 * extracted into the gallery so the open shot can list it as a still take and render its clip from it.
 *
 * Sibling of Music Video's Continue from previous (services/musicVideo/continueShot.js); both extract through
 * lib/video/handoffFrame.js. The previous shot is the one before it in the active draft; its clip is its default
 * video take, played from its finishing `clipStartSec` for the shot's length (clamped to the clip).
 */
import { existsSync } from 'fs';
import { ServerError } from '../../../lib/errorHandler.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { probeVideoGeometry, safeUnder } from '../../../lib/ffmpeg.js';
import { filmScript } from '../../../lib/film/filmScript.js';
import { round3 } from '../../../lib/primitives/roundNumber.js';
import { extractHandoffFrame } from '../../../lib/video/handoffFrame.js';
import { writeLocalImageSidecarIfMissing } from '../../imageGen/imageRecords.js';
import { getWorkWithBody } from '../local.js';

const refuse = (message, code, status = 409) => new ServerError(message, { status, code });

/** The last frame time the cut shows of `shot`'s clip: its start offset plus the shot's length, one frame back, inside the clip. */
export function filmClipOutFrameSec(shot, { clipStartSec = 0, durationSec, fps }) {
  const frameSec = 1 / (fps > 0 ? fps : 24);
  const end = Math.min(clipStartSec + (shot.endSec - shot.startSec), durationSec);
  return round3(Math.max(0, end - frameSec));
}

/** Extract the previous shot's out-frame for `shotId` of the work's active draft. Resolves `{ filename, atSec, fromShotId }`. */
export async function createFilmHandoffFrame(workId, shotId) {
  const { manifest, body } = await getWorkWithBody(workId);
  const { scenes } = filmScript(body);
  const index = scenes.findIndex(shot => shot.sceneId === shotId);
  if (index < 0) throw refuse(`Shot ${shotId} is not in the saved script. Save the script first.`, 'FILM_HANDOFF_SHOT_NOT_FOUND', 404);
  const previous = scenes[index - 1];
  if (!previous) throw refuse('This is the first shot, so there is no previous shot to start from.', 'FILM_HANDOFF_NO_PREVIOUS_SHOT');
  const take = previous.takes.find(item => item.video && item.review !== 'rejected');
  if (!take) throw refuse(`Shot ${previous.sceneId} has no video take yet. Render or keep its clip first.`, 'FILM_HANDOFF_NO_PREVIOUS_CLIP');
  const videoPath = safeUnder(PATHS.videos, take.filename);
  if (!videoPath || !existsSync(videoPath)) throw refuse(`Shot ${previous.sceneId}'s clip ${take.filename} is not in the gallery.`, 'FILM_HANDOFF_CLIP_MISSING');
  const geometry = await probeVideoGeometry(videoPath);
  if (!(geometry?.durationSec > 0)) throw refuse(`Could not read the length of shot ${previous.sceneId}'s clip.`, 'FILM_HANDOFF_CLIP_UNREADABLE', 422);
  const active = manifest.drafts?.find(draft => draft.id === manifest.activeDraftVersionId);
  const atSec = filmClipOutFrameSec(previous, {
    clipStartSec: active?.finishing?.shots?.[previous.sceneId]?.clipStartSec, durationSec: geometry.durationSec, fps: geometry.fps,
  });
  const filename = await extractHandoffFrame({
    videoPath, clipId: take.filename.replace(/\.[^.]+$/, ''), atSec, stampSidecar: writeLocalImageSidecarIfMissing,
    source: { handoffFrom: { clip: take.filename, atSec } },
    describe: `shot ${previous.sceneId}'s last frame`, failureCode: 'FILM_HANDOFF_FRAME_FAILED',
  });
  console.log(`🎞️ Film handoff frame for ${shotId}: ${previous.sceneId} clip at ${atSec}s of ${geometry.durationSec.toFixed(2)}s`);
  return { filename, atSec, fromShotId: previous.sceneId };
}
