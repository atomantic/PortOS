/**
 * Weekly Digest Service
 *
 * Generates comprehensive weekly summaries of CoS activity.
 * Tracks week-over-week improvements, trending task types,
 * error patterns, and accomplishments.
 */

import { readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { emitLog } from './cos/cosEvents.js';
import { getAgents } from './cos/cosAgentLifecycle.js';
import { getAgentDates, getAgentsByDate, selectArchivedCompletions } from './cos/cosAgentIndex.js';
import { atomicWrite, ensureDir, readJSONFile, formatDuration, PATHS } from '../lib/fileUtils.js';
import { getWeekIdForDay, weekDatesFromWeekId } from '../lib/isoWeek.js';
import { localDayRangeUtc, todayInTimezone } from '../lib/timezone.js';
import { isAgentHandoff } from '../lib/agent/agentOutcome.js';
import { taskResultLine, taskTopicLabel } from '../lib/agent/agentTaskLabel.js';
import { getUserTimezone } from './userTimezone.js';

const DIGESTS_DIR = PATHS.digests;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A week as the user lives it: Monday to Sunday in their timezone, with the instants
 * that bound it. Null when `weekId` names no week.
 */
function localWeek(weekId, timezone) {
  const dates = weekDatesFromWeekId(weekId);
  if (!dates) return null;
  return {
    weekId,
    ...dates,
    startMs: localDayRangeUtc(dates.weekStart, timezone).start.getTime(),
    endMs: localDayRangeUtc(dates.weekEnd, timezone).end.getTime()
  };
}

const localWeekAt = (instant, timezone) =>
  localWeek(getWeekIdForDay(todayInTimezone(timezone, instant)), timezone);

// Digests stored before the week followed the user's timezone hold UTC instants here.
const withWeekDates = digest => ({ ...digest, ...weekDatesFromWeekId(digest.weekId) });

// The agents one ISO week's stats are built from. Shared by the finished digest
// and the in-progress "current week" view, which must agree on the set or the
// week's numbers change the moment it closes.
//
// HANDOFFS are excluded here, once, so every stat derived downstream — totals,
// success rate, per-type breakdown, accomplishments, and the recurring-issue
// patterns keyed on `result.error` — sees the same set. A record `resumeAgent`
// retired to requeue its own task reached no verdict; without this, the top
// "recurring issue" of a week with a few provider swaps is literally
// "Relaunched by user on <provider>".
const agentsCompletedInWeek = (agents, week) => agents.filter(a => {
  const completedMs = Date.parse(a.completedAt);
  return completedMs >= week.startMs && completedMs < week.endMs && !isAgentHandoff(a);
});

// Live state keeps a completed agent for about a day, so the rest of the week
// comes from the date archive. An archive date is a UTC day, so the ones at either
// end of the user's week are read whole and filtered by completion time.
async function loadWeekAgents(week, stateAgents) {
  const weekDates = (await getAgentDates())
    .map(d => d.date)
    .filter(d => Date.parse(d) < week.endMs && Date.parse(d) + DAY_MS > week.startMs);
  const archived = (await Promise.all(weekDates.map(d => getAgentsByDate(d)))).flat();
  const archivedIds = new Set(archived.map(a => a.id));
  return agentsCompletedInWeek([...archived, ...stateAgents.filter(a => !archivedIds.has(a.id))], week);
}

/**
 * Ensure digest directory exists
 */
async function ensureDigestDir() {
  if (!existsSync(DIGESTS_DIR)) {
    await ensureDir(DIGESTS_DIR);
  }
}

/**
 * Get digest file path for a week
 */
function getDigestPath(weekId) {
  return join(DIGESTS_DIR, `${weekId}.json`);
}

/**
 * Load a digest for a specific week
 */
async function loadDigest(weekId) {
  const path = getDigestPath(weekId);
  // Derived snapshot: generation rebuilds the target week from agent records; this read
  // only presents it or supplies a previous-week comparison, never a write-back base.
  return readJSONFile(path, null);
}

/**
 * Save a digest
 */
async function saveDigest(digest) {
  await ensureDigestDir();
  const path = getDigestPath(digest.weekId);
  await atomicWrite(path, digest);
  return path;
}

/**
 * Calculate percentage change between two values
 */
function percentChange(current, previous) {
  if (previous === 0) return current > 0 ? 100 : 0;
  return Math.round(((current - previous) / previous) * 100);
}

const rate = (succeeded, total) => (total > 0 ? Math.round((succeeded / total) * 100) : 0);

/** The totals of one week's runs. */
function summarize(weekAgents) {
  const totalTasks = weekAgents.length;
  const succeededTasks = weekAgents.filter(a => a.result?.success).length;
  const totalWorkTimeMs = weekAgents.reduce((sum, a) => sum + (a.result?.duration || 0), 0);
  return {
    totalTasks,
    succeededTasks,
    failedTasks: totalTasks - succeededTasks,
    successRate: rate(succeededTasks, totalTasks),
    totalWorkTimeMs,
    totalWorkTime: formatDuration(totalWorkTimeMs)
  };
}

/** The week `weekId` names, or the current one. Null when there is no such week or it has not started. */
async function resolveWeek(weekId) {
  const timezone = await getUserTimezone();
  const now = new Date();
  const week = weekId ? localWeek(weekId, timezone) : localWeekAt(now, timezone);
  return week && week.startMs <= now.getTime() ? { ...week, timezone } : null;
}

/** Whether a stored digest was written after its week ended, and so counts all of it. */
const coversWholeWeek = (digest, week) =>
  Boolean(digest?.summary) && Date.parse(digest.generatedAt) >= week.endMs;

/** Totals of every week that has archived runs, by week id, without reading the records themselves. */
async function countArchivedWeeks(timezone) {
  const weeks = new Map();
  for (const { projection } of await selectArchivedCompletions({ includeIncomplete: true })) {
    const completedMs = Date.parse(projection.completedAt);
    if (projection.handoff || !Number.isFinite(completedMs)) continue;
    const weekId = getWeekIdForDay(todayInTimezone(timezone, new Date(completedMs)));
    if (!weeks.has(weekId)) weeks.set(weekId, []);
    weeks.get(weekId).push({ result: { success: projection.success, duration: projection.resultDuration } });
  }
  return new Map([...weeks].map(([weekId, runs]) => [weekId, summarize(runs)]));
}

/**
 * The totals opening a week shows: its stored digest's when that counted the whole week,
 * or more runs than are left, because old agent records may be gone. Null with neither.
 */
function knownTotals(week, stored, counted) {
  const keepStored = !counted || coversWholeWeek(stored, week) || stored?.summary?.totalTasks > counted.totalTasks;
  return keepStored ? stored?.summary ?? null : counted;
}

async function previousWeekTotals(week, timezone) {
  const stored = await loadDigest(week.weekId);
  if (coversWholeWeek(stored, week)) return stored.summary;
  return knownTotals(week, stored, (await countArchivedWeeks(timezone)).get(week.weekId));
}

/** Count a week again. Only a finished week is stored, so no file holds a part of one. */
async function countWeek(week) {
  const digest = await buildDigest(week);
  if (!coversWholeWeek(digest, week)) return digest;
  const stored = await loadDigest(week.weekId);
  // A finished week cannot lose runs, so fewer of them means old agent records are gone.
  if (stored?.summary?.totalTasks > digest.summary.totalTasks) return withWeekDates(stored);
  await saveDigest(digest);
  return digest;
}

/** Count a week again, also one that has a complete digest. Null as in `getWeeklyDigest`. */
export async function generateWeeklyDigest(weekId = null) {
  const week = await resolveWeek(weekId);
  return week && countWeek(week);
}

async function buildDigest(week) {
  // Taken before the records are read: a run that finishes in between is not in the digest.
  const generatedAt = new Date().toISOString();

  emitLog('info', `Generating weekly digest for ${week.weekId}`, { weekId: week.weekId }, '📊 WeeklyDigest');

  const weekAgents = await loadWeekAgents(week, await getAgents());
  const summary = summarize(weekAgents);
  const { totalTasks, successRate, totalWorkTimeMs } = summary;

  // Group by task type
  const byTaskType = {};
  for (const agent of weekAgents) {
    const taskType = agent.metadata?.analysisType || agent.metadata?.taskType || 'user-task';
    if (!byTaskType[taskType]) {
      byTaskType[taskType] = { completed: 0, succeeded: 0, failed: 0, totalDurationMs: 0 };
    }
    byTaskType[taskType].completed++;
    if (agent.result?.success) {
      byTaskType[taskType].succeeded++;
    } else {
      byTaskType[taskType].failed++;
    }
    byTaskType[taskType].totalDurationMs += (agent.result?.duration || 0);
  }

  // Find top accomplishments (successful tasks with longest duration - they did the most work)
  const accomplishments = weekAgents
    .filter(a => a.result?.success)
    .map(a => ({
      id: a.id,
      taskId: a.taskId,
      description: truncateDescription(taskTopicLabel(a.metadata?.taskDescription) || a.taskId),
      resultLine: taskResultLine(a.metadata?.taskSummary),
      taskType: a.metadata?.analysisType || a.metadata?.taskType || 'task',
      duration: a.result?.duration || 0,
      completedAt: a.completedAt
    }))
    .sort((a, b) => b.duration - a.duration)
    .slice(0, 10);

  // Find recurring issues (failed tasks with similar patterns)
  const errorPatterns = {};
  for (const agent of weekAgents.filter(a => !a.result?.success)) {
    const error = agent.result?.error || agent.result?.errorAnalysis?.category || 'unknown';
    if (!errorPatterns[error]) {
      errorPatterns[error] = { count: 0, tasks: [] };
    }
    errorPatterns[error].count++;
    errorPatterns[error].tasks.push({
      id: agent.taskId,
      description: truncateDescription(taskTopicLabel(agent.metadata?.taskDescription) || agent.taskId, 50)
    });
  }

  // Sort task types by completion count
  const taskTypeRanking = Object.entries(byTaskType)
    .map(([type, stats]) => ({
      type,
      ...stats,
      successRate: rate(stats.succeeded, stats.completed)
    }))
    .sort((a, b) => b.completed - a.completed);

  // Calculate week-over-week changes
  const prevWeek = localWeekAt(new Date(week.startMs - 1), week.timezone);
  const prevSummary = await previousWeekTotals(prevWeek, week.timezone);
  const weekOverWeek = {
    tasksChange: prevSummary ? percentChange(totalTasks, prevSummary.totalTasks) : null,
    successRateChange: prevSummary ? successRate - prevSummary.successRate : null,
    workTimeChange: prevSummary ? percentChange(totalWorkTimeMs, prevSummary.totalWorkTimeMs) : null
  };

  // Generate insights
  const insights = generateInsights(taskTypeRanking, errorPatterns, weekOverWeek, totalTasks);

  emitLog('success', `Weekly digest generated: ${totalTasks} tasks, ${successRate}% success`, {
    weekId: week.weekId,
    totalTasks,
    successRate
  }, '[WeeklyDigest]');

  return {
    weekId: week.weekId,
    generatedAt,
    weekStart: week.weekStart,
    weekEnd: week.weekEnd,

    summary,

    weekOverWeek,
    previousWeekId: prevSummary ? prevWeek.weekId : null,

    byTaskType: taskTypeRanking,

    accomplishments,

    issues: Object.entries(errorPatterns)
      .map(([error, data]) => ({ error, ...data }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5),

    insights
  };
}

/**
 * Truncate description to a reasonable length
 */
function truncateDescription(desc, maxLen = 100) {
  if (!desc) return 'No description';
  if (desc.length <= maxLen) return desc;
  return desc.substring(0, maxLen - 3) + '...';
}

/**
 * Generate human-readable insights from the week's data
 */
function generateInsights(taskTypeRanking, errorPatterns, weekOverWeek, totalTasks) {
  const insights = [];

  // Insight about overall productivity
  if (totalTasks === 0) {
    insights.push({
      type: 'info',
      title: 'Quiet Week',
      message: 'No tasks were completed this week.'
    });
  } else if (totalTasks >= 20) {
    insights.push({
      type: 'success',
      title: 'High Productivity',
      message: `Completed ${totalTasks} tasks this week - excellent output!`
    });
  }

  // Week-over-week comparison
  if (weekOverWeek.tasksChange !== null) {
    if (weekOverWeek.tasksChange > 20) {
      insights.push({
        type: 'success',
        title: 'Increased Output',
        message: `Task completion increased by ${weekOverWeek.tasksChange}% compared to last week.`
      });
    } else if (weekOverWeek.tasksChange < -20) {
      insights.push({
        type: 'warning',
        title: 'Decreased Output',
        message: `Task completion decreased by ${Math.abs(weekOverWeek.tasksChange)}% compared to last week.`
      });
    }

    if (weekOverWeek.successRateChange !== null && Math.abs(weekOverWeek.successRateChange) >= 10) {
      if (weekOverWeek.successRateChange > 0) {
        insights.push({
          type: 'success',
          title: 'Improved Success Rate',
          message: `Success rate improved by ${weekOverWeek.successRateChange} percentage points.`
        });
      } else {
        insights.push({
          type: 'warning',
          title: 'Declining Success Rate',
          message: `Success rate dropped by ${Math.abs(weekOverWeek.successRateChange)} percentage points.`
        });
      }
    }
  }

  // Top performing task type
  const topType = taskTypeRanking.find(t => t.completed >= 3 && t.successRate >= 90);
  if (topType) {
    insights.push({
      type: 'success',
      title: 'Star Performer',
      message: `${formatTaskType(topType.type)} tasks achieved ${topType.successRate}% success rate.`
    });
  }

  // Problematic task type
  const problemType = taskTypeRanking.find(t => t.completed >= 3 && t.successRate < 50);
  if (problemType) {
    insights.push({
      type: 'warning',
      title: 'Needs Attention',
      message: `${formatTaskType(problemType.type)} tasks have only ${problemType.successRate}% success rate.`
    });
  }

  // Recurring errors
  const topError = Object.entries(errorPatterns).sort((a, b) => b[1].count - a[1].count)[0];
  if (topError && topError[1].count >= 3) {
    insights.push({
      type: 'action',
      title: 'Recurring Issue',
      message: `"${topError[0]}" error occurred ${topError[1].count} times this week.`
    });
  }

  // Most worked on type
  if (taskTypeRanking.length > 0) {
    const mostWorked = taskTypeRanking[0];
    insights.push({
      type: 'info',
      title: 'Focus Area',
      message: `Most effort spent on ${formatTaskType(mostWorked.type)} tasks (${mostWorked.completed} completed).`
    });
  }

  return insights;
}

/**
 * Format task type for display
 */
function formatTaskType(taskType) {
  if (taskType.startsWith('self-improve:')) {
    return taskType.replace('self-improve:', '').replace(/-/g, ' ');
  }
  return taskType.replace(/-/g, ' ');
}

/**
 * Get digest for a specific week. A finished week is counted and stored once, after it
 * ended; until then every read counts it again. Null for a week that does not exist or
 * has not started.
 */
export async function getWeeklyDigest(weekId = null) {
  const week = await resolveWeek(weekId);
  if (!week) return null;
  const stored = await loadDigest(week.weekId);
  return coversWholeWeek(stored, week) ? withWeekDates(stored) : countWeek(week);
}

/**
 * List the current week and every week that has a digest or runs, newest first. A week
 * without a stored digest has `generatedAt: null`; opening it counts it.
 */
export async function listWeeklyDigests() {
  await ensureDigestDir();
  const timezone = await getUserTimezone();
  const { weekId: currentWeekId } = localWeekAt(new Date(), timezone);

  const files = await readdir(DIGESTS_DIR);

  // Load each week's digest in parallel rather than serializing one disk read
  // per week across the full digest history.
  const loaded = await Promise.all(
    files
      .filter(f => f.endsWith('.json'))
      .map(file => loadDigest(file.replace('.json', '')))
  );

  const digests = new Map(loaded.filter(Boolean).map(digest => [digest.weekId, digest]));
  const counted = new Map([[currentWeekId, summarize([])], ...await countArchivedWeeks(timezone)]);

  return [...new Set([...digests.keys(), ...counted.keys()])]
    // A digest could once be saved for a week that does not exist or had not started.
    .filter(weekId => weekDatesFromWeekId(weekId) && weekId <= currentWeekId)
    .sort((a, b) => b.localeCompare(a))
    .map(weekId => {
      const digest = digests.get(weekId);
      const totals = knownTotals(localWeek(weekId, timezone), digest, counted.get(weekId));
      return {
        weekId,
        ...weekDatesFromWeekId(weekId),
        totalTasks: totals?.totalTasks,
        successRate: totals?.successRate,
        generatedAt: digest?.generatedAt ?? null
      };
    });
}

/**
 * Get current week progress (partial digest for in-progress week)
 */
export async function getCurrentWeekProgress() {
  const timezone = await getUserTimezone();
  const now = new Date();
  const week = localWeekAt(now, timezone);

  const agents = await getAgents();
  const weekAgents = await loadWeekAgents(week, agents);

  // Currently running agents
  const runningAgents = agents.filter(a => a.status === 'running');

  const summary = summarize(weekAgents);
  const { totalTasks, totalWorkTimeMs } = summary;

  // Calculate active work time for running agents
  const activeTimeMs = runningAgents.reduce((sum, a) => {
    if (!a.startedAt) return sum;
    return sum + (Date.now() - new Date(a.startedAt).getTime());
  }, 0);

  // Days left in the user's week, today included. Counted in calendar days, because the
  // week a clock change falls in is an hour longer or shorter than seven days.
  const today = todayInTimezone(timezone, now);
  const daysRemaining = (Date.parse(week.weekEnd) - Date.parse(today)) / DAY_MS + 1;

  // Project weekly totals based on current pace
  const daysPassed = 7 - daysRemaining;
  const projectedTasks = daysPassed > 0 ? Math.round(totalTasks * (7 / daysPassed)) : totalTasks;

  return {
    weekId: week.weekId,
    weekStart: week.weekStart,
    daysRemaining,
    daysPassed,

    current: {
      ...summary,
      runningAgents: runningAgents.length,
      activeTimeMs,
      activeTime: formatDuration(activeTimeMs)
    },

    projected: {
      tasks: projectedTasks,
      workTimeMs: daysPassed > 0 ? Math.round(totalWorkTimeMs * (7 / daysPassed)) : totalWorkTimeMs,
      workTime: formatDuration(daysPassed > 0 ? Math.round(totalWorkTimeMs * (7 / daysPassed)) : totalWorkTimeMs)
    },

    recentCompletions: weekAgents
      .sort((a, b) => new Date(b.completedAt) - new Date(a.completedAt))
      .slice(0, 5)
      .map(a => ({
        id: a.id,
        taskId: a.taskId,
        success: a.result?.success,
        description: truncateDescription(taskTopicLabel(a.metadata?.taskDescription) || a.taskId, 60),
        completedAt: a.completedAt
      }))
  };
}
