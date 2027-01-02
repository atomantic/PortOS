/**
 * Video Timeline — layered segment/lane model (schemaVersion 2).
 *
 * v1 projects persisted a single ordered `clips` array of `{ clipId, inSec,
 * outSec }`, so anything that wasn't a trimmed generated video clip (a held
 * still, a logo overlay, a music bed, a deliberate cross-fade) needed a
 * separate tool or a manual re-render. v2 replaces that with three lanes that
 * the browser preview and the ffmpeg export both read:
 *
 *   segments — the ordered video lane. Heterogeneous: `clip` (a trimmed
 *              entry from video history) or `still` (an image held for a
 *              duration). Each carries its own fade in/out and volume.
 *   overlays — free-floating image overlays positioned in project time and
 *              in normalized canvas space, with their own alpha fades.
 *   audio    — `{ clipVolume, tracks[] }`. `clipVolume` scales the video
 *              lane's own audio; each track places a library file at an
 *              absolute project time with offset/trim/fades.
 *
 * Assets are addressed as `{ assetKind, assetFile }` rather than a free path:
 * `assetKind` selects one of a fixed allowlist of `data/` subdirectories and
 * `assetFile` must be a plain basename, so `resolveAsset` can reuse the
 * shared top-level-entry predicate plus a resolved-prefix check rather than
 * trusting a stored path.
 *
 * `clips` stays on every persisted project as a DERIVED mirror of the video
 * lane's clip segments. It is never the source of truth once `segments`
 * exists — it is there so an install rolled back to a v1 build still renders
 * the video lane instead of seeing an empty project.
 */

import { existsSync } from 'node:fs';
import { join, resolve as resolvePath, sep } from 'node:path';
import { PATHS, isTopLevelEntryName } from '../../lib/fileUtils.js';
import { GALLERY_IMAGE_EXTENSIONS } from '../../lib/pathSafety.js';
import { ServerError } from '../../lib/errorHandler.js';
import { clamp } from '../../lib/vectorMath.js';
import { fitFades } from '../../lib/video/videoTimelineFades.js';
import { normalizeFilmLook, isFilmLookNeutral } from '../../lib/film/filmLook.js';
import { normalizeShotText } from '../../lib/film/shotText.js';
import { effectPlacementSchema, shotGlitchSchema, shotWipeSchema } from '../../lib/film/shotEffectsValidation.js';
import { CLIP_SPEED_FPS_RANGE, clipSpeedRate } from '../../lib/musicVideo/musicVideoLayers.js';
import { sceneCutEffect } from '../../lib/musicVideo/musicVideoCutEffects.js';
import { MUSIC_VIDEO_SHOT_GLITCH_LIMIT, MUSIC_VIDEO_TRANSITIONS } from '../../lib/musicVideo/musicVideoTransitions.js';
import { isValidVideoHistoryId } from '../../lib/video/videoHistoryReadValidation.js';
import { IMAGE_ASSET_KINDS, AUDIO_ASSET_KINDS, MAX_SEGMENTS, MAX_OVERLAYS, MAX_FADE_SEC, MAX_STILL_SEC, MAX_AUDIO_TRACK_SEC, MAX_VOLUME, MAX_HOLD_SEC, TRACK_LABEL_MAX, OVERLAY_PLACE, timelinePictureFields } from '../../lib/video/videoTimelineConstraints.js';
import { isAttachment, isPlacementId, placementFields, withoutDanglingAttachments } from '../../lib/video/videoTimelineAttachments.js';
export { IMAGE_ASSET_KINDS, AUDIO_ASSET_KINDS, MAX_SEGMENTS, MAX_OVERLAYS, MAX_FADE_SEC, MAX_STILL_SEC, MAX_VOLUME, MAX_HOLD_SEC, OVERLAY_PLACE } from '../../lib/video/videoTimelineConstraints.js';

export { fitFades } from '../../lib/video/videoTimelineFades.js';

