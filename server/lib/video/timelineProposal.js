/**
 * Applies the operations of an AI edit proposal to a copy of a Video Timeline's video lane, all of them or none.
 *
 * Index semantics: an operation's `index` is the clip's place in the cut the proposal was made from (the base), never
 * its place after an earlier operation. The base clip's fingerprint must match too. A split clip has two parts, so
 * every later operation on it must say `part`: without it the target is ambiguous and the proposal is refused.
 * Each kind of edit may name a clip (or part) once, and a clip can be split once. A removed clip (or part) leaves
 * the lane only: its media file is untouched, no later operation may name it, and the cut keeps at least one clip.
 *
 * Edits go through the editor's own rules (videoTimelineEdits.js). Where the editor pulls a value back into range,
 * for example an Out point past the end of the source, a proposal is refused instead: the user must review exactly
 * what was proposed. Clip fields this file does not know are carried over unchanged.
 */

import { canonicalStringify } from '../objects.js';
import { sha256Text } from '../fileCore.js';
import { FINGERPRINT_CHARS } from './timelineProposalValidation.js';
import { clampTrim, cutTimelineClip, fitFadePatch, resolvePlaybackSegment, segmentDuration, timelineFps } from './videoTimelineEdits.js';
import { resolveAttachments } from './videoTimelineAttachments.js';
import { historySourceDuration, minTrimSec, MIN_MEDIA_SEC } from './videoTimelineSourceSpans.js';
import { MAX_SEGMENTS } from './videoTimelineConstraints.js';
import { round3 } from '../primitives/roundNumber.js';

// The prompt shows times to the millisecond, so an answer can miss an exact end by that much.
const ROUNDING_SEC = 0.001;

/** Identifies a clip by everything stored about it. */
export const timelineFingerprint = (segment) => sha256Text(canonicalStringify(segment)).slice(0, FINGERPRINT_CHARS);

/** Identifies everything a proposal was made from. A field added to a lane later changes it too. */
export const timelineLanesHash = ({ segments, overlays, audio, finishing, canvas }) => sha256Text(canonicalStringify({
  segments, overlays, audio, finishing: finishing ?? null, canvas: canvas ?? null,
}));

/** What an edit needs to know about a segment's source. `durationSec` is null when it is unknown. */
export const timelineSourceOf = (segment, metaFor) => {
  const meta = segment.type === 'still' ? null : metaFor(segment.clipId);
  return { durationSec: historySourceDuration(meta), fps: meta?.fps };
};

const refuse = (code, message) => ({ refusal: { code, message } });
const withoutUndefined = (segment) => Object.fromEntries(Object.entries(segment).filter(([, value]) => value !== undefined));

function trim(segment, { inSec, outSec, durationSec }, { source }) {
  if (segment.type === 'still') {
    if (durationSec === undefined || inSec !== undefined || outSec !== undefined) {
      return refuse('UNSUPPORTED_EDIT', 'is a still image, which has a durationSec and no In or Out');
    }
    if (durationSec < MIN_MEDIA_SEC) return refuse('TOO_SHORT', 'would be too short to show');
    return { segments: [{ ...segment, ...fitFadePatch(segment, { durationSec }, durationSec) }] };
  }
  if (durationSec !== undefined) return refuse('UNSUPPORTED_EDIT', 'is a video clip, which has an In and Out and no durationSec');
  const played = resolvePlaybackSegment(segment, source.durationSec);
  const next = { inSec: inSec ?? played.inSec, outSec: outSec ?? played.outSec };
  if (source.durationSec == null) {
    if (next.inSec < played.inSec - ROUNDING_SEC || next.outSec > played.outSec + ROUNDING_SEC) {
      return refuse('SOURCE_TOO_SHORT', 'can only be made shorter, because the length of its source is unknown');
    }
  } else if (next.outSec > source.durationSec + ROUNDING_SEC) {
    return refuse('SOURCE_TOO_SHORT', `needs its source up to ${round3(next.outSec)} s, and the source ends at ${round3(source.durationSec)} s`);
  }
  if (next.outSec - next.inSec < minTrimSec(source.fps) - ROUNDING_SEC / 1000) return refuse('TOO_SHORT', 'would be shorter than one frame');
  return { segments: [{ ...played, ...clampTrim(played, next, source.durationSec, source.fps) }] };
}

function split(segment, { atSec }, { source, fps }) {
  const played = resolvePlaybackSegment(segment, source.durationSec);
  const { clips } = cutTimelineClip(played, atSec, 'split', { fps, sourceDur: source.durationSec, sourceFps: source.fps });
  if (!clips) return refuse('CANNOT_SPLIT', `cannot be split at ${round3(atSec)} s, which is outside it, in its held last frame or too close to an end`);
  return { segments: clips.map(withoutUndefined) };
}

function volume(segment, edit) {
  if (segment.type === 'still') return refuse('UNSUPPORTED_EDIT', 'is a still image, which has no sound');
  return { segments: [{ ...segment, volume: edit.volume }] };
}

function fades(segment, edit, { source }) {
  const played = resolvePlaybackSegment(segment, source.durationSec);
  const fadeInSec = edit.fadeInSec ?? played.fadeInSec ?? 0;
  const fadeOutSec = edit.fadeOutSec ?? played.fadeOutSec ?? 0;
  if (fadeInSec + fadeOutSec > segmentDuration(played) + ROUNDING_SEC / 1000) {
    return refuse('FADES_TOO_LONG', `would fade for ${round3(fadeInSec + fadeOutSec)} s and plays for ${round3(segmentDuration(played))} s`);
  }
  return { segments: [{ ...segment, fadeInSec, fadeOutSec }] };
}

const EDITS = { trim, split, volume, fades };

