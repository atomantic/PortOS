/**
 * Trim a footage shot's selected clip to the frames its span plays (offset, length and Speed), so upscales bill only used footage.
 *
 * A shot plays its clip from `offsetFrames` in, for its span times its Speed
 * rate (`speedFps`), and the rest of the file is never shown. Paid passes on
 * the selected clip (SeedVR2 bills every source second) charge for that
 * unused footage too. `shotClipTrimRefusal` says why a shot cannot be trimmed
 * without changing its edit; `shotClipTrimPlan` picks the source frames to
 * keep and the offset the trimmed clip plays from, so the render is unchanged.
 *
 * Kept around the window: the incoming footage a previous shot's beat toggle
 * or dissolve reads before this shot's in-point, and one output frame past
 * its end so a rounding cut never runs short. Pure and browser-safe: the shot
 * card asks it whether to offer the step, the server plans the cut with it.
 */

import { isPreMusicShot, normalizePreMusic } from './musicVideoColdOpen.js';
import { plannedTransitions, sceneCutEffect } from './musicVideoCutEffects.js';
import {
  CLIP_TIMING_FPS, clipLoops, clipOffsetSec, clipReversed, clipSpeedRate,
  isLayeredComposition, sceneHasAuthoredSpan, sceneUsesAuthoredTiming, sceneVisualLayer,
} from './musicVideoLayers.js';
import { rendersIntercut } from './musicVideoProductionMedium.js';
import { selectedPerformanceInstruction } from './musicVideoShotTiming.js';
import { isContinuingScene, resolveSourceTake } from './musicVideoSourceTake.js';
import { round3 } from '../primitives/roundNumber.js';

// The render's shortest authored span (renderPlan.js beatSnapClips minClipSec); a word cut plays exactly its own.
const MIN_SPAN_SEC = 0.4;
// A trimmed clip shorter than this is not a usable clip (videoGen/trim.js).
const MIN_KEPT_FRAMES = 2;
const EPS = 1e-6;

/** The seconds of song a shot plays, as the render times it. */
export const shotPlayedSpanSec = (scene) => (scene.wordCut
  ? scene.endSec - scene.startSec
  : Math.max(MIN_SPAN_SEC, scene.endSec - scene.startSec));

/**
 * The source seconds of its clip a shot plays: `{ startSec, endSec?, fromEnd }` (no `endSec`: to the clip's end), or
 * null when it plays the whole clip. `fromEnd` (a reversed clip) counts both back from the end of the file. `edit` is
 * the `{ inSec, outSec }` of a performance take or a returning shot's window. Follows renderPlan.js: an authored or
 * repaired span plays for the shot's length, past any edit out-point; any other shot plays through that out-point.
 */
export function shotPlayedSourceWindow(shot, edit = selectedPerformanceInstruction(shot)?.edit ?? null) {
  // A shot before the song is cut as an authored span of its own length (renderPlan.js resolveColdOpenClips).
  const scene = isPreMusicShot(shot) ? { ...shot, startSec: 0, endSec: normalizePreMusic(shot.preMusic).durationSec, beatAligned: true } : shot;
  const rate = clipSpeedRate(scene);
  const start = (edit?.inSec ?? 0) + clipOffsetSec(scene);
  const startSec = Math.max(0, start);
  const ownsSpan = sceneHasAuthoredSpan(scene) && (sceneUsesAuthoredTiming(scene) || selectedPerformanceInstruction(scene)?.repair);
  // A negative offset holds the first frame for that long before the clip runs.
  const endSec = ownsSpan ? startSec + (shotPlayedSpanSec(scene) - Math.max(0, -start)) * rate : edit?.outSec;
  if (endSec === undefined && startSec === 0) return null;
  return {
    startSec: round3(startSec),
    // A shot that is all hold still shows one frame.
    ...(endSec === undefined ? {} : { endSec: round3(Math.max(endSec, startSec + 1 / CLIP_TIMING_FPS)) }),
    fromEnd: clipReversed(scene),
  };
}

/**
 * Why the shot's selected clip cannot be trimmed to its span without changing
 * the edit, or null when it can. `project` supplies the other shots and the
 * project's cutting mode.
 */