// Additive fields (a segment's `filmLook`, cut effect, wipes and glitches, an entry's `placementId` and `attachment`)
// do not bump this: the version only changes when an older reader would misread the file. An older build ignores
// the field and renders the cut ungraded per shot; a v1 `clips`-only save that
// would drop a segment look is refused with SCHEMA_TOO_NEW (see updateProject).
// An older build plays an attached entry at its saved `startSec`, which is right; its next save pins it there.
export const TIMELINE_SCHEMA_VERSION = 2;

// A segment's own finishing, normalized: its Film Look (an explicit Clean look is
// kept so it opts that shot out of the film-wide look), the effect across its cut
// out, the wipes or glitches over its cuts and the glitches inside it (`atSec` from the
// segment's start, so they move with it). Absent or invalid fields are omitted.
const segmentFinish = (raw) => {
  const filmLook = normalizeFilmLook(raw?.filmLook);
  const textEffect = normalizeShotText(raw?.textEffect);
  return { ...(filmLook ? { filmLook } : {}), ...(textEffect ? { textEffect } : {}), ...timelinePictureFields(raw), ...segmentEffects(raw) };
};

/** A segment's cut effect, wipes, cut glitches and in-shot glitches alone, valid ones only (the render's input). */
export const segmentEffects = (raw) => {
  const out = {};
  const cutEffect = raw?.cutEffect ? sceneCutEffect({ cutEffect: raw.cutEffect }) : null;
  if (cutEffect) out.cutEffect = cutEffect;
  // Saved effects are read leniently: a save refuses an unknown key, but a stored one must not drop the effect.
  for (const side of ['transitionIn', 'transitionOut']) {
    if (!MUSIC_VIDEO_TRANSITIONS.includes(raw?.[side])) continue;
    out[side] = raw[side];
    const key = side + 'Placement';
    const value = raw[key] && effectPlacementSchema.strip().safeParse(raw[key]);
    if (value?.success) out[key] = value.data;
  }
  for (const side of ['wipeIn', 'wipeOut']) {
    if (!raw?.[side]) continue;
    const wipe = shotWipeSchema.strip().safeParse(raw[side]);
    if (wipe.success) out[side] = wipe.data;
  }
  const glitches = (Array.isArray(raw?.glitches) ? raw.glitches : [])
    .filter((glitch) => shotGlitchSchema.strip().safeParse(glitch).success).slice(0, MUSIC_VIDEO_SHOT_GLITCH_LIMIT);
  if (glitches.length) out.glitches = glitches;
  return out;
};

// Allowlisted `data/` subdirectories a timeline asset may come from. Anything
// not in this map is rejected before it can reach ffmpeg.
export const ASSET_ROOTS = {
  images: PATHS.images,
  'video-thumbnails': PATHS.videoThumbnails,
  audio: PATHS.audio,
  music: PATHS.music,
};

const bad = (message, context) => new ServerError(message, { status: 400, code: 'VALIDATION_ERROR', context });

/**
 * Resolve `{ assetKind, assetFile }` under its allowlisted root.
 *
 * `isTopLevelEntryName` rather than `safeUnder`: both refuse separators, but
 * `safeUnder` rejects any `..` SUBSTRING, which would turn a perfectly valid
 * gallery file like `my..render.png` into an unusable timeline asset. Naming a
 * single entry is what makes the `join` safe in the filesystem sense — with no
 * separator there is no intermediate component for a symlink to redirect — and
 * the resolved-prefix check below is the lexical backstop.
 */
export function assetPathFor(assetKind, assetFile) {
  const root = ASSET_ROOTS[assetKind];
  if (!root || !isTopLevelEntryName(assetFile)) return null;
  const full = resolvePath(join(root, assetFile));
  return full.startsWith(resolvePath(root) + sep) ? full : null;
}

/**
 * `assetPathFor` plus the caller's kind allowlist and an on-disk existence
 * check. Returns null — never a path outside the asset root.
 */
