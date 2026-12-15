/** Coalesce periodic personal-data sync runs and persist their machine-local cursor and status. */

import { atomicWrite } from '../fileUtils.js';
import { createSingleFlight } from '../singleFlight.js';
import { readSyncCursorState, readSyncCursorStateForStatus } from './syncCursorState.js';

/**
 * The domain decides which outcomes to record and when it is safe to advance
 * its cursor. Keep state I/O inside the same lock as domain work so a cache
 * clear, purge, or browser operation cannot interleave.
 */
export function createPeriodicSyncRunner({
  statePath,
  cursorKey,
  sync,
  loadStatus,
  withLock = (work) => work(),
  scrub = (value) => value,
}) {
  const flight = createSingleFlight();
  const readSyncState = async () => scrub(await readSyncCursorState(statePath(), cursorKey));

  const runSync = (...args) => flight.run('sync', () => withLock(async () => {
    const path = statePath();
    const state = cursorKey ? await readSyncCursorState(path, cursorKey) : null;
    const saveResult = async (result, { keepLastRunAt = false } = {}) => {
      const now = new Date().toISOString();
      const lastResult = scrub(keepLastRunAt ? { ...result, failedAt: now } : result);
      await atomicWrite(path, JSON.stringify({
        ...(cursorKey ? { [cursorKey]: result[cursorKey] ?? state[cursorKey] } : {}),
        lastRunAt: keepLastRunAt ? state?.lastRunAt ?? null : now,
        lastResult,
      }, null, 2), { mode: 0o600, dirMode: 0o700 });
      return lastResult;
    };
    return sync({ state, saveResult }, ...args);
  }));

  const getStatus = async (...args) => {
    const [context, status] = await Promise.all([
      loadStatus(...args),
      readSyncCursorStateForStatus(statePath(), cursorKey),
    ]);
    return { ...context, ...status, state: scrub(status.state) };
  };

  return { runSync, readSyncState, getStatus };
}
