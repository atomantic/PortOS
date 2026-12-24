/**
 * Music Video — a window of a composed cut, cut from the cached shot segments the final render stitches (#21616).
 *
 * A composed draft excerpt is built from the same segments as the final
 * (shotSegment*.js), so it shows each shot's film look and color match, and a
 * later final reuses every shot it rendered. Only whole shots render: the run
 * of segments the window touches is stitched with the song under it, trimmed
 * to the window's frames, and given the finishing passes the final applies
 * after its stitch (the stepped frame hold, the deferred title card), on the
 * song's clock. Every intermediate file is named after the output, so boot
 * recovery sweeps them with the excerpt's partial.
 */

import { rm } from 'node:fs/promises';
import { ServerError } from '../../lib/errorHandler.js';
import { AAC_ENCODE_ARGS, BT709_CONTAINER_ARGS, H264_ENCODE_ARGS, runFfmpegProcess } from '../../lib/ffmpeg.js';
import { renderMissingSegments, stitchSegments } from './render/shotSegmentRender.js';
import { applyFrameHold, projectFrameHold } from './frameHold.js';

/**
 * Where `[startSec, endSec)` falls in a segment plan, on the song frames the
 * final's stitch lays the song under (each song segment follows the last; the
 * cold open and the ending are not on the song). Resolves `{ segments,
 * fromFrame, startFrame, endFrame }`: the run of song segments that covers the
 * window and the `leadFrames` before it, the song frame that run starts at, and
 * the window's own frames. Null when the window holds no frame of the song. Pure.
 */
export function segmentWindow(plan, { startSec, endSec }, { leadFrames = 0 } = {}) {
  const songSegments = plan.segments.filter((segment) => !segment.coldOpen);
  const songFrames = songSegments.reduce((sum, segment) => sum + segment.frames, 0);
  const startFrame = Math.max(0, Math.round(startSec * plan.fps));
  const endFrame = Math.min(songFrames, Math.round(endSec * plan.fps));
  if (!(endFrame > startFrame)) return null;
  const firstFrame = Math.max(0, startFrame - leadFrames);
  const segments = [];
  let fromFrame = null;
  let at = 0;
  for (const segment of songSegments) {
    if (at < endFrame && at + segment.frames > firstFrame) {
      fromFrame ??= at;
      segments.push(segment);
    }
    at += segment.frames;
  }
  return { segments, fromFrame, startFrame, endFrame };
}

// Frames [from, to) of `input` into `output`, picture and sound together.
// Re-encoded, so the cut starts on its own frame rather than the nearest keyframe.
async function cutFrames({ ffmpeg, fps, signal }, input, output, from, to) {
  const cut = await runFfmpegProcess({ bin: ffmpeg, signal, args: ['-hide_banner', '-loglevel', 'error', '-i', input,
    '-filter_complex', `[0:v]trim=start_frame=${from}:end_frame=${to},setpts=PTS-STARTPTS[v];[0:a]atrim=start=${from / fps}:end=${to / fps},asetpts=PTS-STARTPTS[a]`,
    '-map', '[v]', '-map', '[a]', '-r', String(fps), ...H264_ENCODE_ARGS, ...BT709_CONTAINER_ARGS, ...AAC_ENCODE_ARGS,
    '-movflags', '+faststart', '-y', output] });
  signal?.throwIfAborted();
  if (!cut.ok) throw new ServerError(`Cutting the excerpt from its shots failed: ${cut.reason}`, { status: 500, code: 'SHOT_SEGMENT_WINDOW' });
}

/**
 * Render the window `[startSec, endSec)` of a composed cut into `outputPath`:
 * its missing shots into the segment cache, then the stitched run trimmed to the
 * window with the song's audio for it. `onProgress(0..1)`; `signal` cancels
 * (a shot another render also waits on keeps rendering for it). Resolves the
 * file's `{ width, height, fps, startSec, endSec, durationSec }`.
 */
export async function cutSegmentWindow(plan, outputPath, { startSec, endSec, jobId, signal, onProgress }) {
  const { fps, ffmpeg, width, height } = plan;
  const hold = projectFrameHold(plan.project);
  // A held span pairs frames on the song's clock. One frame ahead of the window
  // lets the hold pair the window's first frame as the final does; it is cut off after.
  const span = segmentWindow(plan, { startSec, endSec }, { leadFrames: hold ? 1 : 0 });
  if (!span) throw new ServerError('No shot plays in the excerpt window', { status: 422, code: 'INVALID_EXCERPT_RANGE' });
  const firstFrame = hold ? Math.max(span.fromFrame, span.startFrame - 1) : span.startFrame;
  const tools = { ffmpeg, fps, signal };
  // Shots take most of the bar; the cut and its finishing passes the rest.
  await renderMissingSegments(plan, { segments: span.segments, signal, onProgress: (fraction) => onProgress?.(0.9 * fraction) });
  signal?.throwIfAborted();
  const stitched = `${outputPath}.stitched.mp4`;
  const leading = `${outputPath}.lead.mp4`;
  const working = firstFrame < span.startFrame ? leading : outputPath;
  try {
    await stitchSegments(plan, stitched, { signal, segments: span.segments, fromSec: span.fromFrame / fps });
    await cutFrames(tools, stitched, working, firstFrame - span.fromFrame, span.endFrame - span.fromFrame);
    // The file starts `firstFrame` frames into the song: a negative lead puts the song's sections on its clock.
    if (hold) await applyFrameHold({ path: working, sections: plan.sections, leadSec: -firstFrame / fps, signal, ffmpeg, ...hold });
    if (working !== outputPath) await cutFrames(tools, working, outputPath, span.startFrame - firstFrame, span.endFrame - firstFrame);
  } finally {
    await rm(stitched, { force: true }).catch(() => {});
    await rm(leading, { force: true }).catch(() => {});
  }
  onProgress?.(0.95);
  if (plan.deferredTitleCard) {
    const { applyTitleCardFinish } = await import('./titleCardFinish.js');
    await applyTitleCardFinish({ project: plan.project, path: outputPath, jobId, songSec: plan.songSec, width, height, fps, signal, ffmpeg,
      window: { startFrame: span.startFrame, endFrame: span.endFrame } });
  }
  onProgress?.(1);
  return {
    width, height, fps,
    startSec: span.startFrame / fps, endSec: span.endFrame / fps, durationSec: (span.endFrame - span.startFrame) / fps,
  };
}
