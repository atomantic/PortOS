/**
 * The default model for actions that read it: this browser's pick,
 * else the system default (the active provider's own model and effort).
 *
 * The system default is also what Chief of Staff and other background agents
 * fall back to when they have no AI Assignment.
 *
 * Saving "as system default" makes the provider active and stores the model
 * and effort as that provider's defaults; it never touches AI Assignments.
 * `providers:changed`, socket reconcile, reshow and other tabs' storage writes
 * reread it; there is no interval. Use when: the sidebar model widget and any
 * page action that runs a model for the person.
 */

import { useSyncExternalStore } from 'react';
import { getActiveProvider, setActiveProvider, updateProvider } from '../services/apiDefaultModel.js';
import { readShellBootstrap } from '../services/shellBootstrap.js';
import { safeReadJsonStorage, safeRemoveStorage, safeWriteJsonStorage } from '../lib/safeStorage.js';
import { subscribeSocketEvent, subscribeSocketReconcile } from './useSocketEvent';

export const BROWSER_PICK_KEY = 'portos.defaultModel.browserPick';

const EMPTY_SYSTEM = { providerId: '', providerName: '', model: '', effort: '' };
const EMPTY = { status: 'loading', source: 'system', ...EMPTY_SYSTEM, system: EMPTY_SYSTEM };

let state = EMPTY;
let generation = 0;
let unsubscribeEvents = null;
const listeners = new Set();

const publish = (next) => {
  state = next;
  for (const notify of listeners) notify();
};

const text = (value) => (typeof value === 'string' ? value : '');

/** The active provider record as the system default selection. */
export const systemDefaultFrom = (active) => ({
  providerId: text(active?.id),
  providerName: text(active?.name) || text(active?.id),
  model: text(active?.defaultModel),
  effort: text(active?.effort),
});

/** A stored browser pick, or null when absent or malformed. */
export const readBrowserPick = () => {
  const pick = safeReadJsonStorage(BROWSER_PICK_KEY, null);
  if (!pick || typeof pick !== 'object' || !text(pick.providerId)) return null;
  return { providerId: pick.providerId, providerName: text(pick.providerName) || pick.providerId, model: text(pick.model), effort: text(pick.effort) };
};

/** The snapshot for a system default and an optional browser pick. */
export const resolveDefaultModel = (system, pick) => ({
  source: pick ? 'browser' : 'system',
  ...(pick || system),
  system,
});

function read(useBootstrap = false) {
  const started = ++generation;
  const fetchActive = () => getActiveProvider({ silent: true });
  const loader = useBootstrap ? readShellBootstrap('activeProvider', fetchActive) : fetchActive();
  return loader.then((active) => {
    if (started !== generation) return;
    publish({ status: 'ready', ...resolveDefaultModel(systemDefaultFrom(active), readBrowserPick()) });
  }, (error) => {
    if (started !== generation) return;
    // Keep the last known choice; a failed read is not "no default".
    console.warn(`⚠️ Default model read failed: ${error?.message || error}`);
    const pick = readBrowserPick();
    publish(pick
      ? { status: 'ready', ...resolveDefaultModel(state.system, pick) }
      : { ...state, status: state.status === 'ready' ? 'stale' : 'error' });
  });
}

const onStorage = (event) => {
  if (event.key === BROWSER_PICK_KEY || event.key === null) read();
};

function subscribe(listener) {
  listeners.add(listener);
  if (listeners.size === 1) {
    const stopEvent = subscribeSocketEvent('providers:changed', () => read());
    const stopReconcile = subscribeSocketReconcile(() => read());
    globalThis.addEventListener?.('storage', onStorage);
    unsubscribeEvents = () => { stopEvent(); stopReconcile(); globalThis.removeEventListener?.('storage', onStorage); };
    read(true);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribeEvents?.();
      unsubscribeEvents = null;
      generation += 1;
      state = EMPTY;
    }
  };
}

/**
 * Save a pick. By default it applies to this browser only. With `system`, the
 * provider becomes the active one and a model or effort that differs from the
 * provider's `stored` defaults becomes its new default; an empty model or
 * effort keeps what the provider has. A Speed choice reads its defaults from
 * its source provider, so they are saved there. This browser then follows the
 * system default again.
 */
export async function saveDefaultModel(pick, { system = false, stored = null } = {}) {
  const next = { providerId: text(pick.providerId), providerName: text(pick.providerName) || text(pick.providerId), model: text(pick.model), effort: text(pick.effort) };
  if (!system) {
    safeWriteJsonStorage(BROWSER_PICK_KEY, next);
    generation += 1;
    publish({ status: 'ready', ...resolveDefaultModel(state.system, next) });
    return;
  }
  const updates = {};
  if (next.model && next.model !== text(stored?.defaultModel)) updates.defaultModel = next.model;
  if (next.effort && next.effort !== text(stored?.effort)) updates.effort = next.effort;
  // Defaults first: a refused default must not leave the provider active on
  // its old defaults while the dialog reports the save failed.
  if (Object.keys(updates).length > 0) await updateProvider(stored?.executionSourceProviderId || next.providerId, updates, { silent: true });
  if (next.providerId !== state.system.providerId) await setActiveProvider(next.providerId);
  safeRemoveStorage(BROWSER_PICK_KEY);
  generation += 1;
  const systemDefault = { ...next, model: next.model || text(stored?.defaultModel), effort: next.effort || text(stored?.effort) };
  publish({ status: 'ready', ...resolveDefaultModel(systemDefault, null) });
}

/** Drop this browser's pick so it follows the system default again. */
export function clearBrowserPick() {
  safeRemoveStorage(BROWSER_PICK_KEY);
  generation += 1;
  publish({ ...state, ...resolveDefaultModel(state.system, null) });
}

/**
 * The selection an action with its own AI Assignment sends: this browser's
 * pick, or an empty provider so the server uses the assignment, then the
 * system default.
 */
export const defaultModelSelection = (snapshot) => (snapshot.source === 'browser'
  ? { providerId: snapshot.providerId, model: snapshot.model, effort: snapshot.effort }
  : { providerId: '', model: '', effort: '' });

export default function useDefaultModel() {
  return useSyncExternalStore(subscribe, () => state, () => state);
}
