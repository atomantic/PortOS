/**
 * Extract one still from a rendered clip into the image gallery, for a shot that continues from it.
 *
 * Music Video ("Continue from previous") and Film ("Start from previous shot") share this half; each
 * decides which clip and time, and what to do with the picture.
 */
import { join } from 'path';
import { existsSync } from 'fs';
import { ServerError } from '../errorHandler.js';
import { ensureDir, PATHS } from '../fileUtils.js';
import { findFfmpeg, runFfmpegProcess } from '../ffmpeg.js';
import { withBackupAssetPublication } from '../backupSnapshotBoundary.js';

const refuse = (message, code, status) => new ServerError(message, { status, code });

/** The gallery name of the frame at `atSec` of a clip: keyed by clip and time, so one handoff is extracted once. */
export const handoffFrameName = (clipId, atSec) => `handoff-${clipId}-${Math.round(atSec * 1000)}.png`;

/**
 * Write the frame of `videoPath` at `atSec` to the gallery and return its name.
 * `stampSidecar(imageId, { replace, fields })` names this machine as the frame's owner so deleting it reaches
 * peers (the caller injects it: `lib` sits below the image services). `fields` tag the frame with where it
 * came from. `describe` names the frame in the failure message; `failureCode` is the code of an ffmpeg failure.
 */
export async function extractHandoffFrame({ videoPath, clipId, atSec, stampSidecar, source = {}, describe = 'the frame', failureCode = 'HANDOFF_FRAME_FAILED' }) {
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) throw refuse('ffmpeg not found on PATH', 'FFMPEG_MISSING', 500);
  await ensureDir(PATHS.images);
  const imageId = handoffFrameName(clipId, atSec);
  const outPath = join(PATHS.images, imageId);
  // One lease from the ffmpeg write through the owner stamp, so a backup snapshot never holds the frame without its sidecar.
  await withBackupAssetPublication(async () => {
    const extracting = !existsSync(outPath);
    if (extracting) {
      const result = await runFfmpegProcess({
        bin: ffmpeg,
        args: ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(atSec), '-i', videoPath, '-frames:v', '1', outPath],
      });
      if (!result.ok || !existsSync(outPath)) throw refuse(`Could not extract ${describe}: ${result.reason || 'ffmpeg failed'}`, failureCode, 500);
    }
    // A frame re-extracted under a reused name replaces any stale sidecar with a new createdAt.
    await stampSidecar(imageId, { replace: extracting, fields: source });
  });
  return imageId;
}
