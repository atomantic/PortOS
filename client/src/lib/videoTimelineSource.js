/**
 * Source-side time of a take in the Video Timeline: its real length, a marked In/Out range, Match Frame and the picture at a cut edge.
 *
 * A range is half-open: it starts with the frame at In and ends before the frame at Out. A length that is not known
 * refuses the range; it never becomes a guess, because the export would then play other frames than the ones marked.
 */

import { minTrimSec } from '../../../server/lib/video/videoTimelineSourceSpans.js';
import { clipSourceTimeAt, findSegmentAt, historySourceDuration, segmentDuration, timelineDuration } from './videoTimelineModel.js';

// Float slack when counting frames, as in `cutClip`.
const FRAME_SLACK = 1e-6;

/** A take's frame rate, or null when its record has none. */
export const sourceFps = (clip) => (Number.isFinite(clip?.fps) && clip.fps > 0 ? clip.fps : null);

/**
 * A take's length in seconds, or null when unknown. `measuredSec` is what the browser read from the file: it answers
 * for a record without a length, and replaces one that promises more than a frame the file does not have.
 */
export function sourceLengthSec(clip, measuredSec = null) {
  const recorded = historySourceDuration(clip);
  const measured = Number.isFinite(measuredSec) && measuredSec > 0 ? measuredSec : null;
  if (recorded == null || measured == null) return recorded ?? measured;
  return recorded - measured > minTrimSec(clip.fps) ? measured : recorded;
}

/** `sec` at the nearest frame boundary of the take. A take without a frame rate has no boundaries to snap to. */
export const snapToSourceFrame = (clip, sec) => {
  const fps = sourceFps(clip);
  return fps ? Math.round(sec * fps) / fps : sec;
};

/**
 * The marked range as it will be cut, `{ inSec, outSec, durationSec }`, or `{ reason }`. A mark that is not set (null)
 * is the start or the end of the take.
 */
export function resolveSourceRange({ clip, measuredSec = null, inSec = null, outSec = null }) {
  const length = sourceLengthSec(clip, measuredSec);
  if (length == null) return { reason: 'The length of this take is not known. Wait for the video to load, or choose another take.' };
  const fps = sourceFps(clip);
  const frame = minTrimSec(fps);
  const from = inSec ?? 0;
  const to = outSec ?? length;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0) return { reason: 'In must be 0 or later.' };
  // A typed time is rounded, so it can stand a little past the end.
  if (to > length + frame / 2) return { reason: `Out is past the end of the take, ${length.toFixed(2)}s.` };
  const end = fps ? Math.floor(length * fps + FRAME_SLACK) / fps : length;
  const start = snapToSourceFrame(clip, from);
  const stop = Math.min(snapToSourceFrame(clip, to), end);
  if (stop - start < frame - FRAME_SLACK) return { reason: 'Out must be at least one frame after In.' };
  return { inSec: start, outSec: stop, durationSec: stop - start };
}

/**
 * The source frame a clip shows `within` project-seconds into it: the start of that frame, or the time itself for a
 * take without a frame rate. Out is not part of the clip, so a held tail is the last frame before it.
 */
function shownSourceSec(segment, within, fps) {
  const at = clipSourceTimeAt(segment, within);
  if (!fps) return at;
  const last = Math.ceil(segment.outSec * fps - FRAME_SLACK) - 1;
  return Math.min(Math.floor(at * fps + FRAME_SLACK), last) / fps;
}

/** The take and source time behind the picture of the cut, `{ clip, sourceSec }`, or `{ reason }`. `segment` is the clip as it plays. */
export function matchFrame(segment, within, clip) {
  if (!segment) return { reason: 'Add a clip first.' };
  if (segment.type === 'still') return { reason: 'This is a still picture. Move the playhead to a video clip to match its frame.' };
  if (!clip?.filename) return { reason: 'The source of this clip is missing, so it has no frame to match.' };
  return { clip, sourceSec: shownSourceSec(segment, within, sourceFps(clip)) };
}

/**
 * What the cut shows at project time `sec`: `{ segment, progress, sourceSec }`, or null outside the cut. `progress` is how
 * far into the segment it is, 0 to 1. `sourceSec` is null for a still.
 */
export function pictureAt(segments, sec, metaFor) {
  if (sec < 0 || sec >= timelineDuration(segments)) return null;
  const { index, within } = findSegmentAt(segments, sec);
  const segment = segments[index];
  return {
    segment,
    progress: within / segmentDuration(segment),
    sourceSec: segment.type === 'still' ? null : shownSourceSec(segment, within, sourceFps(metaFor(segment.clipId))),
  };
}
