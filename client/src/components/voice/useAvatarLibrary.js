import { subscribeSocketEvent, subscribeSocketReconcile } from '../../hooks/useSocketEvent';
import { useSyncExternalStore } from 'react';
import { voiceModelDisplayName } from '../../../../server/lib/voiceModelCatalog.js';
import { fetchAvatarLibrary } from '../../services/apiVoiceAvatar';

const LIBRARY_CHANGED = 'voice:avatar:library:changed';
const INITIAL = { data: null, loading: true, error: null };
const listeners = new Set();
let snapshot = INITIAL;
let revision = 0;
let pending = null;
let needsRead = false;
let activeRequest = null;
let unsubscribeLibrary = null;
let unsubscribeReconcile = null;

function publish(next) {
  snapshot = next;
  for (const listener of listeners) listener();
}

function refetch() {
  if (!listeners.size) return;
  revision += 1;
  needsRead = true;
  // Same-turn invalidations share the initial read. Invalidations during a
  // request discard its result and request one trailing reconciliation.
  pending ??= Promise.resolve().then(async () => {
    while (needsRead) {
      needsRead = false;
      const started = revision;
      activeRequest = new AbortController();
      try {
        const data = await fetchAvatarLibrary({ signal: activeRequest.signal });
        if (started === revision) publish({ data, loading: false, error: null });
      } catch (error) {
        if (started === revision) publish({ ...snapshot, loading: false, error });
      }
      activeRequest = null;
    }
    pending = null;
  });
  return pending;
}

function updateData(next) {
  if (!listeners.size) return;
  revision += 1;
  const data = typeof next === 'function' ? next(snapshot.data) : next;
  publish({ data, loading: false, error: null });
}

function refreshIfVisible() {
  if (document.visibilityState !== 'hidden') void refetch();
}

function subscribe(listener) {
  listeners.add(listener);
  if (listeners.size === 1) {
    unsubscribeLibrary = subscribeSocketEvent(LIBRARY_CHANGED, refreshIfVisible);
    unsubscribeReconcile = subscribeSocketReconcile(refreshIfVisible);
    refreshIfVisible();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    unsubscribeLibrary();
    unsubscribeReconcile();
    unsubscribeLibrary = null;
    unsubscribeReconcile = null;
    revision += 1;
    needsRead = false;
    activeRequest?.abort();
    snapshot = INITIAL;
  };
}

const getSnapshot = () => snapshot;
const getInitial = () => INITIAL;
const noop = () => {};
const skipSubscription = () => noop;

/** The Avatars collection and channel assignments, refreshed when any tab changes them. */
export function useAvatarLibrary(enabled = true) {
  const state = useSyncExternalStore(enabled ? subscribe : skipSubscription, enabled ? getSnapshot : getInitial);
  return { ...state, refetch: enabled ? refetch : noop, updateData: enabled ? updateData : noop };
}

export const avatarImageSrc = (filename) => (filename ? `/data/images/${encodeURIComponent(filename)}` : null);

/** The active channel record (with its index) from a library payload, or null before load. */
export function activeChannelOf(library) {
  if (!library?.channels?.length) return null;
  const index = library.active ?? 0;
  return { index, ...library.channels[index] };
}

/** The LLM a channel's agent runs: its own override, else the global voice LLM. */
export function channelLlm(channel, globalProvider, globalModel) {
  const own = channel?.agent?.provider;
  return own
    ? { provider: own, model: channel.agent.model || 'auto', own: true }
    : { provider: globalProvider || 'lmstudio', model: globalModel || 'auto', own: false };
}

export function formatChannelLlmLabel(provider, model, { autoFormat = 'parens' } = {}) {
  if (model && model !== 'auto') return voiceModelDisplayName(model);
  if (!provider) return null;
  return autoFormat === 'compact' ? `${provider} · auto` : `${provider} (auto)`;
}

export function countChannelAgentOverrides(agent) {
  return Object.keys(agent || {}).filter((field) => field !== 'model').length;
}

/** The voice a channel's agent speaks with, as a short label: its own voice, else the global one. */
export const channelVoiceLabel = (channel, globalLabel) =>
  channel?.agent?.voiceId?.split(':').slice(1).join(':') || globalLabel;
