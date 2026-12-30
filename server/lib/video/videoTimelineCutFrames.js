/**
 * Browser-safe frame arithmetic of a Video Timeline render: how many frames a segment enters the cut with, which source frame each of them shows, and whether a dissolve has its spare footage.
 *
 * The export (services/videoTimeline/finish.js) and the editor's slip and roll previews share it, so an edge picture shown while editing is the one the MP4 plays there.
 */

import { fmtSec } from '../ffmpeg/audioFilters.js';
import { clipSpeedRate } from '../musicVideo/musicVideoLayers.js';

// FFmpeg snaps a trim point to the nearest frame of the graph's clock.
const frameAt = (sec, fps) => Math.round(Number(fmtSec(sec)) * fps);
// The same six-decimal rate as the retime filter.
const filterRate = (segment) => Number(fmtSec(clipSpeedRate(segment)));
const trimmedFrames = (segment, fps) => frameAt(segment.outSec, fps) - frameAt(segment.inSec, fps);
// FFmpeg snaps each trim point before setpts truncates the retimed end timestamp to whole ticks.
const movingFrames = (segment, fps) => Math.max(1, Math.floor(trimmedFrames(segment, fps) / filterRate(segment)));

/** Count the frames that enter concat to keep effects on their cut. A still carries its length as `duration`. */
export function segmentFrames(segment, fps) {
  if (segment.type === 'still') return Math.max(1, frameAt(segment.duration, fps));
  return movingFrames(segment, fps) + frameAt(segment.holdSec || 0, fps);
}

/**
 * The time in a clip's source of its `'first'` or `'last'` moving picture in the render, at the middle of that
 * frame so a video element seeks onto it. A held tail repeats the last one.
 */
export function edgeSourceSec(segment, edge, fps) {
  const start = frameAt(segment.inSec, fps);
  const count = Math.max(1, trimmedFrames(segment, fps));
  const frame = edge === 'first' ? 0 : movingFrames(segment, fps) - 1;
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