export function resolveAsset(assetKind, assetFile, { allowedKinds = null, requireExists = true } = {}) {
  if (allowedKinds && !allowedKinds.includes(assetKind)) return null;
  const full = assetPathFor(assetKind, assetFile);
  if (!full) return null;
  if (requireExists && !existsSync(full)) return null;
  return full;
}

// A clip segment's hold: seconds of its last frame appended after the trim; omitted when none, so a
// project without holds persists exactly what it always did.
const holdFields = (raw) => {
  const holdSec = clamp(num(raw?.holdSec, 0), 0, MAX_HOLD_SEC);
  return holdSec > 0 ? { holdSec } : {};
};

// An audio track's name for the editor; omitted when it has none.
const trackLabel = (raw) => {
  const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, TRACK_LABEL_MAX) : '';
  return label ? { label } : {};
};

// Hand-set playback speed (`speedFps` around 24 fps) and reverse play; omitted when default so untouched clips round-trip identically.
const clipTimingFields = (raw) => {
  const speed = Number.isInteger(raw?.speedFps)
    ? clamp(raw.speedFps, CLIP_SPEED_FPS_RANGE.min, CLIP_SPEED_FPS_RANGE.max)
    : 0;
  return { ...(speed !== 0 ? { speedFps: speed } : {}), ...(raw?.reverse === true ? { reverse: true } : {}) };
};

// Which placement this is and what it is attached to. A malformed link is refused, never dropped on the way to disk.
const validPlacement = (raw, label) => {
  if (raw.placementId != null && !isPlacementId(raw.placementId)) throw bad(`${label}: invalid placementId`);
  if (raw.attachment != null && !isAttachment(raw.attachment)) throw bad(`${label}: attachment needs a parentId and an offsetSec`);
  return placementFields(raw);
};

// Only overlays and audio tracks can be attached to a picture.
const segmentPlacement = (raw) => placementFields({ placementId: raw?.placementId });

const num = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

// Float slack for a fade pair that `fitFades` scaled to exactly the duration (its sum can exceed
// the duration by one ulp). Far below any frame, so a genuinely over-long pair is still refused.
const FADE_FIT_TOLERANCE_SEC = 1e-6;

// Fades are stored per segment/overlay/track and always land inside their
// own duration — a fade longer than the thing it fades produces an ffmpeg
// `fade` with a negative start time, which silently renders black.
const clampFades = (fadeInSec, fadeOutSec, duration, label) => {
  const fin = clamp(num(fadeInSec, 0), 0, MAX_FADE_SEC);
  const fout = clamp(num(fadeOutSec, 0), 0, MAX_FADE_SEC);
  // The editor fits fades with `fitFades`, whose scaled pair can sum to the duration plus one
  // float ulp. Refuse only a pair that really outlasts the segment, and store the fitted pair so
  // the saved value matches what the editor previews.
  if (fin + fout > duration + FADE_FIT_TOLERANCE_SEC) {
    throw bad(`${label}: fadeInSec + fadeOutSec (${(fin + fout).toFixed(2)}s) exceeds its duration (${duration.toFixed(2)}s)`);
  }
  return fitFades(fin, fout, duration);
};

// `data/images` also holds `*.metadata.json` sidecars, and `data/music` holds
// whatever the user dropped there. Without an extension gate those are
// acceptable asset references that only fail at render time as a bare
// `ffmpeg exit 1`; refusing them here turns that into a 400 naming the field.
const IMAGE_EXTENSIONS = [...GALLERY_IMAGE_EXTENSIONS, '.bmp'];
const AUDIO_EXTENSIONS = ['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus'];
const EXTENSIONS_BY_KIND = {
  images: IMAGE_EXTENSIONS,
  'video-thumbnails': IMAGE_EXTENSIONS,
  audio: AUDIO_EXTENSIONS,
  music: AUDIO_EXTENSIONS,
};

