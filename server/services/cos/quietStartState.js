/**
 * Live state of the "When agents are done" tasks, written by `cosQuietStart.js`.
 *
 * A leaf, so the schedule views can read it without loading the agent services
 * that the starter needs.
 */

/** taskType -> { due, startsAt, waitsFor }, for the tasks with the choice on and something to run for. */
export const quietStartTasks = new Map();

/** When a task starts next, or what it waits for, for the schedule views. */
export function getQuietStartView(taskType) {
  const { startsAt = null, waitsFor = null } = quietStartTasks.get(taskType) ?? {};
  return { nextRunAt: startsAt === null ? null : new Date(startsAt).toISOString(), waitsFor };
}
