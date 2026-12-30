/**
 * Plans a Video Timeline slip (same shot length, other source footage) or roll (move one cut, same total length) from the lane, without changing it.
 *
 * Both work on the lane as it plays (`playedSegments`) and answer with whole replacement entries, so the editor can
 * preview a plan and apply it as one edit. Slip counts frames of source footage at the cut's frame rate, which keeps
 * the rendered frame count at any speed. Roll counts frames of the timeline, the same time on both sides of the cut.
 */

import { clamp } from './formatters';
import { fitFadePatch, historySourceDuration, playedDuration, resolvePlaybackLanes, segmentDuration, timelineFps } from './videoTimelineModel.js';
import { MAX_STILL_SEC } from '../../../server/lib/video/videoTimelineConstraints.js';
import { minTrimSec } from '../../../server/lib/video/videoTimelineSourceSpans.js';
import { dissolveHasFootage, segmentFrames } from '../../../server/lib/video/videoTimelineCutFrames.js';
import { clipSpeedRate } from '../../../server/lib/musicVideo/musicVideoLayers.js';
import { blenderCutEffects, sceneCutEffect } from '../../../server/lib/musicVideo/musicVideoCutEffects.js';
import { sceneWipeCuts } from '../../../server/lib/musicVideo/musicVideoTransitions.js';
import { isWholeShotSignal } from '../../../server/lib/musicVideo/signalTuning.js';
import { splitShotEffects } from '../../../server/lib/film/shotText.js';

const SLACK = 1e-6;
// The shortest window normalizeShotText keeps.
const TEXT_WINDOW_SEC = 0.1;
const MISSING = 'Its source is missing.';

const wholeFrames = (sec, fps) => Math.max(0, Math.floor(sec * fps + SLACK));
const ms = (sec) => Math.round(sec * 1000) / 1000;
const inSource = (value, max) => clamp(value, 0, max ?? Infinity);
const sourceSecOf = (segment, metaFor) => (segment.type === 'still' ? null : historySourceDuration(metaFor(segment.clipId)));

/** The video lane as it plays: trims clamped to their sources, fades refit. */
export const playedSegments = (segments, metaFor) => resolvePlaybackLanes(
  { segments, audio: { tracks: [] } },
  { sourceDurationFor: (clipId) => historySourceDuration(metaFor(clipId)), bedDurationFor: () => null },
).segments;

/**
 * What a plan was made from. It differs after any change to the video lane (an edit, an undo, a reload) or to what
 * is known about its sources, and a plan made before must then not be applied.
 */
export const cutEditBasis = (segments, metaFor) => JSON.stringify([
  timelineFps(segments, metaFor),
  segments,
  segments.map((segment) => sourceSecOf(segment, metaFor)),
]);

/** The cut effects each boundary renders, in frames: `[{ dissolve, fade, wipe }]` by the outgoing segment. */
function renderedCutEffects(segments, fps, metaFor) {
  let cursor = 0;
  const shots = segments.map((segment) => {
    const startFrame = cursor;
    cursor += segmentFrames({ ...segment, duration: segmentDuration(segment) }, fps);
    return { segment, startFrame, endFrame: cursor };
  });
  const rendered = segments.map(() => ({ dissolve: 0, fade: 0, wipe: 0 }));
  const blends = blenderCutEffects(shots.map(({ segment, startFrame, endFrame }, id) => (
    { id, startFrame, endFrame, cutEffect: sceneCutEffect(segment) }
  )), { fps });
  for (const blend of blends) {
    const { index } = blend;
    if (blend.style === 'fade-black') rendered[index].fade = blend.outFrames + blend.inFrames;
    if (blend.style !== 'dissolve' || index === segments.length - 1) continue;
    const outgoing = { ...segments[index], sourceSec: sourceSecOf(segments[index], metaFor) };
    if (dissolveHasFootage(outgoing, segments[index + 1], blend, fps)) rendered[index].dissolve = blend.beforeFrames + blend.afterFrames;
  }
  const scenes = shots.map(({ segment, startFrame, endFrame }, index) => {
    const { cutEffect, transitionOut, wipeIn, wipeOut } = segment;
    return { sceneId: String(index), startSec: startFrame / fps, endSec: endFrame / fps, cutEffect, transitionOut, wipeIn, wipeOut };
  });
  for (const wipe of sceneWipeCuts(scenes, fps)) rendered[Number(wipe.fromSceneId)].wipe = wipe.frames;
  return rendered;
}