const assetFields = (raw, allowedKinds, label) => {
  const assetKind = String(raw.assetKind || '').trim();
  if (!allowedKinds.includes(assetKind)) {
    throw bad(`${label}: assetKind must be one of ${allowedKinds.join(', ')}`);
  }
  const assetFile = String(raw.assetFile || '').trim();
  // Containment is re-checked at render time against the live filesystem;
  // this is the persist-time shape guard so a traversal string never lands
  // in the project file at all.
  if (!assetPathFor(assetKind, assetFile)) {
    throw bad(`${label}: assetFile must be a plain filename inside data/${assetKind}`);
  }
  const extensions = EXTENSIONS_BY_KIND[assetKind];
  if (!extensions.some((ext) => assetFile.toLowerCase().endsWith(ext))) {
    throw bad(`${label}: assetFile must be one of ${extensions.join(', ')}`);
  }
  return { assetKind, assetFile };
};

const validateClipSegment = (raw, label) => {
  const clipId = String(raw.clipId || '').trim();
  // Same history-id contract as the route schema (uploads and Runway Creative
  // imports are `upload-<hex8>`, not UUIDs), so a peer-authored or v1 payload
  // that skips the HTTP edge is held to the identical rule.
  if (!isValidVideoHistoryId(clipId)) throw bad(`${label}: invalid clipId`);
  const inSec = num(raw.inSec, NaN);
  const outSec = num(raw.outSec, NaN);
  if (!Number.isFinite(inSec) || !Number.isFinite(outSec) || inSec < 0 || outSec <= inSec) {
    throw bad(`${label}: inSec/outSec invalid (need 0 ≤ inSec < outSec)`);
  }
  const hold = holdFields(raw);
  const timing = clipTimingFields(raw);
  const rate = clipSpeedRate(timing);
  const { fadeInSec, fadeOutSec } = clampFades(raw.fadeInSec, raw.fadeOutSec, (outSec - inSec) / rate + (hold.holdSec ?? 0), label);
  return {
    type: 'clip',
    clipId,
    inSec,
    outSec,
    ...hold,
    ...timing,
    fadeInSec,
    fadeOutSec,
    volume: clamp(num(raw.volume, 1), 0, MAX_VOLUME),
    ...segmentFinish(raw),
    ...validPlacement({ placementId: raw.placementId }, label),
  };
};

const validateStillSegment = (raw, label) => {
  const { assetKind, assetFile } = assetFields(raw, IMAGE_ASSET_KINDS, label);
  const durationSec = num(raw.durationSec, NaN);
  if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > MAX_STILL_SEC) {
    throw bad(`${label}: durationSec must be in (0, ${MAX_STILL_SEC}]`);
  }
  const { fadeInSec, fadeOutSec } = clampFades(raw.fadeInSec, raw.fadeOutSec, durationSec, label);
  return { type: 'still', assetKind, assetFile, durationSec, fadeInSec, fadeOutSec, ...segmentFinish(raw), ...validPlacement({ placementId: raw.placementId }, label) };
};

/**
 * Validate the ordered video lane. Accepts the v1 shape too — an entry with
 * no `type` but a `clipId` is a legacy clip — so a client that hasn't been
 * updated (or a project loaded from a v1 file) round-trips unchanged.
 */
export function validateSegments(raw) {
  if (!Array.isArray(raw)) throw bad('segments must be an array');
  if (raw.length > MAX_SEGMENTS) throw bad(`segments: at most ${MAX_SEGMENTS} entries`);
  return raw.map((entry, idx) => {
    const label = `Segment ${idx}`;
    if (!entry || typeof entry !== 'object') throw bad(`${label}: must be an object`);
    const type = entry.type || (entry.clipId ? 'clip' : null);
    if (type === 'clip') return validateClipSegment(entry, label);
    if (type === 'still') return validateStillSegment(entry, label);
    throw bad(`${label}: unknown segment type "${entry.type}" (expected clip or still)`);
  });
}

