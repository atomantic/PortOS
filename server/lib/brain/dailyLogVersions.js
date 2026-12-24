/**
 * Versions of a Daily Log day: which writes each one includes, and one day from two that were written independently.
 *
 * A day is one record per date, and sync keeps the later `updatedAt`. Alone, that drops the text of the other machine
 * when both write a day before they sync. So every write is known by its machine and time (`by`, `at`), and a day
 * says which writes it includes:
 *
 *   segments[]     carry the `by` and `at` of the write that added them
 *   sync.sections  the write that each automatic section comes from
 *   sync.seen      per machine, the time of its newest write that this day includes
 *   sync.at        the `updatedAt` that `sync` describes
 *
 * Something that only one version has is new when the other version has not seen its write, and was removed there when
 * it has. The content follows from the segments and sections, so machines that merge the same versions get the same
 * day in any order.
 *
 * A PortOS without this module keeps `sync` when it writes a day, but does not update it. `sync.at` then no longer
 * matches `updatedAt`. Such a write has no machine, only the version it was made on, so that version names its writer:
 * the same machine can have dropped an earlier write of its own when it took that version over.
 */
import { buildMarkers, hasMarkedSection, readMarkedSection, replaceMarkedSection } from '../markedSection.js';
import { compareNewerWins, parseTsMs } from '../lwwTimestamp.js';
import { DIGEST_MARKERS } from './activityDigestSection.js';
import { uniteText } from './uniteText.js';

// The one-line goal scorecard in the Daily Log entry of the week's anchor day.
export const SCORECARD_DIGEST_MARKERS = buildMarkers('goal-scorecard');

// Every section that `brainJournal.upsertAutoSection` writes. A merged day keeps one of each; a section that is not
// listed here counts as the user's text.
const AUTO_SECTIONS = Object.entries({ digest: DIGEST_MARKERS, scorecard: SCORECARD_DIGEST_MARKERS });
const OLDER = 'older';
const olderWriter = (sync) => (sync ? `${OLDER} ${sync.at}` : OLDER);

export function withoutAutoSections(text) {
  let rest = text || '';
  for (const [, markers] of AUTO_SECTIONS) {
    while (hasMarkedSection(rest, markers)) rest = replaceMarkedSection(rest, null, markers);
  }
  return rest;
}

const squash = (text) => text.replace(/\s+/g, ' ').trim();

// A segment is added below the text before it. An `edit` segment is a rewrite of the whole day, so a second one comes
// from another machine that started from the same text.
const joinSegments = (segments) => segments.reduce((text, segment) => {
  if (!text) return segment.text;
  return segment.source === 'edit' ? uniteText(text, segment.text) : `${text.trimEnd()}\n\n${segment.text}`;
}, '');

function readSegments(day) {
  const text = withoutAutoSections(day.content);
  const segments = (Array.isArray(day.segments) ? day.segments : [])
    .map((segment) => ({ ...segment, text: withoutAutoSections(segment?.text) }))
    .filter((segment) => segment.text);
  if (squash(joinSegments(segments)) === squash(text)) return { complete: true, segments };
  return { complete: false, segments: text.trim() ? [{ text, at: day.updatedAt, source: 'edit' }] : [] };
}

/** The day's segments without automatic sections. A day whose segments do not add up to its text gets one for all of it. */
export const dailyLogSegments = (day) => readSegments(day).segments;

function readVersion(day) {
  const { complete, segments } = readSegments(day);
  const described = complete && !!day.sync && day.sync.at === day.updatedAt;
  const last = { by: olderWriter(day.sync), at: day.updatedAt };
  const seen = described ? day.sync.seen : { ...day.sync?.seen, [last.by]: last.at };
  const sections = {};
  for (const [name, markers] of AUTO_SECTIONS) {
    const body = readMarkedSection(day.content, markers);
    if (body) sections[name] = { body, write: (described && day.sync.sections?.[name]) || last };
  }
  return { seen, sections, segments };
}

const hasSeen = (seen, { by, at }) => {
  const time = parseTsMs(at);
  return time !== null && time <= (parseTsMs(seen[by]) ?? -Infinity);
};
const includes = (seen, other) => Object.entries(other).every(([by, at]) => hasSeen(seen, { by, at }));
const olderWrites = (seen) => Object.fromEntries(Object.entries(seen).filter(([by]) => by.startsWith(OLDER)));

/** Whether `day` holds every write that `earlier` holds. */
export const includesDailyLogVersion = (day, earlier) => includes(readVersion(day).seen, readVersion(earlier).seen);

/**
 * `day` as the write `{ by, at }` leaves it. `previous` is the stored day that it replaces, or null. Before this
 * install has an identity its writes cannot be told apart from another one's, so they count as older ones.
 */
export function describeDailyLogWrite(day, previous, { by, at }) {
  if (by === 'unknown') return day;
  const before = previous ? readVersion(previous) : { seen: {}, sections: {} };
  const sections = {};
  for (const [name, markers] of AUTO_SECTIONS) {
    const body = readMarkedSection(day.content, markers);
    if (body) sections[name] = before.sections[name]?.body === body ? before.sections[name].write : { by, at };
  }
  return { ...day, sync: { at, seen: { ...before.seen, [by]: at }, sections } };
}

