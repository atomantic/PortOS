import { v4 as uuidv4 } from '../../lib/uuid.js';
import { askSourceId } from '../../lib/askConversationIds.js';
import { ServerError } from '../../lib/errorHandler.js';
import { getActivities } from '../meatspace/meatspaceCalendar.js';
import { parseLLMJSON } from '../aiProvider.js';
import { runPrivatePrompt } from '../privatePrompt.js';
import { userLocalToday } from '../userTimezone.js';
import {
  GOAL_DESCRIPTION_MAX_CHARS,
  GOAL_TITLE_MAX_CHARS,
  goalCategoryEnum,
  goalTypeEnum,
  goalPhasesProposalSchema,
  goalDecompositionProposalSchema
} from '../../lib/identityValidation.js';
import {
  GOALS_FILE,
  DEFAULT_GOALS,
  loadJSON,
  editGoals,
  mutateGoals
} from './store.js';
import { applyGoalTimeHorizons, deriveLongevity, readStoredLongevity } from './longevity.js';
import { tombstoneGoal } from './goalTombstones.js';
import { getActiveProvider, getProviderById } from '../provider/providers.js';
import { getHorizonYears } from './goalHorizons.js';
import { goalTimeline } from '../../lib/goalTimeline.js';

// Upper bound on one API answer. The model's thinking counts against it; the answers are far shorter.
const GOAL_ANSWER_MAX_TOKENS = 4_000;

/**
 * Read the longevity snapshot with `timeHorizons` re-derived against today (#4122).
 * `goals` is passed in rather than re-read because every caller here already holds it.
 */
async function loadLongevityFor(goals) {
  const longevity = await readStoredLongevity();
  return applyGoalTimeHorizons(longevity, goals);
}

// Stamp the record's own horizon copy before a write computes urgency from it.
async function refreshGoalHorizons(goals) {
  const { longevity, dropped } = await loadLongevityFor(goals);
  if (longevity.timeHorizons || dropped) goals.timeHorizons = longevity.timeHorizons;
  return dropped;
}

/** One text field of a model reply. The page renders it as it is, so any other type is left out. */
const replyText = (value, maxChars = Infinity) => (typeof value === 'string' ? value.trim().slice(0, maxChars) : '');

// === Pure Functions (exported for testing) ===

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days from the user's local day `today` to the goal's target date; Infinity without a readable date. */
function daysUntilTarget(goal, today) {
  const days = goal.targetDate ? (Date.parse(goal.targetDate) - Date.parse(today)) / DAY_MS : Infinity;
  return Number.isNaN(days) ? Infinity : days;
}

const WEEKS_PER_MONTH = 4.35;
const WEEKS_PER_YEAR = 52;

/** Sessions a week that a linked activity asks for; null when the activity no longer exists. */
function linkSessionsPerWeek(link, activities) {
  const activity = activities.find(a => a.name === link.activityName);
  if (!activity) return null;
  const frequency = link.requiredFrequency ?? activity.frequency;
  switch (activity.cadence) {
    case 'day': return frequency * 7;
    case 'week': return frequency;
    case 'month': return frequency / WEEKS_PER_MONTH;
    case 'year': return frequency / WEEKS_PER_YEAR;
    default: return 0;
  }
}

/**
 * Compute time feasibility for a goal based on its linked activities, up to its target date when that comes first.
 * Returns { feasible, totalPerWeek, weeksAvailable, links } or null if no links.
 */
export function computeGoalFeasibility(goal, timeHorizons, activities, today) {
  if (!goal.linkedActivities?.length || !timeHorizons) return null;

  const horizonYears = getHorizonYears(goal.horizon, timeHorizons);
  const weeksAvailable = Math.floor(Math.min(
    Math.min(horizonYears, timeHorizons.yearsRemaining) * WEEKS_PER_YEAR,
    Math.max(0, daysUntilTarget(goal, today)) / 7
  ));

  let totalPerWeek = 0;
  const links = [];
  for (const link of goal.linkedActivities) {
    const perWeek = linkSessionsPerWeek(link, activities);
    if (perWeek === null) continue;
    totalPerWeek += perWeek;
    const totalOverHorizon = Math.floor(perWeek * weeksAvailable);
    links.push({ activityName: link.activityName, perWeek: Math.round(perWeek * 10) / 10, totalOverHorizon });
  }

  return {
    feasible: weeksAvailable > 0,
    weeksAvailable,
    totalPerWeek: Math.round(totalPerWeek * 10) / 10,
    links
  };
}

/** A goal without a status counts as active. */
const isActiveGoal = goal => !goal.status || goal.status === 'active';

/** How pressing an active goal is, from 0 to 1; null for a finished or resting one. `today` is the user's local day (`YYYY-MM-DD`), which a target date counts from. */
export function computeGoalUrgency(goal, timeHorizons, today) {
  if (!isActiveGoal(goal) || !timeHorizons || !goal.horizon) return null;

  const horizonYears = getHorizonYears(goal.horizon, timeHorizons);
  const yearsRemaining = timeHorizons.yearsRemaining;

  if (horizonYears <= 0 || yearsRemaining <= 0) return 1;

  // Urgency: higher when horizon approaches or exceeds remaining years
  // 0 = plenty of time, 1 = urgent
  const rawUrgency = 1 - Math.min(1, yearsRemaining / (horizonYears * 2));
  // Boost urgency for goals whose horizon exceeds remaining healthy years
  const healthPressure = horizonYears > timeHorizons.healthyYearsRemaining ? 0.2 : 0;
  // A target date counts by the share of the horizon that is used up, and only ever raises the value.
  const datePressure = Math.max(0, 1 - Math.max(0, daysUntilTarget(goal, today)) / (horizonYears * 365.25));

  return Math.min(1, Math.round(Math.max(rawUrgency + healthPressure, datePressure) * 100) / 100);
}

/**
 * Compute velocity (percent/month) and trend from dated progress.
 * Returns { percentPerMonth, trend, projectedCompletion } or null if insufficient data.
 */