export function validateOverlays(raw) {
  if (!Array.isArray(raw)) throw bad('overlays must be an array');
  if (raw.length > MAX_OVERLAYS) throw bad(`overlays: at most ${MAX_OVERLAYS} entries`);
  return raw.map((entry, idx) => {
    const label = `Overlay ${idx}`;
    if (!entry || typeof entry !== 'object') throw bad(`${label}: must be an object`);
    const { assetKind, assetFile } = assetFields(entry, IMAGE_ASSET_KINDS, label);
    const startSec = Math.max(0, num(entry.startSec, 0));
    const durationSec = num(entry.durationSec, NaN);
    if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > MAX_STILL_SEC) {
      throw bad(`${label}: durationSec must be in (0, ${MAX_STILL_SEC}]`);
    }
    const { fadeInSec, fadeOutSec } = clampFades(entry.fadeInSec, entry.fadeOutSec, durationSec, label);
    return {
      type: 'image',
      assetKind,
      assetFile,
      startSec,
      durationSec,
      // Normalized to the canonical canvas so an overlay keeps its placement
      // when the project's canonical dimensions change (a different first
      // clip). Slight overscan is allowed so a graphic can bleed off-frame.
      x: clamp(num(entry.x, 0), OVERLAY_PLACE.min, OVERLAY_PLACE.max),
      y: clamp(num(entry.y, 0), OVERLAY_PLACE.min, OVERLAY_PLACE.max),
      width: clamp(num(entry.width, 0.25), 0.01, 4),
      opacity: clamp(num(entry.opacity, 1), 0, 1),
      fadeInSec,
      fadeOutSec,
      ...validPlacement(entry, label),
    };
  });
}

export function validateAudio(raw) {
  if (raw == null) return defaultAudio();
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('audio must be an object');
  const rawTracks = raw.tracks == null ? [] : raw.tracks;
  if (!Array.isArray(rawTracks)) throw bad('audio.tracks must be an array');
  const tracks = rawTracks.map((entry, idx) => {
    const label = `Audio track ${idx}`;
    if (!entry || typeof entry !== 'object') throw bad(`${label}: must be an object`);
    const { assetKind, assetFile } = assetFields(entry, AUDIO_ASSET_KINDS, label);
    const durationSec = num(entry.durationSec, NaN);
    if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > MAX_AUDIO_TRACK_SEC) {
      throw bad(`${label}: durationSec must be in (0, ${MAX_AUDIO_TRACK_SEC}]`);
    }
    const { fadeInSec, fadeOutSec } = clampFades(entry.fadeInSec, entry.fadeOutSec, durationSec, label);
    return {
      assetKind,
      assetFile,
      ...trackLabel(entry),
      startSec: Math.max(0, num(entry.startSec, 0)),
      offsetSec: Math.max(0, num(entry.offsetSec, 0)),
      durationSec,
      volume: clamp(num(entry.volume, 1), 0, MAX_VOLUME),
      fadeInSec,
      fadeOutSec,
      ...validPlacement(entry, label),
    };
  });
  return { clipVolume: clamp(num(raw.clipVolume, 1), 0, MAX_VOLUME), tracks };
}

export const defaultAudio = () => ({ clipVolume: 1, tracks: [] });

/**
 * The `clips` mirror written alongside `segments`. Only clip segments survive
 * — a v1 build has no way to render a still, and emitting a placeholder entry
 * would make it render the wrong source.
 */
export const deriveLegacyClips = (segments) => segments
  .filter((s) => s.type === 'clip')
  .map((s) => ({ clipId: s.clipId, inSec: s.inSec, outSec: s.outSec }));

const parseLegacyMirror = (storedClips) => storedClips
  .filter((c) => c && typeof c === 'object')
  .map((c) => ({ clipId: String(c.clipId || ''), inSec: Math.max(0, num(c.inSec, 0)), outSec: num(c.outSec, NaN) }))
  .filter((c) => c.clipId && Number.isFinite(c.outSec) && c.outSec > c.inSec);

const sameMirror = (a, b) => a.length === b.length
  && a.every((c, i) => c.clipId === b[i].clipId && c.inSec === b[i].inSec && c.outSec === b[i].outSec);

