/** Projects and applies the federated goals snapshot, including metadata and tombstones. */

import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readJSONFile, PATHS } from '../../../lib/fileUtils.js';
import { canonicalStringify } from '../../../lib/objects.js';
import { parseTsMs } from '../../../lib/lwwTimestamp.js';
import { askSourceId } from '../../../lib/askConversationIds.js';
import { canonicalSnapshotChecksum } from '../../../lib/snapshotChecksum.js';
import { mergeTombstones } from '../../../lib/tombstones.js';
import { GOAL_TOMBSTONES_KEY, reconcileGoalTombstones } from '../../identity/goalTombstones.js';
import { mergeGoal } from '../../identity/goalEntries.js';
import { adoptGoalIds } from '../../identity/goalIds.js';
import { mergePeerGoals } from '../../identity/store.js';
import { mergeArraysByKey } from '../mergeByKey.js';

export const GOALS_FILE = join(PATHS.digitalTwin, 'goals.json');

export async function getGoalsSnapshot() {
  const data = await readJSONFile(GOALS_FILE, { goals: [] }, { strict: true });
  // Each machine keeps its own goal order, so the checksum reads the goals by id.
  const goals = Array.isArray(data.goals) ? data.goals.toSorted((a, b) => (a?.id < b?.id ? -1 : 1)) : data.goals;
  return { data, checksum: canonicalSnapshotChecksum({ ...data, goals }) };
}

const GOALS_METADATA_FIELDS = ['birthDate', 'lifeExpectancy', 'timeHorizons'];

/**
 * Freshness of a goals document for the metadata LWW. The document's own
 * `updatedAt` is the clock — `setBirthDate` and every goal write stamp it — so a
 * birth-date edit that never touches a child goal still orders correctly. The
 * newest goal `updatedAt` stands in only for a legacy document with no usable
 * document clock. `null` = no usable clock at all (never wins).
 */
function goalsDocumentClockMs(doc) {
  const docMs = parseTsMs(doc?.updatedAt);
  if (docMs !== null) return docMs;
  let newest = null;
  for (const goal of Array.isArray(doc?.goals) ? doc.goals : []) {
    const ms = parseTsMs(goal?.updatedAt);
    if (ms !== null && (newest === null || ms > newest)) newest = ms;
  }
  return newest;
}

// Goals merge by union, so a delete is only representable as a tombstone (#9816):
// `deleteGoal` leaves `{ id, deletedAt }` in the goals document, the list unions in
// both directions (a legacy peer that omits it leaves ours untouched), and any
// goal copy the union covers is dropped here, children reparented. See
// identity/goalTombstones.js for the restoration rule and resurrection horizon.
export async function applyGoalsRemote(remoteData) {
  let removedIds = [];
  const result = await mergePeerGoals(local => {
    const localGoals = local.goals || [];
    const remote = adoptGoalIds(local, remoteData);
    const { merged: tombstones } = mergeTombstones(
      local[GOAL_TOMBSTONES_KEY],
      remote.tombstones,
      { keyField: 'id' },
    );
    // A tombstoned remote copy is filtered BEFORE the union so it neither counts
    // as a change nor as proof the remote document is fresher.
    const remoteGoals = reconcileGoalTombstones(remote.goals, tombstones).goals;
    const { merged: unionGoals } = mergeArraysByKey(localGoals, remoteGoals, 'id', 'updatedAt', mergeGoal);
    const { goals: mergedGoals, tombstones: liveTombstones } = reconcileGoalTombstones(unionGoals, tombstones);
    const goalsChanged = canonicalStringify(mergedGoals) !== canonicalStringify(localGoals);
    const tombstonesChanged = canonicalStringify(liveTombstones) !== canonicalStringify(local[GOAL_TOMBSTONES_KEY] ?? []);

    // Top-level metadata (birthDate, lifeExpectancy, timeHorizons) is LWW on the document
    // clock, independent of the goal-array merge: a metadata-only edit changes no goal.
    // A tie keeps local, so a replay of the same snapshot is a no-op. The legacy child-clock
    // fallback reads the tombstone-filtered remote goals, so a deleted copy is no proof of
    // a fresher document.
    const remoteClock = goalsDocumentClockMs({ ...remoteData, goals: remoteGoals });
    const localClock = goalsDocumentClockMs(local);
    const remoteWins = remoteClock !== null && (localClock === null || remoteClock > localClock);

    const winning = {};
    if (remoteWins) {
      for (const field of GOALS_METADATA_FIELDS) winning[field] = Object.hasOwn(remoteData, field) && remoteData[field] !== undefined ? remoteData[field] : local[field];
      // Carry the winning clock itself — restamping on receipt would out-date the peer's
      // next edit, and leaving ours would let the same snapshot win again.
      if (parseTsMs(remoteData.updatedAt) !== null) winning.updatedAt = remoteData.updatedAt;
    }
    // A birth date cannot be cleared on purpose, so a missing one never had a value:
    // the known date stands on both machines, whichever document is newer.
    const [newer, older] = remoteWins ? [remoteData, local] : [local, remoteData];
    const birthDate = newer.birthDate || older.birthDate;
    if (birthDate) winning.birthDate = birthDate;
    const metaChanged = Object.entries(winning).some(([field, value]) => !isDeepStrictEqual(value, local[field]));

    if (goalsChanged || tombstonesChanged || metaChanged) {
      const keptIds = new Set(mergedGoals.map((goal) => goal.id));
      removedIds = localGoals.filter((goal) => !keptIds.has(goal.id)).map((goal) => goal.id);
      Object.assign(local, winning, { goals: mergedGoals });
      // A legacy document stays free of the field until something is tombstoned.
      if (liveTombstones.length > 0) local[GOAL_TOMBSTONES_KEY] = liveTombstones;
      else delete local[GOAL_TOMBSTONES_KEY];
      return { applied: true, count: mergedGoals.length };
    }
    return { applied: false, count: 0 };
  });
  if (result.applied) console.log(`🔄 Goals sync: merged ${result.count} goals`);
  if (removedIds.length > 0) {
    const { forgetGoalCopies } = await import('../../goalCopies.js');
    await forgetGoalCopies(removedIds);
    const { eraseSourceIds } = await import('../../askConversations.js');
    await eraseSourceIds(removedIds.map((id) => askSourceId('goal', id)));
  }
  return result;
}