export function computeGoalVelocity(goal) {
  const history = goalTimeline(goal).points;
  if (history.length < 2) return null;

  const first = history[0];
  const last = history.at(-1);

  const daysDiff = (new Date(last.date) - new Date(first.date)) / (1000 * 60 * 60 * 24);
  if (daysDiff < 1) return null;

  const monthsDiff = daysDiff / 30.44;
  const totalChange = last.value - first.value;
  const percentPerMonth = Math.round((totalChange / monthsDiff) * 10) / 10;

  // Trend: compare recent half vs first half velocity using median date
  let trend = 'stable';
  if (history.length >= 4) {
    const midDate = new Date((new Date(first.date).getTime() + new Date(last.date).getTime()) / 2);
    // Find entry closest to midpoint
    let midEntry = first;
    let minDist = Infinity;
    for (const entry of history) {
      const dist = Math.abs(new Date(entry.date) - midDate);
      if (dist < minDist) { minDist = dist; midEntry = entry; }
    }
    const firstHalfDays = (new Date(midEntry.date) - new Date(first.date)) / (1000 * 60 * 60 * 24);
    const secondHalfDays = (new Date(last.date) - new Date(midEntry.date)) / (1000 * 60 * 60 * 24);
    if (firstHalfDays > 0 && secondHalfDays > 0) {
      const firstVel = (midEntry.value - first.value) / firstHalfDays;
      const secondVel = (last.value - midEntry.value) / secondHalfDays;
      const tolerance = Math.abs(firstVel) * 0.2;
      if (secondVel - firstVel > tolerance) trend = 'increasing';
      else if (firstVel - secondVel > tolerance) trend = 'decreasing';
    }
  }

  // Projected completion date
  let projectedCompletion = null;
  const remaining = 100 - (goal.progress ?? 0);
  if (percentPerMonth > 0 && remaining > 0) {
    const monthsToGo = remaining / percentPerMonth;
    const projected = new Date();
    projected.setDate(projected.getDate() + Math.round(monthsToGo * 30.44));
    projectedCompletion = projected.toISOString().slice(0, 10);
  }

  return { percentPerMonth, trend, projectedCompletion };
}

/**
 * Compute time tracking stats from progressLog entries.
 * Returns { totalMinutes, weeklyAverage, entriesCount }.
 */
export function computeTimeTracking(goal) {
  const log = goal.progressLog;
  if (!log?.length) return { totalMinutes: 0, weeklyAverage: 0, entriesCount: 0 };

  let totalMinutes = 0;
  let minDate = log[0].date;
  let maxDate = log[0].date;
  for (const e of log) {
    totalMinutes += e.durationMinutes || 0;
    if (e.date < minDate) minDate = e.date;
    if (e.date > maxDate) maxDate = e.date;
  }

  const daySpan = (new Date(maxDate) - new Date(minDate)) / (1000 * 60 * 60 * 24);
  const weeks = Math.max(1, daySpan / 7);
  const weeklyAverage = Math.round(totalMinutes / weeks);

  return { totalMinutes, weeklyAverage, entriesCount: log.length };
}

function hasAncestorCycle(goals, goalId, newParentId) {
  let current = newParentId;
  const visited = new Set();
  while (current) {
    if (current === goalId) return true;
    if (visited.has(current)) return true;
    visited.add(current);
    const parent = goals.find(g => g.id === current);
    current = parent?.parentId || null;
  }
  return false;
}

// === Service Functions ===

function normalizeGoals(data) {
  // Lazy migration: backfill parentId, tags, linkedActivities on goals missing them
  let needsSave = false;
  for (const goal of data.goals) {
    if (goal.parentId === undefined) { goal.parentId = null; needsSave = true; }
    if (!Array.isArray(goal.tags)) { goal.tags = []; needsSave = true; }
    if (!Array.isArray(goal.linkedActivities)) { goal.linkedActivities = []; needsSave = true; }
    if (!Array.isArray(goal.linkedCalendars)) { goal.linkedCalendars = []; needsSave = true; }
    if (!Array.isArray(goal.featureAreas)) { goal.featureAreas = []; needsSave = true; }
    if (goal.progress === undefined) { goal.progress = 0; needsSave = true; }
    if (!Array.isArray(goal.progressHistory)) { goal.progressHistory = []; needsSave = true; }
    if (!Array.isArray(goal.todos)) { goal.todos = []; needsSave = true; }
    if (goal.targetDate === undefined) { goal.targetDate = null; needsSave = true; }
    if (goal.timeBlockConfig === undefined) { goal.timeBlockConfig = null; needsSave = true; }
    if (!Array.isArray(goal.scheduledEvents)) { goal.scheduledEvents = []; needsSave = true; }
    if (!Array.isArray(goal.checkIns)) { goal.checkIns = []; needsSave = true; }
    if (!goal.goalType) { goal.goalType = 'standard'; needsSave = true; }
    // Lazy-migrate milestones with description and order
    for (const ms of (goal.milestones || [])) {
      if (ms.description === undefined) { ms.description = ''; needsSave = true; }
      if (ms.order === undefined) { ms.order = 0; needsSave = true; }
      if (!Array.isArray(ms.tasks)) { ms.tasks = []; needsSave = true; }
    }
  }
  return needsSave;
}

/**
 * @param {{ strict?: boolean }} [options] - `strict: true` throws when goals.json is
 *   present-but-unreadable/corrupt rather than reporting it as "no goals filed"
 *   (#2726). Off by default — every existing caller wants the empty fallback.
 */
export async function getGoals(options) {
  const data = await loadJSON(GOALS_FILE, DEFAULT_GOALS, options);
  // A goals.json that parsed but carries no goals array is as untrustworthy as one
  // that failed to parse — validate before the count downstream trusts it. Only
  // under strict: the non-strict path keeps its existing behavior for this shape.
  if (options?.strict && !Array.isArray(data?.goals)) {
    throw new Error(`Goals malformed: ${GOALS_FILE}`);
  }
  // Normalize the read result only; a GET never writes the shared file.
  normalizeGoals(data);

  // Urgency is only *persisted* when a goal is written or a birth date is set, so the
  // stored value is as old as that write — and it ranks off `timeHorizons.yearsRemaining`,
  // which drifts every day. Re-derive it here against today's horizons so every consumer
  // of getGoals, such as telegram, sees a current number (#4122).
  // Left alone when the horizons can't be recomputed: an install with no birth date keeps
  // whatever it had rather than having its urgencies silently blanked.
  const { longevity, birth, dropped } = await loadLongevityFor(data);
  for (const goal of data.goals) if (!isActiveGoal(goal)) goal.urgency = null;
  // Payload only: a read never writes, so the local mirror keeps its own date.
  data.birthDate = birth.birthDate;
  if (!birth.readable) data.birthDateUnreadable = true;
  if (longevity.timeHorizons || dropped) {
    const today = await userLocalToday();
    // The record carries its own copy of the horizons (stamped by setBirthDate, and
    // merged across peers by dataSync) — refresh it too, or the payload would pair
    // fresh urgencies with a stale `timeHorizons` and federate the stale one onward.
    data.timeHorizons = longevity.timeHorizons;
    for (const goal of data.goals) {
      if (isActiveGoal(goal)) goal.urgency = computeGoalUrgency(goal, longevity.timeHorizons, today);
    }
  }

  return data;
}

export async function setBirthDate(birthDate) {
  let goals = await mutateGoals(goals => {
    goals.birthDate = birthDate;
    goals.updatedAt = new Date().toISOString();
    return goals;
  });

  // External work stays outside the goal queue.
  // Lazy: meatspace.js reads PATHS at load; suites that mock paths.js load goals.js without it.
  const { updateBirthDate } = await import('../meatspace/meatspace.js');
  await updateBirthDate(birthDate, { syncGoals: false });
  const longevity = await deriveLongevity(birthDate);

  if (longevity.timeHorizons) {
    const today = await userLocalToday();
    goals = await mutateGoals(fresh => {
      // A newer birth-date edit owns its own derived metadata.
      if (fresh.birthDate !== birthDate) return fresh;
      for (const goal of fresh.goals) {
        if (isActiveGoal(goal)) goal.urgency = computeGoalUrgency(goal, longevity.timeHorizons, today);
      }
      fresh.lifeExpectancy = longevity.lifeExpectancy;
      fresh.timeHorizons = longevity.timeHorizons;
      return fresh;
    });
  }
  return goals;
}

