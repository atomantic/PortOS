/**
 * Entry-level sync of a goal (#28235): progress, to-dos, milestones with their tasks, check-ins,
 * scheduled events and progress history merge entry by entry, so machines that changed the same
 * goal between syncs keep both changes. The store stamps each goal write (`stampGoalEntries`); the
 * goals snapshot merges two copies of a goal (`mergeGoal`).
 *
 *  - An edited entry gets its own `updatedAt`. The goal's `updatedAt` says nothing about one entry:
 *    it breaks a tie, which is how an edit by an older peer, which stamps no entry, still wins.
 *  - A removed entry leaves `removedEntries[key] = removedAt` on the goal. Only a copy edited after
 *    the removal comes back. Records stay until the limit drops the oldest: a machine that was
 *    offline across more removals than that can bring an entry back.
 *  - The result depends only on the two copies, never on which one is local, so machines converge.
 */

import { compareNewerWins, parseTsMs } from '../../lib/lwwTimestamp.js';
import { canonicalStringify, isPlainObject } from '../../lib/objects.js';
import { supersedingTimestamp } from '../../lib/tombstones.js';

const REMOVED_ENTRIES_KEY = 'removedEntries';
// One unscheduling can remove years of daily time blocks, so this is far above the goal tombstone limit.
const REMOVED_ENTRIES_LIMIT = 2000;

/** The identity of a time block: the calendar event it stands for. */
export const scheduledEventKey = (event) => `${event.calendarId || 'primary'}:${event.googleEventId}`;

const byId = (entry) => entry.id;
// Lists whose entries can be edited or removed.
const ENTRY_LISTS = {
  progressLog: byId,
  todos: byId,
  milestones: byId,
  checkIns: byId,
  scheduledEvents: (event) => (event.googleEventId ? scheduledEventKey(event) : event.id),
};
// The history holds one point a day; a later value of the day replaces it in place.
const LISTS = { ...ENTRY_LISTS, progressHistory: (point) => point.date ?? point.timestamp };
// These merge on their own, so they have no say in which copy of a goal or entry wins.
const MERGED_APART = new Set([...Object.keys(LISTS), 'tasks', 'progress', REMOVED_ENTRIES_KEY]);

const entryKey = (entry, keyFor) => {
  const key = isPlainObject(entry) ? keyFor(entry) : null;
  return typeof key === 'string' && key !== '' ? key : null;
};

const newestOf = (stamps) => stamps.reduce((newest, stamp) => (compareNewerWins(stamp, newest) ? stamp : newest), null);
const ownStamp = (entry) => newestOf([entry?.createdAt, entry?.timestamp, entry?.updatedAt]);
// Work on a task keeps its milestone alive.
const liveStamp = (entry) => newestOf([ownStamp(entry), ...(Array.isArray(entry?.tasks) ? entry.tasks.map(ownStamp) : [])]);
const toMs = (stamp) => parseTsMs(stamp) ?? -Infinity;

const readRemovals = (goal) => new Map(Object.entries(isPlainObject(goal?.[REMOVED_ENTRIES_KEY]) ? goal[REMOVED_ENTRIES_KEY] : {})
  .filter(([, removedAt]) => parseTsMs(removedAt) !== null));

const compareValues = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Absent when empty, so a goal without removals looks as it did before the field existed.
function writeRemovals(goal, removals) {
  if (removals.size === 0) {
    delete goal[REMOVED_ENTRIES_KEY];
    return;
  }
  const kept = [...removals]
    .sort(([keyA, a], [keyB, b]) => toMs(b) - toMs(a) || compareValues(keyA, keyB))
    .slice(0, REMOVED_ENTRIES_LIMIT);
  goal[REMOVED_ENTRIES_KEY] = Object.fromEntries(kept.sort(([a], [b]) => compareValues(a, b)));
}

// === Stamping a local write ===

