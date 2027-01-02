/**
 * Plan an insert or overwrite of a marked source range at the playhead of a Video Timeline. Pure: nothing changes until the plan is applied.
 *
 * Insert splits the clip under the playhead and moves later picture. Overwrite replaces the picture the range covers and
 * keeps the length of the cut. Overlays and audio stay at their time in both, unless they are attached to a clip.
 * Positions follow the lanes as they play (`resolvePlaybackLanes`), so the plan, the preview and the export agree.
 * Untouched segments keep their identity.
 */

import { MAX_SEGMENTS } from '../../../server/lib/video/videoTimelineConstraints.js';
import { minTrimSec } from '../../../server/lib/video/videoTimelineSourceSpans.js';
import { freeEntries, resolveAttachments } from '../../../server/lib/video/videoTimelineAttachments.js';
import { splitFraming } from '../../../server/lib/film/filmFrame.js';
import { splitShotEffects } from '../../../server/lib/film/shotText.js';
import { clipSpeedRate } from './musicVideoLayers.js';
import { clamp } from './formatters.js';
import { pictureAt, resolveSourceRange } from './videoTimelineSource.js';
import {
  cutClip, findSegmentAt, fitFadePatch, historySourceDuration, laneKey, playedDuration, resolvePlaybackLanes, segmentDuration, segmentStarts,
  stripKey, timelineDuration, timelineFps,
} from './videoTimelineModel.js';

// Float slack in frames, as in `cutClip`.
const FRAME_SLACK = 1e-6;

/** The video lane as it plays: trims clamped to their sources, fades refit. */
export const playLanes = (segments, metaFor) => resolvePlaybackLanes({ segments }, {
  sourceDurationFor: (clipId) => historySourceDuration(metaFor(clipId)),
}).segments;

/** Where the edit starts: before the picture on screen. `within` is 0 at a cut, and `index` is then the clip after it. */
function startPoint(play, starts, playheadSec, fps) {
  const { index, within } = findSegmentAt(play, clamp(playheadSec, 0, timelineDuration(play)));
  if (index < 0) return { index: 0, within: 0, sec: 0 };
  const duration = segmentDuration(play[index]);
  if ((duration - within) * fps < FRAME_SLACK) return { index: index + 1, within: 0, sec: starts[index] + duration };
  const whole = Math.floor(within * fps + FRAME_SLACK) / fps;
  return { index, within: whole, sec: starts[index] + whole };
}

/**
 * Where an overwrite ends: `index` is the first clip that stays, from `within` on. A piece shorter than a frame cannot
 * be rendered, so an end that would leave one moves back, by less than a frame, and the range is shortened to match.
 */
function endPoint(play, starts, fromIndex, endSec, metaFor, fps) {
  const slack = FRAME_SLACK / fps;
  const index = play.findIndex((segment, i) => i >= fromIndex && starts[i] + segmentDuration(segment) > endSec + slack);
  if (index < 0) return { index: play.length, within: 0, sec: timelineDuration(play) };
  const at = (within) => ({ index, within, sec: starts[index] + within });
  const segment = play[index];
  const within = endSec - starts[index];
  const still = segment.type === 'still';
  const played = still ? segmentDuration(segment) : playedDuration(segment);
  if (segment.holdSec > 0 && within > played - slack) {
    return { reason: 'The range would end in the held last frame of a clip. Change Out or move the playhead.' };
  }
  const least = still ? 1 / fps : Math.max(1 / fps, minTrimSec(metaFor(segment.clipId)?.fps) / clipSpeedRate(segment));
  if (within < least - slack) return at(0);
  if (within <= played - least + slack) return at(within);
  return at(played - least < least ? 0 : played - least);
}

/** What stays of a clip before `within`. An overwrite can also start in a held tail, which it shortens. */
function keepBefore(segment, within, cutOptions) {
  const played = segment.type === 'still' ? Infinity : playedDuration(segment);
  if (within < played - FRAME_SLACK / cutOptions.fps) {
    const { clips, reason } = cutClip(segment, within, 'split', cutOptions);
    return reason ? { reason } : { clip: clips[0] };
  }
  const [effects] = splitShotEffects(segment, within);
  const [crop] = splitFraming(segment.crop, within / segmentDuration(segment));
  const holdSec = within - played;
  const kept = { ...segment, ...effects, ...(crop ? { crop } : {}), fadeOutSec: 0, holdSec: holdSec * cutOptions.fps > FRAME_SLACK ? holdSec : undefined };
  return { clip: { ...kept, ...fitFadePatch(kept, {}, within) } };
}

/**
 * Plan the edit. `segments` is the authored lane, `metaFor(clipId)` the history record of a placed clip, `storedFps` the
 * rate stored with the cut, and `source` is `{ clip, measuredSec, inSec, outSec, pictureOnly }`. Returns `{ reason }` when the edit is not possible, else:
 * - `segments`, the next lane, and `key`, the placed clip in it
 * - `startSec`, `endSec`, the span of the placed clip, `durationChange` of the cut, `totalSec` before it
 * - `replaced`, `[{ segment, sec }]` that an overwrite covers, and `split`, the clip an insert divides, or null
 * - `shortened`, true when the end moved back to leave no piece under a frame
 * - `edges`, the pictures at each cut, `{ before, after }` as `[left, right]` pairs of `pictureAt`
 * - `undoKey`, the clip that stood at the playhead
 */