const CUT_EFFECT_NAMES = { dissolve: 'dissolve', fade: 'fade through black', wipe: 'wipe' };

/** Why an edit cannot keep a cut effect the render now draws, or null. */
function lostCutEffect(before, after, fps, metaFor) {
  const now = renderedCutEffects(before, fps, metaFor);
  const next = renderedCutEffects(after, fps, metaFor);
  for (let index = 0; index < now.length; index++) {
    for (const kind of Object.keys(CUT_EFFECT_NAMES)) {
      if (next[index][kind] < now[index][kind]) {
        const need = kind === 'dissolve' ? 'spare footage past both trims' : 'longer clips around it';
        return `This would drop or shorten the ${CUT_EFFECT_NAMES[kind]} between clips ${index + 1} and ${index + 2}, which needs ${need}.`;
      }
    }
  }
  return null;
}

/** Slip: the source window of one clip moves by `delta` frames of footage. Positive shows a later picture of the shot. */
function planSlip({ segments, index, delta, fps, metaFor, isMissing }) {
  const segment = segments[index];
  if (!segment) return { reason: 'Select a clip.' };
  if (segment.type === 'still') return { reason: 'A still has no source footage to slip.' };
  if (isMissing(segment)) return { reason: MISSING };
  const sourceSec = sourceSecOf(segment, metaFor);
  if (sourceSec == null) return { reason: 'The source length of this clip is unknown.' };
  // Reversed, a later picture of the shot is earlier in the source file.
  const before = segment.inSec;
  const after = sourceSec - segment.outSec;
  const max = wholeFrames(segment.reverse ? before : after, fps);
  const min = 0 - wholeFrames(segment.reverse ? after : before, fps);
  if (!max && !min) return { reason: 'The clip already uses its whole source.' };
  const maxBy = segment.reverse ? 'the start of the source' : 'the end of the source';
  const minBy = segment.reverse ? 'the end of the source' : 'the start of the source';
  const range = { min, max, minBy, maxBy };
  // Outside the source nothing is applied: the typed number is refused, not cut to fit.
  if (delta > max || delta < min) {
    return { ...range, delta: 0, refusal: `Only ${delta > max ? `+${max}` : min} frames are available: the picture reaches ${delta > max ? maxBy : minBy}.` };
  }
  const shift = ((segment.reverse ? -1 : 1) * delta) / fps;
  const clip = { ...segment, inSec: inSource(segment.inSec + shift, sourceSec), outSec: inSource(segment.outSec + shift, sourceSec) };
  const next = segments.with(index, clip);
  const refusal = delta ? lostCutEffect(segments, next, fps, metaFor) : null;
  return { ...range, delta, refusal, changes: { [index]: clip }, notes: [] };
}

/** How far one side of a cut can grow or shrink, in timeline seconds. */
function sideRoom(segment, fps, metaFor) {
  const still = segment.type === 'still';
  const length = still ? segment.durationSec : playedDuration(segment);
  if (still) {
    const grow = MAX_STILL_SEC - length;
    return { still, shrink: length - 1 / fps, growEnd: grow, growStart: grow };
  }
  const rate = clipSpeedRate(segment);
  const sourceSec = sourceSecOf(segment, metaFor);
  const shortest = Math.max(1 / fps, minTrimSec(metaFor(segment.clipId)?.fps) / rate);
  // Past the Out point only a known source length says how far the footage goes.
  const pastOut = sourceSec == null ? 0 : (sourceSec - segment.outSec) / rate;
  const beforeIn = segment.inSec / rate;
  return {
    still,
    unknown: sourceSec == null,
    shrink: length - shortest,
    growEnd: segment.reverse ? beforeIn : pastOut,
    growStart: segment.reverse ? pastOut : beforeIn,
  };
}

const growLimit = (side, room, end, segment) => {
  if (room.still) return `the ${side} still's longest length`;
  const atSourceEnd = (end === 'end') !== Boolean(segment.reverse);
  if (atSourceEnd && room.unknown) return `the ${side} clip's unknown source length`;
  return `the ${atSourceEnd ? 'end' : 'start'} of the ${side} clip's source`;
};
const shrinkLimit = (side, room) => `the ${side} ${room.still ? "still's" : "clip's"} shortest length`;

