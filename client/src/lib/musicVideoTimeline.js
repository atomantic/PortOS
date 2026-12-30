/** Layout and editing of a Film or Music Video on the picture clock, with song-relative lyric and waveform helpers. */
import { PRE_MUSIC_DURATION_RANGE, isPreMusicShot } from '../../../server/lib/musicVideo/musicVideoColdOpen.js';
import { ENDING_PART_LABELS, endingParts } from '../../../server/lib/musicVideo/musicVideoEnding.js';
import { round3 } from '../../../server/lib/primitives/roundNumber.js';

/** The closest zoom: at the render's 24 fps a frame is 10 px wide, enough to place a cut on one. */
export const TIMELINE_MAX_PX_PER_SEC = 240;
/** One zoom step (a button press). */
export const TIMELINE_ZOOM_STEP = 1.5;

/** The generated ending follows the editable cut. Its blocks are relative to the end of the picture. */
export function timelineEnding(project) {
  const tail = endingParts(project).map((part) => ({
    kind: part.kind, label: ENDING_PART_LABELS[part.kind], startSec: part.startSec, endSec: round3(part.startSec + part.durationSec),
  }));
  return { tail, endingSec: tail.at(-1)?.endSec ?? 0 };
}

/** The zoom at which the whole timeline fits `widthPx`; never closer than the closest zoom. */
export const fitPxPerSec = (widthPx, durationSec) => Math.min(TIMELINE_MAX_PX_PER_SEC, Math.max(0.5, widthPx / Math.max(durationSec, 1)));

/** `pxPerSec` kept between the fit zoom (the whole cut in view) and the closest zoom. */
export const clampPxPerSec = (pxPerSec, fit) => Math.min(TIMELINE_MAX_PX_PER_SEC, Math.max(fit, pxPerSec));

const RULER_STEPS_SEC = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];

/** The ruler's label interval at this zoom: the smallest round step whose labels sit at least `minPx` apart. */
export const rulerStepSec = (pxPerSec, minPx = 64) => RULER_STEPS_SEC.find((step) => step * pxPerSec >= minPx) ?? RULER_STEPS_SEC[RULER_STEPS_SEC.length - 1];

/** The ruler's label times from 0 through the timeline's end. */
export function rulerTicks(durationSec, stepSec) {
  return Array.from({ length: Math.floor(durationSec / stepSec + 1e-6) + 1 }, (_, i) => Math.round(i * stepSec * 1000) / 1000);
}

// A cue with no explicit end runs to the next cue (capped): the same reading the planner uses.
const OPEN_CUE_MAX_SEC = 8;

/** Timed lyric lines as spans `{ id, text, startSec, endSec }` in song order (#8964). */
export function lyricSpans(cues) {
  const timed = (Array.isArray(cues) ? cues : [])
    .filter((c) => typeof c?.startSec === 'number' && c.text)
    .slice()
    .sort((a, b) => a.startSec - b.startSec);
  return timed.map((c, i) => {
    const next = timed[i + 1];
    const openEnd = Math.min(c.startSec + OPEN_CUE_MAX_SEC, next ? next.startSec : Infinity);
    return { id: c.id || `cue-${i}`, text: c.text, startSec: c.startSec, endSec: typeof c.endSec === 'number' && c.endSec > c.startSec ? c.endSec : openEnd };
  });
}

/** The shot on screen at film time `t` (the last one that has started), or null before the first. */
export function timelineShotAt(shots, t) {
  let current = null;
  for (const shot of shots) {
    if (shot.startSec <= t + 1e-3) current = shot; else break;
  }
  return current;
}

/** The shortest a dragged cut may leave a shot: the server's own floor for a moved cut. */
const TIMELINE_MIN_SHOT_SEC = 0.1;
const CUT_FPS = 24;
const JOINED_SEC = 1e-3;

/**
 * The cuts a director can drag, in film order. Every shot has its out-point
 * (`edge: 'end'`): moving it also moves the next shot's start, so the two stay
 * joined. A shot with nothing joined before it (the first, or one after a gap)
 * also has its in-point (`edge: 'start'`), which moves the previous shot's end
 * the same way. Each cut carries the range it may move in (`minSec`..`maxSec`),
 * leaving both shots at least `TIMELINE_MIN_SHOT_SEC`. Opening shots obey their
 * own duration bounds and their last out-point moves the whole song.
 */
export function timelineCuts(shots, durationSec) {
  const cuts = [];
  shots.forEach((shot, i) => {
    const prev = shots[i - 1];
    const next = shots[i + 1];
    if (isPreMusicShot(shot.scene)) {
      const { min, max } = PRE_MUSIC_DURATION_RANGE;
      const movesSong = !isPreMusicShot(next?.scene);
      cuts.push({ id: `${shot.sceneId}:end`, sceneId: shot.sceneId, index: i, edge: 'end', t: shot.endSec, movesSong,
        minSec: round3(Math.max(shot.startSec + min, movesSong ? 0 : next.endSec - max)),
        maxSec: round3(Math.min(shot.startSec + max, movesSong ? Infinity : next.endSec - min)) });
      return;
    }
    if (!prev || Math.abs(prev.endSec - shot.startSec) > JOINED_SEC) {
      cuts.push({ id: `${shot.sceneId}:start`, sceneId: shot.sceneId, index: i, edge: 'start', t: shot.startSec,
        minSec: isPreMusicShot(prev?.scene) ? prev.endSec : prev ? prev.startSec + TIMELINE_MIN_SHOT_SEC : 0,
        maxSec: shot.endSec - TIMELINE_MIN_SHOT_SEC });
    }
    cuts.push({ id: `${shot.sceneId}:end`, sceneId: shot.sceneId, index: i, edge: 'end', t: shot.endSec,
      minSec: shot.startSec + TIMELINE_MIN_SHOT_SEC, maxSec: next ? next.endSec - TIMELINE_MIN_SHOT_SEC : Math.max(durationSec, shot.endSec) });
  });
  return cuts;
}