export async function createGoal({ title, description, horizon, category, goalType, parentId, tags, targetDate, timeBlockConfig, featureAreas }) {
  return editGoals(async goals => {
    // Refresh horizons against the document read inside the writer queue.
    normalizeGoals(goals);
    await refreshGoalHorizons(goals);

    // Validate parentId references an existing goal
    if (parentId && !goals.goals.find(g => g.id === parentId)) {
      throw new ServerError('Parent goal not found', { status: 400, code: 'INVALID_PARENT' });
    }

    const id = `goal-${uuidv4()}`;
    const goal = {
      id,
      title,
      description: description || '',
      horizon: horizon || '5-year',
      category: category || 'mastery',
      goalType: goalType || 'standard',
      parentId: parentId || null,
      tags: [...new Set((tags || []).map(t => t.trim()).filter(Boolean))],
      linkedActivities: [],
      linkedCalendars: [],
      featureAreas: Array.isArray(featureAreas) ? featureAreas : [],
      targetDate: targetDate || null,
      timeBlockConfig: timeBlockConfig || null,
      scheduledEvents: [],
      checkIns: [],
      urgency: null,
      status: 'active',
      milestones: [],
      progress: 0,
      progressHistory: [],
      todos: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    // Calculate urgency if time horizons available
    if (goals.timeHorizons) {
      goal.urgency = computeGoalUrgency(goal, goals.timeHorizons, await userLocalToday());
    }

    goals.goals.push(goal);
    goals.updatedAt = new Date().toISOString();

    console.log(`🎯 Goal created: ${goal.id} (${horizon}, urgency: ${goal.urgency ?? 'n/a'})`);
    return goal;
  });
}

/** Keep the user's day on which a goal was completed or given up; active again clears both. The companion app reads `completedDate`. */
function stampClosingDay(goal, status, today) {
  if (status === undefined || status === (goal.status || 'active')) return;
  goal.completedDate = status === 'completed' ? today : null;
  goal.abandonedDate = status === 'abandoned' ? today : null;
}

export async function updateGoal(goalId, updates) {
  return editGoals(async goals => {
    normalizeGoals(goals);
    const dropped = await refreshGoalHorizons(goals);
    const idx = goals.goals.findIndex(g => g.id === goalId);
    if (idx === -1) return null;

    const goal = goals.goals[idx];

    // Validate parentId doesn't create a cycle
    if (updates.parentId !== undefined && updates.parentId !== null) {
      if (!goals.goals.find(g => g.id === updates.parentId)) {
        throw new ServerError('Parent goal not found', { status: 400, code: 'INVALID_PARENT' });
      }
      if (hasAncestorCycle(goals.goals, goalId, updates.parentId)) {
        throw new ServerError('Cannot set parent: would create a cycle', { status: 400, code: 'CYCLE_DETECTED' });
      }
    }

    const today = await userLocalToday();
    stampClosingDay(goal, updates.status, today);
    const allowed = ['title', 'description', 'horizon', 'category', 'goalType', 'status', 'parentId', 'tags', 'targetDate', 'timeBlockConfig', 'featureAreas'];
    for (const key of allowed) {
      if (updates[key] !== undefined) goal[key] = updates[key];
    }
    // Normalize tags: deduplicate and trim
    if (goal.tags) {
      goal.tags = [...new Set(goal.tags.map(t => t.trim()).filter(Boolean))];
    }
    goal.updatedAt = new Date().toISOString();

    // Recalculate urgency against the refreshed horizons; dropped ones clear it.
    if (goals.timeHorizons || dropped || !isActiveGoal(goal)) {
      goal.urgency = computeGoalUrgency(goal, goals.timeHorizons, today);
    }

    goals.updatedAt = new Date().toISOString();
    return goal;
  });
}

export async function deleteGoal(goalId) {
  const deleted = await editGoals(async goals => {
    normalizeGoals(goals);
    await refreshGoalHorizons(goals);
    const idx = goals.goals.findIndex(g => g.id === goalId);
    if (idx === -1) return false;

    const deletedGoal = goals.goals[idx];
    // Orphan children: reparent to deleted goal's parent (or root)
    const now = new Date().toISOString();
    for (const goal of goals.goals) {
      if (goal.parentId === goalId) {
        goal.parentId = deletedGoal.parentId || null;
        goal.updatedAt = now;
      }
    }

    goals.goals.splice(idx, 1);
    // Leave a tombstone so a peer that still holds the goal drops it on sync
    // instead of sending it back (#9816). Same document, same write queue.
    tombstoneGoal(goals, deletedGoal, now);
    goals.updatedAt = now;
    return true;
  });
  // Outside the goals write queue: sweeping copies and Ask history must not stall goal edits.
  if (deleted) {
    const { forgetGoalCopies } = await import('../goalCopies.js');
    await forgetGoalCopies([goalId]);
    const { eraseSourceIds } = await import('../askConversations.js');
    await eraseSourceIds([askSourceId('goal', goalId)]);
  }
  return deleted;
}

export async function getGoalsTree(options) {
  const goals = await getGoals(options);
  const { longevity } = await loadLongevityFor(goals);
  const activities = await getActivities();
  const today = await userLocalToday();

  // Enrich goals with urgency, feasibility, velocity, and time tracking
  const enriched = goals.goals.map(goal => {
    const enrichedGoal = { ...goal };
    if (isActiveGoal(goal) && longevity.timeHorizons) {
      enrichedGoal.urgency = computeGoalUrgency(goal, longevity.timeHorizons, today);
      enrichedGoal.feasibility = computeGoalFeasibility(goal, longevity.timeHorizons, activities, today);
    }
    // A finished or resting goal has no pace to judge and no end to project.
    enrichedGoal.velocity = isActiveGoal(goal) ? computeGoalVelocity(goal) : null;
    enrichedGoal.timeTracking = computeTimeTracking(goal);
    return enrichedGoal;
  });

  // Build hierarchical tree
  const goalMap = new Map(enriched.map(g => [g.id, { ...g, children: [] }]));
  const roots = [];
  for (const node of goalMap.values()) {
    if (node.parentId && goalMap.has(node.parentId)) {
      goalMap.get(node.parentId).children.push(node);
    } else {
      roots.push(node);
    }
  }

  // Build tag index (deduplicated per tag)
  // Null-prototype: user tags like `constructor`/`__proto__` must be plain own keys.
  const tagIndex = Object.create(null);
  for (const goal of enriched) {
    for (const tag of new Set(goal.tags || [])) {
      if (!tagIndex[tag]) tagIndex[tag] = [];
      tagIndex[tag].push(goal.id);
    }
  }

  return {
    roots,
    flat: enriched,
    tagIndex,
    birthDate: goals.birthDate,
    ...(goals.birthDateUnreadable && { birthDateUnreadable: true }),
    lifeExpectancy: longevity.lifeExpectancy || goals.lifeExpectancy,
    timeHorizons: longevity.timeHorizons || goals.timeHorizons
  };
}

export async function linkActivity(goalId, { activityName, requiredFrequency, note }) {
  return editGoals(async goals => {
    normalizeGoals(goals);
    await refreshGoalHorizons(goals);
    const goal = goals.goals.find(g => g.id === goalId);
    if (!goal) return null;

    // Prevent duplicates
    if (goal.linkedActivities.some(l => l.activityName === activityName)) {
      // Update existing link
      const link = goal.linkedActivities.find(l => l.activityName === activityName);
      if (requiredFrequency !== undefined) link.requiredFrequency = requiredFrequency;
      if (note !== undefined) link.note = note;
    } else {
      goal.linkedActivities.push({
        activityName,
        requiredFrequency: requiredFrequency || null,
        note: note || ''
      });
    }
    goal.updatedAt = new Date().toISOString();
    goals.updatedAt = new Date().toISOString();
    console.log(`🔗 Activity linked to goal ${goal.id}`);
    return goal;
  });
}

export async function unlinkActivity(goalId, activityName) {
  return editGoals(async goals => {
    normalizeGoals(goals);
    await refreshGoalHorizons(goals);
    const goal = goals.goals.find(g => g.id === goalId);
    if (!goal) return null;

    const idx = goal.linkedActivities.findIndex(l => l.activityName === activityName);
    if (idx === -1) return goal;

    goal.linkedActivities.splice(idx, 1);
    goal.updatedAt = new Date().toISOString();
    goals.updatedAt = new Date().toISOString();
    console.log(`🔗 Activity unlinked from goal ${goal.id}`);
    return goal;
  });
}

export async function addMilestone(goalId, { title, targetDate }) {
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    if (!goal) return null;

    const milestone = {
      id: `ms-${uuidv4()}`,
      title,
      targetDate: targetDate || null,
      completedAt: null,
      tasks: [],
      createdAt: new Date().toISOString()
    };

    goal.milestones.push(milestone);
    goal.updatedAt = new Date().toISOString();
    goals.updatedAt = new Date().toISOString();
    return milestone;
  });
}

