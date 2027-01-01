/** Sync only the fields MortalLoom and PortOS both understand. Planning data lives in PortOS. */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { stableImportId } from '../lib/projectBundles/stableImportId.js';
import { newestProgressPoint } from './identity/goalEntries.js';
import { storeFailure } from './mortalLoomCommit.js';
import {
  NATIVE_CATEGORIES, NATIVE_GOAL_STATUSES, NATIVE_GOAL_TYPES, NATIVE_HORIZONS, nativeCheckIn, nativeGoal, nativeMilestone,
} from './mortalLoomSchema.js';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const knownPrefix = /^(?:goal|ms|ci)-/;
const explicitGoalFields = ['priority', 'checkInIntervalDays', 'mutedSignals', 'resolvedSignals', 'geneticEvidence', 'deferredUntil', 'completedDate'];
const checkInFields = ['progressPct', 'note', 'alignmentRating', 'blockers', 'commitments', 'promptAnswered'];
const has = (row, field) => Object.hasOwn(row, field);
const oneOf = (value, choices) => choices.includes(value) ? value : undefined;
const dateOnly = text => typeof text === 'string' && /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : undefined;
const addOptional = (out, value, fields) => {
  for (const field of fields) if (has(value, field)) out[field] = value[field];
  return out;
};

// Legacy PortOS rows use the same UUID with a type prefix. Keep the PortOS
// alias for existing references while using the stable unprefixed wire ID.
export function nativeGoalId(id) {
  const plain = typeof id === 'string' ? id.replace(knownPrefix, '') : '';
  return uuid.test(plain) ? plain.toUpperCase() : null;
}

function wireId(id) {
  const nativeId = nativeGoalId(id);
  if (!nativeId) throw storeFailure('invalid');
  return nativeId;
}

// PortOS sets only `completedAt`; the `completed` in its copy is what the store last said.
function milestoneWire(row) {
  const out = { id: wireId(row.id), title: row.title, completed: Boolean(has(row, 'completedAt') ? row.completedAt : row.completed) };
  const completedDate = dateOnly(row.completedAt ?? row.completedDate);
  if (out.completed && completedDate) out.completedDate = completedDate;
  return out;
}

export const isNativeCheckIn = row => nativeGoalId(row.id) && !row.id.startsWith('ci-') && (has(row, 'progressPct') || has(row, 'note'));
function checkInWire(row) {
  return addOptional({ id: wireId(row.id), date: row.date }, row, checkInFields);
}

function goalWire(goal) {
  return addOptional({
    id: wireId(goal.id), title: goal.title, notes: goal.description ?? goal.notes ?? '',
    createdDate: dateOnly(goal.createdDate ?? goal.createdAt),
    targetDate: goal.targetDate ?? null, parentId: goal.parentId == null ? null : wireId(goal.parentId),
    status: oneOf(goal.status, NATIVE_GOAL_STATUSES) ?? 'active',
    horizon: oneOf(goal.horizon, NATIVE_HORIZONS),
    category: oneOf(goal.category, NATIVE_CATEGORIES), goalType: oneOf(goal.goalType, NATIVE_GOAL_TYPES) ?? 'standard',
    milestones: (goal.milestones ?? []).map(milestoneWire),
    checkIns: (goal.checkIns ?? []).filter(isNativeCheckIn).map(checkInWire),
  }, goal, explicitGoalFields);
}

// In a row of the store itself the app's own fields count, not what an older PortOS left beside them.
const withoutCompletedAt = ({ completedAt: _completedAt, ...milestone }) => milestone;
const nativeRow = row => ({
  ...row, description: row.notes ?? row.description, milestones: (row.milestones ?? []).map(withoutCompletedAt),
});

function localByWire(rows) {
  const byId = new Map();
  for (const row of rows) {
    const id = nativeGoalId(row.id);
    if (!id) continue;
    if (byId.has(id)) throw storeFailure('invalid');
    byId.set(id, row);
  }
  return byId;
}

function mergeNativeMilestones(native, local) {
  const byId = localByWire(local ?? []);
  return (native ?? []).map(row => {
    const extra = byId.get(nativeGoalId(row.id));
    return {
      ...extra, ...row, id: extra?.id ?? row.id,
      completedAt: row.completed ? row.completedDate ?? extra?.completedAt ?? row.createdDate ?? 'completed' : null,
    };
  });
}

// A check-in comes whole from the store, except for the stamp that tells peers it was edited.
function mergeNativeCheckIns(native, local) {
  const edited = new Map((local ?? []).filter(row => row.updatedAt && isNativeCheckIn(row)).map(row => [nativeGoalId(row.id), row.updatedAt]));
  return (native ?? []).map(row => {
    const updatedAt = edited.get(nativeGoalId(row.id));
    return updatedAt ? { ...row, updatedAt } : row;
  });
}

