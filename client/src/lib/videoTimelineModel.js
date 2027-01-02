/**
 * Pure model helpers for the layered video timeline (schemaVersion 2).
 *
 * Mirrors server/lib/video/videoTimelineConstraints.js so the browser preview and
 * the ffmpeg export make the SAME cut, geometry, and mix decisions — the whole
 * point of the lane model is that what the editor shows is what renders. When
 * a rule changes on one side (fade curve, overlay placement, asset kinds),
 * change it on the other in the same commit. Fade fitting is shared through
 * server/lib/video/videoTimelineFades.js rather than mirrored, and so are the
 * source-span rules (server/lib/video/videoTimelineSourceSpans.js): the export clamps
 * a clip trim to the history clip's real length and a bed to its file's real
 * length, so the preview plays `resolvePlaybackLanes()` — authored lanes run
 * through those same rules — never the authored values directly. The rules that
 * edit the video lane (server/lib/video/videoTimelineEdits.js) are shared with the
 * server's suggested edits and re-exported here.
 *
 * No React, no I/O — safe to import from the page, its child components, and
 * tests alike.
 */

import { clamp, formatDateTime } from './formatters';
import { isFilmLookNeutral } from './filmLook.js';
import { fitFades } from '../../../server/lib/video/videoTimelineFades.js';

import { historySourceDuration, resolveAudioSpan } from '../../../server/lib/video/videoTimelineSourceSpans.js';
import {
  cutTimelineClip,
  resolvePlaybackSegment,
  sameFades,
  segmentDuration,
} from '../../../server/lib/video/videoTimelineEdits.js';
import { validTimelineCanvas, DEFAULT_CANVAS, MAX_FADE_SEC, OVERLAY_PLACE } from '../../../server/lib/video/videoTimelineConstraints.js';

export { historySourceDuration, MAX_FADE_SEC, OVERLAY_PLACE };
export {
  clampTrim,
  clipSourceTimeAt,
  fitFadePatch,
  playedDuration,
  segmentDuration,
  segmentStarts,
  timelineDuration,
  timelineFps,
  trimRefusal,
} from '../../../server/lib/video/videoTimelineEdits.js';

// data/ subdirectory → the URL prefix the server exposes it under.
const ASSET_URL_PREFIX = {
  images: '/data/images',
  'video-thumbnails': '/data/video-thumbnails',
  audio: '/data/audio',
  music: '/data/music',
};

/** Browser URL for an `{ assetKind, assetFile }` pair, or null when unknown. */
export const assetUrl = (assetKind, assetFile) => {
  const prefix = ASSET_URL_PREFIX[assetKind];
  if (!prefix || !assetFile) return null;
  return `${prefix}/${encodeURIComponent(assetFile)}`;
};

/** Browser URL of the file a video-lane segment shows, or null when it has none (a missing clip, the end of a cut). */
export const segmentSource = (segment, metaFor) => {
  if (segment?.type !== 'clip') return assetUrl(segment?.assetKind, segment?.assetFile);
  const meta = metaFor(segment.clipId);
  return meta ? `/data/videos/${meta.filename}` : null;
};

/**
 * A picture's name: its prompt, else when it was made, else its file name, which is a random id.
 * `image` is the gallery record; pass `filename` too where that record may not be loaded.
 */
export const imageLabel = (image, filename = image?.filename) => {
  const prompt = image?.prompt?.trim();
  if (prompt) return prompt;
  const made = formatDateTime(image?.createdAt, '');
  return made ? `Image from ${made}` : filename || 'image';
};

/**
 * A clip's or a still's full name, for a timeline block. The block cuts it with CSS and its tooltip keeps all of it,
 * so this never truncates. Use `segmentName` for a message or a button name.
 */
export const segmentLabel = (segment, meta, image) => {
  if (!segment) return 'clip';
  if (segment.type === 'still') return imageLabel(image, segment.assetFile);
  return meta?.prompt?.trim() || meta?.title?.trim() || 'clip';
};

/** Cut `text` to at most `max` characters, at the last word that fits, with "…". Text without a space is cut mid-word. */
export const shortName = (text, max = 40) => {
  if (text.length <= max) return text;
  const lastSpace = text.lastIndexOf(' ', max);
  return `${text.slice(0, lastSpace > 0 ? lastSpace : max).trimEnd()}…`;
};

/** A clip's or a still's name in a message or a button label. */
export const segmentName = (segment, meta, image) => shortName(segmentLabel(segment, meta, image));

