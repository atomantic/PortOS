/** Build a local, silent MP4 of only a saved Film shot interval using the cut resolver. */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { findFfmpeg, probeVideoDuration, runFfmpegProcess } from '../../../lib/ffmpeg.js';
import { timelineFrameBoundaries } from '../../../lib/video/videoTimelineSourceSpans.js';
import { frameSize, PORTRAIT_HEIGHTS } from '../../../lib/film/filmFrame.js';
import { RUNWAY_VIDEO_REFERENCE_MAX_BYTES } from '../../../lib/runwayCreativeValidation.js';
import { sha256File } from '../../../lib/fileUtils.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { resolveFilmCut } from '../filmChapterCut.js';
import { requireFfmpeg } from '../../../lib/ffmpeg/missing.js';

// Restrict the local decoder to actual gallery picture formats. In particular, a MOV data reference or
// a playlist masquerading as a video must not read material outside the selected take.
function pictureInputOptions(path) {
  const ext = extname(path).toLowerCase();
  if (['.mp4', '.mov', '.m4v'].includes(ext)) return ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0'];
  if (ext === '.webm') return ['-protocol_whitelist', 'file', '-f', 'matroska'];
  return ['-protocol_whitelist', 'file', '-format_whitelist', 'image2,png_pipe,jpeg_pipe,webp_pipe'];
}

export async function withFilmCueReference(workId, snapshot, range, frame, picture, useReference) {
  const { resolved } = await resolveFilmCut(workId, { ...snapshot, range }, { pictureInputOptions });
  const bin = requireFfmpeg(await findFfmpeg());
  const dir = await mkdtemp(join(tmpdir(), 'portos-film-cue-'));
  try {
    const path = join(dir, 'reference.mp4');
    // Keep an exact portrait crop when reducing to the 720p reference tier. Legacy previews retain their dimensions.
    const { width, height } = frameSize({ ...frame, height: PORTRAIT_HEIGHTS.includes(frame?.height) ? 1280 : 720 });
    const { buildFfmpegArgs } = await import('../../videoTimeline/local.js');
    const fps = 24;
    const durations = picture.map(shot => shot.durationSec);
    const bounds = timelineFrameBoundaries(durations, fps);
    const pictureFrameCounts = durations.map((_, index) => bounds[index + 1] - bounds[index]);
    const { args } = buildFfmpegArgs({ ...resolved, canonW: width, canonH: height, fps }, path, {
      pictureOnly: true, inputOptions: pictureInputOptions, pictureFrameCounts,
    });
    const render = await runFfmpegProcess({ bin, args, timeoutMs: 600_000 });
    if (!render.ok) throw new ServerError('Could not prepare the silent reference. Check the selected takes and trims.', { status: 422 });
    const [{ size }, durationSeconds] = await Promise.all([stat(path), probeVideoDuration(path)]);
    if (!size || size > RUNWAY_VIDEO_REFERENCE_MAX_BYTES) throw new ServerError('The reference exceeds the 128 MiB upload limit. Shorten the range.', { status: 422 });
    if (!durationSeconds || Math.abs(durationSeconds - durations.reduce((sum, duration) => sum + duration, 0)) > 1 / fps + 0.001) {
      throw new ServerError('The selected cuts do not encode to their requested duration. Adjust the shot lengths or trims.', { status: 422 });
    }
    return await useReference({ path, size, durationSeconds, sha256: await sha256File(path) });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
