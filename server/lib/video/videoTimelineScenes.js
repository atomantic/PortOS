/**
 * Where a Video Timeline's effects sit in the cut: its segments as scenes on the render's frame grid, the dissolves between them, and each segment's look and text window. Pure and browser-safe.
 *
 * The export (services/videoTimeline) and the editor's preview (client/src/lib/timelineEffectsPlan.js) both plan from
 * here, so an effect starts on the same frame in the two. Segments are as they PLAY (resolveTimeline, or
 * resolvePlaybackLanes in the editor), so every effect sits on its segment's current place in the cut and moves with it.
 */
import { blenderCutEffects, sceneCutEffect } from '../musicVideo/musicVideoCutEffects.js';
import { isWholeShotSignal } from '../musicVideo/signalTuning.js';
import { isFilmLookNeutral } from '../film/filmLook.js';
import { timelinePictureFields } from './videoTimelineConstraints.js';

const EFFECT_KEYS = ['cutEffect', 'transitionIn', 'transitionInPlacement', 'transitionOut', 'transitionOutPlacement', 'wipeIn', 'wipeOut', 'glitches'];
const NONE = Object.freeze({ scenes: [], dissolves: [], plainCuts: [] });

/**
 * The effects of a video lane whose cuts sit on the frames `bounds` (`timelineFrameBoundaries`) at `fps`:
 * - `scenes`: one `{ sceneId, startSec, endSec, mirror?, crop?, ...effects }` per segment, `sceneId` its index, as the
 *   Music Video effect helpers read them. Empty when no segment sets an effect.
 * - `dissolves`: `[{ index, cutFrame, beforeFrames, afterFrames }]`, centred on the cut after segment `index`. The
 *   incoming segment rises to half over the frames before the cut, and the outgoing one falls from half over those after.
 * - `plainCuts`: the index of each segment whose beat toggle stays a hard cut, because a timeline has no beat grid.
 */
export function planTimelineScenes(segments, { bounds, fps }) {
  if (!segments.some((segment) => EFFECT_KEYS.some((key) => segment[key]))) return NONE;
  const scenes = segments.map((segment, index) => {
    const span = (bounds[index + 1] - bounds[index]) / fps;
    return {
      sceneId: String(index), startSec: bounds[index] / fps, endSec: bounds[index + 1] / fps,
      ...timelinePictureFields(segment),
      ...Object.fromEntries(EFFECT_KEYS.filter((key) => segment[key]).map((key) => [key, segment[key]])),
      // A glitch set past the segment's end has no frame in it; never let it land on the cut.
      ...(segment.glitches ? { glitches: segment.glitches.filter((glitch) => isWholeShotSignal(glitch) || glitch.atSec < span) } : {}),
    };
  });
  const cutEffects = scenes.map((scene) => sceneCutEffect(scene));
  const dissolves = blenderCutEffects(cutEffects.map((cutEffect, index) => ({
    id: index, startFrame: bounds[index], endFrame: bounds[index + 1], cutEffect,
  })), { fps }).filter(({ style }) => style === 'dissolve')
    .map(({ index, cutFrame, beforeFrames, afterFrames }) => ({ index, cutFrame, beforeFrames, afterFrames }));
  const plainCuts = cutEffects.slice(0, -1)
    .flatMap((effect, index) => (effect?.enabled && effect.style === 'beat-toggle' ? [index] : []));
  return { scenes, dissolves, plainCuts };
}

/** The parts of the look `windows` (`{ startSec, endSec, filmLook }`) between two times. */
export const windowsWithin = (windows, startSec, endSec) => windows.filter((window) => window.startSec < endSec && window.endSec > startSec)
  .map((window) => ({ ...window, startSec: Math.max(startSec, window.startSec), endSec: Math.min(endSec, window.endSec) }));

/** The look of the window over most of the clip between two times. A window of the clip before can reach a little into it. */
export const windowLook = (windows, startSec, endSec) => windowsWithin(windows, startSec, endSec)
  .find((window) => window.endSec - window.startSec > (endSec - startSec) / 2)?.filmLook;

/**
 * The `{ filmLook, scenes }` shape the film-look pass reads, built from the
 * RESOLVED video lane so each segment's own look sits on that segment's current
 * start/end — trims, reorders and deletes move the looks with their pictures.
 * `cutSecs` is where the render cuts, on whole frames: the lane's start, then each
 * segment's end. The pass starts a look on the first frame at or after its time, so
 * an unrounded one could miss its own first frame.
 * A project with no segment looks (saved before they existed, or never graded
 * per shot) keeps its stored `finishing.scenes` windows untouched. Once a segment
 * gets a look or text of its own, the windows stay under what has none.
 */
export function timelineFinishing(project, resolvedSegments, cutSecs) {
  const finishing = project?.finishing ?? null;
  const stored = project?.segments || [];
  if (!stored.some((segment) => segment.filmLook || segment.textEffect)) return finishing;
  const windows = finishing?.scenes ?? [];
  const scenes = [];
  for (const [at, resolved] of resolvedSegments.entries()) {
    // `index` points back at the stored segment this resolved entry came from.
    const { filmLook: ownLook, textEffect } = stored[resolved.index] ?? {};
    const [startSec, endSec] = [cutSecs[at], cutSecs[at + 1]];
    if (!ownLook && !textEffect) { scenes.push(...windowsWithin(windows, startSec, endSec)); continue; }
    const filmLook = ownLook ?? windowLook(windows, startSec, endSec);
    scenes.push({ startSec, endSec, ...(filmLook ? { filmLook } : {}), ...(textEffect ? { textEffect } : {}) });
  }
  return { filmLook: isFilmLookNeutral(finishing?.filmLook) ? null : finishing.filmLook, scenes };
}