export async function addProgressEntry(goalId, { date, note, durationMinutes }) {
  let entry = null;
  await mutateGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    if (!goal) return goals;
    entry = {
      id: `prog-${uuidv4()}`,
      date,
      note,
      durationMinutes: durationMinutes || null,
      createdAt: new Date().toISOString()
    };
    (goal.progressLog ||= []).push(entry);
    goal.updatedAt = goals.updatedAt = new Date().toISOString();
    return goals;
  });
  return entry;
}

/** Correct a progress entry. Resolves the goal, or null when either is gone. */
export async function updateProgressEntry(goalId, entryId, updates) {
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    const entry = goal?.progressLog?.find(e => e.id === entryId);
    if (!entry) return null;
    for (const key of ['date', 'note', 'durationMinutes']) {
      if (updates[key] !== undefined) entry[key] = updates[key];
    }
    goal.updatedAt = goals.updatedAt = new Date().toISOString();
    return goal;
  });
}

export async function deleteProgressEntry(goalId, entryId) {
  let result = null;
  await mutateGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    const idx = (goal?.progressLog || []).findIndex(e => e.id === entryId);
    if (idx === -1) return goals;
    goal.progressLog.splice(idx, 1);
    goal.updatedAt = goals.updatedAt = new Date().toISOString();
    result = { deleted: true };
    return goals;
  });
  return result;
}

/** Reconcile only progress owned by one calendar review; manual/legacy logs stay intact. */
export async function reconcileCalendarProgress(sourceKey, { goalId, date, note, durationMinutes }) {
  let entry = null;
  await mutateGoals(goals => {
    const target = goalId ? goals.goals.find(goal => goal.id === goalId) : null;
    if (goalId && !target) {
      throw new ServerError('Goal not found', { status: 404, code: 'GOAL_NOT_FOUND' });
    }
    const previous = goals.goals.flatMap(goal => goal.progressLog || [])
      .find(progress => progress.sourceKey === sourceKey);
    const now = new Date().toISOString();
    // One store mutation moves the owned entry across goals atomically. Scanning
    // by provenance also repairs a retry after the old link changed on disk.
    for (const goal of goals.goals) {
      if (!goal.progressLog?.some(progress => progress.sourceKey === sourceKey)) continue;
      goal.progressLog = goal.progressLog.filter(progress => progress.sourceKey !== sourceKey);
      goal.updatedAt = now;
    }
    if (target) {
      entry = {
        id: previous?.id || `prog-${uuidv4()}`,
        sourceKey,
        date,
        note,
        durationMinutes: durationMinutes || null,
        createdAt: previous?.createdAt || now
      };
      (target.progressLog ||= []).push(entry);
      target.updatedAt = now;
    }
    goals.updatedAt = now;
    return goals;
  });
  return entry;
}

/** Change a milestone's title, description or target date. Resolves the goal, or null when either is gone. */
export async function updateMilestone(goalId, milestoneId, updates) {
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    const milestone = goal?.milestones?.find(m => m.id === milestoneId);
    if (!milestone) return null;
    for (const key of ['title', 'description', 'targetDate']) {
      if (updates[key] !== undefined) milestone[key] = updates[key];
    }
    goal.updatedAt = goals.updatedAt = new Date().toISOString();
    return goal;
  });
}

/** Remove a milestone with its tasks. Resolves the goal, or null when either is gone. */
export async function deleteMilestone(goalId, milestoneId) {
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    if (!goal?.milestones?.some(m => m.id === milestoneId)) return null;
    goal.milestones = goal.milestones.filter(m => m.id !== milestoneId);
    goal.updatedAt = goals.updatedAt = new Date().toISOString();
    return goal;
  });
}

/** Switch a milestone between done and open. */
export async function completeMilestone(goalId, milestoneId) {
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    if (!goal) return null;

    const milestone = goal.milestones.find(m => m.id === milestoneId);
    if (!milestone) return null;

    milestone.completedAt = milestone.completedAt ? null : new Date().toISOString();
    goal.updatedAt = new Date().toISOString();
    goals.updatedAt = new Date().toISOString();
    return milestone;
  });
}

export async function linkCalendarToGoal(goalId, { subcalendarId, subcalendarName, matchPattern }) {
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    if (!goal) return null;

    if (!goal.linkedCalendars) goal.linkedCalendars = [];

    // Prevent duplicates
    const existing = goal.linkedCalendars.find(lc => lc.subcalendarId === subcalendarId);
    if (existing) {
      existing.subcalendarName = subcalendarName;
      existing.matchPattern = matchPattern || '';
    } else {
      goal.linkedCalendars.push({
        subcalendarId,
        subcalendarName,
        matchPattern: matchPattern || '',
        linkedAt: new Date().toISOString()
      });
    }

    goal.updatedAt = new Date().toISOString();
    goals.updatedAt = new Date().toISOString();
    console.log(`📅 Calendar ${subcalendarId} linked to goal ${goal.id}`);
    return goal;
  });
}

