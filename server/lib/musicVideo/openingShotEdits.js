/** Edit opening shots on the film clock while retaining each clip's in-point and timed sound layers. */
import { ServerError } from '../http/serverError.js';
import { round3 } from '../primitives/roundNumber.js';
import { coldOpenPlan, normalizePreMusic, preMusicEffect, PRE_MUSIC_DURATION_RANGE, PRE_MUSIC_LAYER_LIMIT } from './musicVideoColdOpen.js';
import { SOURCE_TAKE_MAX_OFFSET_SEC } from './musicVideoSourceTake.js';
import { CLIP_OFFSET_FRAMES_RANGE, CLIP_TIMING_FPS, clipOffsetSec, clipSpeedRate } from './musicVideoLayers.js';

const invalid = (message) => new ServerError(message, { status: 400, code: 'VALIDATION_ERROR' });

function checkedDuration(seconds) {
  const durationSec = round3(seconds);
  const { min, max } = PRE_MUSIC_DURATION_RANGE;
  if (!Number.isFinite(durationSec) || durationSec < min || durationSec > max) {
    throw invalid(`Each opening shot needs to last between ${min} and ${max} seconds.`);
  }
  return durationSec;
}

const layerLength = layer => layer.durationSec ?? preMusicEffect(layer.effect)?.oneShotSec ?? Infinity;

// A layer crossing a cut resumes mid-sound. A one-shot that has already finished stays behind.
function layerWindow(layer, fromSec, toSec, last = false) {
  // Keep delayed sounds and open tails editable if the last piece is lengthened later.
  if (last && layer.atSec >= fromSec) return [{ ...layer, atSec: round3(layer.atSec - fromSec) }];
  const skip = round3(Math.max(0, fromSec - layer.atSec));
  const start = Math.max(layer.atSec, fromSec);
  const length = round3(Math.min(toSec - start, layerLength(layer) - skip));
  if (length <= 0) return [];
  const sourceInSec = round3((layer.sourceInSec || 0) + skip);
  if (sourceInSec > PRE_MUSIC_DURATION_RANGE.max) throw invalid('This cut would move a sound beyond its supported source range.');
  const unclipped = !skip && layerLength(layer) <= round3(toSec - start);
  const openTail = last && layerLength(layer) === Infinity;
  return [{ ...layer, atSec: round3(start - fromSec), ...(sourceInSec ? { sourceInSec } : {}),
    durationSec: unclipped || openTail ? layer.durationSec : length }];
}

// A negative offset holds the first frame before playback begins. Speed affects the time after that hold.
function sourceAdvance(scene, elapsed) {
  const offset = clipOffsetSec(scene) + (scene.sourceTake?.offsetSec || 0);
  const lead = Math.min(elapsed, Math.max(0, -offset));
  return lead + (elapsed - lead) * clipSpeedRate(scene);
}

const sourceFrames = (scene, elapsed) => Math.round((clipOffsetSec(scene) + sourceAdvance(scene, elapsed)) * CLIP_TIMING_FPS);
const returnOffset = (scene, elapsed) => round3((scene.sourceTake.offsetSec || 0) + sourceAdvance(scene, elapsed));

/** The playback fields of a piece, with both edges relative to the original shot. */
export function openingPiece(scene, fromSec, toSec) {
  const settings = normalizePreMusic(scene.preMusic);
  const layers = settings.layers.flatMap(layer => layerWindow(layer, fromSec, toSec, toSec === settings.durationSec));
  const preMusic = { ...settings, durationSec: checkedDuration(toSec - fromSec), layers };
  if (!fromSec || (!scene.videoHistoryId && !scene.sourceTake)) return { preMusic };
  if (scene.sourceTake) {
    // Advance the return's full source window. Moving only offsetFrames would shorten its out-point.
    const offsetSec = returnOffset(scene, fromSec);
    if (offsetSec > SOURCE_TAKE_MAX_OFFSET_SEC) throw invalid('The second piece would start beyond the supported return offset.');
    return { preMusic, sourceTake: { ...scene.sourceTake, offsetSec } };
  }
  const offsetFrames = sourceFrames(scene, fromSec);
  if (offsetFrames > CLIP_OFFSET_FRAMES_RANGE.max) throw invalid('The second piece would start beyond the supported clip offset. Trim the source clip first.');
  return { preMusic, offsetFrames };
}

