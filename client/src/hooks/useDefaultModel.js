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
import { getProviders, invalidateProviders, peekCachedProviders } from '../services/apiProviderListCache.js';
import { readShellBootstrap } from '../services/shellBootstrap.js';
import { safeReadJsonStorage, safeRemoveStorage, safeWriteJsonStorage } from '../lib/safeStorage.js';
import { isCompositeProviderId } from '../lib/providers/providerRef.js';
import { isMoaProvider, isMoaProviderId } from '../lib/providers/providerTypes.js';
import { subscribeSocketEvent, subscribeSocketReconcile } from './useSocketEvent';

export const BROWSER_PICK_KEY = 'portos.defaultModel.browserPick';

const EMPTY_SYSTEM = { providerId: '', providerName: '', model: '', effort: '', toolFreeOneShot: null };
const EMPTY = { status: 'loading', source: 'system', ...EMPTY_SYSTEM, system: EMPTY_SYSTEM, refreshing: false };

let state = EMPTY;
let readGeneration = 0;
let hydrateGeneration = 0;
let attemptedHydrateKey = null;
let pendingRead = false;
let pendingHydrate = false;
let verifiedBrowserCapability = null;
let unsubscribeEvents = null;
const listeners = new Set();

const publish = (next) => {
  state = next;
  for (const notify of listeners) notify();
};

const text = (value) => (typeof value === 'string' ? value : '');
const booleanOrNull = (value) => (typeof value === 'boolean' ? value : null);

/**
 * Resolve authoritative tool-free capability for a provider id from MoA/composite
 * grammar, the live system active provider, the fresh in-memory provider list
 * cache, or this session's verified browser capability. Persisted browser-pick
 * booleans in localStorage are treated as hints only and never returned directly.
 */
const resolveToolFreeOneShot = (providerId, system = null) => {
  if (isMoaProviderId(providerId) || isCompositeProviderId(providerId)) return true;
  if (!providerId) return null;
  if (system?.providerId === providerId && typeof system.toolFreeOneShot === 'boolean') {
    return system.toolFreeOneShot;
  }
  const cached = peekCachedProviders()?.find((provider) => provider.id === providerId);
  if (cached) {
    if (isMoaProvider(cached)) return true;
    if (typeof cached.toolFreeOneShot === 'boolean') return cached.toolFreeOneShot;
  }
  if (verifiedBrowserCapability?.providerId === providerId && typeof verifiedBrowserCapability.toolFreeOneShot === 'boolean') {
    return verifiedBrowserCapability.toolFreeOneShot;
  }
  return null;
};

/** The active provider record as the system default selection. */
const systemDefaultFrom = (active) => ({
  providerId: text(active?.id),
  providerName: text(active?.name) || text(active?.id),
  model: text(active?.defaultModel),
  effort: text(active?.effort),
  toolFreeOneShot: isMoaProvider(active) || isMoaProviderId(active?.id)
    ? true
    : booleanOrNull(active?.toolFreeOneShot),
});

/** A stored browser pick, or null when absent or malformed. */
const readBrowserPick = () => {
  const pick = safeReadJsonStorage(BROWSER_PICK_KEY, null);
  if (!pick || typeof pick !== 'object' || !text(pick.providerId)) return null;
  return {
    providerId: pick.providerId,
    providerName: text(pick.providerName) || pick.providerId,
    model: text(pick.model),
    effort: text(pick.effort),
    toolFreeOneShot: booleanOrNull(pick.toolFreeOneShot),
  };
};

/** The snapshot for a system default and an optional browser pick. */
const resolveDefaultModel = (system, pick) => {
  const active = pick
    ? { ...pick, toolFreeOneShot: resolveToolFreeOneShot(pick.providerId, system) }
    : system;
  return {
    source: pick ? 'browser' : 'system',
    ...active,
    system,
  };
};

