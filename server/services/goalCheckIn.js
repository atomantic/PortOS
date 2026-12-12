import { isMaintenanceHold } from '../lib/maintenanceAdmission.js';
import { NOTIFICATION_TYPES } from '../lib/notificationTypes.js';
import { addNotification } from './notifications.js';
import { loadJSON, GOALS_FILE, DEFAULT_GOALS } from './identity/store.js';

const statusEmoji = { 'on-track': '🟢', behind: '🟡', 'at-risk': '🔴' };

export async function runGoalCheckIn({ background = false, providerId, model } = {}) {
  const { goals } = await loadJSON(GOALS_FILE, DEFAULT_GOALS, { strict: true });
  const activeGoals = goals.filter(goal => goal.status === 'active' && goal.targetDate);
  if (!activeGoals.length) {
    console.log('📊 Goal check-in: no active goals with target dates');
    return { success: true, checked: 0, failed: [] };
  }

  // Keep the goal and calendar services out of the generic script registry's startup path.
  const { checkInGoal } = await import('./identity/goals.js');
  const outcomes = await Promise.allSettled(
    activeGoals.map(goal => checkInGoal(goal.id, { providerId, model, background }))
  );

  const failed = [];
  const checked = [];
  for (const [index, outcome] of outcomes.entries()) {
    const { id: goalId, title } = activeGoals[index];
    if (outcome.status === 'rejected') {
      if (isMaintenanceHold(outcome.reason)) throw outcome.reason;
      failed.push({ goalId, message: outcome.reason?.message || 'Check-in failed' });
    } else {
      checked.push({ title, ...outcome.value });
    }
  }

  if (!checked.length) {
    return { success: false, checked: 0, failed, error: failed[0].message };
  }

  const summary = checked.map(({ title, status, actualProgress, expectedProgress }) =>
    `${statusEmoji[status]} ${title}: ${status} (${actualProgress}%/${expectedProgress}%)`
  ).join('\n');

  await addNotification({
    type: NOTIFICATION_TYPES.GOAL_CHECK_IN,
    title: 'Goal Check-in',
    message: `Weekly check-in for ${checked.length} goal(s):\n${summary}`,
    priority: checked.some(goal => goal.status === 'at-risk') ? 'high' : 'medium'
  });

  console.log(`📊 Goal check-in complete: ${checked.length} goals checked, ${failed.length} failed`);
  return { success: true, checked: checked.length, failed };
}
