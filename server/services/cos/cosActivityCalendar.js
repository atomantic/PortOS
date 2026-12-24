/**
 * CoS Activity Calendar: the "runs per day" heatmap behind the dashboard widget and the Eidoverse activity district.
 *
 * Uses live state and the cached archive indexes. Archived runs with a completion
 * timestamp are grouped by local day, with the bucket date as a fallback for
 * older entries. The calendar never reads per-agent metadata.
 *
 * A cell counts every completed agent record, with no outcome filtering and no `isAgentHandoff` rule.
 * The grid reports volume. The Today and Learning tiles report outcome.
 */

import { scheduleDashboardExpiry } from '../dashboardEvents.js';
import { getUserTimezone } from '../userTimezone.js';
import { localDayRangeUtc, todayInTimezone } from '../../lib/timezone.js';
import { loadState } from './cosState.js';
import { loadAgentIndex } from './cosAgentIndex.js';
import { loadCompletionOrderIndex } from './cosAgentCompletionIndex.js';

// Grid dates use UTC midnight to represent a local calendar label for date arithmetic.
const gridDayKey = (date) => date.toISOString().slice(0, 10);

/**
 * Completed runs per day, from `sinceStr` forward, across both stores.
 *
 * Live state is walked FIRST so its ids can seed a set the index pass skips: a record caught mid-archive is
 * in both stores (`archiveStaleAgents` indexes it before evicting it), and deduping the other way would
 * copy the whole index. Days before `sinceStr` are dropped as read, and valid completion timestamps earlier
 * than `sinceStartMs` are skipped before invoking `Intl.DateTimeFormat` via `todayInTimezone()`.
 * `getAgentDates()` can't be used: it discards the ids the live-state dedupe needs.
 */
async function countRunsByDate(sinceStr, timezone) {
  const [index, state, order] = await Promise.all([loadAgentIndex(), loadState(), loadCompletionOrderIndex()]);
  const counts = new Map();
  const liveIds = new Set();
  const sinceStartMs = localDayRangeUtc(sinceStr, timezone)?.start.getTime() ?? null;

  const count = (date) => {
    if (date && date >= sinceStr) counts.set(date, (counts.get(date) || 0) + 1);
  };

  for (const agent of Object.values(state.agents || {})) {
    if (agent.status !== 'completed' || !agent.completedAt) continue;
    liveIds.add(agent.id);
    const ms = Date.parse(agent.completedAt);
    if (!Number.isFinite(ms) || (sinceStartMs !== null && ms < sinceStartMs)) continue;
    count(todayInTimezone(timezone, new Date(ms)));
  }

  const countArchived = (agentId, date) => {
    if (liveIds.has(agentId)) return;
    const ms = Date.parse(order.get(agentId)?.completedAt);
    if (Number.isFinite(ms)) {
      if (sinceStartMs !== null && ms < sinceStartMs) return;
      count(todayInTimezone(timezone, new Date(ms)));
    } else {
      count(date);
    }
  };

  if (typeof index.getSortedDaysDesc === 'function' && typeof index.getDayBucket === 'function') {
    // Include a 1-day UTC buffer before sinceStr so runs in UTC-12..UTC+14 that
    // map to sinceStr locally are never skipped.
    const minBucketDate = new Date(`${sinceStr}T00:00:00Z`);
    minBucketDate.setUTCDate(minBucketDate.getUTCDate() - 1);
    const minBucketStr = gridDayKey(minBucketDate);

    for (const date of index.getSortedDaysDesc()) {
      if (date < minBucketStr) break;
      const bucket = index.getDayBucket(date);
      if (!bucket) continue;
      for (const agentId of bucket) {
        countArchived(agentId, date);
      }
    }
  } else {
    for (const [agentId, date] of index) {
      countArchived(agentId, date);
    }
  }

  return counts;
}

/**
 * Activity calendar for the last N weeks, as a Sunday-aligned grid of exactly N whole weeks ending with the current one.
 * @param {number} weeks - How many weeks of history to include (default 12)
 */
export async function getActivityCalendar(weeks = 12) {
  const timezone = await getUserTimezone();
  const todayStr = todayInTimezone(timezone);
  const today = new Date(`${todayStr}T00:00:00Z`);
  const range = localDayRangeUtc(todayStr, timezone);
  scheduleDashboardExpiry('cos:day:changed', range?.end.getTime());

  // Sunday of the current week, then back N-1 whole weeks, so the grid is exactly `weeks` columns wide.
  const start = new Date(today);
  start.setUTCDate(today.getUTCDate() - today.getUTCDay() - (weeks - 1) * 7);

  const counts = await countRunsByDate(gridDayKey(start), timezone);

  const days = [];
  let maxTasks = 1;
  let activeDays = 0;
  let totalTasks = 0;

  for (let i = 0; i < weeks * 7; i++) {
    // Calendar arithmetic, not epoch-ms stepping: says "the i-th day after start" directly.
    const cursor = new Date(start);
    cursor.setUTCDate(start.getUTCDate() + i);
    const date = gridDayKey(cursor);
    const isFuture = date > todayStr;
    const tasks = isFuture ? 0 : (counts.get(date) || 0);

    if (tasks > 0) {
      activeDays++;
      totalTasks += tasks;
      if (tasks > maxTasks) maxTasks = tasks;
    }

    days.push({ date, dayOfWeek: i % 7, tasks, isToday: date === todayStr, isFuture });
  }

  const calendar = [];
  for (let i = 0; i < days.length; i += 7) calendar.push(days.slice(i, i + 7));

  return {
    weeks: calendar,
    maxTasks,
    summary: {
      activeDays,
      totalTasks,
      avgTasksPerActiveDay: activeDays > 0 ? Math.round((totalTasks / activeDays) * 10) / 10 : 0
    }
  };
}
