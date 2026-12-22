/**
 * Export review items: the required events of a rendered export, their output timing and the reviewer's timecoded verdicts.
 *
 * Items come from the source's intent (actions, spoken and sound cues, intended quiet) mapped through
 * the export's edit map, plus what the edit itself asks to be checked: held frames and joins where
 * the same take plays on both sides. Automated measurements, visual observations and listening
 * evidence stay separate kinds, and only a reviewer's verdict marks an item observed or missing:
 * nothing here passes an item by itself, and an item whose source never reached the output needs
 * manual timing before it can be observed. A motion scan adds its candidates as items of their own. Pure; the service owns files, probes and storage.
 */

import { ServerError } from '../http/serverError.js';
import { round3 } from '../primitives/roundNumber.js';
import { pluralize } from '../textUtils.js';
import { adjacentCuts, editHolds, editJoins, editQuietRanges, mapSourceSpan } from './exportReviewMap.js';

export const EXPORT_REVIEW_ITEM_KINDS = Object.freeze(['action', 'cue', 'hold', 'join', 'silence', 'motion']);
export const EXPORT_REVIEW_VERDICTS = Object.freeze(['observed', 'missing', 'unverified']);
export const EXPORT_REVIEW_EVIDENCE_KINDS = Object.freeze(['measurement', 'visual', 'listening']);
/** What a reviewer must have done to mark an item observed: pictures are watched, sound is listened to. */
export const OBSERVED_NEEDS = Object.freeze({ action: 'visual', hold: 'visual', join: 'visual', motion: 'visual', cue: 'listening', silence: 'listening' });

const PLAYABLE = new Set(['mapped', 'partial', 'repeated', 'ambiguous', 'manual', 'edit', 'measured']);
const WINDOW_PAD_SEC = 0.5;
const MAX_WINDOW_SEC = 20;
const EPS = 0.001;

/** A refusal the route reports as is: `status` 409 for stale evidence, 422 for evidence the export cannot hold. */
const reviewRefusal = (message, status, code) => new ServerError(message, { status, code });

/** A short loop around the item: its whole shot span with both outer joins, capped to stay listenable. */
export function reviewWindow(editMap, range, durationSec) {
  const { cutBeforeSec, cutAfterSec } = adjacentCuts(editMap, range);
  let startSec = Math.min(range.startSec, cutBeforeSec ?? range.startSec) - WINDOW_PAD_SEC;
  let endSec = Math.max(range.endSec, cutAfterSec ?? range.endSec) + WINDOW_PAD_SEC;
  if (endSec - startSec > MAX_WINDOW_SEC) {
    startSec = range.startSec - 2;
    endSec = Math.min(range.endSec + 2, startSec + MAX_WINDOW_SEC);
  }
  return { startSec: round3(Math.max(0, startSec)), endSec: round3(Math.min(durationSec, endSec)), cutBeforeSec, cutAfterSec };
}

/** The Media History preview of a take, or null for a take without an entry. */
export const takePreviewLink = (historyId) => (historyId ? `/media/history?preview=${encodeURIComponent(`video:${historyId}`)}` : null);

const placed = (item) => item.mapping.ranges[0]?.startSec ?? Infinity;

/**
 * The review's items, in output order (unplaced items last, in intent order). `intents` are
 * `{ id, kind, label, shotId?, takeFile?, takeHistoryId?, source?: { takeFile, startSec, endSec }, output?: { startSec, endSec }, links? }`:
 * a `source` anchor is in the take's own seconds and goes through the edit map; an `output` anchor
 * (a song-timed lyric, say) is already on the export's clock.
 */