/** Where a dragged entry starts: the nearest of `targets` within `reachSec`, else the nearest frame. Never below 0. */
export const snapStart = (sec, targets, reachSec, fps) => {
  const nearest = targets.reduce((best, at) => (Math.abs(at - sec) < Math.abs(best - sec) ? at : best), targets[0]);
  return Math.abs(nearest - sec) <= reachSec ? nearest : Math.max(0, Math.round(sec * fps) / fps);
};

// Film places a cue at a sum of shot lengths, so two that touch can overlap by a rounding error.
const ROW_TOLERANCE_SEC = 0.005;

/**
 * Which row each free-lane entry is drawn in, so that none covers another: by start time, the first row that is
 * free. An entry takes up at least `minSec`, the length its smallest target is drawn at.
 */
export const laneRows = (entries, minSec = 0) => {
  const rows = new Array(entries.length);
  const rowEnds = [];
  const start = (index) => entries[index].startSec || 0;
  for (const index of entries.map((_, i) => i).sort((a, b) => start(a) - start(b))) {
    const free = rowEnds.findIndex((end) => end <= start(index) + ROW_TOLERANCE_SEC);
    rows[index] = free < 0 ? rowEnds.length : free;
    rowEnds[rows[index]] = start(index) + Math.max(minSec, entries[index].durationSec || 0);
  }
  return { rows, count: Math.max(1, rowEnds.length) };
};

/** An audio bed as the export will play it, given its file's real length (null when unknown). */
const resolvePlaybackTrack = (track, fileDurationSec) => {
  const span = resolveAudioSpan(track, fileDurationSec);
  const same = span.offsetSec === (track.offsetSec || 0)
    && span.durationSec === (track.durationSec || 0)
    && sameFades(track, span);
  return same ? track : { ...track, ...span };
};

/** Identity of a bed's audio file — what a loaded-duration report is keyed by. */
export const bedAssetId = (track) => `${track.assetKind}/${track.assetFile}`;

/**
 * Authored lanes → the lanes the preview plays. `sourceDurationFor(clipId)` and
 * `bedDurationFor(track)` return a known length in seconds or null; an unknown
 * length leaves the authored span alone. Entries keep their `_key`s and lane
 * positions, so selection and the dnd identity carry straight over. The authored
 * lanes remain what the editor edits and saves — this is a view of them.
 */
export const resolvePlaybackLanes = ({ segments, audio }, { sourceDurationFor, bedDurationFor }) => ({
  segments: (segments || []).map((segment) => resolvePlaybackSegment(
    segment,
    segment.type === 'still' ? null : sourceDurationFor(segment.clipId),
  )),
  audio: {
    ...audio,
    tracks: (audio?.tracks || []).map((track) => resolvePlaybackTrack(track, bedDurationFor(track))),
  },
});

/**
 * Map project-time `t` to the (segmentIndex, withinSegmentSec) pair the
 * preview needs. The strict `t < acc + dur` comparison falls through on exact
 * boundaries so a playhead landing on a seam shows the NEXT segment, not the
 * last frame of the prior one.
 */
export const findSegmentAt = (segments, t) => {
  let acc = 0;
  for (let i = 0; i < segments.length; i++) {
    const dur = segmentDuration(segments[i]);
    if (t < acc + dur || i === segments.length - 1) {
      return { index: i, within: Math.max(0, t - acc), startAtProj: acc };
    }
    acc += dur;
  }
  return { index: -1, within: 0, startAtProj: 0 };
};

/**
 * Fade multiplier at `within` seconds into something `duration` long.
 *
 * Linear, matching ffmpeg's default `fade`/`afade` curve (`tri`). A zero-length
 * fade returns 1 rather than dividing by zero, and the two fades multiply where
 * they overlap — the server refuses to persist an overlapping pair, but a
 * probe-clamped duration can create one at render time.
 */
export const fadeMultiplier = (fadeInSec, fadeOutSec, duration, within) => {
  if (!(duration > 0)) return 1;
  const clamped = Math.min(Math.max(within, 0), duration);
  let m = 1;
  if (fadeInSec > 0) m *= Math.min(1, clamped / fadeInSec);
  if (fadeOutSec > 0) m *= Math.min(1, (duration - clamped) / fadeOutSec);
  return Math.min(1, Math.max(0, m));
};

/**
 * Effective opacity of an overlay at project-time `t` — 0 outside its window,
 * its configured opacity inside, scaled by whichever alpha fade is active.
 *
 * `limitSec` is the timeline's own length. The export clamps an overlay that
 * runs past the end of the video lane to that length, which pulls its fade-out
 * earlier; pass the same value here or the preview stays opaque through
 * seconds the render fades.
 */
