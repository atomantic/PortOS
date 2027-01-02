// Alternate release framing must preserve the complete saved Film's picture
// order/timing, audio and finishing. A new aspect, shot crops and the frame
// rate are the only permitted differences from the full-cut planner.
import { timelineDuration } from '../video/videoTimelineEdits.js';
import { rendersTimelineCut, timelineCutHash } from '../video/timelineRenders.js';
import { validTimelineCanvas, timelineCanvasDiffers } from '../video/videoTimelineConstraints.js';

export function filmReleaseRevisionKey(draft) {
  if (!draft?.id || !draft.contentHash) return null;
  return JSON.stringify([draft.id, draft.contentHash, draft.soundtrack?.revision ?? null, draft.finishing?.revision ?? null]);
}

export function filmTimelineRevisionKey(source) {
  if (source?.kind !== 'film' || source.chapterId !== null || !source.draftId || !source.contentHash
    || source.soundtrackRevision === undefined || source.finishingRevision === undefined) return null;
  return JSON.stringify([source.draftId, source.contentHash, source.soundtrackRevision, source.finishingRevision]);
}

export function nativeFilmContentHash(timeline) {
  return timelineCutHash({
    // Without the rate: an edit made before a film stored one keeps the proof it was given.
    ...timeline, canvas: null, fps: null,
    segments: timeline.segments.map(({ crop: _crop, ...segment }) => segment),
  });
}

// The expected fingerprint is created by the server from the validated
// complete active Film planner before providing an alternate edit to the user.
export function nativeFilmRenderMatches({ timeline, entry, expectedContentHash, activeDraft, expectedWorkId }) {
  const key = filmReleaseRevisionKey(activeDraft);
  const duration = entry?.durationSec || (entry?.fps > 0 && entry?.numFrames > 0 ? entry.numFrames / entry.fps : null);
  const expectedDuration = timelineDuration(timeline?.segments);
  const tolerance = 0.1 + (timeline?.segments?.length || 0) / Math.max(1, entry?.fps || 24);
  return !!key && timeline?.source?.workId === expectedWorkId
    && filmTimelineRevisionKey(timeline.source) === key
    && typeof expectedContentHash === 'string' && !!expectedContentHash
    && nativeFilmContentHash(timeline) === expectedContentHash
    && !!entry?.id && !entry.pendingDelete && entry.timelineProjectId === timeline.id
    && rendersTimelineCut(entry, timeline)
    && validTimelineCanvas(timeline.canvas) && validTimelineCanvas(entry)
    && !timelineCanvasDiffers(entry, timeline.canvas)
    && expectedDuration > 0 && duration > 0 && Math.abs(duration - expectedDuration) <= tolerance;
}
