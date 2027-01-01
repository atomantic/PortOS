/**
 * Whole goals that the companion app deleted or holds again (#28252), and what every goal deletion
 * cleans up. As with entries, only the memory of the app's store (goalAppEntries.js) tells a goal
 * deleted there apart from one that came from a peer and never reached it.
 */

import { askSourceId } from '../../lib/askConversationIds.js';
import { supersedingTimestamp } from '../../lib/tombstones.js';
import { nativeGoalId } from '../mortalLoomGoals.js';
import { mlConfirmsGoalRemovals } from '../mortalLoomStore.js';
import { deleteGoalRecords, GOAL_TOMBSTONES_KEY, withoutGoals } from './goalTombstones.js';

/**
 * Stamp each goal that the app holds again past its tombstone, so that peers show it again. A goal
 * the memory still lists was deleted on another machine, and stays deleted.
 */
function stampReturnedGoals(remembered, doc) {
  const shown = new Map(doc.goals.map((goal) => [nativeGoalId(goal.id), goal]));
  for (const { id, deletedAt } of doc[GOAL_TOMBSTONES_KEY] ?? []) {
    const key = nativeGoalId(id);
    const goal = key && shown.get(key);
    if (goal && !Object.hasOwn(remembered, key)) goal.updatedAt = supersedingTimestamp(deletedAt);
  }
}

/**
 * Apply to `doc`, as read from the app's store, the whole goals that the app deleted or brought back
 * since the last write. `local` is goals.json as saved. Mutates `doc`; call it inside the goals write
 * queue, after taking the copy that decides whether to save.
 * @returns {Promise<{ deletedIds: string[], keptIds: string[], localGoals: object[] }>} `keptIds` are
 *   goals to keep remembering because the store can't be trusted about what it lacks, and
 *   `localGoals` is the saved list after the deletions.
 */
export async function applyAppGoalChanges(doc, { remembered, storePath, appGoals, local }) {
  const localGoals = local.goals ?? [];
  const unchanged = { deletedIds: [], keptIds: [], localGoals };
  if (!remembered) return unchanged;
  stampReturnedGoals(remembered, doc);
  const held = new Set(appGoals.map((goal) => nativeGoalId(goal.id)));
  const missing = localGoals.filter((goal) => {
    const key = nativeGoalId(goal.id);
    return key && Object.hasOwn(remembered, key) && !held.has(key);
  });
  if (missing.length === 0) return unchanged;
  if (!await mlConfirmsGoalRemovals(storePath, appGoals).catch(() => false)) {
    console.log(`⏭️ Goals: kept ${missing.length} missing from a MortalLoom store that changed or can't be trusted`);
    return { ...unchanged, keptIds: missing.map((goal) => nativeGoalId(goal.id)) };
  }
  const now = new Date().toISOString();
  deleteGoalRecords(doc, missing, now);
  return { ...unchanged, deletedIds: missing.map((goal) => goal.id), localGoals: withoutGoals(localGoals, missing, now) };
}

/** Remove what deleted goals leave outside goals.json. Call after the goals write, and don't wait for it inside that queue. */
export async function forgetDeletedGoals(goalIds) {
  if (goalIds.length === 0) return;
  const { forgetGoalCopies } = await import('../goalCopies.js');
  await forgetGoalCopies(goalIds);
  const { eraseSourceIds } = await import('../askConversations.js');
  await eraseSourceIds(goalIds.map((id) => askSourceId('goal', id)));
}