export async function unlinkCalendarFromGoal(goalId, subcalendarId) {
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    if (!goal) return null;

    if (!goal.linkedCalendars) return goal;
    const idx = goal.linkedCalendars.findIndex(lc => lc.subcalendarId === subcalendarId);
    if (idx === -1) return goal;

    goal.linkedCalendars.splice(idx, 1);
    goal.updatedAt = new Date().toISOString();
    goals.updatedAt = new Date().toISOString();
    console.log(`📅 Calendar ${subcalendarId} unlinked from goal ${goal.id}`);
    return goal;
  });
}

// =============================================================================
// AI Phase Planning
// =============================================================================

// Re-planning (acceptGoalPhases / acceptGoalDecomposition) replaces
// goal.milestones wholesale, which would orphan any goal.scheduledEvents — each
// references an old milestone id AND a live Google Calendar block. Refuse to
// overwrite milestones while scheduled events exist so calendar blocks aren't
// silently stranded; the user unschedules first (removeScheduledEvents /
// rescheduleTimeBlocks). A 409 reject is chosen over auto-deleting here because
// deletion requires live Google OAuth — coupling accept to calendar auth would
// either fail the accept (no token) or silently orphan events if swallowed.
// Applied identically by both accept paths to keep them consistent.
function assertNoScheduledEvents(goal) {
  if (goal.scheduledEvents?.length) {
    throw new ServerError(
      'Goal has scheduled calendar events tied to the current milestones. Unschedule them before re-planning so the calendar blocks are not orphaned.',
      { status: 409, code: 'GOAL_HAS_SCHEDULED_EVENTS' }
    );
  }
}

export async function generateGoalPhases(goalId, { providerId, model, effort } = {}) {
  const goals = await loadJSON(GOALS_FILE, DEFAULT_GOALS, { strict: true });
  const goal = goals.goals.find(g => g.id === goalId);
  if (!goal) throw new ServerError('Goal not found', { status: 404, code: 'NOT_FOUND' });
  if (!goal.targetDate) throw new ServerError('Goal must have a target date to generate phases', { status: 400, code: 'MISSING_TARGET_DATE' });

  const provider = providerId ? await getProviderById(providerId) : await getActiveProvider();
  if (!provider) throw new ServerError('No AI provider available', { status: 503, code: 'NO_PROVIDER' });
  const selectedModel = model ?? provider.defaultModel;

  const today = await userLocalToday();
  const prompt = `You are a goal planning assistant. Given a goal with a target completion date, generate 3-7 ordered phases that break this goal into achievable milestones.

Goal title: ${goal.title}
Goal description: ${goal.description || 'No description provided'}
Today's date: ${today}
Target completion date: ${goal.targetDate}

Generate phases that:
- Are ordered chronologically with evenly distributed target dates between now and the target date
- Have clear, actionable titles
- Include brief descriptions of what each phase involves
- The last phase's target date should match or be near the goal's target date

Respond with a JSON array only (no markdown fences, no explanation). Each element must have:
- "title": string (phase name)
- "description": string (1-2 sentences)
- "targetDate": string (YYYY-MM-DD format)
- "order": number (0-based index)`;

  const result = await runPrivatePrompt({
    provider, model: selectedModel, effort, prompt,
    source: 'goal-phases', maxTokens: GOAL_ANSWER_MAX_TOKENS,
  });
  if (result.error) throw new ServerError(`AI generation failed: ${result.error}`, { status: 502, code: 'AI_ERROR' });

  let parsed;
  try {
    parsed = parseLLMJSON(result.text);
  } catch (e) {
    throw new ServerError(`AI returned invalid phase data: ${e.message}`, { status: 502, code: 'AI_PARSE_ERROR' });
  }
  const validated = goalPhasesProposalSchema.safeParse(parsed);
  if (!validated.success) {
    const detail = validated.error.issues[0]?.message || 'shape mismatch';
    throw new ServerError(`AI returned invalid phase data: ${detail}`, { status: 502, code: 'AI_PARSE_ERROR' });
  }

  console.log(`🎯 Generated ${validated.data.length} phases for goal ${goal.id}`);
  return validated.data;
}

// Accepting a proposal replaces only the open milestones. Completed ones are the
// record of work done: they stay first, in their stored (displayed) order, which
// also covers manually added ones that carry no `order`. `order` is then
// renumbered across the whole list because the calendar scheduler sorts by it.
function replaceOpenMilestones(existing = [], proposed) {
  return [
    ...existing.filter(m => m.completedAt),
    ...[...proposed].sort((a, b) => a.order - b.order)
  ].map((milestone, order) => ({ ...milestone, order }));
}

export async function acceptGoalPhases(goalId, phases) {
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    if (!goal) throw new ServerError('Goal not found', { status: 404, code: 'NOT_FOUND' });
    assertNoScheduledEvents(goal);

    // One creation time for the whole plan: a merged list sorts by it, then by `order`.
    const now = new Date().toISOString();
    goal.milestones = replaceOpenMilestones(goal.milestones, phases.map((phase, idx) => ({
      id: `ms-${uuidv4()}`,
      title: phase.title,
      description: phase.description || '',
      targetDate: phase.targetDate || null,
      order: phase.order ?? idx,
      completedAt: null,
      tasks: [],
      createdAt: now
    })));

    goal.updatedAt = now;
    goals.updatedAt = now;
    console.log(`🎯 Accepted ${phases.length} phases for goal ${goal.id}`);
    return goal;
  });
}

// =============================================================================
// Goal Decomposition (LLM-powered) — milestones pre-populated with tasks
// =============================================================================

