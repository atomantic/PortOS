/**
 * Browser-safe edit rules of the Video Timeline's video lane: how long a clip plays, and how a trim, a split or a fade change is fitted to its source.
 *
 * The editor (client/src/lib/videoTimelineModel.js re-exports these) and the server's edit proposals share them, so a
 * proposed edit gives exactly the lane the same edit made by hand would give. No React, no I/O.
 */

import { fitFades } from './videoTimelineFades.js';
import { minTrimSec, resolveClipSpan, resolveStillFades } from './videoTimelineSourceSpans.js';
import { clipSpeedRate } from '../musicVideo/musicVideoLayers.js';
import { splitFraming } from '../film/filmFrame.js';
import { splitShotEffects } from '../film/shotText.js';
import { DEFAULT_CANVAS, validTimelineCanvas, validTimelineFps } from './videoTimelineConstraints.js';

/** Project-time length a clip's trim plays for at its speed, without any held tail. */
export const playedDuration = (segment) => Math.max(0, (segment.outSec || 0) - (segment.inSec || 0)) / clipSpeedRate(segment);

/** Project-time length a video-lane segment occupies. */
export const segmentDuration = (segment) => {
  if (!segment) return 0;
  if (segment.type === 'still') return Math.max(0, segment.durationSec || 0);
  return playedDuration(segment) + Math.max(0, segment.holdSec || 0);
};

// Seeking exactly to the trim's end would show the frame after it, which the export never plays.
const TRIM_END_EPSILON_SEC = 0.001;

/** The source time where `within` project-seconds of a clip's trim end and the rest begins. */
const clipSourceBoundaryAt = (segment, within) => {
  const span = Math.max(0, segment.outSec - segment.inSec);
  const elapsed = Math.min(Math.max(0, within) * clipSpeedRate(segment), span);
  return segment.reverse ? segment.outSec - elapsed : segment.inSec + elapsed;
};

/**
 * The source time a clip shows `within` project-seconds into its segment, matching the export's
 * trim → reverse → retime → hold order: a held tail rests on the last frame played.
 */
export const clipSourceTimeAt = (segment, within) => {
  const at = clipSourceBoundaryAt(segment, within);
  return segment.reverse
    ? Math.max(segment.inSec, at - TRIM_END_EPSILON_SEC)
    : Math.min(at, Math.max(segment.inSec, segment.outSec - TRIM_END_EPSILON_SEC));
};

export const timelineDuration = (segments) => (segments || []).reduce((sum, s) => sum + segmentDuration(s), 0);

/** Project-time start of every segment, in lane order. */
export const segmentStarts = (segments) => {
  let start = 0;
  return segments.map((segment) => {
    const own = start;
    start += segmentDuration(segment);
    return own;
  });
};

/** Whether an entry already has this fade pair. */
export const sameFades = (entry, fades) => (entry.fadeInSec || 0) === fades.fadeInSec && (entry.fadeOutSec || 0) === fades.fadeOutSec;

/**
 * The segment as the export will play it: a clip's trim clamped to the history
 * clip's real length (`sourceDurationSec`, null when unknown) and its fades
 * refit; a still's fades refit against its hold. Returns the SAME object when
 * nothing had to move, so memoized blocks keep their identity.
 */
export const resolvePlaybackSegment = (segment, sourceDurationSec) => {
  if (!segment) return segment;
  if (segment.type === 'still') {
    const fades = resolveStillFades(segment);
    return sameFades(segment, fades) ? segment : { ...segment, ...fades };
  }
  const { inSec, outSec, fadeInSec, fadeOutSec } = resolveClipSpan(segment, sourceDurationSec);
  if (outSec === segment.outSec && inSec === segment.inSec && sameFades(segment, { fadeInSec, fadeOutSec })) return segment;
  return { ...segment, inSec, outSec, fadeInSec, fadeOutSec };
};

/**
 * Shrink a fade pair that no longer fits its own duration, scaling both
 * proportionally so the author's balance survives. Uses the shared
 * `fitFades` (`server/lib/video/videoTimelineFades.js`) — ffmpeg's `fade`
 * renders the whole segment black when its start time goes negative, and the
 * persist-time validator rejects an over-long pair outright, so the editor
 * shrinks rather than letting the PATCH 400 mid-edit.
 *
 * Returns the caller's `patch` with the fades folded in only when they had to
 * move, so an already-fitting edit round-trips untouched.
 */
