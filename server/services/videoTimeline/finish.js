/**
 * What a Video Timeline render paints over its joined video lane from each
 * segment's own effects (a Film cut carries them from its shots): the Music
 * Video cut-effect filters, shared through lib/musicVideo/musicVideoSceneFinish.js,
 * and the dissolves. Pure; segments are RESOLVED
 * (resolveTimeline) so every effect sits on its segment's current place in
 * the cut and moves with it.
 *
 * - fade through black and glitches: filters on the concatenated picture.
 * - dissolve: centred on the cut, it blends the incoming clip's footage before its
 *   in point with the outgoing clip's footage past its out point. A side without
 *   that footage to spare holds its picture at the cut instead.
 * - wipe: holds the outgoing frame over the incoming segment before concat.
 * - beat toggle: preview-only here (it needs a beat grid).
 */
import { blenderCutEffects, sceneCutEffect } from '../../lib/musicVideo/musicVideoCutEffects.js';
import { isWholeShotSignal } from '../../lib/musicVideo/signalTuning.js';
import { sceneFinishFilters } from '../../lib/musicVideo/musicVideoSceneFinish.js';
import { sceneWipeCuts } from '../../lib/musicVideo/musicVideoTransitions.js';
import { timelinePictureFields } from '../../lib/video/videoTimelineConstraints.js';
import { edgeSourceSec } from '../../lib/video/videoTimelineCutFrames.js';

const NONE = Object.freeze({ filters: [], dissolves: [], notes: [] });

const effectKeys = ['cutEffect', 'transitionIn', 'transitionOut', 'wipeIn', 'wipeOut', 'glitches'];
const hasEffects = (segment) => effectKeys.some((key) => segment[key]);

// Only a clip at its own speed and direction can play on past its trim.
const playsOn = (segment) => segment.type === 'clip' && !segment.speedFps && !segment.reverse;

/** The source frame that the `frames` before a clip's in point start on, or null when its file has too few. */
function footageBefore(segment, frames, fps) {
  const start = playsOn(segment) ? Math.round(segment.inSec * fps) - frames : -1;
  return start >= 0 ? start : null;
}

/** The source frame that the `frames` after a clip's last one start on, or null when its file has too few. */
function footageAfter(segment, frames, shownFrames, fps) {
  if (!playsOn(segment) || segment.holdSec > 0 || !Number.isFinite(segment.sourceSec)) return null;
  const out = Math.round(segment.outSec * fps);
  if (out + frames > Math.floor(segment.sourceSec * fps + 1e-6)) return null;
  // The grid can end the clip a frame before its out point: its footage carries on from the last frame shown.
  return Math.min(out, Math.round(segment.inSec * fps) + shownFrames);
}

/** One side of a dissolve: `segment`'s footage from `startFrame`, or with none its `edge` picture held. */
function dissolveSide(segment, edge, { startFrame, frames, shownFrames, fps }) {
  const still = segment.type === 'still';
  const side = { path: still ? segment.assetPath : segment.videoPath, ...timelinePictureFields(segment), frames };
  if (startFrame != null) return { ...side, startFrame };
  const atSec = still ? ((edge === 'first' ? 0 : shownFrames - 1) + 0.5) / fps : edgeSourceSec(segment, edge, fps, shownFrames);
  return { ...side, atSec, hold: true };
}

/**
 * `{ filters, dissolves, wipes?, notes }` for the resolved video lane at `fps` and the
 * frame `width`x`height`, whose cuts sit on the frames `bounds` (`timelineFrameBoundaries`): ffmpeg filters (in order) for the joined picture, the
 * dissolves to blend (`{ cutFrame, before?, after? }`, each side `{ path, frames }` with the
 * `startFrame` its clip is read from at `fps`, or `hold: true` and the source time `atSec` of the
 * one picture it repeats), wipes by segment and notes naming each effect left unrendered.
 */
export function planTimelineFinish(segments, { bounds, fps, width, height }) {
  if (!segments.some(hasEffects)) return NONE;
  const shots = segments.map((segment, index) => ({ segment, index, startFrame: bounds[index], endFrame: bounds[index + 1] }));
  const scenes = shots.map(({ segment, index, startFrame, endFrame }) => {
    const span = (endFrame - startFrame) / fps;
    return {
      sceneId: String(index), startSec: startFrame / fps, endSec: endFrame / fps,
      ...(segment.cutEffect ? { cutEffect: segment.cutEffect } : {}),
      ...(segment.transitionIn ? { transitionIn: segment.transitionIn } : {}),
      ...(segment.transitionOut ? { transitionOut: segment.transitionOut } : {}),
      ...(segment.wipeIn ? { wipeIn: segment.wipeIn } : {}),
      ...(segment.wipeOut ? { wipeOut: segment.wipeOut } : {}),
      // A glitch set past the segment's end has no frame in it; never let it land on the cut.
      ...(segment.glitches ? { glitches: segment.glitches.filter((glitch) => isWholeShotSignal(glitch) || glitch.atSec < span) } : {}),
    };
  });
  const filters = sceneFinishFilters(scenes, { width, height, fps, endSec: bounds.at(-1) / fps });
  const wipes = scenes.some(scene => scene.wipeIn || scene.wipeOut) ? sceneWipeCuts(scenes, fps) : [];
  const notes = [];
  const dissolves = [];
  const cutEffects = scenes.map((scene) => sceneCutEffect(scene));
  const planned = blenderCutEffects(shots.map(({ index, startFrame, endFrame }) => ({
    id: index, startFrame, endFrame, cutEffect: cutEffects[index],
  })), { fps });
  for (const { index, endFrame } of shots) {
    const effect = cutEffects[index];
    if (!effect?.enabled || index === shots.length - 1) continue;
    if (effect.style === 'beat-toggle') notes.push(`Clip ${index + 1}: the beat toggle into clip ${index + 2} is preview-only, so it plays as a cut.`);
    const blend = planned.find((entry) => entry.style === 'dissolve' && entry.index === index);
    if (!blend) continue;
    const { beforeFrames, afterFrames } = blend;
    const outgoing = shots[index].segment;
    const incoming = shots[index + 1].segment;
    const shownFrames = endFrame - bounds[index];
    dissolves.push({
      cutFrame: endFrame,
      ...(beforeFrames ? { before: dissolveSide(incoming, 'first', {
        startFrame: footageBefore(incoming, beforeFrames, fps), frames: beforeFrames, shownFrames: bounds[index + 2] - endFrame, fps,
      }) } : {}),
      ...(afterFrames ? { after: dissolveSide(outgoing, 'last', {
        startFrame: footageAfter(outgoing, afterFrames, shownFrames, fps), frames: afterFrames, shownFrames, fps,
      }) } : {}),
    });
  }
  return { filters, dissolves, ...(wipes.length ? { wipes } : {}), notes };
}