const lastProgressOf = row => row.checkIns?.findLast(item => typeof item.progressPct === 'number');
/** The progress that the store shows for a goal, or `undefined` while it has no check-in. */
const storeProgress = row => lastProgressOf(row)?.progressPct ?? (row.checkIns?.length ? 0 : undefined);

/** The newest change of `progress`, unless it came from somewhere else, such as an app check-in. */
function progressChange(goal) {
  const newest = newestProgressPoint(goal);
  const date = dateOnly(newest?.point.date ?? newest?.stamp);
  return date && Number.isFinite(goal.progress) && newest.point.value === goal.progress ? { stamp: newest.stamp, date, value: goal.progress } : null;
}

// Every machine derives the same id for one change, so the store gets one check-in for it.
const progressCheckIn = (goalId, { stamp, date, value }) => ({
  id: stableImportId('mortalloom-goal-progress', wireId(goalId), new Date(stamp).toISOString())('check-in', value).toUpperCase(),
  date, progressPct: value, note: '',
});

export function overlayMortalLoomGoals(native, local) {
  const byId = localByWire(local ?? []);
  const aliases = new Map(native.map(row => {
    const id = nativeGoalId(row.id);
    return [id, byId.get(id)?.id ?? row.id];
  }));
  return native.map(row => {
    const extra = byId.get(nativeGoalId(row.id));
    const result = {
      // Preserve PortOS-only values that older versions wrote to the cloud
      // until the next physical local save migrates them into this overlay.
      ...row, ...extra, id: extra?.id ?? row.id, title: row.title, notes: row.notes ?? '',
      description: row.notes ?? row.description ?? '', createdDate: row.createdDate,
      targetDate: row.targetDate ?? null, status: row.status ?? 'active',
      parentId: aliases.get(nativeGoalId(row.parentId)) ?? row.parentId ?? null,
      milestones: mergeNativeMilestones(row.milestones, extra?.milestones),
      checkIns: [
        ...mergeNativeCheckIns(row.checkIns, extra?.checkIns),
        ...(extra?.checkIns ?? []).filter(e => !isNativeCheckIn(e) && !(row.checkIns ?? []).some(native => native.id === e.id)),
      ],
    };
    // Native fields cannot survive from the overlay after an explicit native clear.
    for (const field of explicitGoalFields) {
      if (has(row, field)) result[field] = row[field];
      else delete result[field];
    }
    for (const [field, choices] of [['horizon', NATIVE_HORIZONS], ['category', NATIVE_CATEGORIES], ['goalType', NATIVE_GOAL_TYPES]]) {
      if (row[field] != null) result[field] = row[field];
      else if (extra?.[field] && !choices.includes(extra[field])) result[field] = extra[field];
      else delete result[field];
    }
    const progress = storeProgress(row);
    if (progress !== undefined) result.progress = progress;
    return result;
  });
}

function same(a, b) {
  // Null/omitted optional keys have the same Codable value.
  return (a == null && b == null) || isDeepStrictEqual(a, b);
}

function changedFields(current, old, next, fields) {
  const merged = { ...current };
  for (const field of fields) {
    if (same(old[field], next[field])) continue;
    if (!same(current[field], old[field]) && !same(current[field], next[field])) throw storeFailure('revisionChanged');
    if (next[field] === undefined) delete merged[field];
    else merged[field] = next[field];
  }
  return merged;
}

function reconcileRows(current, old, next, normalize, update) {
  const oldById = localByWire(old);
  const nextById = localByWire(next);
  const currentById = localByWire(current);
  const result = new Map(currentById);
  for (const [id, prior] of oldById) {
    const desired = nextById.get(id);
    const actual = currentById.get(id);
    if (!desired) {
      if (actual && !isDeepStrictEqual(normalize(actual), normalize(prior))) throw storeFailure('revisionChanged');
      result.delete(id);
    } else if (!isDeepStrictEqual(prior, desired)) {
      if (!actual) throw storeFailure('revisionChanged');
      result.set(id, update(actual, prior, desired));
    }
  }
  for (const [id, fresh] of nextById) {
    if (oldById.has(id)) continue;
    if (currentById.has(id)) throw storeFailure('revisionChanged');
    result.set(id, fresh);
  }
  return [...result.values()];
}

const scalarFields = ['title', 'notes', 'targetDate', 'parentId', 'status', 'horizon', 'category', 'goalType', ...explicitGoalFields];
const milestoneFields = ['title', 'completed', 'completedDate'];
const checkInPatch = ['date', ...checkInFields];
const normalizedEquality = row => Object.fromEntries(Object.entries(row).filter(([, value]) => value != null));