/** A clip or still with `delta` more seconds at its `'end'` or less at its `'start'`. */
function rolledEntry(segment, edge, delta, metaFor) {
  if (segment.type === 'still') {
    return { ...segment, durationSec: segment.durationSec + (edge === 'end' ? delta : -delta) };
  }
  const source = delta * clipSpeedRate(segment);
  const sourceSec = sourceSecOf(segment, metaFor);
  // The end of the shot is its Out point, or its In point when it plays reversed; the start is the other one.
  const movesOut = (edge === 'end') !== Boolean(segment.reverse);
  const direction = segment.reverse ? -1 : 1;
  return movesOut
    ? { ...segment, outSec: inSource(segment.outSec + direction * source, sourceSec) }
    : { ...segment, inSec: inSource(segment.inSec + direction * source, sourceSec) };
}

const fitted = (segment) => ({ ...segment, ...fitFadePatch(segment, {}, segmentDuration(segment)) });
const fadesChanged = (a, b) => (a.fadeInSec || 0) !== (b.fadeInSec || 0) || (a.fadeOutSec || 0) !== (b.fadeOutSec || 0);
const timedGlitches = (segment) => (segment.glitches || []).filter((glitch) => !isWholeShotSignal(glitch));
const glitchCount = (count) => `${count} timed glitch${count === 1 ? '' : 'es'}`;

/**
 * The second clip's timed effects after its start moved `delta` seconds later, each still on its picture. Glitches
 * follow the split rule. A title that begins with the shot keeps beginning with it.
 */
function retimeSecond(segment, delta) {
  const next = { ...segment };
  const notes = [];
  if (segment.glitches) {
    next.glitches = splitShotEffects({ glitches: segment.glitches }, delta)[1].glitches;
    const removed = timedGlitches(segment).length - timedGlitches(next).length;
    if (removed) notes.push(`${glitchCount(removed)} on the second clip ${removed === 1 ? 'falls before its new start and is' : 'fall before its new start and are'} removed.`);
    if (timedGlitches(next).length) notes.push('Timed glitches on the second clip move with their pictures.');
  }
  const text = segment.textEffect;
  if (!text) return { segment: next, notes };
  const startSec = text.startSec > 0 ? Math.max(0, ms(text.startSec - delta)) : 0;
  const endSec = text.endSec == null ? null : ms(text.endSec - delta);
  if (endSec != null && endSec <= 0) {
    next.textEffect = undefined;
    notes.push("The second clip's shot text ends before its new start and is removed.");
    return { segment: next, notes };
  }
  const { startSec: _start, endSec: _end, ...words } = text;
  next.textEffect = {
    ...words,
    ...(startSec > 0 ? { startSec } : {}),
    ...(endSec == null ? {} : { endSec: Math.max(endSec, ms(startSec + TEXT_WINDOW_SEC)) }),
  };
  if (startSec > 0 || endSec != null) notes.push("The second clip's shot text window moves with its pictures.");
  else notes.push("The second clip's shot text still starts with the shot.");
  return { segment: next, notes };
}

/** The first clip's timed effects that a shorter length hides. They stay saved, so rolling back shows them again. */
function hiddenOnFirst(segment, length, newLength) {
  if (!(newLength < length)) return [];
  const notes = [];
  const hidden = timedGlitches(segment).filter((glitch) => glitch.atSec >= newLength && glitch.atSec < length).length;
  if (hidden) notes.push(`${glitchCount(hidden)} on the first clip ${hidden === 1 ? 'falls' : 'fall'} after its new end and will not show.`);
  const text = segment.textEffect;
  if (!text) return notes;
  const startSec = text.startSec ?? 0;
  if (startSec >= newLength && startSec < length) notes.push("The first clip's shot text starts after its new end and will not show.");
  else if (text.endSec != null && text.endSec > newLength) notes.push("The first clip's shot text window is cut short.");
  return notes;
}

/**
 * Why a roll of `delta` frames would change the rendered length, or null. A retimed clip renders a whole number of
 * frames, so at some offsets its two sides do not add up to the frames they had. Names the nearest offset that does.
 */
