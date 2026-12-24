/**
 * Runs one task that PortOS performs itself, and lets the tasks set to run after it wait until it ends.
 *
 * Such a run is no CoS task, so the task store cannot show it as running. This process
 * holds the types that are; a restart ends their runs too.
 */

import { cosEvents } from './cosEvents.js';

const running = new Map();

export const isProgrammaticRunActive = (taskType) => running.has(taskType);

/** Resolves the handler's outcome. `runScheduledHandler` turns a throw into one. */
export async function runProgrammaticTask({ taskType, params, job }) {
  running.set(taskType, (running.get(taskType) || 0) + 1);
  try {
    const { runScheduledHandler } = await import('../scheduledHandlers/index.js');
    return await runScheduledHandler({ taskType, params, job });
  } finally {
    const left = running.get(taskType) - 1;
    if (left) running.set(taskType, left);
    else running.delete(taskType);
    cosEvents.emit('schedule:programmatic-finished', { taskType });
  }
}
