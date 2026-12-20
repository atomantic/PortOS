/**
 * The ffmpeg filters that paint each shot's glitches and fades through black over a joined cut. Pure.
 *
 * Covers each shot's glitch transitions on its cuts, its timed in-shot glitches and the fades through
 * black its cut effects set. It leaves out the Music Video grade, the camera rig beyond the optional
 * `cameras` and storyboard beyond the optional planned transitions, so a Blender film's assembly and a
 * Film cut's Video Timeline render share one definition and paint the same frames for the same times.
 *
 * Dissolves, beat toggles and wipes are not drawn here: they need footage handles or a second
 * stream, which each renderer joins on its own.
 */
import { blenderCutEffects, sceneCutEffect } from './musicVideoCutEffects.js';
import {
  mergeGlitchFrames, musicVideoTransitionFilter, sceneShotGlitchFrames, sceneTransitionSections, transitionGlitchFrames,
} from './musicVideoTransitions.js';

/** Fades through black on the cuts of `scenes` (`planned`: transition text by scene id), frames counted from `first` of the window `[first, last)`. */
function fadeBlackFilters(scenes, planned, { fps, first, last }) {
  const sorted = [...scenes].sort((a, b) => a.startSec - b.startSec);
  const effects = blenderCutEffects(sorted.map((scene) => ({
    id: scene.sceneId,
    startFrame: Math.round(scene.startSec * fps),
    endFrame: Math.round(scene.endSec * fps),
    cutEffect: sceneCutEffect(scene, planned?.get?.(scene.sceneId)),
  })), { fps }).filter((effect) => effect.style === 'fade-black');
  const filters = [];
  for (const { cutFrame, outFrames, inFrames } of effects) {
    for (const [type, origin, count] of [['out', cutFrame - outFrames, outFrames], ['in', cutFrame, inFrames]]) {
      if (count <= 0 || origin >= last || origin + count <= first) continue;
      const from = origin - first;
      if (from >= 0) {
        filters.push(`fade=t=${type}:s=${from}:n=${count}:enable='between(n,${from},${from + count - 1})'`);
      } else {
        // FFmpeg rejects a negative fade start. Shift its clock through the elapsed
        // part of the fade, then restore the excerpt clock for subsequent filters.
        const elapsed = -from;
        filters.push(`setpts=PTS+${elapsed}/(${fps}*TB)`,
          `fade=t=${type}:st=0:d=${count / fps}:enable='between(n,0,${count - elapsed - 1})'`,
          `setpts=PTS-${elapsed}/(${fps}*TB)`);
      }
    }
  }
  return filters;
}

/**
 * The filters, in order, for the window `[startSec, endSec)` of a cut at `width`x`height`: the
 * glitch transition filter (when any glitch frame falls in the window), then each fade through
 * black. `scenes` are `[{ sceneId, startSec, endSec, cutEffect?, transitionIn?, transitionOut?,
 * glitches? }]` on the cut's clock (`id` stands in for `sceneId`); a shot runs to the next shot's
 * start. `planned` (storyboard transitions by scene id) and `cameras` are Music Video's own and
 * optional. Empty when the window carries nothing to paint.
 */
export function sceneFinishFilters(scenes, { width, height, fps, startSec = 0, endSec, planned = null, cameras = null }) {
  const timed = (scenes || [])
    .map((scene) => (scene.sceneId === undefined && scene.id !== undefined ? { ...scene, sceneId: scene.id } : scene))
    .filter((scene) => Number.isFinite(scene?.startSec) && Number.isFinite(scene?.endSec) && scene.endSec > scene.startSec);
  if (!timed.length) return [];
  const songEnd = Math.max(...timed.map((scene) => scene.endSec));
  const first = Math.round(startSec * fps);
  const last = Math.round(endSec * fps);
  const cuts = sceneTransitionSections(timed, fps, { endSec: songEnd, cameras });
  const glitches = mergeGlitchFrames(
    transitionGlitchFrames(cuts, { totalFrames: Math.round(songEnd * fps) }),
    sceneShotGlitchFrames(timed, fps, { endSec: songEnd, cameras }),
  ).filter(({ frame }) => frame >= first && frame < last).map((glitch) => ({ ...glitch, frame: glitch.frame - first }));
  return [musicVideoTransitionFilter(glitches, { width, height }), ...fadeBlackFilters(timed, planned, { fps, first, last })].filter(Boolean);
}