function lengthRefusal({ first, second, delta, range, fps, metaFor }) {
  const frames = (segment) => segmentFrames({ ...segment, duration: segmentDuration(segment) }, fps);
  const total = frames(first) + frames(second);
  const driftAt = (offset) => frames(rolledEntry(first, 'end', offset / fps, metaFor))
    + frames(rolledEntry(second, 'start', offset / fps, metaFor)) - total;
  const drift = driftAt(delta);
  if (!drift) return null;
  const works = (offset) => offset !== 0 && offset >= range.min && offset <= range.max && !driftAt(offset);
  let nearest = null;
  for (let away = 1; nearest == null && away <= range.max - range.min; away++) {
    nearest = [delta - away, delta + away].find(works) ?? null;
  }
  const count = Math.abs(drift);
  return `At this speed the render would come out ${count} frame${count === 1 ? '' : 's'} ${drift > 0 ? 'longer' : 'shorter'}, moving later pictures against the sound. ${
    nearest == null ? 'No other offset keeps the length.' : `The nearest offset that keeps the length is ${nearest > 0 ? '+' : ''}${nearest}.`}`;
}

/** Roll: the cut after `segments[index]` moves `delta` timeline frames. Positive grows the first clip and shortens the second. */
function planRoll({ segments, index, delta, fps, metaFor, isMissing }) {
  const first = segments[index];
  const second = segments[index + 1];
  if (!first || !second) return { reason: 'There is no cut here.' };
  if (isMissing(first) || isMissing(second)) return { reason: 'One of the two clips is missing its source.' };
  if (first.type === 'clip' && first.holdSec > 0) return { reason: 'The first clip holds its last frame, so its end cannot roll.' };
  const a = sideRoom(first, fps, metaFor);
  const b = sideRoom(second, fps, metaFor);
  // Both sides are clamped together: the tighter one limits the move.
  const limit = (...sides) => sides.map(([room, by]) => ({ frames: wholeFrames(room, fps), by }))
    .reduce((tightest, side) => (side.frames < tightest.frames ? side : tightest));
  const later = limit([a.growEnd, growLimit('first', a, 'end', first)], [b.shrink, shrinkLimit('second', b)]);
  const earlier = limit([a.shrink, shrinkLimit('first', a)], [b.growStart, growLimit('second', b, 'start', second)]);
  const range = { min: 0 - earlier.frames, max: later.frames, minBy: earlier.by, maxBy: later.by };
  if (!later.frames && !earlier.frames) return { reason: `This cut cannot move: ${later.by} and ${earlier.by}.` };

  const effective = clamp(delta, range.min, range.max);
  let limitedBy = null;
  if (delta > range.max) limitedBy = range.maxBy;
  if (delta < range.min) limitedBy = range.minBy;
  if (!effective) return { ...range, delta: 0, limitedBy, changes: { [index]: first, [index + 1]: second }, notes: [] };

  const sec = effective / fps;
  const grown = rolledEntry(first, 'end', sec, metaFor);
  const retimed = retimeSecond(rolledEntry(second, 'start', sec, metaFor), sec);
  const newFirst = fitted(grown);
  const newSecond = fitted(retimed.segment);
  const next = segments.with(index, newFirst).with(index + 1, newSecond);

  const notes = [...hiddenOnFirst(first, segmentDuration(first), segmentDuration(newFirst)), ...retimed.notes];
  if (fadesChanged(grown, newFirst)) notes.push("The first clip's fades are shortened to fit.");
  if (fadesChanged(retimed.segment, newSecond)) notes.push("The second clip's fades are shortened to fit.");
  const refusal = lengthRefusal({ first, second, delta: effective, range, fps, metaFor }) ?? lostCutEffect(segments, next, fps, metaFor);
  return {
    ...range, delta: effective, limitedBy, refusal,
    changes: { [index]: newFirst, [index + 1]: newSecond }, notes,
  };
}

/**
 * Plan `kind` (`'slip'` or `'roll'`) on the clip at `index` (for a roll, the clip before the cut) for `delta` whole
 * frames. `segments` is the lane as it plays. Answers `{ reason }` when the edit is not possible at all, else
 * `{ min, max, minBy, maxBy, delta, limitedBy?, refusal?, changes?, notes? }`: `delta` is what will apply,
 * `refusal` why it cannot, and `changes` the replacement entries by lane index.
 */
export function planCutEdit(kind, { segments, index, delta, metaFor, isMissing = () => false }) {
  const fps = timelineFps(segments, metaFor);
  return (kind === 'slip' ? planSlip : planRoll)({ segments, index, delta, fps, metaFor, isMissing });
}