function read(useBootstrap = false, { clearStaleSystemCapability = false } = {}) {
  const started = ++readGeneration;
  pendingRead = true;
  const fetchActive = () => getActiveProvider({ silent: true });
  const loader = useBootstrap ? readShellBootstrap('activeProvider', fetchActive) : fetchActive();
  return loader.then((active) => {
    if (started !== readGeneration) return;
    pendingRead = false;
    publish({ status: 'ready', refreshing: pendingHydrate, ...resolveDefaultModel(systemDefaultFrom(active), readBrowserPick()) });
  }, (error) => {
    if (started !== readGeneration) return;
    pendingRead = false;
    // Keep the last known choice; a failed read is not "no default".
    console.warn(`⚠️ Default model read failed: ${error?.message || error}`);
    const pick = readBrowserPick();
    const fallbackSystem = clearStaleSystemCapability
      ? { ...state.system, toolFreeOneShot: null }
      : state.system;
    publish(pick
      ? { status: 'ready', refreshing: pendingHydrate, ...resolveDefaultModel(fallbackSystem, pick) }
      : { ...state, system: fallbackSystem, toolFreeOneShot: fallbackSystem.toolFreeOneShot, refreshing: pendingHydrate, status: state.status === 'ready' ? 'stale' : 'error' });
  });
}

const invalidateAndRefresh = () => {
  invalidateProviders();
  verifiedBrowserCapability = null;
  hydrateGeneration += 1;
  attemptedHydrateKey = null;
  pendingHydrate = false;
  pendingRead = true;
  const clearedSystem = { ...state.system, toolFreeOneShot: null };
  publish({
    ...state,
    ...resolveDefaultModel(clearedSystem, readBrowserPick()),
    refreshing: true,
  });
  read(false, { clearStaleSystemCapability: true });
};

const onStorage = (event) => {
  if (event.key === BROWSER_PICK_KEY || event.key === null) {
    invalidateAndRefresh();
  }
};

function subscribe(listener) {
  listeners.add(listener);
  if (listeners.size === 1) {
    const stopEvent = subscribeSocketEvent('providers:changed', invalidateAndRefresh);
    const stopReconcile = subscribeSocketReconcile(invalidateAndRefresh);
    globalThis.addEventListener?.('storage', onStorage);
    unsubscribeEvents = () => { stopEvent(); stopReconcile(); globalThis.removeEventListener?.('storage', onStorage); };
    read(true);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribeEvents?.();
      unsubscribeEvents = null;
      readGeneration += 1;
      hydrateGeneration += 1;
      attemptedHydrateKey = null;
      pendingRead = false;
      pendingHydrate = false;
      verifiedBrowserCapability = null;
      state = EMPTY;
    }
  };
}

/**
 * Authoritatively resolve `toolFreeOneShot` for the active browser pick from
 * the provider list cache/API when not already verified against live server
 * metadata. Leaves the field `null` (unknown) if resolution fails or the
 * provider is absent.
 */
export function hydrateBrowserPickToolFree() {
  if (pendingRead || pendingHydrate || state.source !== 'browser' || state.toolFreeOneShot !== null || !state.providerId) {
    return Promise.resolve();
  }
  const targetProviderId = state.providerId;
  const attemptKey = `${readGeneration}:${hydrateGeneration}:${targetProviderId}`;
  if (attemptedHydrateKey === attemptKey) return Promise.resolve();
  const startedRead = readGeneration;
  const startedHydrate = ++hydrateGeneration;
  attemptedHydrateKey = `${startedRead}:${startedHydrate}:${targetProviderId}`;
  pendingHydrate = true;
  publish({ ...state, refreshing: true });
  return Promise.resolve(getProviders({ silent: true })).then((data) => {
    if (startedRead !== readGeneration || startedHydrate !== hydrateGeneration) return;
    pendingHydrate = false;
    const match = (data?.providers || []).find((provider) => provider.id === targetProviderId);
    const resolved = match
      ? (isMoaProvider(match) ? true : booleanOrNull(match.toolFreeOneShot))
      : null;
    const currentPick = readBrowserPick();
    if (resolved === null || !currentPick || currentPick.providerId !== targetProviderId) {
      publish({ ...state, refreshing: pendingRead });
      return;
    }
    verifiedBrowserCapability = { providerId: targetProviderId, toolFreeOneShot: resolved };
    const updatedPick = { ...currentPick, toolFreeOneShot: resolved };
    safeWriteJsonStorage(BROWSER_PICK_KEY, updatedPick);
    publish({ ...state, ...resolveDefaultModel(state.system, updatedPick), refreshing: pendingRead });
  }, () => {
    if (startedRead !== readGeneration || startedHydrate !== hydrateGeneration) return;
    pendingHydrate = false;
    publish({ ...state, refreshing: pendingRead });
  });
}