export function shotClipTrimRefusal(project, scene) {
  if (!scene?.videoHistoryId) return 'This shot has no selected clip to trim.';
  if (sceneVisualLayer(scene, { layered: isLayeredComposition(project) }) !== 'footage') return 'Only a footage shot plays a clip.';
  if (isPreMusicShot(scene)) return 'A shot before the song plays its clip at its own length.';
  if (isContinuingScene(scene)) return "This shot plays another shot's clip. Trim it on that shot.";
  if (selectedPerformanceInstruction(scene)) return 'A performance take is placed by its own edit points.';
  if (!sceneUsesAuthoredTiming(scene) || !sceneHasAuthoredSpan(scene)) return 'This shot takes its length from its clip, so every frame plays.';
  if (rendersIntercut(project)) return "Intercut cutaways play the part of a clip after its shot's out-point.";
  const scenes = Array.isArray(project?.scenes) ? project.scenes : [];
  if (scenes.some((other) => other !== scene && resolveSourceTake(other, scenes)?.source?.sceneId === scene.sceneId)) {
    return 'A later shot returns to this clip and plays more of it.';
  }
  return null;
}

// Output seconds of this shot's footage that a previous shot's toggle or dissolve shows before the cut.
function incomingWindowSec(project, scene) {
  const timed = (project?.scenes || [])
    .filter((other) => !isPreMusicShot(other) && Number.isFinite(other?.startSec) && Number.isFinite(other?.endSec))
    .sort((a, b) => a.startSec - b.startSec);
  const index = timed.findIndex((other) => other.sceneId === scene.sceneId);
  const previous = index > 0 ? timed[index - 1] : null;
  if (!previous) return 0;
  const planned = plannedTransitions(project?.productionReview?.draft?.storyboard);
  const effect = sceneCutEffect(previous, planned.get(previous.sceneId));
  return effect?.enabled && (effect.style === 'beat-toggle' || effect.style === 'dissolve') ? effect.overlapSec : 0;
}

/**
 * The source frames `[startFrame, endFrame)` of the selected clip (`fps`,
 * `totalFrames`) the shot plays, and the `offsetFrames` the trimmed clip
 * plays from (null for none). `{ ok: false, reason, code }` when the shot
 * cannot be trimmed or there is nothing to cut.
 */
export function shotClipTrimPlan(project, scene, { fps, totalFrames }) {
  const refusal = shotClipTrimRefusal(project, scene);
  if (refusal) return { ok: false, reason: refusal, code: 'TRIM_REFUSED' };
  if (!(fps > 0) || !Number.isInteger(totalFrames) || totalFrames < MIN_KEPT_FRAMES) {
    return { ok: false, reason: 'The clip could not be measured.', code: 'TRIM_UNMEASURED' };
  }
  const durationSec = totalFrames / fps;
  const rate = clipSpeedRate(scene);
  const offsetSec = clipOffsetSec(scene);
  const headSec = incomingWindowSec(project, scene) * rate;
  // On the playback clock: source seconds after any reverse, before speed.
  const wantedEnd = offsetSec + shotPlayedSpanSec(scene) * rate + rate / CLIP_TIMING_FPS;
  if (clipLoops(scene) && wantedEnd > durationSec + EPS) {
    return { ok: false, reason: 'This shot loops its clip, so every frame plays.', code: 'TRIM_LOOPS' };
  }
  const playStart = Math.max(0, offsetSec - headSec);
  const playEnd = Math.min(durationSec, wantedEnd);
  const reversed = clipReversed(scene);
  const [fromSec, toSec] = reversed ? [durationSec - playEnd, durationSec - playStart] : [playStart, playEnd];
  // Widen to whole source frames so every frame the shot shows is kept.
  const startFrame = Math.max(0, Math.floor(fromSec * fps + EPS));
  const endFrame = Math.min(totalFrames, Math.ceil(toSec * fps - EPS));
  if (startFrame === 0 && endFrame >= totalFrames) {
    return { ok: false, reason: 'The shot already plays the whole clip.', code: 'TRIM_NOTHING' };
  }
  if (endFrame - startFrame < MIN_KEPT_FRAMES) {
    return { ok: false, reason: 'The shot plays too little of the clip to trim.', code: 'TRIM_TOO_SHORT' };
  }
  // Where the kept footage starts on the playback clock; the offset moves back by that much.
  const keptStartSec = reversed ? durationSec - endFrame / fps : startFrame / fps;
  const offsetFrames = offsetSec > 0 ? Math.round((offsetSec - keptStartSec) * CLIP_TIMING_FPS) : Math.round(offsetSec * CLIP_TIMING_FPS);
  return {
    ok: true, startFrame, endFrame, keptFrames: endFrame - startFrame, totalFrames,
    offsetFrames: offsetFrames || null,
  };
}

/** The shot fields a trim plan reads: a trim lands selected only while these are unchanged. */
export const shotClipTrimBasis = (scene) => JSON.stringify([
  scene?.videoHistoryId ?? null, scene?.offsetFrames ?? null, scene?.speedFps ?? null, scene?.reverse ?? null,
  scene?.loop ?? null, scene?.startSec ?? null, scene?.endSec ?? null, scene?.wordCut ?? null,
]);