export function buildReviewItems({ editMap, intents = [], durationSec }) {
  const items = intents.map((intent) => {
    const mapping = intent.output
      ? { status: 'mapped', ranges: [{ startSec: round3(intent.output.startSec), endSec: round3(Math.min(durationSec, intent.output.endSec)) }] }
      : mapSourceSpan(editMap, intent.source || {});
    return { ...intent, mapping };
  });
  for (const hold of editHolds(editMap)) {
    const segment = editMap.segments[hold.segmentIndex];
    items.push({
      id: `hold:${hold.segmentIndex}`, kind: 'hold', label: `Held last frame for ${(hold.endSec - hold.startSec).toFixed(2)} s`,
      shotId: segment?.shotId ?? null, takeFile: segment?.takeFile ?? null, takeHistoryId: segment?.takeHistoryId ?? null,
      expectedSec: round3(hold.endSec - hold.startSec), mapping: { status: 'edit', ranges: [{ startSec: hold.startSec, endSec: hold.endSec, segmentIndex: hold.segmentIndex }] },
    });
  }
  for (const join of editJoins(editMap)) {
    if (!join.repeat) continue;
    const segment = editMap.segments[join.after];
    const repeatSec = join.repeat.sourceEndSec - join.repeat.sourceStartSec;
    items.push({
      id: `join:${join.before}-${join.after}`, kind: 'join', label: `Source ${join.repeat.sourceStartSec.toFixed(2)}–${join.repeat.sourceEndSec.toFixed(2)} s plays on both sides of this cut`,
      shotId: segment?.shotId ?? null, takeFile: join.repeat.takeFile, takeHistoryId: segment?.takeHistoryId ?? null, repeat: join.repeat,
      mapping: { status: 'edit', ranges: [{ startSec: round3(Math.max(0, join.atSec - repeatSec)), endSec: round3(Math.min(durationSec, join.atSec + repeatSec)), segmentIndex: join.after }] },
    });
  }
  for (const [n, quiet] of editQuietRanges(editMap).entries()) {
    items.push({ id: `silence:${n}`, kind: 'silence', label: 'No soundtrack or clip sound is planned here', mapping: { status: 'edit', ranges: [quiet] } });
  }
  return items
    .map((item, order) => ({ item, order }))
    .sort((a, b) => (placed(a.item) - placed(b.item)) || (a.order - b.order))
    .map(({ item }) => {
      const range = item.mapping.ranges[0];
      return {
        ...item,
        ...(range ? { window: reviewWindow(editMap, range, durationSec) } : {}),
        verdict: null,
        evidence: [],
      };
    });
}

const boundedRange = ({ startSec, endSec }, durationSec) => {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec || endSec > durationSec + EPS) {
    throw reviewRefusal(`The range ${startSec}–${endSec} s is outside this export (0–${durationSec} s).`, 422, 'EXPORT_REVIEW_OUT_OF_BOUNDS');
  }
  return { startSec: round3(startSec), endSec: round3(endSec) };
};

/** Refuse a write against an export whose file changed, or one that names an older revision than the review. */
export function assertReviewWritable(review, { mediaRevision, current }) {
  if (current.status !== 'current') {
    throw reviewRefusal(current.status === 'unavailable'
      ? 'The exported file cannot be read, so nothing in it can be judged. Restore or re-render it, then start a new review.'
      : 'The export was replaced after this review started. Its verdicts stay in the history; start a review of the new export.', 409, 'EXPORT_REVIEW_STALE');
  }
  if (mediaRevision !== review.mediaRevision) {
    throw reviewRefusal('This evidence was taken on a different revision of the export. Reload the review and judge the current file.', 409, 'EXPORT_REVIEW_STALE');
  }
}

const findItem = (review, itemId) => {
  const item = review.items.find((entry) => entry.id === itemId);
  if (!item) throw reviewRefusal('This review has no such item.', 404, 'NOT_FOUND');
  return item;
};

/**
 * Record a reviewer's verdict on one item, with the observation and the output range it rests on.
 * `observed` needs the item's modality (a cue is heard, an action is seen), a sound in the file for a
 * cue, and a placement on the output (a trimmed-out event needs manual timing first).
 */