const extractRecordToolFree = (record) => {
  if (!record || typeof record !== 'object') return null;
  const target = record.provider && typeof record.provider === 'object' ? record.provider : record;
  if (isMoaProvider(target)) return true;
  return booleanOrNull(target.toolFreeOneShot);
};

/**
 * Save a pick. By default it applies to this browser only. With `system`, the
 * provider becomes the active one and a model or effort that differs from the
 * provider's `stored` defaults becomes its new default; an empty model or
 * effort keeps what the provider has. A Speed choice reads its defaults from
 * its source provider, so they are saved there. This browser then follows the
 * system default again.
 */
export async function saveDefaultModel(pick, { system = false, stored = null } = {}) {
  const providerId = text(pick.providerId);
  const saveReadGeneration = readGeneration;
  // Never certify stale picker metadata (`pick.toolFreeOneShot` / `stored.toolFreeOneShot`):
  // only authoritative live metadata (MoA/composite grammar, live active provider, fresh
  // provider list cache, or session-verified capability) may set a definite boolean.
  const liveToolFree = resolveToolFreeOneShot(providerId, state.system);
  const next = {
    providerId,
    providerName: text(pick.providerName) || providerId,
    model: text(pick.model),
    effort: text(pick.effort),
    toolFreeOneShot: liveToolFree,
  };
  if (!system) {
    verifiedBrowserCapability = liveToolFree !== null ? { providerId, toolFreeOneShot: liveToolFree } : null;
    safeWriteJsonStorage(BROWSER_PICK_KEY, next);
    hydrateGeneration += 1;
    attemptedHydrateKey = null;
    pendingHydrate = false;
    publish({ status: 'ready', refreshing: pendingRead, ...resolveDefaultModel(state.system, next) });
    return;
  }
  const updates = {};
  if (next.model && next.model !== text(stored?.defaultModel)) updates.defaultModel = next.model;
  if (next.effort && next.effort !== text(stored?.effort)) updates.effort = next.effort;
  // Defaults first: a refused default must not leave the provider active on
  // its old defaults while the dialog reports the save failed.
  const updatedTargetId = stored?.executionSourceProviderId || next.providerId;
  let updatedRecord = null;
  let activatedRecord = null;
  if (Object.keys(updates).length > 0) updatedRecord = await updateProvider(updatedTargetId, updates, { silent: true });
  if (next.providerId !== state.system.providerId) activatedRecord = await setActiveProvider(next.providerId);
  safeRemoveStorage(BROWSER_PICK_KEY);
  verifiedBrowserCapability = null;
  const deterministicToolFree = isMoaProviderId(providerId) || isCompositeProviderId(providerId) ? true : null;
  const responseToolFree = extractRecordToolFree(activatedRecord)
    ?? (updatedTargetId === next.providerId ? extractRecordToolFree(updatedRecord) : null);
  const authoritativeToolFree = deterministicToolFree ?? responseToolFree;
  const invalidatedDuringSave = readGeneration !== saveReadGeneration;
  const keepPendingRead = pendingRead && (invalidatedDuringSave || authoritativeToolFree === null);
  const systemToolFree = keepPendingRead
    ? deterministicToolFree
    : (authoritativeToolFree ?? (invalidatedDuringSave ? resolveToolFreeOneShot(providerId, state.system) : liveToolFree));
  if (!keepPendingRead) {
    readGeneration += 1;
    pendingRead = false;
  }
  hydrateGeneration += 1;
  attemptedHydrateKey = null;
  pendingHydrate = false;
  const systemDefault = {
    ...next,
    toolFreeOneShot: systemToolFree,
    model: next.model || text(stored?.defaultModel),
    effort: next.effort || text(stored?.effort),
  };
  publish({ status: 'ready', refreshing: pendingRead, ...resolveDefaultModel(systemDefault, null) });
}

/** Drop this browser's pick so it follows the system default again. */
export function clearBrowserPick() {
  safeRemoveStorage(BROWSER_PICK_KEY);
  verifiedBrowserCapability = null;
  hydrateGeneration += 1;
  attemptedHydrateKey = null;
  pendingHydrate = false;
  publish({ ...state, refreshing: pendingRead, ...resolveDefaultModel(state.system, null) });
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