export const overlayOpacityAt = (overlay, t, limitSec = Infinity) => {
  if (!overlay) return 0;
  const start = overlay.startSec || 0;
  const end = Math.min(start + Math.max(0, overlay.durationSec || 0), limitSec);
  const dur = end - start;
  // The end is excluded, as in the export, except at the end of the cut: a playhead
  // parked there shows the last frame, which still has the overlay.
  const atCutEnd = t === end && end >= limitSec;
  if (dur <= 0 || t < start || (t >= end && !atCutEnd)) return 0;
  const base = overlay.opacity == null ? 1 : overlay.opacity;
  // Refit against the VISIBLE span, exactly as the export does: a clamped
  // window can be shorter than the fades authored for the full one, and the
  // two sides must compress them the same way or the preview and the render
  // ramp differently over the overlay's last seconds.
  const { fadeInSec, fadeOutSec } = fitFades(overlay.fadeInSec || 0, overlay.fadeOutSec || 0, dur);
  return base * fadeMultiplier(fadeInSec, fadeOutSec, dur, t - start);
};

/**
 * Aspect ratio of the canonical render canvas — the project's own `canvas` (a
 * Film cut's frame), else the first CLIP segment's dimensions, mirroring resolveTimeline. The editor's preview must adopt it or
 * an overlay placed against a 16:9 box lands somewhere else in a portrait or
 * square export. `dimsFor(clipId)` resolves a clip's `{ width, height }`.
 */
export const canvasAspectRatio = (segments, dimsFor, canvas = null) => {
  if (validTimelineCanvas(canvas)) return canvas.width / canvas.height;
  for (const segment of segments || []) {
    if (segment.type === 'still') continue;
    const dims = dimsFor(segment.clipId);
    if (dims?.width > 0 && dims?.height > 0) return dims.width / dims.height;
  }
  // A stills-only project has no intrinsic geometry — the server falls back to
  // 1280×720, so the preview must too.
  return DEFAULT_CANVAS.width / DEFAULT_CANVAS.height;
};

/** The limits of an overlay's X and Y, in canvas fractions. */
export const clampOverlayPlace = (at) => clamp(Math.round(at * 1000) / 1000, OVERLAY_PLACE.min, OVERLAY_PLACE.max);

/**
 * Where an audio track sits relative to project-time `t`.
 * `active` is false outside its window; `within` is seconds into the track's
 * own (already offset) timeline, which is what the preview element seeks to.
 */
export const audioTrackStateAt = (track, t) => {
  const start = track?.startSec || 0;
  const dur = Math.max(0, track?.durationSec || 0);
  const active = dur > 0 && t >= start && t < start + dur;
  const within = Math.min(Math.max(t - start, 0), dur);
  const volume = active
    ? (track.volume == null ? 1 : track.volume)
      * fadeMultiplier(track.fadeInSec || 0, track.fadeOutSec || 0, dur, within)
    : 0;
  return { active, within, sourceTime: (track?.offsetSec || 0) + within, volume };
};

/** Drop the client-only `_key` identity dnd-kit needs before PATCHing. */
export const stripKey = (entry) => {
  if (!entry || typeof entry !== 'object') return entry;
  const { _key, ...rest } = entry;
  return rest;
};

/**
 * The PATCH body for a timeline save. Lanes are sent whole — the server
 * replaces each lane it receives — and `_key`s are stripped so they never
 * reach the persisted project. `supportsAttachments` tells the server that this page keeps attached
 * overlays and sounds attached; without it, a save over them is refused.
 */
export const timelinePatch = ({ segments, overlays, audio }) => ({
  segments: (segments || []).map(stripKey),
  overlays: (overlays || []).map(stripKey),
  audio: {
    clipVolume: audio?.clipVolume == null ? 1 : audio.clipVolume,
    tracks: (audio?.tracks || []).map(stripKey),
  },
  supportsAttachments: true,
});

/** Stable dnd/React identity for a lane entry. Never persisted. */
export const laneKey = (prefix, idx) => `${prefix}-${idx}-${Math.random().toString(36).slice(2, 8)}`;

/** Attach `_key` to every entry of a lane loaded from the server. */
export const withKeys = (entries, prefix) => (entries || []).map((e, idx) => ({ ...e, _key: laneKey(prefix, idx) }));

/**
 * Effective playback volume for a video segment at `within` seconds in — the
 * project's clip-audio multiplier, the segment's own trim, and its fade ramp,
 * exactly as the export composes them (`volume=` ahead of `afade` in the
 * segment's audio chain).
 *
 * Capped at 1: the server allows a multiplier up to MAX_VOLUME, but
 * HTMLMediaElement.volume cannot exceed 1, so a boosted mix auditions quieter
 * than it renders. The inspector says so beside the volume fields.
 */