function contiguous(first, second) {
  if (clipSpeedRate(first) !== clipSpeedRate(second) || !!first.reverse !== !!second.reverse) return false;
  if (first.sourceTake || second.sourceTake) {
    return first.sourceTake?.sceneId === second.sourceTake?.sceneId && (first.offsetFrames || 0) === (second.offsetFrames || 0)
      && returnOffset(first, first.preMusic.durationSec) === second.sourceTake.offsetSec;
  }
  return Boolean(first.videoHistoryId && first.videoHistoryId === second.videoHistoryId
    && sourceFrames(first, first.preMusic.durationSec) === (second.offsetFrames || 0));
}

// Rejoin layers cut from the same sound. Independent layers retain their own placement and length.
function joinLayers(left, right) {
  const layers = left.layers.flatMap(layer => layerWindow(layer, 0, left.durationSec));
  for (const layer of right.layers) {
    const atSec = round3(left.durationSec + layer.atSec);
    const prior = layer.sourceInSec && layers.find(item => item.trackId === layer.trackId && item.effect === layer.effect
      && item.volume === layer.volume && round3(item.atSec + layerLength(item)) === atSec
      && round3((item.sourceInSec || 0) + layerLength(item)) === layer.sourceInSec);
    if (prior) prior.durationSec = layer.durationSec == null ? null : round3(layerLength(prior) + layer.durationSec);
    else layers.push({ ...layer, atSec });
  }
  if (layers.length > PRE_MUSIC_LAYER_LIMIT || layers.some(layer => layer.atSec > PRE_MUSIC_DURATION_RANGE.max)) {
    throw invalid(`The merged shot cannot hold all of these sounds. Keep up to ${PRE_MUSIC_LAYER_LIMIT} layers within the shot.`);
  }
  return layers;
}

/** A merge keeps the chosen take. Joining adjacent windows of one take restores its original in-point. */
export function joinedOpening(first, second, kept) {
  const left = normalizePreMusic(first.preMusic);
  const right = normalizePreMusic(second.preMusic);
  const durationSec = checkedDuration(left.durationSec + right.durationSec);
  const inPoint = first.sourceTake ? { sourceTake: first.sourceTake } : { offsetFrames: first.offsetFrames ?? null };
  return {
    preMusic: { ...normalizePreMusic(kept.preMusic), durationSec, layers: joinLayers(left, right) },
    ...(kept === second && contiguous(first, second) ? inPoint : {}),
  };
}

/** Move one shared cut, or change the final opening length to move the song cue. */
export function openingCut(project, sceneId, edge, atSec) {
  const plan = coldOpenPlan(project);
  const index = plan.findIndex(row => row.scene.sceneId === sceneId);
  if (index < 0) throw invalid('Select a shot before the music.');
  const boundary = edge === 'start' ? index : index + 1;
  if (!boundary) throw invalid('The first shot starts at the beginning of the video. Move its end instead.');
  const left = plan[boundary - 1];
  const right = plan[boundary];
  const cut = project.storyboardSync && project.storyboardId ? Math.round(atSec * 100) / 100 : round3(atSec);
  const before = checkedDuration(cut - left.startSec);
  const after = right && checkedDuration(right.endSec - cut);
  const patch = (row, durationSec) => [row.scene.sceneId, { preMusic: { ...row.preMusic, durationSec } }];
  if (!right) return [patch(left, before)];
  if (contiguous(left.scene, right.scene) && left.preMusic.clipVolume === right.preMusic.clipVolume) {
    const joined = { ...left.scene, ...joinedOpening(left.scene, right.scene, left.scene) };
    return [[left.scene.sceneId, openingPiece(joined, 0, before)],
      [right.scene.sceneId, openingPiece(joined, before, joined.preMusic.durationSec)]];
  }
  return [patch(left, before), patch(right, after)];
}
