/**
 * One spelling for the ids of goals, milestones and check-ins (#28251). PortOS writes `goal-<uuid>` and
 * `ms-<uuid>`, the companion app's store only the UUID, so two machines can name one record differently.
 * A merge by the text of the id keeps it twice, and a document that holds it twice can't be laid over
 * the store. The spelling of this machine wins, because its check-in log and scorecard refer to it.
 */

import { isPlainObject } from '../../lib/objects.js';
import { compareNewerWins } from '../../lib/lwwTimestamp.js';
import { nativeGoalId } from '../mortalLoomGoals.js';
import { mergeGoal } from './goalEntries.js';
import { GOAL_TOMBSTONES_KEY } from './goalTombstones.js';

const ENTRY_FIELDS = ['milestones', 'checkIns'];

// `ci-` is PortOS's own check-in, even beside an app check-in with the same UUID.
const sharedId = (id) => (typeof id === 'string' && id.startsWith('ci-') ? null : nativeGoalId(id));
const isPrefixed = (id) => /^(?:goal|ms)-/.test(id);
const idsOf = (rows) => (Array.isArray(rows) ? rows : []).map((row) => row?.id);
const entryIds = (goal) => ENTRY_FIELDS.flatMap((field) => idsOf(goal?.[field]));
const removalsOf = (goal) => (isPlainObject(goal?.removedEntries) ? goal.removedEntries : {});

/** `(id) => id` in the first spelling that the lists hold, in each list a prefixed one before a plain one. */
function spellingFrom(...idLists) {
  const known = new Map();
  for (const ids of idLists) {
    for (const id of [...ids.filter(isPrefixed), ...ids]) {
      const key = sharedId(id);
      if (key && !known.has(key)) known.set(key, id);
    }
  }
  return (id) => known.get(sharedId(id)) ?? id;
}

/** A removal counts for no record that its own document still holds under another spelling: only a second copy went. */
function removedOnlyAsCopy(liveIds) {
  const exact = new Set(liveIds);
  const shared = new Set(liveIds.map(sharedId).filter(Boolean));
  return (id) => !exact.has(id) && shared.has(sharedId(id));
}

/** `ours` is the goal whose spelling of entries comes first. */
function respellGoal(goal, goalId, ours) {
  const live = entryIds(goal);
  const entryId = spellingFrom(entryIds(ours), Object.keys(removalsOf(ours)), live, Object.keys(removalsOf(goal)));
  const respelled = { ...goal, id: goalId(goal.id) };
  if (goal.parentId) respelled.parentId = goalId(goal.parentId);
  for (const field of ENTRY_FIELDS) {
    if (Array.isArray(goal[field])) respelled[field] = goal[field].map((entry) => (entry?.id ? { ...entry, id: entryId(entry.id) } : entry));
  }
  if (Array.isArray(goal.scheduledEvents)) {
    respelled.scheduledEvents = goal.scheduledEvents.map((event) => (event?.milestoneId ? { ...event, milestoneId: entryId(event.milestoneId) } : event));
  }
  if (isPlainObject(goal.removedEntries)) {
    const isCopy = removedOnlyAsCopy(live);
    respelled.removedEntries = {};
    for (const [id, removedAt] of Object.entries(goal.removedEntries)) {
      const key = entryId(id);
      const known = respelled.removedEntries[key];
      if (!isCopy(id) && (known === undefined || compareNewerWins(removedAt, known))) respelled.removedEntries[key] = removedAt;
    }
  }
  return respelled;
}

/** Merge entries that one list holds twice, as if the second ones came from another machine. */
function uniteEntries(goal) {
  const first = { ...goal };
  const second = { ...goal };
  let repeated = false;
  for (const field of ENTRY_FIELDS) {
    if (!Array.isArray(goal[field])) continue;
    const seen = new Set();
    const isSecond = goal[field].map((entry) => {
      const key = sharedId(entry?.id);
      const again = key !== null && seen.has(key);
      seen.add(key);
      return again;
    });
    first[field] = goal[field].filter((_entry, index) => !isSecond[index]);
    second[field] = goal[field].filter((_entry, index) => isSecond[index]);
    repeated ||= second[field].length > 0;
  }
  return repeated ? mergeGoal(first, uniteEntries(second)) : goal;
}

function uniteGoals(goals, goalId, ours) {
  const united = [];
  const positions = new Map();
  for (const goal of goals) {
    const id = isPlainObject(goal) ? goalId(goal.id) : null;
    const position = sharedId(id) ? positions.get(id) : undefined;
    const respelled = id === null ? goal : uniteEntries(respellGoal(goal, goalId, united[position] ?? ours.get(id)));
    if (position === undefined) positions.set(id, united.push(respelled) - 1);
    else united[position] = mergeGoal(united[position], respelled);
  }
  return united;
}

/** The goals of one document, each once. Without a repeated id, the content stays as it is. */
export const uniteGoalIds = (goals) => (Array.isArray(goals) ? uniteGoals(goals, spellingFrom(idsOf(goals)), new Map()) : goals);

/** The goals and tombstones of a peer's document in the spelling of `local`, whose goals are united already. */
export function adoptGoalIds(local, remote) {
  const goals = Array.isArray(remote.goals) ? remote.goals : [];
  const tombstones = Array.isArray(remote[GOAL_TOMBSTONES_KEY]) ? remote[GOAL_TOMBSTONES_KEY] : [];
  const live = idsOf(goals);
  const goalId = spellingFrom(idsOf(local.goals), idsOf(local[GOAL_TOMBSTONES_KEY]), live, idsOf(tombstones));
  const isCopy = removedOnlyAsCopy(live);
  return {
    goals: uniteGoals(goals, goalId, new Map((local.goals ?? []).map((goal) => [goal?.id, goal]))),
    tombstones: tombstones.filter((entry) => !isCopy(entry?.id)).map((entry) => (entry?.id ? { ...entry, id: goalId(entry.id) } : entry)),
  };
}
