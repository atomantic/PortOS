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
import { sceneFinishFilters } from '../../lib/musicVideo/musicVideoSceneFinish.js';
import { sceneWipeCuts } from '../../lib/musicVideo/musicVideoTransitions.js';
import { timelinePictureFields } from '../../lib/video/videoTimelineConstraints.js';
import { planTimelineScenes } from '../../lib/video/videoTimelineScenes.js';

const NONE = Object.freeze({ filters: [], dissolves: [], notes: [] });

const plainCutNote = ({ index, style }) => (style === 'beat-toggle'
  ? `Clip ${index + 1}: the beat toggle into clip ${index + 2} is preview-only, so it plays as a cut.`
  : `Clip ${index + 1}: the dissolve into clip ${index + 2} needs spare footage past both clips' trims, so it plays as a cut.`);

/**
 * `{ filters, dissolves, wipes?, notes }` for the resolved video lane at `fps` and the
 * frame `width`x`height`, whose cuts sit on the frames `bounds` (`timelineFrameBoundaries`): ffmpeg filters (in order) for the joined picture, the
 * dissolves to blend (`{ cutFrame, before?, after? }`, each side `{ path,
 * startFrame, frames }` read from its clip at `fps`), wipes by segment and notes naming each
 * effect left unrendered.
 */
export function planTimelineFinish(segments, { bounds, fps, width, height }) {
  const plan = planTimelineScenes(segments, { bounds, fps });
  if (!plan.scenes.length) return NONE;
  const { scenes } = plan;
  const filters = sceneFinishFilters(scenes, { width, height, fps, endSec: bounds.at(-1) / fps });
  const wipes = scenes.some(scene => scene.wipeIn || scene.wipeOut) ? sceneWipeCuts(scenes, fps) : [];
  const dissolves = plan.dissolves.map(({ index, cutFrame, beforeFrames, afterFrames }) => {
    const outgoing = segments[index];
    const incoming = segments[index + 1];
    // The grid can end the outgoing clip a frame before its out point: its footage carries on from the last frame shown.
    const afterStart = Math.min(Math.round(outgoing.outSec * fps), Math.round(outgoing.inSec * fps) + cutFrame - bounds[index]);
    return {
      cutFrame,
      ...(beforeFrames ? { before: { path: incoming.videoPath, ...timelinePictureFields(incoming), startFrame: Math.round(incoming.inSec * fps) - beforeFrames, frames: beforeFrames } } : {}),
      ...(afterFrames ? { after: { path: outgoing.videoPath, ...timelinePictureFields(outgoing), startFrame: afterStart, frames: afterFrames } } : {}),
    };
  });
  return { filters, dissolves, ...(wipes.length ? { wipes } : {}), notes: plan.plainCuts.map(plainCutNote) };
}
