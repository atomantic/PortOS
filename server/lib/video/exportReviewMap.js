/**
 * Export review edit maps: record where each source take plays in a rendered export and map source events onto it.
 *
 * An edit map is written next to a finished render (Video Timeline, Music Video final) from the exact
 * plan the encoder ran, so a review never assumes the source trim was used unchanged. Each segment
 * says which take plays, which source seconds it plays (`sourceInSec`..`sourceOutSec` at `rate`) and
 * where those land on the output (`outStartSec`..`outEndSec`, any remainder being a held last frame).
 * A take that loops or plays reversed is marked, and events on it map as ambiguous.
 */

import { clipSpeedRate } from '../musicVideo/musicVideoLayers.js';
import { round3 } from '../primitives/roundNumber.js';

export const EDIT_MAP_VERSION = 1;
const EPS = 0.001;
const QUIET_MIN_SEC = 1;

const fileOf = (path) => (typeof path === 'string' ? path.split(/[\\/]/).at(-1) || null : null);

/** The output second that source second `sourceSec` of segment `s` plays at. */
const outputAt = (s, sourceSec) => s.outStartSec + (sourceSec - s.sourceInSec) / s.rate;
/**
 * Where the segment's source playback ends on the output; anything after it up to `outEndSec` holds a frame.
 * A recorded `holdSec` wins: slow motion magnifies the millisecond rounding of the source points.
 */
export const playedEndSec = (s) => (Number.isFinite(s.holdSec)
  ? round3(s.outEndSec - s.holdSec)
  : Math.min(s.outEndSec, outputAt(s, s.sourceOutSec)));

/**
 * The edit map of a resolved Video Timeline (videoTimeline/local.js `resolveTimeline`): segments play
 * back to back, each clip trimmed to `inSec`..`outSec` then holding its last frame for `holdSec`.
 * `takeFile` is the take's media filename (clips: the Media History entry's file; stills: the asset).
 */
export function videoTimelineEditMap(timeline) {
  let cursor = 0;
  const segments = (timeline?.segments || []).map((seg) => {
    const outStartSec = round3(cursor);
    cursor += seg.duration;
    const base = { index: seg.index, outStartSec, outEndSec: round3(cursor), rate: 1 };
    if (seg.type === 'still') {
      return { ...base, kind: 'still', takeFile: seg.assetFile || null, takeHistoryId: null, sourceInSec: 0, sourceOutSec: round3(seg.duration) };
    }
    return {
      ...base, kind: 'clip', takeFile: fileOf(seg.videoPath), takeHistoryId: seg.clipId,
      rate: clipSpeedRate(seg), ...(seg.reverse ? { reverse: true } : {}),
      sourceInSec: round3(seg.inSec), sourceOutSec: round3(seg.outSec), holdSec: round3(seg.holdSec || 0),
      // The clip's own sound joins the mix only at a non-zero volume.
      clipAudible: seg.hasAudio === true && (seg.volume ?? 1) * (timeline.clipVolume ?? 1) > 0,
    };
  });
  const tracks = (timeline?.audioTracks || []).filter((track) => (track.volume ?? 1) > 0)
    .map((track) => ({ startSec: round3(track.startSec || 0), endSec: round3((track.startSec || 0) + (track.durationSec || 0)) }));
  return { version: EDIT_MAP_VERSION, source: 'video-timeline', durationSec: round3(cursor), segments, audio: { tracks } };
}

/**
 * The edit map of a Music Video footage cut, from the render's section plan (`planMusicVideoSections`):
 * each entry is a clip (`c`) and its frame-rounded `startSec`..`endSec` on the song. A retimed clip's
 * `inSec`/`outSec` are on its retimed stream, whose first `leadSec` pads before the source starts.
 * `leadSec` is the cold open cut in front of the song, so song time 0 is output second `leadSec`.
 */
export function musicVideoEditMap(sections, { leadSec = 0, sceneTakes = new Map() } = {}) {
  const segments = (sections || []).map(({ c, startSec, endSec }, index) => {
    const base = { index, shotId: c.sceneId, outStartSec: round3(leadSec + startSec), outEndSec: round3(leadSec + endSec) };
    if (c.layer === 'card') return { ...base, kind: 'card', takeFile: null, takeHistoryId: null, sourceInSec: 0, sourceOutSec: 0, rate: 1 };
    if (c.layer === 'still') {
      return { ...base, kind: 'still', takeFile: fileOf(c.imagePath), takeHistoryId: null, sourceInSec: 0, sourceOutSec: round3(endSec - startSec), rate: 1 };
    }
    const rate = c.rate > 0 ? c.rate : 1;
    const pad = c.leadSec || 0;
    const span = endSec - startSec;
    const playable = Number.isFinite(c.sourceSec) ? c.sourceSec : span;
    return {
      ...base, kind: 'clip', takeFile: fileOf(c.videoPath), takeHistoryId: sceneTakes.get(c.sceneId) || null, rate,
      sourceInSec: round3((c.inSec - pad) * rate), sourceOutSec: round3((c.inSec + Math.min(span, playable) - pad) * rate),
      // Compute the hold before source rounding, which a slow rate amplifies on the output clock.
      ...(c.loop !== false && span > playable + EPS ? { loop: true } : { holdSec: round3(Math.max(0, span - playable)) }),
      ...(c.reverse ? { reverse: true } : {}),
    };
  });
  return { version: EDIT_MAP_VERSION, source: 'music-video', durationSec: segments.at(-1)?.outEndSec ?? 0, leadSec: round3(leadSec), segments };
}