/**
 * Reconcile a stored `clips` mirror that no longer matches its lane.
 *
 * v2 rebuilds the mirror on every write, so a divergence can only come from a
 * v1 build editing the project after a rollback: that build knows only `clips`
 * and leaves `segments` untouched, so trusting `segments` would silently
 * discard the user's legacy edits. Take the mirror as the authority for order
 * and trims, carrying each clip's prior attributes across from the segment
 * that still matches it by id (matched in order, so a clip used twice keeps
 * both of its treatments).
 *
 * A lane holding STILLS is the one unreconcilable case — a v1 mirror cannot
 * represent them, so honouring it would delete work the old build never saw.
 * The lane wins there and the mirror is rebuilt.
 */
const reconcileMirrorLane = (segments, storedClips, buildSegment) => {
  if (!Array.isArray(storedClips)) return segments;
  if (segments.some((s) => s.type !== 'clip')) return segments;
  const mirror = parseLegacyMirror(storedClips);
  if (sameMirror(segments, mirror)) return segments;

  const priorById = new Map();
  for (const s of segments) {
    if (!priorById.has(s.clipId)) priorById.set(s.clipId, []);
    priorById.get(s.clipId).push(s);
  }
  return mirror.map((c) => buildSegment(c, priorById.get(c.clipId)?.shift()));
};

const reconcileLegacyMirror = (segments, storedClips) => reconcileMirrorLane(segments, storedClips, (c, prior) => {
  // The v1 build may have SHORTENED this clip; a fade pair sized against the
  // old trim would then be longer than the segment, which validateSegments
  // refuses — leaving the layered editor unable to save until the user
  // repaired it by hand.
  const hold = holdFields(prior);
  const timing = clipTimingFields(prior);
  const fades = fitFades(prior?.fadeInSec, prior?.fadeOutSec, (c.outSec - c.inSec) / clipSpeedRate(timing) + (hold.holdSec ?? 0));
  return { type: 'clip', ...c, ...hold, ...timing, volume: prior?.volume ?? 1, ...fades, ...segmentFinish(prior), ...segmentPlacement(prior) };
});

/**
 * Upgrade a persisted project to the v2 lane shape in memory. Idempotent, and
 * tolerant of a hand-edited file: a non-array `clips`/`segments`/`overlays`
 * degrades to empty rather than throwing, because this runs on every read.
 *
 * A v1 project (no `segments`) has its `clips` promoted to clip segments. A
 * v2 project keeps `segments` as the source of truth and REBUILDS the `clips`
 * mirror, so a stale mirror written by an older build can never resurrect a
 * removed segment.
 */