const byText = (a, b) => (a < b ? -1 : Number(a > b));
const byWrite = (a, b) => (parseTsMs(a.at) ?? 0) - (parseTsMs(b.at) ?? 0) || byText(a.by ?? '', b.by ?? '');

const keyOf = (segment) => (segment.by ? `${segment.by} ${segment.at}` : `${segment.at} ${squash(segment.text)}`);
const linesOf = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean);

// Whether `segment` of the version `from` is new to `to`, which does not have it. An older write does not say which
// segment it added, so a segment of one counts as new while `to` misses any older write of `from`.
const isNew = (segment, from, to) => (segment.by
  ? !hasSeen(to.seen, segment)
  : !includes(to.seen, olderWrites(from.seen)));

// Whether `rewrite` holds all the text of `segment`, and is longer or later.
function covers(rewrite, segment) {
  const lines = new Set(linesOf(rewrite.text));
  const covered = new Set(linesOf(segment.text));
  return [...covered].every((line) => lines.has(line)) && (lines.size > covered.size || byWrite(rewrite, segment) > 0);
}

// The segments of `own` that are also in `other`, or that are new to it. The guess for a segment of an older write can
// be wrong, so it is left out when a new segment of `other` holds its text: a rewrite of the day that included it.
function keptSegments(own, other) {
  const isIn = ({ segments }) => {
    const keys = new Set(segments.map(keyOf));
    return (segment) => keys.has(keyOf(segment));
  };
  const isShared = isIn(other);
  const isOwn = isIn(own);
  const newInOther = other.segments.filter((segment) => !isOwn(segment) && isNew(segment, other, own));
  return own.segments.filter((segment) => isShared(segment)
    || (isNew(segment, own, other) && (segment.by || !newInOther.some((rewrite) => covers(rewrite, segment)))));
}

function mergeSegments(a, b) {
  // Rewrites first: what was only added goes below them.
  const segments = [...keptSegments(a, b), ...keptSegments(b, a)].sort((x, y) =>
    Number(y.source === 'edit') - Number(x.source === 'edit') || byWrite(x, y) || byText(x.text, y.text));
  return [...new Map(segments.map((segment) => [keyOf(segment), segment])).values()];
}

function mergeSection(a, b, name) {
  const keptFrom = (own, other) => {
    const section = own.sections[name];
    if (!section) return [];
    const theirs = other.sections[name];
    const isShared = theirs && byWrite(theirs.write, section.write) === 0;
    return isShared || !hasSeen(other.seen, section.write) ? [section] : [];
  };
  return [...keptFrom(a, b), ...keptFrom(b, a)]
    .sort((x, y) => byWrite(x.write, y.write) || byText(x.body, y.body)).at(-1);
}

/**
 * One day with what is new in `a` and in `b`, or null when the later `updatedAt` can simply win: both include each
 * other, or the one that includes the other is also strictly later. A fuller day with an earlier or equal stamp is
 * merged too, so that it gets a stamp later than both and every machine accepts it. The result depends only on the two
 * versions, not on their order, so both machines store the same record.
 */
export function mergeDailyLogVersions(a, b) {
  const left = readVersion(a);
  const right = readVersion(b);
  const aHasAll = includes(left.seen, right.seen);
  const bHasAll = includes(right.seen, left.seen);
  if ((aHasAll && (bHasAll || compareNewerWins(a.updatedAt, b.updatedAt)))
    || (bHasAll && compareNewerWins(b.updatedAt, a.updatedAt))) return null;

  const segments = mergeSegments(left, right);
  let content = joinSegments(segments);
  const sections = {};
  for (const [name, markers] of AUTO_SECTIONS) {
    const section = mergeSection(left, right, name);
    if (!section) continue;
    content = replaceMarkedSection(content, section.body, markers);
    sections[name] = section.write;
  }

  // A time that cannot be read is left out: no version can have seen it, so the day would be merged again forever.
  const seen = {};
  for (const [by, at] of [...Object.entries(left.seen), ...Object.entries(right.seen)]) {
    if (parseTsMs(at) !== null && !hasSeen(seen, { by, at })) seen[by] = at;
  }
  // Later than both, so that it also replaces either of them on a machine without this module.
  const updatedAt = new Date(Math.max(parseTsMs(a.updatedAt) ?? 0, parseTsMs(b.updatedAt) ?? 0) + 1).toISOString();
  const [first] = [a, b].sort((x, y) => byText(x.createdAt ?? updatedAt, y.createdAt ?? updatedAt)
    || byText(x.originInstanceId ?? '', y.originInstanceId ?? ''));
  return {
    ...(compareNewerWins(a.updatedAt, b.updatedAt) ? { ...b, ...a } : { ...a, ...b }),
    content, segments, createdAt: first.createdAt, originInstanceId: first.originInstanceId, updatedAt,
    sync: { at: updatedAt, seen, sections },
  };
}