// What the user can change in an entry. Tasks have stamps of their own, `order` is only a position,
// and a field that the lazy migration fills with an empty value did not change.
const editableText = ({ updatedAt: _updatedAt, order: _order, tasks: _tasks, ...fields }) => (
  canonicalStringify(Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null && value !== '')))
);

function stampList(before, next, keyFor, removals, now) {
  const gone = new Map();
  for (const entry of Array.isArray(before) ? before : []) {
    const key = entryKey(entry, keyFor);
    if (key !== null) gone.set(key, entry);
  }
  for (const entry of Array.isArray(next) ? next : []) {
    const key = entryKey(entry, keyFor);
    if (key === null) continue;
    const prior = gone.get(key);
    gone.delete(key);
    if (!prior) {
      // Back under a key that was removed here: the new entry has to outlive that removal.
      if (removals.has(key)) entry.updatedAt = supersedingTimestamp(removals.get(key), now);
      continue;
    }
    if (editableText(prior) !== editableText(entry)) entry.updatedAt = supersedingTimestamp(ownStamp(prior), now);
    else if (prior.updatedAt !== undefined) entry.updatedAt = prior.updatedAt;
    stampList(prior.tasks, entry.tasks, byId, removals, now);
  }
  for (const [key, entry] of gone) removals.set(key, supersedingTimestamp(liveStamp(entry), now));
}

/**
 * Stamp what a write changed inside each goal: edited entries and removals. Mutates `next`. The
 * store runs it on every local write, so no caller can forget a removal and have a peer undo it.
 */
export function stampGoalEntries(before, next, now = new Date().toISOString()) {
  const prior = new Map((before ?? []).map((goal) => [goal.id, goal]));
  for (const goal of next ?? []) {
    const old = prior.get(goal.id);
    if (!old) continue;
    const removals = readRemovals(goal);
    for (const [field, keyFor] of Object.entries(ENTRY_LISTS)) stampList(old[field], goal[field], keyFor, removals, now);
    writeRemovals(goal, removals);
  }
}

/**
 * The same records for what happened in the companion app's store, which no local write shows:
 * `gone` entries were deleted there, `back` entries are there again. Mutates `goal`.
 */
export function stampAppChanges(goal, gone, back, now = new Date().toISOString()) {
  const removals = readRemovals(goal);
  for (const entry of back) {
    const removedAt = removals.get(entry.id);
    if (removedAt && !compareNewerWins(liveStamp(entry), removedAt)) entry.updatedAt = supersedingTimestamp(removedAt, now);
  }
  if (gone.length === 0) return;
  for (const entry of gone) removals.set(entry.id, supersedingTimestamp(liveStamp(entry), now));
  writeRemovals(goal, removals);
}

/**
 * Put `record` just past the copy of it that peers have, so that an edit from the companion app wins
 * there. Just past, not now: a machine that shares the store and sees the edit too must not outrank
 * the machine that made it. A `record` that is already newer keeps its stamp. Mutates `record`.
 */
export function stampAppEdit(record, saved) {
  const known = ownStamp(saved);
  if (!compareNewerWins(ownStamp(record), known)) record.updatedAt = supersedingTimestamp(known, known ?? undefined);
}

// === Merging two copies ===

const ownText = (record) => canonicalStringify(isPlainObject(record)
  ? Object.fromEntries(Object.entries(record).filter(([field]) => !MERGED_APART.has(field)))
  : record);

/** The newer of two copies, each `{ value, stamps }`: first differing stamp, then a fixed order of the content. */
function newerCopy(a, b) {
  const differs = a.stamps.findIndex((stamp, index) => stamp !== b.stamps[index]);
  if (differs !== -1) return a.stamps[differs] > b.stamps[differs] ? a : b;
  return ownText(a.value) >= ownText(b.value) ? a : b;
}

