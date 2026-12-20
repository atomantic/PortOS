/**
 * What a Blender film's assembly paints over the joined shots: color grade, fades and each scene's timed cut effects. Pure.
 *
 * What a Blender film's assembly paints over the joined shots, as the footage
 * encoder does at the same point: the project's color grade, fades through
 * black on the cuts, and the timed effects each Board scene sets on its cuts
 * and at moments inside it (glitches, gate jumps, shutter blinks, light leaks).
 * Dissolves and beat toggles join handles per segment (film.js / assemble.js);
 * wipes need no extra handle here and stay undrawn. Pure.
 */
import { plannedTransitions } from '../../../lib/musicVideo/musicVideoCutEffects.js';
import { musicVideoGradeFilter } from '../../../lib/musicVideo/musicVideoGrade.js';
import { sceneFinishFilters } from '../../../lib/musicVideo/musicVideoSceneFinish.js';

/**
 * The ffmpeg filter chain for the window `[startSec, endSec)` of the film at
 * `width`x`height`, or null when the project sets neither a grade, fade-through-black
 * nor a timed effect there (the shots then join by stream copy, untouched).
 */
export function blenderFinishFilter(project, { width, height, fps, startSec = 0, endSec }) {
  const scenes = (project.scenes || []).filter((scene) => Number.isFinite(scene?.startSec) && Number.isFinite(scene?.endSec) && scene.endSec > scene.startSec);
  if (!scenes.length) return null;
  const grade = musicVideoGradeFilter(project.composition?.grade,
    scenes.map(({ sceneId, startSec: from, endSec: to }) => ({ sceneId, startSec: from, endSec: to })),
    { fps, offsetSec: startSec, durationSec: endSec - startSec, frame: { width, height } });
  const painted = sceneFinishFilters(scenes, {
    width, height, fps, startSec, endSec, planned: plannedTransitions(project.productionReview?.draft?.storyboard), cameras: project.cameras,
  });
  return [grade, ...painted].filter(Boolean).join(',') || null;
}
