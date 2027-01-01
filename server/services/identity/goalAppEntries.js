/**
 * Which goals, milestones and check-ins the companion app's goal store held at the last goal write
 * (#28246, #28252). One deleted in the app is missing from that store, but so is one that came from a
 * peer and never reached it; only this memory tells the two apart.
 *
 * Storage: `file-primary`, machine-local. It describes this machine's view of one store, so it is
 * never federated, backed up or restored. Without a usable copy nothing is inferred.
 */

import { join } from 'node:path';
import { unlink } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { atomicWrite, PATHS, readJSONFileStrict } from '../../lib/fileUtils.js';
import { isPlainObject } from '../../lib/objects.js';
import { findAppEdits, isNativeCheckIn, nativeGoalId } from '../mortalLoomGoals.js';
import { stampAppChanges, stampAppEdit } from './goalEntries.js';

// Resolved on use: the store adapter imports this module, and many of its callers mock `PATHS`.
const memoryFile = () => join(PATHS.digitalTwin, 'mortalloom-goal-entries.json');

// The lists the app shares, each with the local entries its store can hold at all.
const APP_LISTS = { milestones: () => true, checkIns: isNativeCheckIn };

const idsOf = (list) => new Set((Array.isArray(list) ? list : []).map((entry) => nativeGoalId(entry?.id)).filter(Boolean));
const byNativeId = (goals) => new Map((goals ?? []).map((goal) => [nativeGoalId(goal?.id), goal]));

/** `null` (unknown, not empty) before the first write, when unreadable, or when it describes another store. */
export async function readAppEntries(storePath) {
  const { value } = await readJSONFileStrict(memoryFile(), null);
  return value?.storePath === storePath && isPlainObject(value.goals) ? value.goals : null;
}

export const forgetAppEntries = () => unlink(memoryFile()).catch((err) => {
  if (err.code !== 'ENOENT') throw err;
});

const writeAppEntries = (storePath, goals) => atomicWrite(memoryFile(), { storePath, goals }, { mode: 0o600, dirMode: 0o700 });

/**
 * Record on the goals of `next` what the app removed from its store since `remembered`, or put back.
 * A goal or list that the store does not have says nothing about its entries.
 */
export function stampAppEntries(remembered, store, local, next) {
  if (!remembered) return;
  const localGoals = byNativeId(local);
  const nextGoals = byNativeId(next);
  for (const row of store) {
    const id = nativeGoalId(row.id);
    const goal = nextGoals.get(id);
    if (!goal) continue;
    const gone = [];
    const back = [];
    for (const [field, appCanHold] of Object.entries(APP_LISTS)) {
      if (!Array.isArray(row[field])) continue;
      const held = idsOf(row[field]);
      const seen = new Set(remembered[id]?.[field]);
      for (const entry of localGoals.get(id)?.[field] ?? []) {
        const key = nativeGoalId(entry?.id);
        if (seen.has(key) && !held.has(key) && appCanHold(entry)) gone.push(entry);
      }
      for (const entry of goal[field] ?? []) {
        const key = nativeGoalId(entry?.id);
        if (held.has(key) && !seen.has(key)) back.push(entry);
      }
    }
    stampAppChanges(goal, gone, back);
  }
}

/**
 * Stamp on the goals of `next` what the app edited since `local` was saved. Without a stamp, a peer's
 * old copy can win the merge, and its old value would then go back into the app (#28251).
 */
export function stampAppEdits(store, local, next) {
  const localGoals = byNativeId(local);
  const nextGoals = byNativeId(next);
  for (const row of store) {
    const id = nativeGoalId(row.id);
    const saved = localGoals.get(id);
    const goal = nextGoals.get(id);
    if (!id || !saved || !goal) continue;
    const edits = findAppEdits(row, saved);
    if (edits.goal) stampAppEdit(goal, saved);
    for (const [field, appCanHold] of Object.entries(APP_LISTS)) {
      if (edits[field].size === 0) continue;
      const savedEntries = byNativeId(saved[field].filter(appCanHold));
      for (const entry of goal[field] ?? []) {
        const key = nativeGoalId(entry?.id);
        if (edits[field].has(key) && appCanHold(entry)) stampAppEdit(entry, savedEntries.get(key));
      }
    }
  }
}

/**
 * Keep what the store holds after a goal write: `pushed` when the write changed it, else `read`.
 * A goal or entry that was read and is still saved stays remembered even if the app dropped it while
 * the write ran, so the next write sees that deletion. `keptIds` are goals to remember as before.
 */
export async function rememberAppEntries(storePath, previous, { read, pushed, saved, keptIds = [] }) {
  const readGoals = byNativeId(read);
  const savedGoals = byNativeId(saved);
  const goals = {};
  // A goal that the app dropped while the write ran has no entries of its own left, only saved ones.
  const dropped = read.filter((row) => savedGoals.has(nativeGoalId(row.id)))
    .map((row) => [nativeGoalId(row.id), { milestones: row.milestones && [], checkIns: row.checkIns && [] }]);
  for (const [id, row] of new Map([...dropped, ...pushed.map((held) => [nativeGoalId(held.id), held])])) {
    goals[id] = {};
    for (const field of Object.keys(APP_LISTS)) {
      if (!Array.isArray(row[field])) continue;
      const kept = idsOf(savedGoals.get(id)?.[field]);
      const stillSaved = [...idsOf(readGoals.get(id)?.[field])].filter((key) => kept.has(key));
      goals[id][field] = [...new Set([...idsOf(row[field]), ...stillSaved])];
    }
  }
  for (const id of keptIds) goals[id] = previous[id];
  if (!isDeepStrictEqual(goals, previous)) await writeAppEntries(storePath, goals);
}

/**
 * Keep what a peer change moved in or out of the store. Anything else that is missing there is a
 * deletion in the app that no goal write recorded yet, so it stays remembered.
 */
export async function notePeerPush(storePath, { previous, current }) {
  const remembered = await readAppEntries(storePath);
  if (!remembered) return;
  const goals = structuredClone(remembered);
  const previousGoals = byNativeId(previous);
  const currentGoals = byNativeId(current);
  for (const id of previousGoals.keys()) if (!currentGoals.has(id)) delete goals[id];
  for (const [id, row] of currentGoals) {
    const before = previousGoals.get(id);
    if (!before) goals[id] = {};
    for (const field of Object.keys(APP_LISTS)) {
      const was = idsOf(before?.[field]);
      const held = idsOf(row[field]);
      const added = [...held].filter((key) => !was.has(key));
      const known = (goals[id]?.[field] ?? []).filter((key) => held.has(key) || !was.has(key));
      if (added.length > 0 || goals[id]?.[field]) goals[id] = { ...goals[id], [field]: [...new Set([...known, ...added])] };
    }
  }
  if (!isDeepStrictEqual(goals, remembered)) await writeAppEntries(storePath, goals);
}

/** A restored recovery copy is a rollback, not a deletion in the app: forget what it no longer holds. */
export async function narrowAppEntries(storePath, restored) {
  const remembered = await readAppEntries(storePath);
  if (!remembered) return;
  const restoredGoals = byNativeId(restored);
  for (const [id, lists] of Object.entries(remembered)) {
    if (!restoredGoals.has(id)) delete remembered[id];
    for (const field of Object.keys(lists)) {
      const held = idsOf(restoredGoals.get(id)?.[field]);
      lists[field] = lists[field].filter((key) => held.has(key));
    }
  }
  await writeAppEntries(storePath, remembered);
}