// Builds a single-pass proposal: ordered milestones, each carrying concrete
// tasks. Unlike generateGoalPhases (flat milestones, no tasks) this closes the
// "now hand-add every todo" gap. Returns the proposal WITHOUT persisting so the
// user can review/edit before accept (mirrors generate → accept-phases).
export async function decomposeGoal(goalId, { providerId, model, effort } = {}) {
  const goals = await loadJSON(GOALS_FILE, DEFAULT_GOALS, { strict: true });
  const goal = goals.goals.find(g => g.id === goalId);
  if (!goal) throw new ServerError('Goal not found', { status: 404, code: 'NOT_FOUND' });

  const provider = providerId ? await getProviderById(providerId) : await getActiveProvider();
  if (!provider) throw new ServerError('No AI provider available', { status: 503, code: 'NO_PROVIDER' });
  const selectedModel = model ?? provider.defaultModel;

  const today = await userLocalToday();
  // targetDate is optional for decomposition (relative ordering only) — unlike
  // generateGoalPhases which hard-requires it for date distribution.
  const dateGuidance = goal.targetDate
    ? `Distribute milestone target dates chronologically (YYYY-MM-DD) between today (${today}) and the goal's target date (${goal.targetDate}); the last milestone should land on or near the target date.`
    : `The goal has no target date — order milestones relatively and OMIT the "targetDate" field.`;

  const prompt = `You are a goal decomposition assistant. Break the goal below into an ordered sequence of milestones, each pre-populated with concrete, actionable tasks.

Goal title: ${goal.title}
Goal description: ${goal.description || 'No description provided'}
Today's date: ${today}
${goal.targetDate ? `Target completion date: ${goal.targetDate}` : 'Target completion date: none set'}

Produce 3-7 milestones, each with 2-5 tasks. ${dateGuidance}

Respond with a JSON array only (no markdown fences, no explanation). Each element must have:
- "title": string (milestone name)
- "description": string (1-2 sentences)
${goal.targetDate ? '- "targetDate": string (YYYY-MM-DD format)\n' : ''}- "order": number (0-based index)
- "tasks": array of { "title": string, "priority": "low"|"medium"|"high", "estimateMinutes": number (whole minutes) }`;

  const result = await runPrivatePrompt({
    provider, model: selectedModel, effort, prompt,
    source: 'goal-decomposition', temperature: 0.4, maxTokens: GOAL_ANSWER_MAX_TOKENS,
  });
  if (result.error) throw new ServerError(`AI decomposition failed: ${result.error}`, { status: 502, code: 'AI_ERROR' });

  let parsed;
  try {
    parsed = parseLLMJSON(result.text);
  } catch (e) {
    throw new ServerError(`AI returned invalid decomposition data: ${e.message}`, { status: 502, code: 'AI_PARSE_ERROR' });
  }
  const validated = goalDecompositionProposalSchema.safeParse(parsed);
  if (!validated.success) {
    const detail = validated.error.issues[0]?.message || 'shape mismatch';
    throw new ServerError(`AI returned invalid decomposition data: ${detail}`, { status: 502, code: 'AI_PARSE_ERROR' });
  }

  const milestones = validated.data;
  const taskCount = milestones.reduce((sum, ms) => sum + ms.tasks.length, 0);
  console.log(`🧩 Decomposed goal ${goal.id} into ${milestones.length} milestones / ${taskCount} tasks`);
  return milestones;
}

const newMilestoneTask = ({ title, priority, estimateMinutes }, createdAt) => ({
  id: `ms-task-${uuidv4()}`,
  title,
  priority: priority || 'medium',
  estimateMinutes: estimateMinutes ?? null,
  status: 'pending',
  completedAt: null,
  createdAt
});

// Persists a reviewed decomposition proposal, normalizing each milestone's
// tasks into the stored shape (mirrors acceptGoalPhases). Replaces the open
// milestones — the proposal is the new plan.
export async function acceptGoalDecomposition(goalId, milestones) {
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    if (!goal) throw new ServerError('Goal not found', { status: 404, code: 'NOT_FOUND' });
    assertNoScheduledEvents(goal);

    const now = new Date().toISOString();
    goal.milestones = replaceOpenMilestones(goal.milestones, milestones.map((ms, idx) => ({
      id: `ms-${uuidv4()}`,
      title: ms.title,
      description: ms.description || '',
      targetDate: ms.targetDate || null,
      order: ms.order ?? idx,
      completedAt: null,
      tasks: (Array.isArray(ms.tasks) ? ms.tasks : []).map(t => newMilestoneTask(t, now)),
      createdAt: now
    })));

    goal.updatedAt = now;
    goals.updatedAt = now;
    const taskCount = milestones.reduce((sum, ms) => sum + (ms.tasks?.length ?? 0), 0);
    console.log(`🧩 Accepted decomposition for goal ${goal.id}: ${milestones.length} milestones / ${taskCount} tasks`);
    return goal;
  });
}

/** Add one task to a milestone. Resolves the goal, or null when either is gone. */
export async function addMilestoneTask(goalId, milestoneId, { title, priority, estimateMinutes }) {
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    const milestone = goal?.milestones?.find(m => m.id === milestoneId);
    if (!milestone) return null;
    const now = new Date().toISOString();
    (milestone.tasks ||= []).push(newMilestoneTask({ title, priority, estimateMinutes }, now));
    goal.updatedAt = goals.updatedAt = now;
    return goal;
  });
}

/** Remove one task of a milestone. Resolves the goal, or null when any of the three is gone. */
export async function deleteMilestoneTask(goalId, milestoneId, taskId) {
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    const milestone = goal?.milestones?.find(m => m.id === milestoneId);
    if (!milestone?.tasks?.some(t => t.id === taskId)) return null;
    milestone.tasks = milestone.tasks.filter(t => t.id !== taskId);
    goal.updatedAt = goals.updatedAt = new Date().toISOString();
    return goal;
  });
}

/** Change the title, priority or estimate of a milestone task. Resolves the goal, or null when any of the three is gone. */
export async function updateMilestoneTask(goalId, milestoneId, taskId, updates) {
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    const task = goal?.milestones?.find(m => m.id === milestoneId)?.tasks?.find(t => t.id === taskId);
    if (!task) return null;
    for (const key of ['title', 'priority', 'estimateMinutes']) {
      if (updates[key] !== undefined) task[key] = updates[key];
    }
    goal.updatedAt = goals.updatedAt = new Date().toISOString();
    return goal;
  });
}

// Toggles a milestone task's done state (mirrors updateTodo's done/pending flip).
export async function completeMilestoneTask(goalId, milestoneId, taskId) {
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    if (!goal) return null;

    const milestone = goal.milestones?.find(m => m.id === milestoneId);
    if (!milestone) return null;

    const task = milestone.tasks?.find(t => t.id === taskId);
    if (!task) return null;

    const done = task.status === 'done';
    task.status = done ? 'pending' : 'done';
    task.completedAt = done ? null : new Date().toISOString();
    goal.updatedAt = new Date().toISOString();
    goals.updatedAt = new Date().toISOString();
    return task;
  });
}

// =============================================================================
// Goal Hierarchy Organization (LLM-powered)
// =============================================================================

const MAX_SUGGESTED_PILLARS = 3;