export function planSourceEdit({ mode, segments, metaFor, storedFps, playheadSec, source }) {
  const { clip } = source;
  const range = resolveSourceRange(source);
  if (range.reason) return range;
  const meta = (clipId) => (clipId === clip.id ? clip : metaFor(clipId));
  const placed = {
    _key: laneKey('seg', 0), type: 'clip', clipId: clip.id, inSec: range.inSec, outSec: range.outSec,
    fadeInSec: 0, fadeOutSec: 0, volume: source.pictureOnly ? 0 : 1,
  };
  const play = playLanes(segments, meta);
  const fps = timelineFps(play.length > 0 ? play : [placed], meta, storedFps);
  const slack = FRAME_SLACK / fps;
  const starts = segmentStarts(play);
  const totalSec = timelineDuration(play);
  const start = startPoint(play, starts, playheadSec, fps);
  let end = start;
  let placedSec = range.durationSec;
  if (mode === 'overwrite') {
    const left = totalSec - start.sec;
    if (placedSec > left + slack) {
      return { reason: `The range is ${placedSec.toFixed(2)}s, and the cut has ${left.toFixed(2)}s after the playhead. Shorten the range, move the playhead back or insert instead.` };
    }
    end = endPoint(play, starts, start.index, start.sec + placedSec, meta, fps);
    if (end.reason) return end;
    placedSec = end.sec - start.sec;
  }
  if (placedSec < Math.max(minTrimSec(clip.fps), 1 / fps) - slack) {
    return { reason: 'The range is shorter than one frame of the cut. Mark a longer range.' };
  }
  const shortened = range.durationSec - placedSec > slack;
  if (shortened) placed.outSec = range.inSec + placedSec;

  const cutOptions = (segment) => {
    const record = segment.type === 'clip' ? meta(segment.clipId) : null;
    return { fps, sourceDur: historySourceDuration(record), sourceFps: record?.fps, exact: true };
  };
  const kept = [placed];
  if (start.within > 0) {
    const head = keepBefore(play[start.index], start.within, cutOptions(play[start.index]));
    if (head.reason) return head;
    kept.unshift(head.clip);
  }
  if (end.within > 0) {
    const tail = cutClip(play[end.index], end.within, 'split', cutOptions(play[end.index]));
    if (tail.reason) return tail;
    kept.push(tail.clips[1]);
  }
  const next = [...segments.slice(0, start.index), ...kept, ...segments.slice(end.index + (end.within > 0 ? 1 : 0))];
  if (next.length > MAX_SEGMENTS && next.length > segments.length) {
    return { reason: `This edit needs ${next.length} clips, and the video lane holds ${MAX_SEGMENTS}. Remove a clip first.` };
  }

  const nextPlay = playLanes(next, meta);
  const change = timelineDuration(nextPlay) - totalSec;
  const endSec = start.sec + placedSec;
  const half = 0.5 / fps;
  const cutAt = (lane, sec) => [pictureAt(lane, sec - half, meta), pictureAt(lane, sec + half, meta)];
  const overwrite = mode === 'overwrite';
  return {
    mode,
    clip,
    segments: next,
    key: placed._key,
    undoKey: segments[start.index]?._key ?? null,
    startSec: start.sec,
    endSec,
    totalSec,
    durationChange: Math.abs(change) < slack ? 0 : change,
    shortened,
    split: !overwrite && start.within > 0 ? play[start.index] : null,
    replaced: overwrite ? play.flatMap((segment, i) => {
      const sec = Math.min(endSec, starts[i] + segmentDuration(segment)) - Math.max(start.sec, starts[i]);
      return sec > slack ? [{ segment, sec }] : [];
    }) : [],
    edges: {
      before: overwrite ? [cutAt(play, start.sec), cutAt(play, endSec)] : [cutAt(play, start.sec)],
      after: [cutAt(nextPlay, start.sec), cutAt(nextPlay, endSec)],
    },
  };
}

/** True when both plans make the same edit at the same place. The keys of new clips differ on every plan. */
export const sameSourceEdit = (a, b) => a.mode === b.mode && a.startSec === b.startSec && a.endSec === b.endSec
  && JSON.stringify(a.segments.map(stripKey)) === JSON.stringify(b.segments.map(stripKey));

/** The overlays and audio tracks an insert leaves behind: attached to no clip, they play on after its start while the picture under them moves. */
export function insertSyncImpact({ overlays, audio }, startSec) {
  const playsOn = (entry) => !entry.attachment && (entry.startSec || 0) + (entry.durationSec || 0) > startSec + 1e-6;
  return { overlays: (overlays || []).filter(playsOn).length, tracks: (audio?.tracks || []).filter(playsOn).length };
}

/** What an edit of the video lane does to the entries attached to clips: how many move along, and how many the user has to decide about. */
export function attachmentImpact(lanes, segments, metaFor) {
  const { lanes: next, members, refused } = resolveAttachments(lanes, { ...lanes, segments }, {
    newId: () => laneKey('new', 0), sourceDurationFor: (clipId) => historySourceDuration(metaFor(clipId)),
  });
  const asked = new Set([...members, ...refused].map(({ id }) => id));
  const starts = new Map(freeEntries(lanes).map(({ entry }) => [entry.placementId, entry.startSec]));
  const moved = freeEntries(next).filter(({ entry }) => entry.attachment && !asked.has(entry.placementId) && entry.startSec !== starts.get(entry.placementId));
  return { moved: moved.length, asked: asked.size };
}
