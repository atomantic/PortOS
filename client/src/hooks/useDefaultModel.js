/**
 * The global default model: one shared snapshot of the `defaultModel` setting
 * and the active provider, plus the save that changes both.
 *
 * `auto` forces nothing: each action uses its AI Assignment, then the active
 * provider. `fixed` runs every action a person starts on one provider, model
 * and effort (speed rides on the preset id), and saving it also makes that
 * provider the active one.
 * Socket `default-model:changed`, reconnect and reshow reread it; there is no
 * interval. Use when: the sidebar model widget and any page action that runs a
 * model for the person.
 */

import { useSyncExternalStore } from 'react';
// The chip renders in the app shell, so reads use shell-safe modules; the
// writers load with the save (apiSystem stays out of the initial bundle).
import { getSettings } from '../services/apiAppShell.js';
import { getActiveProvider } from '../services/apiProviders.js';
import { subscribeSocketEvent, subscribeSocketReconcile } from './useSocketEvent';

const EMPTY = { status: 'loading', mode: 'auto', activeProviderId: '', activeProviderName: '', providerId: '', model: '', effort: '' };

let state = EMPTY;
let generation = 0;
let unsubscribeEvents = null;
const listeners = new Set();

const publish = (next) => {
  state = next;
  for (const notify of listeners) notify();
};

/** The stored slice read against the active provider: a pin for another provider no longer applies. */
export function resolveDefaultModel(slice, activeProviderId, activeProviderName = '') {
  const fixed = slice?.mode === 'fixed';
  const sameProvider = !!activeProviderId && slice?.providerId === activeProviderId;
  return {
    mode: fixed ? 'fixed' : 'auto',
    activeProviderId: activeProviderId || '',
    activeProviderName: activeProviderName || activeProviderId || '',
    providerId: fixed ? activeProviderId || '' : '',
    model: fixed && sameProvider ? slice.model || '' : '',
    effort: fixed && sameProvider ? slice.effort || '' : '',
  };
}

function read() {
  const started = ++generation;
  return Promise.all([
    getSettings({ silent: true }),
    getActiveProvider({ silent: true }).catch(() => null),
  ]).then(([settings, active]) => {
    if (started !== generation) return;
    publish({ status: 'ready', ...resolveDefaultModel(settings?.defaultModel, active?.id, active?.name) });
  }, (error) => {
    if (started !== generation) return;
    // Keep the last known choice; a failed read is not "auto".
    console.warn(`⚠️ Default model read failed: ${error?.message || error}`);
    publish({ ...state, status: state.status === 'ready' ? 'stale' : 'error' });
  });
}

function subscribe(listener) {
  listeners.add(listener);
  if (listeners.size === 1) {
    const stopEvent = subscribeSocketEvent('default-model:changed', read);
    const stopReconcile = subscribeSocketReconcile(read);
    unsubscribeEvents = () => { stopEvent(); stopReconcile(); };
    read();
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
 * Save the global default. `fixed` first makes its provider the active one, so
 * everything that falls back to the active provider follows it too.
 */
export async function saveDefaultModel(next, { providerName } = {}) {
  const mode = next.mode === 'fixed' ? 'fixed' : 'auto';
  const [{ patchSettingsSlice }, { setActiveProvider }] = await Promise.all([
    import('../services/apiSystem.js'), import('../services/apiProviders.js'),
  ]);
  if (mode === 'fixed' && next.providerId && next.providerId !== state.activeProviderId) {
    await setActiveProvider(next.providerId);
  }
  const slice = mode === 'fixed'
    ? { mode, providerId: next.providerId || null, model: next.model || null, effort: next.effort || null }
    : { mode };
  await patchSettingsSlice('defaultModel', slice, { silent: true });
  generation += 1;
  const moved = mode === 'fixed' && next.providerId && next.providerId !== state.activeProviderId;
  const activeProviderId = moved ? next.providerId : state.activeProviderId;
  publish({ status: 'ready', ...resolveDefaultModel(slice, activeProviderId, moved ? providerName : state.activeProviderName) });
}

/**
 * The selection a person-started action sends: the fixed choice, or in `auto`
 * an empty provider so the server uses the action's AI Assignment, then the
 * active provider.
 */
export const defaultModelSelection = (snapshot) => (snapshot.mode === 'fixed'
  ? { providerId: snapshot.providerId, model: snapshot.model, effort: snapshot.effort }
  : { providerId: '', model: '', effort: '' });

export default function useDefaultModel() {
  return useSyncExternalStore(subscribe, () => state, () => state);
}
