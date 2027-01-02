// The one rule for what keeps its place in film time when the cut between two Film shots moves: their pictures, text and glitches (#28326), one frame move over both (#28325), the sound cues placed at them (#28563), and their 3D blocking (#28669).

import { MUSIC_VIDEO_TRANSITION_STYLES } from '../../musicVideo/musicVideoTransitions.js';
import { clipSpeedRate } from '../../musicVideo/musicVideoLayers.js';
import { isWholeShotSignal } from '../../musicVideo/signalTuning.js';
import { round3 } from '../../primitives/roundNumber.js';
import { rolledFramings } from '../filmFrame.js';
import { filmDefaultTake, stableFilmShotIds } from '../filmScript.js';
import { applyShotPatch } from '../shotFinishing.js';
import { SHOT_TEXT_LIMITS } from '../shotText.js';

// The cut refuses a held clip that starts within 0.05 s of its take's end. One millisecond more keeps rounding off that edge.
const HELD_START_MARGIN_SEC = 0.051;
// Less of a glitch than this paints no frame of its own.
const MIN_GLITCH_SEC = 1 / 48;

// `entry`'s clip start `shotSec` later. It cannot be before the take's first frame, and a held take needs a frame left to
// hold (`takeSec` is the take's length, when known). `lost` when the picture could not keep its place.
function movedClipStart({ clipStartSec = 0, speedFps, holdLastFrame }, shotSec, takeSec) {
  const wanted = round3(clipStartSec + shotSec * clipSpeedRate({ speedFps }));
  const latest = holdLastFrame && takeSec > 0 ? Math.max(clipStartSec, round3(takeSec - HELD_START_MARGIN_SEC), 0) : Infinity;
  const next = Math.min(latest, Math.max(0, wanted));
  return { patch: { clipStartSec: next }, lost: next === wanted ? [] : ['clip'] };
}

// The glitch `delta` seconds earlier in its shot, or null when all of it falls before the shot's new start. Repeats that
// start before it are dropped while a later one remains, so the ones left keep their own times. A last one that the new
// start cuts into is shortened, so it still ends when it did.
export function earlierGlitch(glitch, delta) {
  if (isWholeShotSignal(glitch)) return glitch;
  const every = glitch.count > 1 && glitch.everySec > 0 ? glitch.everySec : 0;
  const count = every ? glitch.count : 1;
  const length = glitch.lengthSec || (MUSIC_VIDEO_TRANSITION_STYLES[glitch.style]?.frames.length ?? 1) / 24;
  if (delta > 0 && glitch.atSec + (count - 1) * every + length - delta < MIN_GLITCH_SEC) return null;
  const passed = every ? Math.min(count - 1, Math.max(0, Math.ceil((delta - glitch.atSec) / every - 1e-6))) : 0;
  const atSec = round3(glitch.atSec + passed * every - delta);
  return {
    ...glitch,
    atSec: Math.max(0, atSec),
    ...(passed ? { count: count - passed } : {}),
    ...(atSec < 0 ? { lengthSec: round3(length + atSec) } : {}),
  };
}

// Text keeps its start and end in film time. Without a start time it shows from the shot's start, so only its end moves.
// Text with less than its shortest window left is hidden, which keeps its words.
export function earlierText(effect, delta) {
  const timedStart = effect.startSec > 0;
  const timedEnd = effect.endSec != null;
  if (!timedStart && !timedEnd) return effect;
  const startSec = timedStart ? Math.max(0, round3(effect.startSec - delta)) : 0;
  const ended = timedEnd && delta > 0 && round3(effect.endSec - delta) < SHOT_TEXT_LIMITS.windowMin;
  return {
    ...effect,
    ...(timedStart ? { startSec } : {}),
    ...(timedEnd ? { endSec: Math.max(0, round3(effect.endSec - delta)) } : {}),
    ...(ended ? { hidden: true } : {}),
  };
}

/**
 * The patch for the shot after the cut, whose start moves `delta` seconds (negative is earlier). `video`: it plays a clip
 * of `takeSec` seconds. `lost` names what could not be kept: 'clip', 'text', 'glitch'.
 */