export function normalizeProject(project) {
  if (!project || typeof project !== 'object') return project;
  const legacyClips = Array.isArray(project.clips) ? project.clips : [];
  const rawSegments = Array.isArray(project.segments)
    ? project.segments
    : legacyClips.map((c) => ({ type: 'clip', ...c }));

  const coerced = rawSegments.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const type = entry.type || (entry.clipId ? 'clip' : null);
    if (type === 'clip') {
      const inSec = Math.max(0, num(entry.inSec, 0));
      const outSec = num(entry.outSec, NaN);
      if (!Number.isFinite(outSec) || outSec <= inSec) return [];
      return [{
        type: 'clip',
        clipId: String(entry.clipId || ''),
        inSec,
        outSec,
        ...holdFields(entry),
        ...clipTimingFields(entry),
        fadeInSec: clamp(num(entry.fadeInSec, 0), 0, MAX_FADE_SEC),
        fadeOutSec: clamp(num(entry.fadeOutSec, 0), 0, MAX_FADE_SEC),
        volume: clamp(num(entry.volume, 1), 0, MAX_VOLUME),
        ...segmentFinish(entry),
        ...segmentPlacement(entry),
      }];
    }
    if (type === 'still') {
      const durationSec = num(entry.durationSec, NaN);
      if (!Number.isFinite(durationSec) || durationSec <= 0) return [];
      return [{
        type: 'still',
        assetKind: String(entry.assetKind || ''),
        assetFile: String(entry.assetFile || ''),
        durationSec,
        fadeInSec: clamp(num(entry.fadeInSec, 0), 0, MAX_FADE_SEC),
        fadeOutSec: clamp(num(entry.fadeOutSec, 0), 0, MAX_FADE_SEC),
        ...segmentFinish(entry),
        ...segmentPlacement(entry),
      }];
    }
    return [];
  });

  // A stored mirror that diverges from the lane means a rolled-back v1 build
  // edited this project; that edit is newer than the lane it never touched.
  const segments = Array.isArray(project.segments)
    ? reconcileLegacyMirror(coerced, project.clips)
    : coerced;

  const overlays = Array.isArray(project.overlays)
    ? project.overlays.filter((o) => o && typeof o === 'object').map((o) => ({
      type: 'image',
      assetKind: String(o.assetKind || ''),
      assetFile: String(o.assetFile || ''),
      startSec: Math.max(0, num(o.startSec, 0)),
      durationSec: Math.max(0, num(o.durationSec, 0)),
      x: clamp(num(o.x, 0), OVERLAY_PLACE.min, OVERLAY_PLACE.max),
      y: clamp(num(o.y, 0), OVERLAY_PLACE.min, OVERLAY_PLACE.max),
      width: clamp(num(o.width, 0.25), 0.01, 4),
      opacity: clamp(num(o.opacity, 1), 0, 1),
      fadeInSec: clamp(num(o.fadeInSec, 0), 0, MAX_FADE_SEC),
      fadeOutSec: clamp(num(o.fadeOutSec, 0), 0, MAX_FADE_SEC),
      ...placementFields(o),
    })).filter((o) => o.durationSec > 0)
    : [];

  const rawAudio = project.audio && typeof project.audio === 'object' && !Array.isArray(project.audio)
    ? project.audio
    : {};
  const audio = {
    clipVolume: clamp(num(rawAudio.clipVolume, 1), 0, MAX_VOLUME),
    tracks: Array.isArray(rawAudio.tracks)
      ? rawAudio.tracks.filter((t) => t && typeof t === 'object').map((t) => ({
        assetKind: String(t.assetKind || ''),
        assetFile: String(t.assetFile || ''),
        ...trackLabel(t),
        startSec: Math.max(0, num(t.startSec, 0)),
        offsetSec: Math.max(0, num(t.offsetSec, 0)),
        durationSec: Math.max(0, num(t.durationSec, 0)),
        volume: clamp(num(t.volume, 1), 0, MAX_VOLUME),
        fadeInSec: clamp(num(t.fadeInSec, 0), 0, MAX_FADE_SEC),
        fadeOutSec: clamp(num(t.fadeOutSec, 0), 0, MAX_FADE_SEC),
        ...placementFields(t),
      })).filter((t) => t.durationSec > 0)
      : [],
  };

  // Ids are never minted here: a read would answer other ones each time. The first save of a lane does (placements.js).
  // A rolled-back build can have removed a picture that something was attached to. That entry keeps its time.
  return {
    ...project,
    schemaVersion: TIMELINE_SCHEMA_VERSION,
    ...withoutDanglingAttachments({ segments, overlays, audio }),
    clips: deriveLegacyClips(segments),
  };
}

/** Project-time duration of the video lane. */
export const segmentDuration = (segment) => (segment.type === 'still'
  ? segment.durationSec
  : Math.max(0, segment.outSec - segment.inSec) / clipSpeedRate(segment) + (segment.holdSec || 0));