// Compare changes against the current *canonical* fields, not the local UI
// result. Item-level merging preserves independently added children/check-ins.
function patchGoal(current, before, after) {
  // Project known defaults from the actual cloud row exactly as the read side did.
  const comparable = goalWire(nativeRow(current));
  return {
    ...current,
    ...Object.fromEntries(scalarFields.filter(field => !same(before[field], after[field])).map(field => {
      if (!same(comparable[field], before[field]) && !same(comparable[field], after[field])) throw storeFailure('revisionChanged');
      return [field, after[field]];
    })),
    ...(isDeepStrictEqual(before.milestones, after.milestones) ? {} : { milestones: reconcileRows(
      current.milestones ?? [], before.milestones, after.milestones, row => milestoneWire(withoutCompletedAt(row)),
      (row, old, next) => changedFields(row, old, next, milestoneFields),
    ) }),
    ...(isDeepStrictEqual(before.checkIns, after.checkIns) ? {} : { checkIns: reconcileRows(
      current.checkIns ?? [], before.checkIns, after.checkIns, checkInWire,
      (row, old, next) => changedFields(row, old, next, checkInPatch),
    ) }),
  };
}

// An AI check-in summary or a planning-only change need not touch, open, or
// wait for the canonical store after the goal reader loaded its overlay.
export function hasMortalLoomGoalChanges(previous, desired) {
  const project = goals => goals.map(goal => ({ ...goalWire(goal), progress: goal.progress ?? 0 }));
  return !isDeepStrictEqual(project(previous), project(desired));
}

export function applyMortalLoomGoalChanges(native, previous, desired) {
  const old = previous.map(goalWire);
  const previousById = localByWire(previous);
  const next = desired.map(goal => {
    const row = goalWire(goal);
    const prior = previousById.get(row.id);
    if (prior && typeof goal.progress === 'number' && (prior.progress ?? 0) !== goal.progress) {
      const date = dateOnly(goal.progressHistory?.at(-1)?.date ?? goal.updatedAt);
      if (!date) throw storeFailure('invalid');
      const change = progressChange(goal);
      const entry = change && progressCheckIn(row.id, change);
      row.checkIns.push(entry && !row.checkIns.some(({ id }) => id === entry.id)
        ? entry
        : { id: randomUUID().toUpperCase(), date, progressPct: goal.progress, note: '' });
    }
    return row;
  });
  for (const row of [...old, ...next]) {
    if (row.createdDate === undefined && !old.some(prior => prior.id === row.id)) throw storeFailure('invalid');
  }
  const current = native;
  const merged = reconcileRows(current, old, next,
    row => normalizedEquality(goalWire(nativeRow(row))),
    patchGoal,
  );
  if (isDeepStrictEqual(merged, current)) return false;
  native.splice(0, native.length, ...merged);
  return true;
}

// === Changes from another machine (#28251) ===
//
// An edit made here fails when the app changed the same value, and the user repeats it. Nobody repeats
// a sync, so a peer change yields instead of failing, and skips what the store can't hold.

// The last check-in gives the goal's progress, so an older one from a peer goes before it.
const byDate = (rows, fresh) => rows.findLastIndex(row => !(dateOnly(row.date) > dateOnly(fresh.date))) + 1;
const ENTRY_LISTS = {
  milestones: { schema: nativeMilestone, wire: milestoneWire, accepts: () => true, fields: milestoneFields },
  checkIns: { schema: nativeCheckIn, wire: checkInWire, accepts: isNativeCheckIn, fields: checkInPatch, place: byDate },
};
const entryLists = build => Object.fromEntries(Object.entries(ENTRY_LISTS).map(([field, list]) => [field, build(field, list)]));

function keyed(rows, { wire, accepts }) {
  const byId = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = nativeGoalId(row?.id);
    if (id && accepts(row)) byId.set(id, normalizedEquality(wire(row)));
  }
  return byId;
}

/** What the app shares of a goal, with its entries by wire ID. Rows without an ID the store can hold are left out. */
const sharedGoal = goal => ({
  ...normalizedEquality(goalWire({ ...goal, parentId: nativeGoalId(goal.parentId), milestones: [], checkIns: [] })),
  progressStamp: newestProgressPoint(goal)?.stamp, progressChange: progressChange(goal),
  ...entryLists((field, list) => keyed(goal[field], list)),
});
const sharedGoals = goals => new Map((goals ?? []).filter(goal => nativeGoalId(goal?.id)).map(goal => [nativeGoalId(goal.id), sharedGoal(goal)]));