export function rolledStartPatch(entry = {}, delta, { video = false, takeSec } = {}) {
  // A reversed clip counts its window from the shot's end, which does not move.
  const clip = video && !entry.reverse ? movedClipStart(entry, delta, takeSec) : { patch: {}, lost: [] };
  const glitches = entry.glitches?.map((glitch) => earlierGlitch(glitch, delta));
  const textEffect = entry.textEffect && earlierText(entry.textEffect, delta);
  const lostGlitch = glitches?.some((glitch, index) => !glitch || glitch.count !== entry.glitches[index].count);
  return {
    patch: {
      ...clip.patch,
      ...(glitches ? { glitches: glitches.filter(Boolean) } : {}),
      ...(textEffect ? { textEffect } : {}),
    },
    lost: [...clip.lost, ...(textEffect?.hidden && !entry.textEffect.hidden ? ['text'] : []), ...(lostGlitch ? ['glitch'] : [])],
  };
}

/** The same for the shot before the cut: only a reversed clip moves, because it counts its window from the end that moved. */
export const rolledEndPatch = (entry = {}, delta, { video = false, takeSec } = {}) => (
  video && entry.reverse ? movedClipStart(entry, -delta, takeSec) : { patch: {}, lost: [] }
);

/**
 * The cuts that moved between `before` and `after`, one script's shots around an edit that only moves cuts:
 * `{ shotId, delta, previousId }` for each shot that now starts `delta` seconds later.
 */
export const movedCuts = (before, after) => after.flatMap(({ sceneId, startSec }, index) => {
  const delta = round3(startSec - before[index].startSec);
  return delta ? [{ shotId: sceneId, delta, previousId: after[index - 1].sceneId }] : [];
});

/**
 * How each shot has to keep its 3D blocking at its film time between the scripts `before` and `after`, as `retimeFilmPreviz`
 * (filmPreviz.js) takes it: `{ shotId, startDelta, oldLengthSec, newLengthSec }` for each shot whose start or end moved. Both are a
 * script's shots, `{ sceneId, startSec, endSec }`, with any edits between them.
 *
 * Shots that changed places moved whole, with their blocking, and so did a shot that starts later because the film grew before it.
 */
export function blockingRetimes(before, after) {
  const stable = stableFilmShotIds(after);
  const was = new Map(before.map((scene) => [scene.sceneId, scene]));
  const shared = after.filter(({ sceneId }) => stable.has(sceneId) && was.has(sceneId));
  const ids = new Set(shared.map(({ sceneId }) => sceneId));
  const inOrder = before.filter(({ sceneId }) => ids.has(sceneId)).every(({ sceneId }, index) => sceneId === shared[index]?.sceneId);
  const grown = round3((after.at(-1)?.endSec ?? 0) - (before.at(-1)?.endSec ?? 0));
  let previousShift = 0;
  return shared.flatMap(({ sceneId, startSec, endSec }) => {
    const old = was.get(sceneId);
    const shift = round3(startSec - old.startSec);
    // How much of it is growth. That moves every later cut and a moved cut only itself, so of three cuts in a row the middle value is it.
    const growth = !grown || shift === grown ? grown : shift && [previousShift, shift, endSec - old.endSec].sort((a, b) => a - b)[1];
    previousShift = shift;
    const startDelta = inOrder ? round3(shift - growth) : 0;
    const oldLengthSec = round3(old.endSec - old.startSec);
    const newLengthSec = round3(endSec - startSec);
    return startDelta || newLengthSec !== oldLengthSec ? [{ shotId: sceneId, startDelta, oldLengthSec, newLengthSec }] : [];
  });
}

/**
 * `movedCuts` with what each side plays, as `rollShotFinishing` takes them: `lengthSec` is how long the shot is now, `video` says
 * that it plays a clip, and `takeSec` is that clip's length from `takeSeconds`, a Map by file name, when known. `previous` is the
 * same for the shot before the cut.
 */
export function rolledCuts(before, after, takeSeconds) {
  const side = (shotId) => {
    const scene = after.find(({ sceneId }) => sceneId === shotId);
    const take = filmDefaultTake(scene);
    return { shotId, lengthSec: scene.endSec - scene.startSec, video: Boolean(take?.video), takeSec: takeSeconds?.get(take?.filename) };
  };
  return movedCuts(before, after).map(({ shotId, delta, previousId }) => ({ ...side(shotId), delta, previous: side(previousId) }));
}

/** The finishing map `shots` after `cuts` (`rolledCuts`) moved, as `{ shots, lost }`. `lost` is `{ shotId, kind }` for each thing that could not keep its place. */
export function rollShotFinishing(shots, cuts) {
  const sides = cuts.flatMap(({ previous, ...later }) => [
    { shotId: later.shotId, ...rolledStartPatch(shots[later.shotId], later.delta, later) },
    { shotId: previous.shotId, ...rolledEndPatch(shots[previous.shotId], later.delta, previous) },
  ]);
  return {
    shots: rolledFramings(sides.reduce((next, { shotId, patch }) => applyShotPatch(next, shotId, patch), shots), cuts),
    lost: sides.flatMap(({ shotId, lost }) => lost.map((kind) => ({ shotId, kind }))),
  };
}

