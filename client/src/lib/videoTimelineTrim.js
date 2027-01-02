/**
 * Pure arithmetic of trimming a Video Timeline entry by one of its edges.
 *
 * `trimValues` turns how far an edge moved into the numbers a person would type in the inspector, kept inside their
 * limits. `trimPatch` applies those numbers through the same functions as the typed fields, so a drag and a typed
 * number give the same entry.
 */

import { clamp } from './formatters';
import { clampTrim, fitFadePatch, segmentDuration } from './videoTimelineModel';
import { clipSpeedRate } from '../../../server/lib/musicVideo/musicVideoLayers.js';
import { minTrimSec, MIN_MEDIA_SEC } from '../../../server/lib/video/videoTimelineSourceSpans.js';
import { MAX_AUDIO_TRACK_SEC, MAX_STILL_SEC } from '../../../server/lib/video/videoTimelineConstraints.js';

const isClip = (lane, entry) => lane === 'segment' && entry.type !== 'still';
export const entryDuration = (lane, entry) => (lane === 'segment' ? segmentDuration(entry) : entry.durationSec || 0);

/** A still's start is set by what comes before it, so it has no start edge. */
export const trimEdges = (lane, entry) => (lane === 'segment' && entry.type === 'still' ? ['end'] : ['start', 'end']);

/** The longest an edge can make the entry, in project seconds (its source may be shorter than the field allows). */
export function maxTrimDuration(lane, entry, { sourceDur } = {}) {
  if (isClip(lane, entry)) {
    const played = sourceDur ? sourceDur / clipSpeedRate(entry) : MAX_STILL_SEC;
    return played + Math.max(0, entry.holdSec || 0);
  }
  if (lane !== 'audio') return MAX_STILL_SEC;
  return sourceDur ? Math.min(MAX_AUDIO_TRACK_SEC, sourceDur - (entry.offsetSec || 0)) : MAX_AUDIO_TRACK_SEC;
}

/**
 * The values after `edge` ('start' or 'end') moved `deltaSec` project seconds to the right (negative: left).
 * A clip changes In or Out: the one whose picture is at that edge, so a reversed clip's start edge changes Out.
 * A still and an overlay change their length; the start edge of an overlay or a sound keeps its end in place,
 * and a sound's source offset moves with it so the audio stays where it was against the picture.
 * `limits`: `{ sourceDur, sourceFps }`, what is known of the file.
 */
export function trimValues(lane, entry, edge, deltaSec, { sourceDur, sourceFps } = {}) {
  if (isClip(lane, entry)) {
    const move = deltaSec * clipSpeedRate(entry) * (entry.reverse ? -1 : 1);
    const min = minTrimSec(sourceFps);
    return (edge === 'start') !== Boolean(entry.reverse)
      ? { inSec: clamp(entry.inSec + move, 0, entry.outSec - min) }
      : { outSec: clamp(entry.outSec + move, entry.inSec + min, Math.max(entry.inSec + min, sourceDur || Infinity)) };
  }
  const duration = entry.durationSec || 0;
  if (edge === 'end') {
    const max = maxTrimDuration(lane, entry, { sourceDur });
    return { durationSec: clamp(duration + deltaSec, MIN_MEDIA_SEC, Math.max(MIN_MEDIA_SEC, max)) };
  }
  const start = entry.startSec || 0;
  const end = start + duration;
  const offset = entry.offsetSec || 0;
  const maxDur = lane === 'audio' ? MAX_AUDIO_TRACK_SEC : MAX_STILL_SEC;
  const earliest = Math.max(0, end - maxDur, lane === 'audio' ? start - offset : 0);
  const startSec = clamp(start + deltaSec, earliest, Math.max(earliest, end - MIN_MEDIA_SEC));
  return {
    startSec,
    durationSec: end - startSec,
    ...(lane === 'audio' ? { offsetSec: Math.max(0, offset + (startSec - start)) } : {}),
  };
}

/** The fields to merge into `entry` for `values`, by the rules of the typed fields. */
export function trimPatch(lane, entry, values, { sourceDur, sourceFps } = {}) {
  if (isClip(lane, entry)) return clampTrim(entry, values, sourceDur, sourceFps);
  return fitFadePatch(entry, values, values.durationSec);
}
