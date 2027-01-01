/**
 * Shared canonical Actions snapshot, coalesced socket invalidation while visible, reconnect/tab
 * re-show reconciliation and explicit stale/error state.
 *
 * Use when: Bell, dashboard previews and Actions.
 */

import { subscribeSocketEvent } from './useSocketEvent';
import { useSyncExternalStore } from 'react';
import { getReviewQueue } from '../services/apiReview.js';
import { onSocketReconnect } from '../services/socket';
import { subscribeVisibility } from './useVisibilityEvent';
import { coalesce } from '../lib/coalesce';
import { ACTION_QUEUE_CHANGED, INSTANCE_FEATURES_CHANGED } from '../constants/events';

// Shared by the bell, dashboard previews, and Actions page. These events carry
// invalidations only; source records are always re-read from this install.
const EVENTS = [
  'brain:classified', 'brain:threads:changed', 'goals:changed',
  'cos:tasks:changed', 'cos:agent:completed',
  'messages:changed', 'messages:draft:created', 'messages:draft:sent',
  'github:notifications:changed', 'x:changed', 'stacker-news:changed',
  'backup:changed', 'backup:started', 'backup:completed', 'backup:failed',
  'sharing:watcher:changed',
  'review:item:created', 'review:item:updated', 'review:item:deleted',
  'review:queue:changed',
  'notifications:added', 'notifications:removed', 'notifications:cleared',
];
// The other brain:changed types (settings, links, inbox) leave the queue as it is.
const QUEUED_BRAIN_TYPES = new Set(['ideas', 'projects']);
// One server change often emits several of these together (a task change sends both
// cos:tasks:changed and review:queue:changed), and each read rebuilds the whole queue.
const EVENT_COALESCE_MS = 150;
const isHidden = () => document.visibilityState === 'hidden';
const stores = new Map();

function queueStore(view) {
  if (stores.has(view)) return stores.get(view);
  let state = { data: null, loading: true, error: null };
  let inFlight = null;
  let generation = 0;
  let refreshedAt = 0;
  let unsubscribeVisibility = null;
  let unsubscribeEvents = [];
  let unsubscribeReconnect = null;
  const listeners = new Set();
  const publish = (next) => {
    state = next;
    for (const notify of listeners) notify();
  };
  // True while a refetch() caller is owed a snapshot requested after its call.
  let owed = false;
  const read = async () => {
    const started = generation;
    try {
      const data = await getReviewQueue({ view, silent: true });
      if (!Array.isArray(data?.items) || typeof data.partial !== 'boolean') {
        throw new Error('Invalid Actions response');
      }
      if (started !== generation) return false;
      refreshedAt = Date.now();
      publish({ data, loading: false, error: null });
    } catch (error) {
      if (started !== generation) return false;
      publish({ ...state, loading: false, error });
    }
    return true;
  };
  // Single flight: a superseded read is discarded and re-run inside the same
  // promise, so whoever awaits it sees the replacement.
  const refresh = (force = false) => {
    if (inFlight) return inFlight;
    if (!force && Date.now() - refreshedAt < 1000) return Promise.resolve();
    inFlight = (async () => {
      let current;
      do {
        current = await read();
        if (current) owed = false;
        // This read also covers any socket burst still waiting to fire.
        else if (owed) refreshAfterBurst.cancel();
      } while (!current && (owed || (listeners.size && !isHidden() && !refreshAfterBurst.pending())));
      inFlight = null;
    })();
    return inFlight;
  };
  const refreshAfterBurst = coalesce(() => {
    if (!isHidden()) refresh(true);
  }, EVENT_COALESCE_MS);
  const invalidate = () => { generation++; refreshAfterBurst.cancel(); return refresh(true); };
  // After a mutation: resolves with the state published by the snapshot requested from now on.
  // A failed read resolves with `error` set and the previous data, so callers check `error` first.
  const refetch = async () => { owed = true; await invalidate(); return state; };
  // A hidden tab only marks its snapshot stale: showing it again always re-reads.
  const invalidateFromEvent = () => {
    generation++;
    if (!isHidden()) refreshAfterBurst();
  };
  const subscribe = (notify) => {
    listeners.add(notify);
    if (listeners.size === 1) {
      unsubscribeEvents = [
        ...EVENTS.map(event => subscribeSocketEvent(event, invalidateFromEvent)),
        subscribeSocketEvent('brain:changed', (payload) => { if (QUEUED_BRAIN_TYPES.has(payload?.type)) invalidateFromEvent(); }),
      ];
      unsubscribeReconnect = onSocketReconnect(invalidateFromEvent);
      window.addEventListener(ACTION_QUEUE_CHANGED, invalidate);
      window.addEventListener(INSTANCE_FEATURES_CHANGED, invalidate);
      unsubscribeVisibility = subscribeVisibility((visibility) => {
        if (visibility === 'visible') invalidate();
      });
      void refresh(true);
    }
    return () => {
      listeners.delete(notify);
      if (!listeners.size) {
        refreshAfterBurst.cancel();
        unsubscribeEvents.forEach(stop => stop());
        unsubscribeEvents = [];
        window.removeEventListener(ACTION_QUEUE_CHANGED, invalidate);
        window.removeEventListener(INSTANCE_FEATURES_CHANGED, invalidate);
        unsubscribeReconnect();
        unsubscribeReconnect = null;
        unsubscribeVisibility?.();
        unsubscribeVisibility = null;
      }
    };
  };
  const store = { subscribe, getSnapshot: () => state, refetch };
  stores.set(view, store);
  return store;
}

/** One event-driven snapshot per view, retained on errors and reconciled on re-show. */
export function useActionQueue(view = 'today') {
  const store = queueStore(view);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return { ...state, refetch: store.refetch };
}

/** Test seam: call only after unmounting all consumers. */
export function __resetActionQueue() { stores.clear(); }
