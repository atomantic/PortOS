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
import { fmtSec } from '../../lib/ffmpeg/audioFilters.js';
import { blenderCutEffects, sceneCutEffect } from '../../lib/musicVideo/musicVideoCutEffects.js';
import { isWholeShotSignal } from '../../lib/musicVideo/signalTuning.js';
import { sceneFinishFilters } from '../../lib/musicVideo/musicVideoSceneFinish.js';
import { clipSpeedRate } from '../../lib/musicVideo/musicVideoLayers.js';
import { sceneWipeCuts } from '../../lib/musicVideo/musicVideoTransitions.js';
import { timelinePictureFields } from '../../lib/video/videoTimelineConstraints.js';

const NONE = Object.freeze({ filters: [], dissolves: [], notes: [] });

/** Count the frames that enter concat to keep effects on their cut. */
export function segmentFrames(segment, fps) {
  const frames = sec => Math.round(Number(fmtSec(sec)) * fps);
  if (segment.type === 'still') return Math.max(1, frames(segment.duration));
  // FFmpeg snaps each trim point before setpts truncates the retimed end
  // timestamp to whole ticks. Use the same six-decimal rate as the filter.
  const trimmed = frames(segment.outSec) - frames(segment.inSec);
  const rate = Number(fmtSec(clipSpeedRate(segment)));
  return Math.max(1, Math.floor(trimmed / rate)) + frames(segment.holdSec || 0);
}

const effectKeys = ['cutEffect', 'transitionIn', 'transitionOut', 'wipeIn', 'wipeOut', 'glitches'];
const hasEffects = (segment) => effectKeys.some((key) => segment[key]);

/**
 * `{ filters, dissolves, wipes?, notes }` for the resolved video lane at `fps` and the
 * frame `width`x`height`: ffmpeg filters (in order) for the joined picture, the
 * dissolves to blend (`{ cutFrame, before?, after? }`, each side `{ path,
 * startFrame, frames }` read from its clip at `fps`), wipes by segment and notes naming each
 * effect left unrendered.
 */
export function planTimelineFinish(segments, { fps, width, height }) {
  if (!segments.some(hasEffects)) return NONE;
  let cursor = 0;
  const shots = segments.map((segment, index) => {
    const startFrame = cursor;
    cursor += segmentFrames(segment, fps);
    return { segment, index, startFrame, endFrame: cursor };
  });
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
  const filters = sceneFinishFilters(scenes, { width, height, fps, endSec: cursor / fps });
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
    const fits = blend && outgoing.type === 'clip' && incoming.type === 'clip'
      && !outgoing.speedFps && !outgoing.reverse && !incoming.speedFps && !incoming.reverse
      && Math.round(incoming.inSec * fps) - blend.beforeFrames >= 0
      && !(outgoing.holdSec > 0)
      && Number.isFinite(outgoing.sourceSec)
      && Math.round(outgoing.outSec * fps) + blend.afterFrames <= Math.floor(outgoing.sourceSec * fps + 1e-6);
    if (!fits) {
      notes.push(`Clip ${index + 1}: the dissolve into clip ${index + 2} needs spare footage past both clips' trims, so it plays as a cut.`);
      continue;
    }
    dissolves.push({
      cutFrame: endFrame,
      ...(blend.beforeFrames ? { before: { path: incoming.videoPath, ...timelinePictureFields(incoming), startFrame: Math.round(incoming.inSec * fps) - blend.beforeFrames, frames: blend.beforeFrames } } : {}),
      ...(blend.afterFrames ? { after: { path: outgoing.videoPath, ...timelinePictureFields(outgoing), startFrame: Math.round(outgoing.outSec * fps), frames: blend.afterFrames } } : {}),
    });
  }
  return { filters, dissolves, ...(wipes.length ? { wipes } : {}), notes };
}