export function applyVerdict(review, itemId, { verdict, evidenceKind, observation, startSec, endSec, deliberate = false }, { at, hasAudio }) {
  const item = findItem(review, itemId);
  const range = boundedRange({ startSec, endSec }, review.durationSec);
  if (verdict === 'observed') {
    if (evidenceKind !== OBSERVED_NEEDS[item.kind]) {
      throw reviewRefusal(`A ${item.kind} is observed only by ${OBSERVED_NEEDS[item.kind] === 'listening' ? 'listening to' : 'watching'} the export; ${evidenceKind} evidence cannot confirm it.`, 422, 'EXPORT_REVIEW_MODALITY');
    }
    if (item.kind === 'cue' && hasAudio !== true) {
      throw reviewRefusal(hasAudio === false ? 'The export has no audio stream, so no cue in it can be heard.' : 'Whether the export has audio is unknown, so a cue cannot be confirmed yet.', 422, 'EXPORT_REVIEW_NO_AUDIO');
    }
    if (!PLAYABLE.has(item.mapping.status)) {
      throw reviewRefusal('This event is not placed in the export. Set its timing on the export before marking it observed.', 422, 'EXPORT_REVIEW_UNPLACED');
    }
  }
  if (deliberate && item.kind !== 'join') throw reviewRefusal('Only a repeated join can be kept as deliberate.', 422, 'VALIDATION_ERROR');
  if (item.kind === 'join' && verdict === 'observed' && !deliberate) {
    throw reviewRefusal('A repeat across a cut is cleared only by keeping it as deliberate. Otherwise record it as missing for a correction.', 422, 'EXPORT_REVIEW_REPEAT');
  }
  const evidence = { kind: evidenceKind, note: observation, ...range, at, verdict };
  item.evidence = [...item.evidence, evidence];
  item.verdict = { value: verdict, ...range, evidenceKind, observation, at, ...(deliberate ? { deliberate: true } : {}) };
  review.updatedAt = at;
  return item;
}

/** Place an item on the export by hand, keeping what the edit map said about it. */
export function applyManualTiming(review, itemId, { startSec, endSec, note = '' }, { at }) {
  const item = findItem(review, itemId);
  const range = boundedRange({ startSec, endSec }, review.durationSec);
  item.mapping = { status: 'manual', ranges: [range], mappedAs: item.mapping.mappedAs ?? item.mapping.status, ...(note ? { note } : {}) };
  item.window = { ...range };
  review.updatedAt = at;
  return item;
}

/** A reviewer-added item (a sound that should not be there, an event the intent never named). */
export function addReviewerItem(review, { kind, label, startSec, endSec }, { at, id }) {
  const range = boundedRange({ startSec, endSec }, review.durationSec);
  const item = { id, kind, label, added: true, mapping: { status: 'manual', ranges: [range] }, window: { ...range }, verdict: null, evidence: [] };
  review.items = [...review.items, item].sort((a, b) => placed(a) - placed(b));
  review.updatedAt = at;
  return item;
}

/** What a motion finding saw, in words, and the numbers behind it. */
function describeMotion({ kind, brighter, frames, measured, recurs }) {
  const count = frames.filter((frame) => frame.role === 'during').length;
  const again = recurs ? ` (${recurs.count} times, about every ${recurs.everySec.toFixed(2)} s)` : '';
  if (kind === 'repeat') {
    return {
      label: `${count === 1 ? 'A frame repeats' : `The picture stalls for ${pluralize(count, 'frame')}`} during movement, with a jump${again}`,
      note: `The picture changes by ${measured.repeatChange} of 255 at the repeat, ${measured.motionChange} around it and ${measured.jumpChange} at the jump.`,
    };
  }
  return {
    label: kind === 'flash'
      ? `The picture ${brighter ? 'brightens' : 'darkens'} for ${pluralize(count, 'frame')} and returns${again}`
      : `${pluralize(count, 'different frame')} ${count === 1 ? 'cuts' : 'cut'} in, then the picture returns${again}`,
    note: `The picture changes by ${measured.insertChange} of 255 and comes back to within ${measured.returnChange} of the frame before.`,
  };
}

const MOTION_WINDOW_PAD_SEC = 0.5;

/**
 * Add a motion scan's findings (motionGlitches.js) as open items, each with its shot where the edit
 * map places one. A finding already on the review keeps its item and verdict. Returns how many were added.
 */