export const segmentVolumeAt = (segment, clipVolume, within) => {
  if (!segment || segment.type === 'still') return 0;
  const duration = segmentDuration(segment);
  const base = (clipVolume == null ? 1 : clipVolume) * (segment.volume == null ? 1 : segment.volume);
  return clamp(base * fadeMultiplier(segment.fadeInSec || 0, segment.fadeOutSec || 0, duration, within), 0, 1);
};

/** What the render adds to the picture that the editor's preview does not show, in words for the line at the player. */
export function renderOnlyEffects(segments, finishing) {
  const looks = [finishing, ...(finishing?.scenes || []), ...segments].map((entry) => entry?.filmLook);
  return [
    // A beat toggle, and the effect of a last clip, plays as a cut in the render too.
    segments.slice(0, -1).some(({ cutEffect }) => cutEffect && cutEffect.enabled !== false && cutEffect.style !== 'beat-toggle') && 'transitions',
    segments.some(({ cutEffect, transitionOut, wipeOut }, index) =>
      index + 1 < segments.length && (!cutEffect || cutEffect.enabled === false)
      && (wipeOut || (!transitionOut && segments[index + 1].wipeIn))) && 'wipes',
    segments.some(({ transitionIn, transitionOut, glitches }) => transitionIn || transitionOut || glitches?.length) && 'glitches',
    looks.some((look) => !isFilmLookNeutral(look)) && 'film look',
    segments.some(({ textEffect }) => textEffect) && 'shot text',
  ].filter(Boolean);
}

const projectSegments = (project) => Array.isArray(project?.segments) ? project.segments : (project?.clips || []);

const isProjectSummaryRow = (project) => (
  Boolean(project)
  && !Array.isArray(project.segments)
  && !Array.isArray(project.clips)
  && typeof project.blockCount === 'number'
  && typeof project.totalSec === 'number'
);

export const firstProjectClipId = (project) => {
  if (project && (Object.hasOwn(project, 'firstClipId') || Object.hasOwn(project, 'firstStill'))) {
    return project.firstClipId || null;
  }
  return projectSegments(project).find(
    segment => segment.type !== 'still' && segment.clipId,
  )?.clipId;
};

/**
 * Summary a project index needs: how many blocks the timeline holds, how long
 * it runs, and a thumbnail for the card.
 *
 * Reads server-projected summary fields (`blockCount`, `totalSec`, `firstClipId`,
 * `firstStill`) when present: `firstClipId` is populated only when a clip
 * precedes any valid still, and `firstStill` holds either the primary still
 * (when `firstClipId` is null) or the fallback still (when `firstClipId`'s
 * thumbnail is missing). For full project payloads, reads the `segments`
 * lane — NEVER the derived `clips` mirror — because the mirror carries only
 * clip segments, so a project built from stills would report zero blocks and
 * zero seconds while playing back perfectly in the editor. A v1 project that
 * predates the lane falls back to `clips`, which for it IS the lane.
 * `thumbnailFor(clipId)` resolves a video clip's thumbnail filename; the
 * optional `sourceDurationFor(clipId)` (seconds or null) makes the total
 * source-aware, matching what the editor previews and the export renders.
 */
export const projectSummary = (project, thumbnailFor, sourceDurationFor = null) => {
  if (isProjectSummaryRow(project)) {
    const firstThumb = (project.firstClipId ? assetUrl('video-thumbnails', thumbnailFor(project.firstClipId)) : null)
      || (project.firstStill ? assetUrl(project.firstStill.assetKind, project.firstStill.assetFile) : null);
    return { totalSec: project.totalSec, blockCount: project.blockCount, firstThumb };
  }
  const segments = projectSegments(project);
  let totalSec = 0;
  let firstThumb = null;
  for (const segment of segments) {
    // With history durations available, count what the export will render
    // rather than the trim as it was authored.
    const playable = sourceDurationFor && segment.type !== 'still'
      ? resolvePlaybackSegment(segment, sourceDurationFor(segment.clipId))
      : segment;
    totalSec += segmentDuration(playable);
    if (firstThumb) continue;
    firstThumb = segment.type === 'still'
      ? assetUrl(segment.assetKind, segment.assetFile)
      : assetUrl('video-thumbnails', thumbnailFor(segment.clipId));
  }
  return { totalSec, blockCount: segments.length, firstThumb };
};

/** `cutTimelineClip`, with an editor identity for the second clip of a split. */
export function cutClip(...args) {
  const { clips, reason } = cutTimelineClip(...args);
  if (reason) return { reason };
  return { clips: clips.map((clip, index) => (index ? { ...clip, _key: laneKey('seg', index) } : clip)) };
}