/**
 * Where a dragged cut lands: on the render's 24 fps frame grid, pulled onto a
 * snap point (a beat, a section edge, a lyric line) within `toleranceSec`, and
 * kept inside the cut's range. Returns `{ t, snapped }`.
 */
export function snapCutTime(t, cut, points = [], toleranceSec = 0) {
  const clamp = (value) => Math.min(Math.max(value, cut.minSec), cut.maxSec);
  let nearest = null;
  // The moving song carries its own snap points, so snapping the cue to them would trap it.
  for (const point of cut.movesSong ? [] : points) {
    const distance = Math.abs(point - t);
    if (distance <= toleranceSec && point >= cut.minSec && point <= cut.maxSec && (nearest == null || distance < Math.abs(nearest - t))) nearest = point;
  }
  if (nearest != null) return { t: round3(nearest), snapped: true };
  return { t: round3(clamp(Math.round(clamp(t) * CUT_FPS) / CUT_FPS)), snapped: false };
}

/** The shots as they would sit with `cut` moved to `t`: its shot and the one joined across it. */
export function shotsWithCutAt(shots, cut, t) {
  if (!cut) return shots;
  return shots.map((shot, i) => {
    if (cut.edge === 'end') {
      if (i === cut.index) return { ...shot, endSec: t };
      if (cut.movesSong && i > cut.index) {
        const delta = t - cut.t;
        return { ...shot, startSec: round3(shot.startSec + delta), endSec: round3(shot.endSec + delta) };
      }
      if (i === cut.index + 1) return { ...shot, startSec: t };
    } else {
      if (i === cut.index) return { ...shot, startSec: t };
      if (i === cut.index - 1 && !isPreMusicShot(shot.scene)) return { ...shot, endSec: t };
    }
    return shot;
  });
}

/** Moving a shot across the music cue would change its timing and audio settings. */
export function canReorderShot(shots, fromIndex, toIndex) {
  return fromIndex !== toIndex && !!shots[fromIndex] && !!shots[toIndex]
    && isPreMusicShot(shots[fromIndex].scene) === isPreMusicShot(shots[toIndex].scene);
}

/** Board ids after a move in film order, leaving untimed shots in place. Null when nothing moves. */
export function reorderedSceneIds(scenes, shots, fromIndex, toIndex) {
  if (!canReorderShot(shots, fromIndex, toIndex)) return null;
  const order = shots.map((shot) => shot.sceneId);
  const [moved] = order.splice(fromIndex, 1);
  order.splice(toIndex, 0, moved);
  const ids = (scenes || []).map((scene) => scene.sceneId);
  // Each timeline shot's place on the board, in film order: the moved shots fill the same places.
  const places = shots.map((shot) => ids.indexOf(shot.sceneId));
  places.forEach((place, k) => { ids[place] = order[k]; });
  return ids;
}

/**
 * Where a split at film time `t` cuts: `{ sceneId, atSec }` with `atSec` on a
 * 24 fps frame, or null when no shot runs there or either piece would be
 * shorter than its allowed duration.
 */
export function timelineSplitAt(shots, t) {
  const shot = timelineShotAt(shots, t);
  if (!shot || !Number.isFinite(t)) return null;
  const atSec = Math.round(Math.round(t * 24) / 24 * 1000) / 1000;
  const minSec = isPreMusicShot(shot.scene) ? PRE_MUSIC_DURATION_RANGE.min : TIMELINE_MIN_SHOT_SEC;
  if (round3(atSec - shot.startSec) < minSec || round3(shot.endSec - atSec) < minSec) return null;
  return { sceneId: shot.sceneId, atSec };
}

/**
 * The song's loudness (`audioAnalysis.features.envelopes`: `{ fps, rms }`) as
 * an SVG path in song seconds across and 0..1 down, mirrored about the middle
 * like an editor's waveform; each of at most `maxPoints` columns keeps the
 * loudest sample in it. Null when the song has no loudness track.
 */
export function waveformPath(envelopes, maxPoints = 1500) {
  const rms = envelopes?.rms;
  const fps = envelopes?.fps;
  if (!Array.isArray(rms) || !rms.length || !(fps > 0)) return null;
  const per = Math.max(1, Math.ceil(rms.length / maxPoints));
  const columns = [];
  for (let i = 0; i < rms.length; i += per) {
    let peak = 0;
    for (let j = i; j < Math.min(rms.length, i + per); j++) peak = Math.max(peak, rms[j] || 0);
    columns.push([i / fps, peak]);
  }
  columns.push([rms.length / fps, 0]);
  const n = (v) => Math.round(v * 1000) / 1000;
  const top = columns.map(([x, v]) => `${n(x)} ${n(0.5 - v / 2)}`);
  const bottom = columns.slice().reverse().map(([x, v]) => `${n(x)} ${n(0.5 + v / 2)}`);
  return `M0 0.5L${top.join('L')}L${bottom.join('L')}Z`;
}