export function fitFadePatch(entry, patch, duration) {
  const merged = { ...entry, ...patch };
  const fin = Math.max(0, merged.fadeInSec || 0);
  const fout = Math.max(0, merged.fadeOutSec || 0);
  if (fin + fout <= duration) return patch;
  return { ...patch, ...fitFades(fin, fout, duration) };
}

// The shortest trim the server accepts: one frame, matching its CLIP_TOO_SHORT guard.
const trimFloor = (fps) => minTrimSec(fps);

/**
 * Why a typed In or Out cannot be applied as typed, or null. A value that
 * would leave less than one frame between the two ends is refused rather than
 * clamped, so the field can say why and the clip stays as it was. A value past
 * the source length is not refused here: `clampTrim` pulls it back as before.
 */
export function trimRefusal(segment, patch, fps) {
  const minDur = trimFloor(fps);
  // A float sum can land a hair above the exact frame, so compare with slack.
  const slack = 1e-9;
  if (patch.outSec != null && patch.outSec < segment.inSec + minDur - slack) {
    return `Out must be after In, ${segment.inSec.toFixed(2)}`;
  }
  if (patch.inSec != null && patch.inSec > segment.outSec - minDur + slack) {
    return `In must be before Out, ${segment.outSec.toFixed(2)}`;
  }
  return null;
}

/**
 * Clamp a trim edit to `0..sourceDur`, keeping at least one frame between in
 * and out. The floor is `1/fps` to match the server's CLIP_TOO_SHORT guard —
 * a hardcoded floor was too lenient at 24fps and let the editor build a
 * project the render then rejected with a 400.
 */
export function clampTrim(segment, patch, sourceDur, fps) {
  const limit = sourceDur || Infinity;
  const minDur = trimFloor(fps);
  let inSec = patch.inSec != null ? patch.inSec : segment.inSec;
  let outSec = patch.outSec != null ? patch.outSec : segment.outSec;
  inSec = Math.max(0, Math.min(inSec, limit - minDur));
  outSec = Math.max(inSec + minDur, Math.min(outSec, limit));
  return fitFadePatch(segment, { inSec, outSec }, segmentDuration({ ...segment, inSec, outSec }));
}

const clipRecords = (segments, metaFor) => segments.filter((segment) => segment.type !== 'still').map((segment) => metaFor(segment.clipId));
// What the first clip that states it gives, else null. A downloaded clip has no known size or rate and is passed over.
const clipFps = (records) => records.find((record) => record?.fps > 0)?.fps ?? null;
// The encoder takes even sizes only.
const evenSize = (pixels) => Math.max(2, Math.round(pixels / 2) * 2);
const clipCanvas = (records) => {
  const first = records.find((record) => record?.width > 0 && record.height > 0);
  return first ? { width: evenSize(first.width), height: evenSize(first.height) } : null;
};

/** The export's frame rate: the one stored with the cut, else that of the first clip that reports one, else 24. */
export const timelineFps = (segments, metaFor, stored = null) => (validTimelineFps(stored)
  ? stored
  : clipFps(clipRecords(segments, metaFor)) ?? DEFAULT_CANVAS.fps);

/** The export's picture size, by the same rule. */
export const timelineCanvas = (segments, metaFor, stored = null) => {
  const { width, height } = validTimelineCanvas(stored) ? stored : clipCanvas(clipRecords(segments, metaFor)) ?? DEFAULT_CANVAS;
  return { width, height };
};

/**
 * The size and rate to store with a cut, so that moving its clips cannot change them: what it already stores, else what a
 * clip states. Never a default, and nothing from a clip behind one whose record is missing: that one may state another.
 */
export function timelineFrameToStore({ segments, canvas, fps }, metaFor) {
  const records = clipRecords(segments, metaFor);
  const missing = records.findIndex((record) => !record);
  const known = missing < 0 ? records : records.slice(0, missing);
  const size = validTimelineCanvas(canvas) ? canvas : clipCanvas(known);
  const rate = validTimelineFps(fps) ? fps : clipFps(known);
  return {
    ...(validTimelineCanvas(size) ? { canvas: { width: size.width, height: size.height } } : {}),
    ...(validTimelineFps(rate) ? { fps: rate } : {}),
  };
}

