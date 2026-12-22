/**
 * Shared client state for PostgreSQL database availability.
 *
 * Both HTTP (`apiCore.js`) and socket (`useErrorNotifications.js`) error
 * channels report `DATABASE_UNAVAILABLE` here instead of stacking duplicate
 * error toasts. `DatabaseStatusBanner` subscribes via `useSyncExternalStore`,
 * and `Layout` keys `<Outlet />` on `recoveryCount` to refresh active views
 * once connectivity recovers.
 */

export const DATABASE_RECOVERED_EVENT = 'portos:database-recovered';

const INITIAL_STATE = Object.freeze({
  unavailable: false,
  dismissed: false,
  message: null,
  checking: false,
  recoveryCount: 0,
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
    && next.recoveryCount === state.recoveryCount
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
  const wasUnavailable = state.unavailable;
  update({
    unavailable: false,
    dismissed: false,
    message: null,
    checking: false,
    recoveryCount: wasUnavailable ? state.recoveryCount + 1 : state.recoveryCount,
  });
  if (wasUnavailable && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(DATABASE_RECOVERED_EVENT));
  }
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