const coerceSummaryLane = (project) => {
  const hasSegments = Array.isArray(project.segments);
  const rawLane = hasSegments
    ? project.segments
    : (Array.isArray(project.clips) ? project.clips : []);
  const coerced = [];
  for (const entry of rawLane) {
    if (!entry || typeof entry !== 'object') continue;
    const type = entry.type || (hasSegments ? (entry.clipId ? 'clip' : null) : 'clip');
    if (type === 'clip') {
      const inSec = Math.max(0, num(entry.inSec, 0));
      const outSec = num(entry.outSec, NaN);
      if (!Number.isFinite(outSec) || outSec <= inSec) continue;
      coerced.push({
        type: 'clip',
        clipId: String(entry.clipId || ''),
        inSec,
        outSec,
        ...holdFields(entry),
        ...clipTimingFields(entry),
      });
    } else if (type === 'still') {
      const durationSec = num(entry.durationSec, NaN);
      if (!Number.isFinite(durationSec) || durationSec <= 0) continue;
      coerced.push({
        type: 'still',
        assetKind: String(entry.assetKind || ''),
        assetFile: String(entry.assetFile || ''),
        durationSec,
      });
    }
  }
  return hasSegments
    ? reconcileMirrorLane(coerced, project.clips, (c, prior) => ({
      type: 'clip',
      ...c,
      ...holdFields(prior),
      ...clipTimingFields(prior),
    }))
    : coerced;
};

/**
 * Lightweight card projection for index views (`GET /api/video-timeline/projects?view=summary`).
 * Reconciles diverged legacy `clips` mirrors on clip-only lanes (matching `normalizeProject`),
 * while skipping overlay/audio parsing, per-segment effects, fade fitting, and `deriveLegacyClips()`.
 *
 * Cover-candidate order contract:
 * - Still before any clip → `firstClipId: null`, `firstStill` set (no clip history lookup needed).
 * - Clip before any still → `firstClipId` set, plus `firstStill` set to the first valid still (if any)
 *   so the client can fall back to the still when the clip's thumbnail is missing.
 */
export function summarizeProject(project) {
  if (!project || typeof project !== 'object') return project;
  const lane = coerceSummaryLane(project);

  let blockCount = 0;
  let totalSec = 0;
  let firstClipId = null;
  let firstStill = null;

  for (const segment of lane) {
    blockCount += 1;
    totalSec += segmentDuration(segment);
    if (segment.type === 'clip') {
      if (!firstClipId && !firstStill && segment.clipId) firstClipId = segment.clipId;
    } else if (!firstStill && IMAGE_ASSET_KINDS.includes(segment.assetKind) && segment.assetFile) {
      firstStill = { assetKind: segment.assetKind, assetFile: segment.assetFile };
    }
  }

  return {
    id: project.id,
    name: project.name,
    ...(project.createdAt !== undefined ? { createdAt: project.createdAt } : {}),
    ...(project.updatedAt !== undefined ? { updatedAt: project.updatedAt } : {}),
    ...(project.source?.kind === 'film' && { filmWorkId: project.source.workId, filmChapterId: project.source.chapterId, managed: !!project.source.managed, independent: !!project.source.independent }),
    blockCount,
    totalSec,
    firstClipId,
    firstStill,
  };
}

/**
 * The `{ filmLook, scenes }` shape the film-look pass reads, built from the
 * RESOLVED video lane so each segment's own look sits on that segment's current
 * start/end — trims, reorders and deletes move the looks with their pictures.
 * `cutSecs` is where the render cuts, on whole frames: the lane's start, then each
 * segment's end. The pass starts a look on the first frame at or after its time, so
 * an unrounded one could miss its own first frame.
 * A project with no segment looks (saved before they existed, or never graded
 * per shot) keeps its stored `finishing.scenes` windows untouched.
 */
export function timelineFinishing(project, resolvedSegments, cutSecs) {
  const finishing = project?.finishing ?? null;
  const stored = project?.segments || [];
  if (!stored.some((segment) => segment.filmLook || segment.textEffect)) return finishing;
  const scenes = [];
  for (const [at, resolved] of resolvedSegments.entries()) {
    // `index` points back at the stored segment this resolved entry came from.
    const { filmLook, textEffect } = stored[resolved.index] ?? {};
    if (filmLook || textEffect) {
      scenes.push({ startSec: cutSecs[at], endSec: cutSecs[at + 1], ...(filmLook ? { filmLook } : {}), ...(textEffect ? { textEffect } : {}) });
    }
  }
  return { filmLook: isFilmLookNeutral(finishing?.filmLook) ? null : finishing.filmLook, scenes };
}
