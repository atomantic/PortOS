/**
 * Turn a Media History video into what a coding model can actually study: a
 * phone-sized contact sheet of the whole clip, two full-size keyframes, and the
 * measured shot-cut times. A code model cannot watch a video, so the cut rhythm
 * is handed over as numbers and the look as stills. Derived files are cached by
 * the source file's identity, so re-previewing a prompt never re-runs ffmpeg.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { findFfmpeg } from '../../lib/ffmpeg.js';
import { resolveGalleryVideo } from '../../lib/pathSafety.js';
import { trimTo } from '../../lib/textUtils.js';
import { inspectVideoVisuals, videoThumbnailUrl } from '../videoInspection.js';

/**
 * Resolve and sample a brief's reference video.
 * @returns {Promise<{label, note, durationSec, cuts, images: Array<{label, origin, note, path, url}>}>}
 */
export async function resolveReferenceVideo(ref) {
  const path = resolveGalleryVideo(ref.filename);
  if (!path) throw new ServerError(`Reference video not found: ${ref.filename}`, { status: 400, code: 'REFERENCE_NOT_FOUND' });
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) throw new ServerError('ffmpeg is required to study a reference video', { status: 503, code: 'FFMPEG_UNAVAILABLE' });
  const { meta, sheetName, keyframeNames, at } = await inspectVideoVisuals(path, {
    cachePrefix: 'refvideo',
    keyframeFractions: [0.3, 0.7],
    ffmpeg,
    unreadableStatus: 400,
    unreadableCode: 'REFERENCE_UNREADABLE',
    unreadableMessage: 'Could not read the reference video',
  });
  const [earlyName, lateName] = keyframeNames;
  const label = trimTo(ref.label, 120) || ref.filename;
  const image = (name, what) => ({ label: `${label} — ${what}`, origin: 'reference-video', note: '', path: at(name), url: videoThumbnailUrl(name) });
  return {
    label,
    note: ref.note || '',
    durationSec: meta.durationSec,
    cuts: meta.cuts,
    images: [
      image(sheetName, `contact sheet, one tile every ${meta.sheetEverySec.toFixed(1)}s, read left to right`),
      image(earlyName, `frame at ${(meta.durationSec * 0.3).toFixed(1)}s`),
      image(lateName, `frame at ${(meta.durationSec * 0.7).toFixed(1)}s`),
    ],
  };
}
