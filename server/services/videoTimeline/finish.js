/**
 * What a Video Timeline render paints over its joined video lane from each
 * segment's own effects (a Film cut carries them from its shots): the Music
 * Video cut-effect filters, shared through lib/musicVideo/musicVideoSceneFinish.js,
 * and the dissolves that need spare footage. Pure; segments are RESOLVED
 * (resolveTimeline) so every effect sits on its segment's current place in
 * the cut and moves with it.
 *
 * - fade through black and glitches: filters on the concatenated picture.
 * - dissolve: centred on the cut, it blends the outgoing clip's footage past its
 *   out point with the incoming clip's footage before its in point, so it needs
 *   a clip on both sides with that footage to spare. Without it, the cut stays
 *   a hard cut and a note names the segment.
 * - wipe: holds the outgoing frame over the incoming segment before concat.
 * - beat toggle: preview-only here (it needs a beat grid).
 */
import { blenderCutEffects, sceneCutEffect } from '../../lib/musicVideo/musicVideoCutEffects.js';
import { isWholeShotSignal } from '../../lib/musicVideo/signalTuning.js';
import { sceneFinishFilters } from '../../lib/musicVideo/musicVideoSceneFinish.js';
import { sceneWipeCuts } from '../../lib/musicVideo/musicVideoTransitions.js';
import { timelinePictureFields } from '../../lib/video/videoTimelineConstraints.js';
import { dissolveHasFootage } from '../../lib/video/videoTimelineCutFrames.js';

const NONE = Object.freeze({ filters: [], dissolves: [], notes: [] });

const effectKeys = ['cutEffect', 'transitionIn', 'transitionOut', 'wipeIn', 'wipeOut', 'glitches'];
const hasEffects = (segment) => effectKeys.some((key) => segment[key]);

/**
 * `{ filters, dissolves, wipes?, notes }` for the resolved video lane at `fps` and the
 * frame `width`x`height`, whose cuts sit on the frames `bounds` (`timelineFrameBoundaries`): ffmpeg filters (in order) for the joined picture, the
 * dissolves to blend (`{ cutFrame, before?, after? }`, each side `{ path,
 * startFrame, frames }` read from its clip at `fps`), wipes by segment and notes naming each
 * effect left unrendered.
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
      ...(segment.transitionInPlacement ? { transitionInPlacement: segment.transitionInPlacement } : {}),
      ...(segment.transitionOutPlacement ? { transitionOutPlacement: segment.transitionOutPlacement } : {}),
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
    if (effect.style !== 'dissolve') continue;
    const blend = planned.find((entry) => entry.style === 'dissolve' && entry.index === index);
    const outgoing = shots[index].segment;
    const incoming = shots[index + 1].segment;
    const fits = blend && dissolveHasFootage(outgoing, incoming, blend, fps);
    if (!fits) {
      notes.push(`Clip ${index + 1}: the dissolve into clip ${index + 2} needs spare footage past both clips' trims, so it plays as a cut.`);
      continue;
    }
    // The grid can end the outgoing clip a frame before its out point: its footage carries on from the last frame shown.
    const afterStart = Math.min(Math.round(outgoing.outSec * fps), Math.round(outgoing.inSec * fps) + endFrame - bounds[index]);
    dissolves.push({
      cutFrame: endFrame,
      ...(blend.beforeFrames ? { before: { path: incoming.videoPath, ...timelinePictureFields(incoming), startFrame: Math.round(incoming.inSec * fps) - blend.beforeFrames, frames: blend.beforeFrames } } : {}),
      ...(blend.afterFrames ? { after: { path: outgoing.videoPath, ...timelinePictureFields(outgoing), startFrame: afterStart, frames: blend.afterFrames } } : {}),
    });
  }
  return { filters, dissolves, ...(wipes.length ? { wipes } : {}), notes };
}