/** The reply with only what the page can show and Apply can save, so that Apply cannot stop halfway. */
function readOrganization({ apexGoal, organization, suggestedSubApex, analysis }, activeGoals) {
  const goalsById = new Map(activeGoals.map(goal => [goal.id, goal]));
  const existingId = goalsById.has(apexGoal.existingId) ? apexGoal.existingId : null;
  const suggestedTitle = replyText(apexGoal.suggestedTitle, GOAL_TITLE_MAX_CHARS) || null;
  if (!existingId && !suggestedTitle) {
    throw new ServerError('AI returned no main goal', { status: 502, code: 'AI_PARSE_ERROR' });
  }
  const isParent = id => id === null || id === '__new_apex__' || goalsById.has(id);
  return {
    apexGoal: { existingId, suggestedTitle, suggestedDescription: replyText(apexGoal.suggestedDescription, GOAL_DESCRIPTION_MAX_CHARS) },
    // A goal keeps the type or parent that the reply gives no usable value for.
    organization: organization.filter(item => goalsById.has(item?.id)).map(({ id, goalType, suggestedParentId, reasoning }) => ({
      id,
      goalType: goalTypeEnum.options.includes(goalType) ? goalType : goalsById.get(id).goalType,
      ...(isParent(suggestedParentId) && { suggestedParentId }),
      reasoning: replyText(reasoning)
    })),
    suggestedSubApex: (Array.isArray(suggestedSubApex) ? suggestedSubApex : [])
      .filter(item => replyText(item?.title))
      .slice(0, MAX_SUGGESTED_PILLARS)
      .map(item => ({
        ...item,
        title: replyText(item.title, GOAL_TITLE_MAX_CHARS),
        description: replyText(item.description, GOAL_DESCRIPTION_MAX_CHARS),
        category: goalCategoryEnum.options.includes(item.category) ? item.category : 'legacy'
      })),
    analysis: replyText(analysis)
  };
}

export async function organizeGoals({ providerId, model, effort } = {}) {
  const goals = await getGoals();
  const activeGoals = goals.goals.filter(g => g.status === 'active');

  if (activeGoals.length < 2) {
    throw new ServerError('Need at least 2 active goals to organize', { status: 400, code: 'TOO_FEW_GOALS' });
  }

  const provider = providerId ? await getProviderById(providerId) : await getActiveProvider();
  if (!provider) throw new ServerError('No AI provider available', { status: 503, code: 'NO_PROVIDER' });
  const selectedModel = model ?? provider.defaultModel;

  const goalSummaries = activeGoals.map(g => ({
    id: g.id,
    title: g.title,
    description: g.description || '',
    horizon: g.horizon,
    category: g.category,
    currentType: g.goalType || 'standard',
    currentParentId: g.parentId
  }));

  const prompt = `You are a life purpose analyst. Given a list of personal goals, analyze them and organize them into a meaningful hierarchy.

Your task:
1. Identify the single APEX goal — the ultimate north-star purpose that all other goals serve. This is the person's deepest "why". If none of the existing goals captures this, suggest one.
2. Identify SUB-APEX goals — major life pillars that directly support the apex goal (e.g., "Stay alive and healthy as long as possible", "Build lasting legacy").
3. Organize remaining goals as STANDARD goals under the appropriate sub-apex or apex parent.
4. Suggest a parentId hierarchy — which goal should be parent of which.

Current goals:
${JSON.stringify(goalSummaries, null, 2)}

Respond with JSON only (no markdown fences). The response must be an object with:
- "apexGoal": { "existingId": string|null, "suggestedTitle": string|null, "suggestedDescription": string|null } — if an existing goal IS the apex, set existingId. If no existing goal fits, suggest a new one.
- "organization": array of { "id": string, "goalType": "apex"|"sub-apex"|"standard", "suggestedParentId": string|null, "reasoning": string }
  - For each existing goal, assign its type and suggested parent.
  - The apex goal has null parentId.
  - Sub-apex goals MUST have suggestedParentId set to the apex goal's existingId (if an existing goal is the apex) or "__new_apex__" (if you are suggesting a new apex goal). Sub-apex goals are never root nodes.
  - Standard goals should have suggestedParentId set to the most appropriate sub-apex goal id, or to the apex goal id if they directly support the apex.
  - The reasoning should be 1 sentence explaining why this goal fits where it does.
- "suggestedSubApex": array of { "title": string, "description": string, "category": ${goalCategoryEnum.options.map(name => `"${name}"`).join('|')}, "suggestedParentId": string|null } — suggest 0-3 sub-apex goals if the existing goals don't cover major life pillars well. Set suggestedParentId to the apex goal's existingId or "__new_apex__" if suggesting a new apex.
- "analysis": string — 2-3 sentences summarizing the person's core purpose and how their goals connect.`;

  const result = await runPrivatePrompt({
    provider, model: selectedModel, effort, prompt,
    source: 'goal-organization', temperature: 0.4, maxTokens: GOAL_ANSWER_MAX_TOKENS,
  });
  if (result.error) throw new ServerError(`AI organization failed: ${result.error}`, { status: 502, code: 'AI_ERROR' });

  let parsed;
  try {
    parsed = parseLLMJSON(result.text);
  } catch (e) {
    throw new ServerError(`AI returned invalid organization data: ${e.message}`, { status: 502, code: 'AI_PARSE_ERROR' });
  }

  // Validate required shape from LLM response
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.organization)) {
    throw new ServerError('AI returned unexpected shape: missing organization array', { status: 502, code: 'AI_PARSE_ERROR' });
  }
  if (!parsed.apexGoal || typeof parsed.apexGoal !== 'object') {
    throw new ServerError('AI returned unexpected shape: missing apexGoal', { status: 502, code: 'AI_PARSE_ERROR' });
  }

  const suggestion = readOrganization(parsed, activeGoals);
  console.log(`🎯 Organized ${activeGoals.length} goals into hierarchy`);
  return suggestion;
}

export async function applyGoalOrganization(organization) {
  return editGoals(async goals => {
    normalizeGoals(goals);
    await refreshGoalHorizons(goals);
    const now = new Date().toISOString();
    const goalMap = new Map(goals.goals.map(g => [g.id, g]));
    const before = new Map(goals.goals.map(g => [g.id, { goalType: g.goalType, parentId: g.parentId }]));
    const known = organization.filter(item => goalMap.has(item.id));
    const moves = known.filter(({ suggestedParentId: parentId }) => (
      parentId === null || (parentId !== undefined && goalMap.has(parentId))
    ));

    for (const { id, goalType } of known) {
      if (goalTypeEnum.options.includes(goalType)) goalMap.get(id).goalType = goalType;
    }
    // Detach every moved goal before attaching any: checked against the old
    // links, promoting a child above its parent looks like a cycle and is dropped.
    for (const { id } of moves) goalMap.get(id).parentId = null;
    for (const { id, suggestedParentId } of moves) {
      goalMap.get(id).parentId = [suggestedParentId, before.get(id).parentId]
        .find(parentId => !parentId || !hasAncestorCycle(goals.goals, id, parentId)) ?? null;
    }

    let changed = 0;
    for (const goal of goals.goals) {
      const prior = before.get(goal.id);
      if (goal.goalType === prior.goalType && goal.parentId === prior.parentId) continue;
      goal.updatedAt = now;
      changed++;
    }

    if (changed > 0) goals.updatedAt = now;
    console.log(`🎯 Applied organization to ${changed} goals`);
    return { applied: changed };
  });
}

// =============================================================================
// Goal AI Check-In
// =============================================================================

