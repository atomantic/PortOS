/**
 * Identity / goals tracking.
 */

import { request } from './apiCore.js';

// Digital Twin - Identity & Goals
export const getIdentityStatus = (options) => request('/digital-twin/identity', options);
export const getCrossInsights = (options) => request('/digital-twin/identity/cross-insights', options);
export const getChronotype = (options) => request('/digital-twin/identity/chronotype', options);
export const getChronotypeEnergySchedule = (options) => request('/digital-twin/identity/chronotype/energy-schedule', options);
export const deriveChronotype = () => request('/digital-twin/identity/chronotype/derive', { method: 'POST' });
// Saves the usual wake/sleep times (HH:MM) and returns the re-derived chronotype.
export const updateChronotypeSchedule = (schedule, options = {}) => request('/digital-twin/identity/chronotype', {
  method: 'PUT', body: JSON.stringify(schedule), ...options,
});
export const getLongevity = (options) => request('/digital-twin/identity/longevity', options);
export const deriveLongevity = () => request('/digital-twin/identity/longevity/derive', { method: 'POST' });
export const getGoals = (options) => request('/digital-twin/identity/goals', options);
export const setBirthDate = (birthDate) => request('/digital-twin/identity/goals/birth-date', {
  method: 'PUT',
  body: JSON.stringify({ birthDate })
});
// `options` passes request-level flags through (e.g. `{ silent: true }`) for callers
// that swallow the rejection and own the resulting error UI — see applyOrganization.js.
export const createGoal = (data, options = {}) => request('/digital-twin/identity/goals', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const updateGoal = (id, data, options = {}) => request(`/digital-twin/identity/goals/${encodeURIComponent(id)}`, {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});
export const deleteGoal = (id) => request(`/digital-twin/identity/goals/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const getGoalsTree = (options) => request('/digital-twin/identity/goals/tree', options);
export const addGoalMilestone = (goalId, data) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/milestones`, {
  method: 'POST',
  body: JSON.stringify(data)
});
export const updateGoalMilestone = (goalId, milestoneId, data) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/milestones/${encodeURIComponent(milestoneId)}`, {
  method: 'PUT',
  body: JSON.stringify(data)
});
// Resolves `{ goal, timeBlocksLeft }`.
export const deleteGoalMilestone = (goalId, milestoneId) =>
  request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/milestones/${encodeURIComponent(milestoneId)}`, { method: 'DELETE' });
export const completeGoalMilestone = (goalId, milestoneId) =>
  request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/milestones/${encodeURIComponent(milestoneId)}/complete`, { method: 'PUT' });
// Also changes the link that the goal already has to this activity.
export const linkGoalActivity = (goalId, data) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/activities`, {
  method: 'POST',
  body: JSON.stringify(data)
});
export const unlinkGoalActivity = (goalId, activityName) =>
  request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/activities/${encodeURIComponent(activityName)}`, { method: 'DELETE' });
export const addGoalProgress = (goalId, data) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/progress`, {
  method: 'POST',
  body: JSON.stringify(data)
});
export const updateGoalProgressEntry = (goalId, entryId, data) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/progress/${encodeURIComponent(entryId)}`, {
  method: 'PUT',
  body: JSON.stringify(data)
});
export const deleteGoalProgress = (goalId, entryId) =>
  request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/progress/${encodeURIComponent(entryId)}`, { method: 'DELETE' });

// Goal Calendar linking
export const linkGoalCalendar = (goalId, data) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/calendars`, { method: 'POST', body: JSON.stringify(data) });
export const unlinkGoalCalendar = (goalId, subcalendarId) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/calendars/${encodeURIComponent(subcalendarId)}`, { method: 'DELETE' });

// Goal Progress & Todos
export const updateGoalProgress = (goalId, value) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/progress`, { method: 'PUT', body: JSON.stringify({ value }) });
export const addGoalTodo = (goalId, data) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/todos`, { method: 'POST', body: JSON.stringify(data) });
export const updateGoalTodo = (goalId, todoId, data) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/todos/${encodeURIComponent(todoId)}`, { method: 'PUT', body: JSON.stringify(data) });
export const deleteGoalTodo = (goalId, todoId) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/todos/${encodeURIComponent(todoId)}`, { method: 'DELETE' });

// Goal AI Planning & Scheduling
export const generateGoalPhases = (goalId, options = {}) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/generate-phases`, { method: 'POST', body: JSON.stringify(options) });
export const acceptGoalPhases = (goalId, phases) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/accept-phases`, { method: 'POST', body: JSON.stringify({ phases }) });
export const decomposeGoal = (goalId, options = {}) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/decompose`, { method: 'POST', body: JSON.stringify(options) });
export const acceptGoalDecomposition = (goalId, milestones) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/accept-decomposition`, { method: 'POST', body: JSON.stringify({ milestones }) });
export const addMilestoneTask = (goalId, milestoneId, data) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/milestones/${encodeURIComponent(milestoneId)}/tasks`, { method: 'POST', body: JSON.stringify(data) });
export const deleteMilestoneTask = (goalId, milestoneId, taskId) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/milestones/${encodeURIComponent(milestoneId)}/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' });
export const updateMilestoneTask = (goalId, milestoneId, taskId, data) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/milestones/${encodeURIComponent(milestoneId)}/tasks/${encodeURIComponent(taskId)}`, { method: 'PUT', body: JSON.stringify(data) });
export const completeMilestoneTask = (goalId, milestoneId, taskId) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/milestones/${encodeURIComponent(milestoneId)}/tasks/${encodeURIComponent(taskId)}/complete`, { method: 'PUT' });
// `body` carries the AI provider selection ({ providerId, model }); the second
// `options` arg passes request-level flags through (e.g. `{ silent: true }`) so
// the Goals views, which own their own "Failed to organize goals" toast, don't
// also get the helper's default error toast stacked on top of it.
export const organizeGoals = (body = {}, options = {}) => request('/digital-twin/identity/goals/organize', { method: 'POST', body: JSON.stringify(body), ...options });
export const applyGoalOrganization = (organization, options = {}) => request('/digital-twin/identity/goals/organize/apply', { method: 'POST', body: JSON.stringify({ organization }), ...options });
export const checkInGoal = (goalId, options = {}) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/check-in`, { method: 'POST', body: JSON.stringify(options) });
export const scheduleGoalTimeBlocks = (goalId) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/schedule`, { method: 'POST' });
export const removeGoalSchedule = (goalId, only = {}) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/schedule?${new URLSearchParams(only)}`, { method: 'DELETE' });
export const rescheduleGoalTimeBlocks = (goalId) => request(`/digital-twin/identity/goals/${encodeURIComponent(goalId)}/reschedule`, { method: 'POST' });
