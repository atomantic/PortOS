// Alternate release framing must preserve the complete saved Film's picture
// order/timing, audio and finishing. A new aspect and shot crops are the only
// permitted differences from the full-cut planner.
import { timelineCutHash } from '../video/timelineRenders.js';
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
    ...timeline, canvas: null,
    segments: timeline.segments.map(({ crop: _crop, ...segment }) => segment),
  });
}

// The expected fingerprint is created by the server from the validated
// complete active Film planner before providing an alternate edit to the user.
export function nativeFilmRenderMatches({ timeline, entry, expectedContentHash, activeDraft, expectedWorkId }) {
  const key = filmReleaseRevisionKey(activeDraft);
  return !!key && timeline?.source?.workId === expectedWorkId
    && filmTimelineRevisionKey(timeline.source) === key
    && typeof expectedContentHash === 'string' && !!expectedContentHash
    && nativeFilmContentHash(timeline) === expectedContentHash
    && !!entry?.id && !entry.pendingDelete && entry.timelineProjectId === timeline.id
    && !!entry.timelineCutHash && entry.timelineCutHash === timelineCutHash(timeline)
    && validTimelineCanvas(timeline.canvas) && validTimelineCanvas(entry)
    && !timelineCanvasDiffers(entry, timeline.canvas);
}