export async function checkInGoal(goalId, { providerId, model, effort } = {}) {
  const goals = await loadJSON(GOALS_FILE, DEFAULT_GOALS, { strict: true });
  const goal = goals.goals.find(g => g.id === goalId);
  if (!goal) throw new ServerError('Goal not found', { status: 404, code: 'NOT_FOUND' });

  const provider = providerId ? await getProviderById(providerId) : await getActiveProvider();
  if (!provider) throw new ServerError('No AI provider available', { status: 503, code: 'NO_PROVIDER' });
  const selectedModel = model ?? provider.defaultModel;

  const today = await userLocalToday();
  const velocity = computeGoalVelocity(goal);

  // Calculate expected progress based on creation date and target date
  let expectedProgress = null;
  const { createdAt } = goalTimeline(goal);
  if (goal.targetDate && createdAt) {
    const created = Date.parse(createdAt);
    const target = new Date(goal.targetDate + 'T00:00:00').getTime();
    const now = Date.now();
    const elapsed = now - created;
    const total = target - created;
    // An unparseable target date has no expectation, rather than a full one.
    if (Number.isFinite(total)) {
      expectedProgress = total > 0 ? Math.min(100, Math.round((elapsed / total) * 100)) : 100;
    }
  }

  // Gather activity attendance if linked activities exist
  let attendanceRate = null;
  if (goal.linkedActivities?.length > 0) {
    const activities = await getActivities();
    const requiredPerWeek = goal.linkedActivities.reduce((sum, link) => sum + (linkSessionsPerWeek(link, activities) ?? 0), 0);
    const recentEntries = (goal.progressLog || []).filter(e => {
      const daysAgo = (Date.now() - new Date(e.date + 'T00:00:00').getTime()) / (1000 * 60 * 60 * 24);
      return daysAgo <= 30;
    });
    // Four weeks are required out of the last 30 days, so one late session costs nothing.
    attendanceRate = requiredPerWeek > 0 ? Math.min(100, Math.round((recentEntries.length / (requiredPerWeek * 4)) * 100)) : null;
  }

  const milestoneSummary = (goal.milestones || []).map(m =>
    `- ${m.title}${m.completedAt ? ' (DONE)' : m.targetDate ? ` (due ${m.targetDate})` : ''}`
  ).join('\n');

  // The note of a reviewed calendar event starts as its title, and calendar events stay out of AI prompts
  // (lib/googleWorkspaceAccess.js). The entry does not say whose calendar it was, so the rule is for all of them.
  const promptNote = (entry) => (entry.sourceKey?.startsWith('calendar-review:') ? 'Calendar event attended' : entry.note);
  const recentProgress = (goal.progressLog || []).slice(-5).map(e =>
    `- ${e.date}: ${promptNote(e)}${e.durationMinutes ? ` (${e.durationMinutes}min)` : ''}`
  ).join('\n');

  const prompt = `You are a goal coaching assistant doing a check-in assessment. Analyze the current state of this goal and provide honest, actionable feedback.

Goal: ${goal.title}
Description: ${goal.description || 'No description'}
Category: ${goal.category || 'None set'}
Horizon: ${goal.horizon || 'None set'}
Current progress: ${goal.progress}%${expectedProgress != null ? `\nExpected progress by now: ${expectedProgress}%` : ''}
Target date: ${goal.targetDate || 'None set'}
Created: ${createdAt?.slice(0, 10) ?? 'Unknown'}
Today: ${today}${velocity ? `\nVelocity: ${velocity.percentPerMonth}%/month (${velocity.trend})${velocity.projectedCompletion ? `, projected completion: ${velocity.projectedCompletion}` : ''}` : ''}${attendanceRate != null ? `\nActivity attendance (30 days): ${attendanceRate}%` : ''}
${milestoneSummary ? `\nMilestones:\n${milestoneSummary}` : ''}
${recentProgress ? `\nRecent progress entries:\n${recentProgress}` : '\nNo recent progress logged.'}

Respond with JSON only (no markdown fences). The response must be an object with:
- "status": "on-track" | "behind" | "at-risk" — honest assessment of goal health
- "assessment": string — 2-3 sentence assessment of where things stand
- "recommendations": string[] — 2-4 specific, actionable next steps
- "encouragement": string — 1 brief motivational sentence`;

  const result = await runPrivatePrompt({
    provider, model: selectedModel, effort, prompt,
    source: 'goal-check-in', temperature: 0.5, maxTokens: GOAL_ANSWER_MAX_TOKENS,
  });
  if (result.error) throw new ServerError(`AI check-in failed: ${result.error}`, { status: 502, code: 'AI_ERROR' });

  let parsed;
  try {
    parsed = parseLLMJSON(result.text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected an object');
  } catch (e) {
    throw new ServerError(`AI returned invalid check-in data: ${e.message}`, { status: 502, code: 'AI_PARSE_ERROR' });
  }

  const status = replyText(parsed.status).toLowerCase().replace(/[\s_]+/g, '-');
  if (!['on-track', 'behind', 'at-risk'].includes(status)) {
    throw new ServerError('AI returned a check-in without a status', { status: 502, code: 'AI_PARSE_ERROR' });
  }
  const checkIn = {
    id: `ci-${uuidv4()}`,
    date: today,
    status,
    actualProgress: goal.progress,
    expectedProgress,
    attendanceRate,
    assessment: replyText(parsed.assessment),
    recommendations: (Array.isArray(parsed.recommendations) ? parsed.recommendations : []).map(item => replyText(item)).filter(Boolean).slice(0, 5),
    encouragement: replyText(parsed.encouragement),
    createdAt: new Date().toISOString()
  };

  await mutateGoals(fresh => {
    const current = fresh.goals.find(g => g.id === goalId);
    if (!current) throw new ServerError('Goal not found', { status: 404, code: 'NOT_FOUND' });
    (current.checkIns ||= []).push(checkIn);
    current.updatedAt = fresh.updatedAt = new Date().toISOString();
    return fresh;
  });

  console.log(`📋 Check-in for goal ${goal.id}: ${checkIn.status} (${goal.progress}%${expectedProgress != null ? ` vs ${expectedProgress}% expected` : ''})`);
  return checkIn;
}

// =============================================================================
// Goal Progress Percentage
// =============================================================================

export async function updateGoalProgress(goalId, value) {
  const today = await userLocalToday();
  return editGoals(goals => {
    const goal = goals.goals.find(g => g.id === goalId);
    if (!goal) return null;

    const prev = goal.progress ?? 0;
    goal.progress = value;
    if (!goal.progressHistory) goal.progressHistory = [];

    // Only log if value changed; deduplicate same-day entries to prevent bloat
    if (prev !== value) {
      const lastEntry = goal.progressHistory[goal.progressHistory.length - 1];
      if (lastEntry?.date === today) {
        lastEntry.value = value;
        lastEntry.timestamp = new Date().toISOString();
      } else {
        goal.progressHistory.push({ date: today, value, timestamp: new Date().toISOString() });
      }
    }

    goal.updatedAt = new Date().toISOString();
    goals.updatedAt = new Date().toISOString();

    console.log(`📊 Progress for goal ${goal.id}: ${prev}% → ${value}%`);
    return goal;
  });
}