/**
 * `segments` with `operations` applied in order, as `{ items: [{ index, part, segment, moved }], removed }`, `items`
 * in playing order and `removed` the entries taken out, or `{ refusal: { code, message } }` for the first operation
 * that cannot be applied exactly as it is written.
 * `metaFor(clipId)` gives a clip's Media History entry, or null. `storedFps` is the rate stored with the cut.
 */
export function applyTimelineOperations(segments, operations, metaFor, storedFps = null) {
  // The rate of the cut as it is: the save stores that one, also when an edit brings another clip to the front.
  const fps = timelineFps(segments, metaFor, storedFps);
  const fingerprints = segments.map(timelineFingerprint);
  const used = new Set();
  let items = segments.map((segment, index) => ({ index, part: null, segment, moved: false }));
  const removed = [];

  const find = ({ index, fingerprint, part }) => {
    if (fingerprints[index] !== fingerprint) return refuse('UNKNOWN_TARGET', 'is not a clip of this cut: its index and fingerprint do not match');
    const gone = !items.some((item) => item.index === index)
      || removed.some((item) => item.index === index && item.part === (part ?? null));
    if (gone) return refuse('REMOVED_TARGET', 'was removed by an earlier edit');
    const at = items.findIndex((item) => item.index === index && item.part === (part ?? null));
    if (at >= 0) return { at };
    return part
      ? refuse('UNKNOWN_TARGET', `has no ${part} part, because it is not split`)
      : refuse('AMBIGUOUS_TARGET', 'is split by then, so the edit must name its first or second part');
  };
  const failed = (number, op, { index, part }, { code, message }) => ({
    refusal: { code, message: `Edit ${number} (${op}): clip ${index + 1}${part ? `, ${part} part,` : ''} ${message}.` },
  });

  for (const [order, operation] of operations.entries()) {
    const { op, index, part } = operation;
    const number = order + 1;
    const key = op === 'split' ? `split:${index}` : `${op}:${index}:${part ?? ''}`;
    // A second removal of one clip is refused by `find`, which says that it is gone.
    if (op !== 'remove' && used.has(key)) return failed(number, op, operation, { code: 'DUPLICATE_OPERATION', message: 'already has an edit of this kind' });
    used.add(key);
    const target = find(operation);
    if (target.refusal) return failed(number, op, operation, target.refusal);
    const item = items[target.at];

    if (op === 'remove') {
      if (items.length === 1) return failed(number, op, operation, { code: 'EMPTY_CUT', message: 'is the last clip left, and a cut needs at least one' });
      removed.push(item);
      items = items.toSpliced(target.at, 1);
      continue;
    }

    if (op === 'move') {
      const anchor = operation.after && find(operation.after);
      if (anchor?.refusal) return failed(number, op, operation.after, anchor.refusal);
      if (anchor?.at === target.at) return failed(number, op, operation, { code: 'AMBIGUOUS_TARGET', message: 'cannot be moved after itself' });
      const rest = items.toSpliced(target.at, 1);
      const to = anchor ? rest.indexOf(items[anchor.at]) + 1 : 0;
      items = rest.toSpliced(to, 0, { ...item, moved: item.moved || to !== target.at });
      continue;
    }

    const edited = EDITS[op](item.segment, operation, { source: timelineSourceOf(item.segment, metaFor), fps });
    if (edited.refusal) return failed(number, op, operation, edited.refusal);
    const parts = edited.segments.length === 2 ? ['first', 'second'] : [item.part];
    items = items.toSpliced(target.at, 1, ...edited.segments.map((segment, i) => ({ ...item, part: parts[i], segment })));
    if (items.length > MAX_SEGMENTS) return failed(number, op, operation, { code: 'TOO_MANY_CLIPS', message: `cannot be split: a cut holds at most ${MAX_SEGMENTS} clips` });
  }

  if (canonicalStringify(items.map((item) => item.segment)) === canonicalStringify(segments)) {
    return refuse('NO_CHANGE', 'The edits change nothing in this cut.');
  }
  return { items, removed };
}

const ENTRY_NAMES = { overlay: 'Overlay', audio: 'Audio track' };
const PLACE_PROBLEMS = {
  'before-start': 'would start before the cut begins',
  'past-end': 'would start after the cut ends',
};

/**
 * The overlays and audio of `project` once its video lane is `segments`: attached entries move with their clip, by the
 * same rules as a save. Returns `{ overlays, audio }`, or a `{ refusal }` when an entry would lose the moment it is
 * attached to or leave the cut. Only the director can say what should happen to it then.
 */
export function settleProposedLanes(project, segments, metaFor) {
  const { overlays, audio } = project;
  let made = 0;
  const { lanes, unresolved, refused } = resolveAttachments(project, { segments, overlays, audio }, {
    // The save gives the real ids. These only have to be the same each time the proposal is checked.
    newId: () => `proposed-${made += 1}`,
    sourceDurationFor: (clipId) => historySourceDuration(metaFor(clipId)),
  });
  const [lost] = [...unresolved, ...refused];
  if (!lost) return { overlays: lanes.overlays, audio: lanes.audio };
  const entries = lost.lane === 'audio' ? audio.tracks : overlays;
  const name = `${ENTRY_NAMES[lost.lane]} ${entries.findIndex(({ placementId }) => placementId === lost.id) + 1}`;
  const parent = project.segments.findIndex(({ placementId }) => placementId === lost.entry.attachment.parentId) + 1;
  return refuse('ATTACHMENT_CONFLICT', lost.reason
    ? `${name} is attached to clip ${parent} and ${PLACE_PROBLEMS[lost.reason]}. Detach it first, or ask for edits that keep it in the cut.`
    : `${name} is attached to a moment of clip ${parent} that the edits cut out. Detach it first, or ask for edits that keep that moment.`);
}