const ROLL_LOSSES = {
  clip: (id) => `Shot ${id}'s clip could not keep its place, so its picture moved with the cut.`,
  text: (id) => `Shot ${id}'s text ended before the cut and is now hidden.`,
  glitch: (id) => `Shot ${id} lost a glitch that fell before the cut.`,
  cue: (id) => `A sound cue placed at shot ${id} could not keep its time, so it now starts with the shot.`,
};

/** What moved cuts could not keep in film time, in words. Moving the cut back does not restore it. */
export const filmRollLosses = (lost) => [...new Set(lost.map(({ shotId, kind }) => ROLL_LOSSES[kind](shotId)))];

/** `cuts` moved back where they were. */
export const reversedCuts = (cuts) => cuts.map((cut) => ({ ...cut, delta: -cut.delta }));

// Where a cue is placed to start at film second `atSec` of `scenes`, or null when no shot that a cue can name covers it.
function cuePlaceAt(scenes, atSec) {
  const shot = scenes.find(({ startSec, endSec }) => startSec <= atSec && atSec < endSec);
  if (!shot || !stableFilmShotIds(scenes).has(shot.sceneId)) return null;
  return { anchorShotId: shot.sceneId, offsetSec: round3(atSec - shot.startSec), anchorAtSec: shot.startSec };
}

/**
 * The place of a cue that would start `offsetSec` after shot `shotId` of `scenes`. An offset cannot be negative, so a cue
 * due before that shot is placed at the shot that covers its time, or else starts with the shot (`lost`).
 */
export function cuePlaceFrom(scenes, shotId, offsetSec) {
  const shot = scenes.find(({ sceneId }) => sceneId === shotId);
  const atShot = (sec) => ({ anchorShotId: shotId, offsetSec: sec, ...(shot ? { anchorAtSec: shot.startSec } : {}) });
  const wanted = round3(offsetSec) || 0; // never -0
  if (wanted >= 0) return { place: atShot(wanted), lost: false };
  const place = shot ? cuePlaceAt(scenes, round3(shot.startSec + wanted)) : null;
  return { place: place ?? atShot(0), lost: !place };
}

/**
 * Soundtrack track `cue` after `cuts` (`rolledCuts`) moved in the script that now has the shots `scenes`. It is heard at the same film
 * second unless `lost`. A cue that a cut moved past, earlier or later, is placed at the shot that plays at its second now.
 */
export function rolledCue(cue, cuts, scenes) {
  const shotId = cue.anchorShotId;
  const startCut = shotId && cuts.find((cut) => cut.shotId === shotId);
  const endCut = shotId && cuts.find(({ previous }) => previous.shotId === shotId);
  const stable = stableFilmShotIds(scenes);
  // Two shots with one ID leave it open which of them the cue counts from.
  if ((!startCut && !endCut) || !stable.has(shotId)) return { cue, lost: false };
  const shotOf = (id) => scenes.find(({ sceneId }) => sceneId === id);
  const offsetSec = cue.offsetSec - (startCut?.delta ?? 0);
  if (endCut && stable.has(endCut.shotId)) {
    const atSec = round3(shotOf(shotId).startSec + offsetSec);
    const cutSec = shotOf(endCut.shotId).startSec;
    // A cue that started before the old second of the cut was in its shot, and the cut passed it. One that started then or later was
    // after the end of its shot before the move, so it was placed there on purpose and keeps that shot.
    const place = atSec >= cutSec && atSec < round3(cutSec - endCut.delta) ? cuePlaceAt(scenes, atSec) : null;
    if (place) return { cue: { ...cue, ...place }, lost: false };
  }
  if (!startCut) return { cue, lost: false };
  const { place, lost } = cuePlaceFrom(scenes, shotId, offsetSec);
  return { cue: { ...cue, ...place }, lost };
}

/** `rolledCue` for all `tracks`, as `{ tracks, lost }` with the same `lost` as `rollShotFinishing`. */
export function rollShotTracks(tracks, cuts, scenes) {
  const rolled = tracks.map((track) => rolledCue(track, cuts, scenes));
  return { tracks: rolled.map(({ cue }) => cue), lost: rolled.flatMap(({ lost }, index) => (lost ? [{ shotId: tracks[index].anchorShotId, kind: 'cue' }] : [])) };
}