export function addMotionItems(review, findings, { at }) {
  const known = new Set(review.items.map((item) => item.id));
  const added = findings.map((finding) => {
    const { kind, startSec, endSec, frames, recurs } = finding;
    const segment = review.editMap?.segments?.find((entry) => startSec >= entry.outStartSec - EPS && startSec < entry.outEndSec - EPS);
    // A Film edit names its takes, not its shots: the intent items say which shot a take belongs to.
    const related = segment ? review.items.filter((item) => item.shotId && (segment.shotId ? item.shotId === segment.shotId : segment.takeFile && item.takeFile === segment.takeFile)) : [];
    const shotIds = new Set(related.map((item) => item.shotId));
    const shotId = segment?.shotId ?? (shotIds.size === 1 ? related[0].shotId : null);
    // A shot can have several takes, so the take link is the one this segment plays.
    const take = takePreviewLink(segment?.takeHistoryId) ?? related.find((item) => item.takeFile && item.takeFile === segment.takeFile)?.links?.take ?? null;
    const links = { ...(shotId ? related.find((item) => item.links)?.links : {}), take };
    const range = { startSec, endSec };
    const { label, note } = describeMotion(finding);
    // A recurring one plays from its first to its last occurrence, as far as a window goes.
    const playTo = Math.min((recurs?.endSec ?? endSec) + MOTION_WINDOW_PAD_SEC, startSec + MAX_WINDOW_SEC, review.durationSec);
    return {
      id: `motion:${kind}:${Math.round(startSec * 1000)}`, kind: 'motion', label, shotId,
      takeFile: segment?.takeFile ?? null, takeHistoryId: segment?.takeHistoryId ?? null, links,
      motion: { kind, frames, ...(recurs ? { recurs } : {}) },
      mapping: { status: 'measured', ranges: [{ ...range, ...(segment ? { segmentIndex: segment.index } : {}) }] },
      window: { startSec: round3(Math.max(0, startSec - MOTION_WINDOW_PAD_SEC)), endSec: round3(playTo), ...adjacentCuts(review.editMap, range) },
      verdict: null,
      evidence: [{ kind: 'measurement', note: `${note} It can be deliberate: watch it before judging.`, ...range, at, metric: { motion: kind, ...finding.measured } }],
    };
  }).filter((item) => !known.has(item.id));
  review.items = [...review.items, ...added].sort((a, b) => placed(a) - placed(b));
  review.updatedAt = at;
  return added.length;
}

/** An item is resolved once a reviewer saw or heard it, or kept a repeated join on purpose. */
export const itemResolved = (item) => item.verdict?.value === 'observed';

export function summarizeReview(review) {
  const count = (value) => review.items.filter((item) => (item.verdict?.value ?? 'unverified') === value).length;
  const observed = count('observed');
  const unresolved = review.items.filter((item) => !itemResolved(item)).map((item) => item.id);
  return { total: review.items.length, observed, missing: count('missing'), unverified: count('unverified'), unresolved, partial: observed > 0 && unresolved.length > 0 };
}

const fmt = (sec) => `${Number(sec).toFixed(2)} s`;

/**
 * The correction handoff: every unresolved item with where it plays, why it is open and the links to
 * its shot, take and edit. Text for a director or an agent; it changes no source project.
 */
export function correctionHandoff(review) {
  const items = review.items.filter((item) => !itemResolved(item)).map((item) => {
    const range = item.verdict ?? item.mapping.ranges[0] ?? null;
    const reason = item.verdict?.value === 'missing' ? `${item.kind === 'motion' ? 'needs a fix' : 'missing'}: ${item.verdict.observation}`
      : ['trimmed-out', 'not-in-edit', 'unmapped'].includes(item.mapping.status) ? `not in the export (${item.mapping.status})`
        : 'not yet assessed';
    return {
      itemId: item.id, kind: item.kind, label: item.label, reason,
      ...(range ? { startSec: range.startSec, endSec: range.endSec } : {}),
      shotId: item.shotId ?? null, takeFile: item.takeFile ?? null, links: item.links ?? {},
    };
  });
  const lines = items.map((entry) => `- ${entry.kind} ${entry.shotId ? `[${entry.shotId}] ` : ''}${entry.label} — ${entry.reason}${entry.startSec != null ? ` @ ${fmt(entry.startSec)}–${fmt(entry.endSec)}` : ''}`);
  return { items, text: items.length ? `Open items in ${review.subject.label} (${review.filename}, revision ${review.mediaRevision.slice(0, 12)}):\n${lines.join('\n')}` : '' };
}
