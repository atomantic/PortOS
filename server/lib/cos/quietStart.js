/**
 * The "When agents are done" start choice of a scheduled task: how it is stored, read and offered.
 *
 * A quiet time makes the task on-demand with automatic starts off, plus the
 * minutes here. A build that does not know the field therefore reads a task a
 * person starts by hand, never an automatic drain. Browser-safe pure leaf.
 */

import { INTERVAL_TYPES } from './scheduleCadence.js';

export const DEFAULT_QUIET_START_MINUTES = 15;
export const QUIET_START_MINUTES_MIN = 1;
export const QUIET_START_MINUTES_MAX = 24 * 60;

/** The task types the schedule editor offers the choice for. The scheduler starts any type that stores it. */
export const QUIET_START_TASK_TYPES = new Set(['branch-reconcile']);

/** The quiet minutes a task waits for after the last agent, or null when it starts some other way. */
export function quietStartMinutes(config) {
  const minutes = config?.quietStartMinutes;
  return config?.type === INTERVAL_TYPES.ON_DEMAND && config.autoStart === false
    && Number.isInteger(minutes) && minutes >= QUIET_START_MINUTES_MIN && minutes <= QUIET_START_MINUTES_MAX
    ? minutes : null;
}

/** `config` after a save of `settings`, with one start choice: the one the save stated last. */
export function settleStartChoice(config, settings) {
  if (settings.quietStartMinutes) return { ...config, type: INTERVAL_TYPES.ON_DEMAND, cronExpression: null, autoStart: false };
  if (config.quietStartMinutes && !('type' in settings) && !('autoStart' in settings)) return config;
  const { quietStartMinutes: _cleared, ...rest } = config;
  return rest;
}
