/**
 * Where a Video Timeline's effects sit in the cut: its segments as scenes on the render's frame grid, the dissolves that have their footage, and each segment's look and text window. Pure and browser-safe.
 *
 * The export (services/videoTimeline) and the editor's preview (client/src/lib/timelineEffectsPlan.js) both plan from
 * here, so an effect starts on the same frame in the two. Segments are as they PLAY (resolveTimeline, or
 * resolvePlaybackLanes in the editor), so every effect sits on its segment's current place in the cut and moves with it.
 */
import { blenderCutEffects, sceneCutEffect } from '../musicVideo/musicVideoCutEffects.js';
import { isWholeShotSignal } from '../musicVideo/signalTuning.js';
import { isFilmLookNeutral } from '../film/filmLook.js';
import { timelinePictureFields } from './videoTimelineConstraints.js';
import { dissolveHasFootage } from './videoTimelineCutFrames.js';

const EFFECT_KEYS = ['cutEffect', 'transitionIn', 'transitionOut', 'wipeIn', 'wipeOut', 'glitches'];
const NONE = Object.freeze({ scenes: [], dissolves: [], plainCuts: [] });

/**
 * The effects of a video lane whose cuts sit on the frames `bounds` (`timelineFrameBoundaries`) at `fps`:
 * - `scenes`: one `{ sceneId, startSec, endSec, mirror?, crop?, ...effects }` per segment, `sceneId` its index, as the
 *   Music Video effect helpers read them. Empty when no segment sets an effect.
 * - `dissolves`: `[{ index, cutFrame, beforeFrames, afterFrames }]`, centred on the cut after segment `index`. Each
 *   blends the outgoing clip's footage past its out point with the incoming clip's footage before its in point.
 * - `plainCuts`: `[{ index, style }]`, the cuts that stay hard cuts: a dissolve without that footage, and a beat toggle,
 *   which needs a beat grid.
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
  const planned = blenderCutEffects(cutEffects.map((cutEffect, index) => ({
    id: index, startFrame: bounds[index], endFrame: bounds[index + 1], cutEffect,
  })), { fps });
  const dissolves = [];
  const plainCuts = [];
  for (const [index, effect] of cutEffects.slice(0, -1).entries()) {
    if (!effect?.enabled || !['dissolve', 'beat-toggle'].includes(effect.style)) continue;
    const blend = planned.find((entry) => entry.style === 'dissolve' && entry.index === index);
    if (blend && dissolveHasFootage(segments[index], segments[index + 1], blend, fps)) {
      dissolves.push({ index, cutFrame: blend.cutFrame, beforeFrames: blend.beforeFrames, afterFrames: blend.afterFrames });
    } else {
      plainCuts.push({ index, style: effect.style });
    }
  }
  return { scenes, dissolves, plainCuts };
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