// Float slack when counting frames: a playhead on a frame boundary must count as on it.
const FRAME_SLACK = 1e-6;
const withoutHold = ({ holdSec, ...segment }) => segment;

/**
 * Cut a clip or still at the picture `within` seconds into it. `segment` is the clip as it plays
 * (`resolvePlaybackSegment`), `edit` is `'start'` (begin at this picture), `'split'` (two clips that meet
 * before it) or `'end'` (end with it). `fps` is the cut's frame rate; `sourceDur` and `sourceFps` describe
 * a clip's source. Returns `{ clips }` in lane order, or `{ reason }` when the edit is not possible.
 *
 * Cuts fall a whole number of the cut's frames into the clip, so the parts of a split render as many
 * frames as the whole did, also at a changed speed. `exact` splits at `within` itself, for an edit whose other end
 * already sets the length.
 */
export function cutTimelineClip(segment, within, edit, { fps, sourceDur, sourceFps, exact = false }) {
  const still = segment.type === 'still';
  const duration = segmentDuration(segment);
  const played = still ? duration : playedDuration(segment);
  const held = !still && segment.holdSec > 0;
  const at = within * fps;
  if (at < 1 - FRAME_SLACK) return { reason: 'Move the playhead at least one frame past the start of the clip.' };
  if (held && at >= played * fps - FRAME_SLACK) return { reason: 'The playhead is in the held last frame.' };
  if (duration * fps - at < 1 - FRAME_SLACK) return { reason: 'Move the playhead at least one frame before the end of the clip.' };

  // The picture on screen is the last one kept by "end" and the first one kept by the others.
  const cut = exact ? within : (Math.floor(at + FRAME_SLACK) + (edit === 'end' ? 1 : 0)) / fps;
  const reachesEnd = cut >= played - FRAME_SLACK / fps;
  if (edit === 'end' && reachesEnd && !held) return { reason: 'The clip already ends at this picture.' };
  // A part's trim must hold one source frame (clampTrim's floor): a slowed clip needs more than one cut frame for it.
  const minSec = still ? 0 : minTrimSec(sourceFps) / clipSpeedRate(segment) - FRAME_SLACK / fps;
  if (edit !== 'start' && cut < minSec) return { reason: 'Too close to the start of the clip.' };
  if (edit !== 'end' && played - cut < minSec) return { reason: 'Too close to the end of the clip.' };

  const part = (base, patch) => ({
    ...base,
    ...(still ? fitFadePatch(base, patch, patch.durationSec) : clampTrim(base, patch, sourceDur, sourceFps)),
  });
  // Played forwards, what comes before the cut ends at the boundary; reversed, it starts there.
  const boundary = still ? 0 : clipSourceBoundaryAt(segment, cut);
  const before = (base) => {
    if (still) return part(base, { durationSec: cut });
    if (edit === 'end' && reachesEnd) return part(base, {});
    return part(base, segment.reverse ? { inSec: boundary } : { outSec: boundary });
  };
  const after = (base) => {
    if (still) return part(base, { durationSec: duration - cut });
    return part(base, segment.reverse ? { outSec: boundary } : { inSec: boundary });
  };

  // A moving crop stays where it was at every picture that is kept.
  const [firstCrop, secondCrop] = splitFraming(segment.crop, cut / duration).map(crop => crop && { crop });
  if (edit === 'start') return { clips: [after({ ...segment, ...secondCrop })] };
  if (edit === 'end') return { clips: [before({ ...withoutHold(segment), ...firstCrop })] };
  // The join gets no fade, the held frame stays at the end, and each effect stays with its end or moment of the shot.
  const [firstEffects, secondEffects] = splitShotEffects(segment, cut);
  return {
    clips: [
      before({ ...withoutHold(segment), ...firstEffects, ...firstCrop, fadeOutSec: 0 }),
      after({ ...segment, ...secondEffects, ...secondCrop, fadeInSec: 0 }),
    ],
  };
}