const sortKey = (entry, key) => [
  toMs(entry?.createdAt ?? entry?.timestamp ?? entry?.date), entry?.order ?? 0, entry?.targetDate ?? '', key,
];
/** The order in which entries were added; a plan saved in one go keeps its `order`. */
function compareEntries([keyA, { value: a }], [keyB, { value: b }]) {
  const left = sortKey(a, keyA);
  const right = sortKey(b, keyB);
  const differs = left.findIndex((part, index) => part !== right[index]);
  return differs === -1 ? 0 : compareValues(left[differs], right[differs]);
}

// A missing or invalid list has no say: the other copy's list stands. An empty list is a list.
function mergeList(lists, goalStamps, keyFor, removals) {
  if (!lists.some(Array.isArray)) return null;
  const merged = new Map();
  lists.forEach((list, side) => {
    for (const value of Array.isArray(list) ? list : []) {
      // An entry without a usable key is known by its content.
      const key = entryKey(value, keyFor) ?? canonicalStringify(value);
      const copy = { value, stamps: [toMs(ownStamp(value)), goalStamps[side]], tasks: [] };
      const other = merged.get(key);
      const winner = other ? newerCopy(other, copy) : copy;
      const tasks = other?.tasks ?? [];
      tasks[side] = value?.tasks;
      merged.set(key, { ...winner, tasks });
    }
  });
  for (const [key, copy] of merged) {
    const tasks = mergeList(copy.tasks, goalStamps, byId, removals);
    if (tasks) copy.value = { ...copy.value, tasks };
    if (removals.has(key) && !compareNewerWins(liveStamp(copy.value), removals.get(key))) merged.delete(key);
  }
  return [...merged].sort(compareEntries).map(([, { value }]) => value);
}

// Each machine that reviewed the same calendar event logged it under an id of its own.
function keepOneOfEachReview(entries) {
  const bySource = new Map();
  for (const value of entries) {
    const source = value?.sourceKey;
    if (!source) continue;
    const copy = { value, stamps: [toMs(ownStamp(value))] };
    bySource.set(source, bySource.has(source) ? newerCopy(bySource.get(source), copy) : copy);
  }
  return entries.filter((entry) => !entry?.sourceKey || bySource.get(entry.sourceKey).value === entry);
}

/** The latest dated point of the progress history and its stamp, or `null`. */
export function newestProgressPoint({ progressHistory }) {
  const points = (Array.isArray(progressHistory) ? progressHistory : []).map((point) => ({ point, stamp: ownStamp(point) }));
  return points.reduce((newest, each) => (compareNewerWins(each.stamp, newest?.stamp) ? each : newest), null);
}

const newestPointMs = (goal) => toMs(newestProgressPoint(goal)?.stamp);

/**
 * Merge two copies of one goal. Single values come from the copy with the newer `updatedAt`, except
 * `progress`, which belongs with the newest point of the progress history. Pure.
 */
export function mergeGoal(local, remote) {
  if (canonicalStringify(local) === canonicalStringify(remote)) return local;
  const copies = [local, remote];
  const goalStamps = copies.map((goal) => toMs(goal.updatedAt));

  const removals = readRemovals(local);
  for (const [key, removedAt] of readRemovals(remote)) {
    const known = removals.get(key);
    if (toMs(removedAt) > toMs(known) || (toMs(removedAt) === toMs(known) && removedAt > known)) removals.set(key, removedAt);
  }

  const merged = { ...newerCopy(...copies.map((value, side) => ({ value, stamps: [goalStamps[side]] }))).value };
  const progress = copies
    .map((goal, side) => ({ value: goal.progress, stamps: [newestPointMs(goal), goalStamps[side]] }))
    .filter(({ value }) => value !== undefined);
  if (progress.length > 0) merged.progress = progress.reduce(newerCopy).value;
  for (const [field, keyFor] of Object.entries(LISTS)) {
    const entries = mergeList(copies.map((goal) => goal[field]), goalStamps, keyFor, removals);
    if (entries) merged[field] = field === 'progressLog' ? keepOneOfEachReview(entries) : entries;
  }
  writeRemovals(merged, removals);
  return merged;
}
