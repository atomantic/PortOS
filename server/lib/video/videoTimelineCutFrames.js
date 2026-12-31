/**
 * Browser-safe frame arithmetic of a Video Timeline render: how far rounding can leave a clip short of its place in the cut, which source frame its edges show, and whether a dissolve has its spare footage.
 *
 * The export (services/videoTimeline) and the editor's slip and roll previews share it, so an edge picture shown while editing is the one the MP4 plays there.
 * A segment's own length in frames comes from `timelineFrameBoundaries` (videoTimelineSourceSpans.js), never from its trim alone.
 */

import { fmtSec } from '../ffmpeg/audioFilters.js';
import { clipSpeedRate } from '../musicVideo/musicVideoLayers.js';

// FFmpeg snaps a trim point to the nearest frame of the graph's clock.
const frameAt = (sec, fps) => Math.round(Number(fmtSec(sec)) * fps);
// The same six-decimal rate as the retime filter.
const filterRate = (segment) => Number(fmtSec(clipSpeedRate(segment)));
// A trim too short to reach the next frame still plays one (`trimEndSec`).
const trimmedFrames = (segment, fps) => Math.max(1, frameAt(segment.outSec, fps) - frameAt(segment.inSec, fps));
// FFmpeg snaps each trim point before setpts truncates the retimed end timestamp to whole ticks.
const movingFrames = (segment, fps) => Math.max(1, Math.floor(trimmedFrames(segment, fps) / filterRate(segment)));

/** Where the render stops reading a clip: its out point, or far enough past its in point to hold one frame at `fps`. */
export const trimEndSec = (segment, fps) => Math.max(segment.outSec, (frameAt(segment.inSec, fps) + 1) / fps);

/**
 * The most frames that rounding alone can leave a segment short of its place on the timeline's grid: up to two for
 * its trim, hold and cut, plus one source frame at the speed it plays. A source short by more than this is really short.
 */
export const roundingPadFrames = (segment) => (segment.speedFps ? 2 + Math.ceil(1 / filterRate(segment)) : 2);

/**
 * The time in a clip's source of its `'first'` or `'last'` moving picture in the render, at the middle of that
 * frame so a video element seeks onto it. `frames` is the segment's length on the timeline's grid, which can end
 * the clip a frame early. A held tail repeats the last moving picture.
 */
export function edgeSourceSec(segment, edge, fps, frames) {
  const start = frameAt(segment.inSec, fps);
  const count = trimmedFrames(segment, fps);
  const frame = edge === 'first' ? 0 : Math.min(frames, movingFrames(segment, fps)) - 1;
  // Retimed, several source frames can land on one output frame: the fps filter keeps the last of them.
  const played = Math.min(count - 1, Math.max(0, Math.ceil((frame + 1) * filterRate(segment) - 1e-6) - 1));
  return (start + (segment.reverse ? count - 1 - played : played) + 0.5) / fps;
}

/**
 * Whether the two clips of a cut have the spare footage a dissolve `blend` (`{ beforeFrames, afterFrames }`)
 * reads past their trims. `outgoing.sourceSec` is its source's length.
 */
export function dissolveHasFootage(outgoing, incoming, blend, fps) {
  return outgoing.type === 'clip' && incoming.type === 'clip'
    && !outgoing.speedFps && !outgoing.reverse && !incoming.speedFps && !incoming.reverse
    && Math.round(incoming.inSec * fps) - blend.beforeFrames >= 0
    && !(outgoing.holdSec > 0)
    && Number.isFinite(outgoing.sourceSec)
    && Math.round(outgoing.outSec * fps) + blend.afterFrames <= Math.floor(outgoing.sourceSec * fps + 1e-6);
}
