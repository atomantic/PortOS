/**
 * Shared client state for PostgreSQL database availability.
 *
 * Both HTTP (`apiCore.js`) and socket (`useErrorNotifications.js`) error
 * channels report `DATABASE_UNAVAILABLE` and `DATABASE_STATUS_UNAVAILABLE` here
 * instead of stacking duplicate error toasts. `DatabaseStatusBanner` subscribes
 * via `useSyncExternalStore`, polls `/api/database/status` with backoff while
 * unavailable, and clears the outage state once PostgreSQL connectivity recovers.
 */

export const DATABASE_UNAVAILABLE_CODES = new Set([
  'DATABASE_UNAVAILABLE',
  'DATABASE_STATUS_UNAVAILABLE',
]);

export function isDatabaseUnavailableCode(code) {
  return DATABASE_UNAVAILABLE_CODES.has(code);
}

const INITIAL_STATE = Object.freeze({
  unavailable: false,
  dismissed: false,
  message: null,
  checking: false,
});

let state = INITIAL_STATE;
const listeners = new Set();

function notify() {
  for (const listener of listeners) listener();
}

function update(patch) {
  const next = Object.freeze({ ...state, ...patch });
  if (
    next.unavailable === state.unavailable
    && next.dismissed === state.dismissed
    && next.message === state.message
    && next.checking === state.checking
  ) {
    return;
  }
  state = next;
  notify();
}

export function getDatabaseStatusSnapshot() {
  return state;
}

export function subscribeDatabaseStatus(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isDatabaseUnavailable() {
  return state.unavailable;
}

export function reportDatabaseUnavailable(message) {
  update({
    unavailable: true,
    message: message || state.message,
  });
}

export function reportDatabaseAvailable() {
  if (!state.unavailable && !state.dismissed && !state.checking && !state.message) return;
  update({
    unavailable: false,
    dismissed: false,
    message: null,
    checking: false,
  });
}

export function dismissDatabaseBanner() {
  if (!state.unavailable || state.dismissed) return;
  update({ dismissed: true });
}

export function setDatabaseChecking(checking) {
  update({ checking: Boolean(checking) });
}

export function resetDatabaseStatus() {
  state = INITIAL_STATE;
  notify();
}