/**
 * Where source seconds `startSec`..`endSec` of take `takeFile` play in the export.
 * Statuses: `mapped` (all of it, once), `partial` (some was trimmed away), `repeated` (it plays more than
 * once), `trimmed-out` (the take is in the edit but not this part of it), `not-in-edit` (the take is not
 * used), `ambiguous` (the take loops or plays reversed) and `unmapped` (no edit map was recorded).
 */
export function mapSourceSpan(editMap, { takeFile, startSec, endSec }) {
  if (!editMap?.segments?.length) return { status: 'unmapped', ranges: [] };
  const uses = editMap.segments.filter((s) => s.takeFile && s.takeFile === takeFile);
  if (!uses.length) return { status: 'not-in-edit', ranges: [] };
  if (uses.some((s) => s.loop || s.reverse)) {
    return { status: 'ambiguous', ranges: uses.map((s) => ({ segmentIndex: s.index, startSec: s.outStartSec, endSec: s.outEndSec })) };
  }
  const ranges = [];
  for (const s of uses) {
    const from = Math.max(startSec, s.sourceInSec);
    const to = Math.min(endSec, s.sourceOutSec);
    if (to - from <= EPS) continue;
    const onOutput = (sec) => round3(Math.min(playedEndSec(s), outputAt(s, sec)));
    ranges.push({ segmentIndex: s.index, startSec: onOutput(from), endSec: onOutput(to), sourceStartSec: round3(from), sourceEndSec: round3(to) });
  }
  if (!ranges.length) return { status: 'trimmed-out', ranges };
  if (ranges.length > 1) return { status: 'repeated', ranges };
  const [only] = ranges;
  return { status: only.sourceEndSec - only.sourceStartSec >= endSec - startSec - EPS ? 'mapped' : 'partial', ranges };
}

/** The cuts of the edit, each flagged when the same take's source seconds play on both sides of it. */
export function editJoins(editMap) {
  const segments = editMap?.segments || [];
  return segments.slice(1).map((after, i) => {
    const before = segments[i];
    const sameTake = before.kind === 'clip' && after.kind === 'clip' && before.takeFile && before.takeFile === after.takeFile;
    const overlapStart = sameTake ? Math.max(before.sourceInSec, after.sourceInSec) : 0;
    const overlapEnd = sameTake ? Math.min(before.sourceOutSec, after.sourceOutSec) : 0;
    return {
      atSec: after.outStartSec, before: before.index, after: after.index,
      ...(sameTake && overlapEnd - overlapStart > EPS ? { repeat: { takeFile: after.takeFile, sourceStartSec: round3(overlapStart), sourceEndSec: round3(overlapEnd) } } : {}),
    };
  });
}

/** Output ranges where a segment holds its last frame (a Timeline hold, or a Music Video clip shorter than its shot). */
export function editHolds(editMap) {
  return (editMap?.segments || []).filter((s) => s.kind === 'clip' && !s.loop).flatMap((s) => {
    const startSec = round3(playedEndSec(s));
    return round3(s.outEndSec - startSec) > EPS ? [{ segmentIndex: s.index, startSec, endSec: s.outEndSec }] : [];
  });
}

/**
 * Output ranges the edit leaves without sound on purpose: no audio track plays and no clip sound is
 * mixed in. Only a Video Timeline map records its audio lanes; a Music Video's song runs under the
 * whole cut, so it has none.
 */
export function editQuietRanges(editMap) {
  if (!editMap?.audio || !editMap.segments?.length) return [];
  const loud = [
    ...editMap.audio.tracks,
    ...editMap.segments.filter((s) => s.clipAudible).map((s) => ({ startSec: s.outStartSec, endSec: playedEndSec(s) })),
  ].sort((a, b) => a.startSec - b.startSec);
  const quiet = [];
  let cursor = 0;
  for (const range of loud) {
    if (range.startSec - cursor >= QUIET_MIN_SEC) quiet.push({ startSec: round3(cursor), endSec: round3(range.startSec) });
    cursor = Math.max(cursor, range.endSec);
  }
  if (editMap.durationSec - cursor >= QUIET_MIN_SEC) quiet.push({ startSec: round3(cursor), endSec: editMap.durationSec });
  return quiet;
}

/** The segment boundaries around an output range: the cut it starts after and the cut it ends before. */
export function adjacentCuts(editMap, { startSec, endSec }) {
  const segments = editMap?.segments || [];
  const first = segments.find((s) => s.outEndSec > startSec + EPS);
  const last = [...segments].reverse().find((s) => s.outStartSec < endSec - EPS);
  return { cutBeforeSec: first ? first.outStartSec : null, cutAfterSec: last ? last.outEndSec : null };
}