const holds = (schema, field, value) => schema.shape[field].safeParse(value).success;

/** A row for the store without the values it can't hold, or `null` when a required one is among them. */
function newRow(schema, row) {
  const held = Object.fromEntries(Object.entries(row).filter(([field, value]) => schema.shape[field] && holds(schema, field, value)));
  return schema.safeParse(held).success ? held : null;
}

/**
 * The store has progress only as check-ins, so a peer's change becomes one, as an edit made here does.
 * Only a newer change than ours counts: the same one again must not cover what the app logged since.
 */
function takePeerProgress(row, old, { progressChange: change, progressStamp }) {
  if (!change || progressStamp === old?.progressStamp || (storeProgress(row) ?? 0) === change.value) return row;
  const entry = progressCheckIn(row.id, change);
  const checkIns = row.checkIns ?? [];
  if (dateOnly(lastProgressOf(row)?.date) > change.date || checkIns.some(({ id }) => nativeGoalId(id) === entry.id)) return row;
  return { ...row, checkIns: [...checkIns, entry] };
}

function newGoal(goal) {
  const row = newRow(nativeGoal, {
    ...goal, ...entryLists((field, { schema }) => [...goal[field].values()].map(entry => newRow(schema, entry)).filter(Boolean)),
  });
  return row && takePeerProgress(row, undefined, goal);
}

/** `app` is `row` as the comparison sees it. The app's value stands where it is no longer the peer's old one. */
function takePeerFields(row, app, old, next, fields, schema) {
  const taken = fields.filter(field => !same(old[field], next[field]) && same(app[field], old[field]) && holds(schema, field, next[field]));
  return { ...row, ...Object.fromEntries(taken.map(field => [field, next[field]])) };
}

// A deletion wins over an edit that the app made meanwhile: the store has no time of that edit to
// compare, and it may have waited there for days. The commit keeps a recovery copy.
function takePeerRows(current, old, next, create, merge, place = rows => rows.length) {
  const result = localByWire(current);
  const added = [];
  for (const id of old.keys()) if (!next.has(id)) result.delete(id);
  for (const [id, desired] of next) {
    const prior = old.get(id);
    const actual = result.get(id);
    if (isDeepStrictEqual(prior, desired)) continue;
    if (!actual) {
      const fresh = create(desired);
      if (fresh) added.push(fresh);
    } else if (prior) {
      // Without a prior copy the store got it some other way, such as from a peer that shares the store.
      result.set(id, merge(actual, prior, desired));
    }
  }
  const rows = [...result.values()];
  for (const fresh of added) rows.splice(place(rows, fresh), 0, fresh);
  return rows;
}

function takePeerGoal(row, old, next) {
  const app = sharedGoal(nativeRow(row));
  // The day of completion belongs to the status: take both or neither.
  const closing = same(app.status, old.status) || same(app.status, next.status);
  const merged = takePeerFields(row, app, old, next, scalarFields.filter(field => closing || field !== 'completedDate'), nativeGoal);
  for (const [field, { schema, fields, place }] of Object.entries(ENTRY_LISTS)) {
    const current = row[field] ?? [];
    const rows = takePeerRows(current, old[field], next[field], entry => newRow(schema, entry),
      (entry, prior, desired) => takePeerFields(entry, app[field].get(prior.id) ?? entry, prior, desired, fields, schema), place);
    if (!isDeepStrictEqual(rows, current)) merged[field] = rows;
  }
  return takePeerProgress(merged, old, next);
}

export const hasPeerGoalChanges = (before, after) => !isDeepStrictEqual(sharedGoals(before), sharedGoals(after));

/** The store's goals with what a peer changed between two states of the PortOS list. Pure. */
export const mergePeerGoalChanges = (native, before, after) => (
  takePeerRows(native, sharedGoals(before), sharedGoals(after), newGoal, takePeerGoal)
);

/** What the app edited since PortOS last saved the goal: the goal's own fields, and entries by wire ID. */
export function findAppEdits(row, saved) {
  const app = sharedGoal(nativeRow(row));
  const ours = sharedGoal(saved);
  const differs = (a, b, fields) => fields.some(field => !same(a[field], b[field]));
  return {
    goal: differs(app, ours, scalarFields) || (storeProgress(row) ?? saved.progress ?? 0) !== (saved.progress ?? 0),
    ...entryLists((field, { fields }) => new Set([...app[field].values()]
      .filter(({ id }) => ours[field].has(id))
      .filter(entry => differs(entry, ours[field].get(entry.id), fields))
      .map(({ id }) => id))),
  };
}
