// Shared registration, batching and refresh lifecycle for media metadata lookups.

import { useSyncExternalStore } from 'react';
import { sameJsonShape } from '../lib/sameJsonShape';
import { subscribeSocketEvent, subscribeSocketReconcile } from './useSocketEvent';

// Server cap per media key lookup.
const BATCH = 500;
const EMPTY = Object.freeze({});

export function createMediaLookupStore(lookup, { event, indexItems = (items) => items } = {}) {
  const listeners = new Set();
  const registrations = new Map();
  const loaded = new Set();
  const inflight = new Set();
  let active = new Set();
  let snapshot = EMPTY;
  let epoch = 0;
  let timer = null;
  let stopReconcile;
  let stopEvent;

  function merge(keys, items) {
    const next = { ...snapshot };
    let changed = false;
    for (const key of keys) {
      if (Object.hasOwn(items, key)) {
        if (sameJsonShape(snapshot[key], items[key])) continue;
        next[key] = items[key];
      } else {
        if (!Object.hasOwn(next, key)) continue;
        delete next[key];
      }
      changed = true;
    }
    if (!changed) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  async function lookupBatch(keys, started) {
    keys.forEach((key) => inflight.add(key));
    const data = await Promise.resolve()
      .then(() => lookup(keys, { silent: true }))
      .catch(() => null);
    keys.forEach((key) => inflight.delete(key));
    const refreshed = started !== epoch;
    // Apply progress during a burst of refreshes, then request the latest view.
    if (refreshed) schedule();
    if (!data?.items || typeof data.items !== 'object') return;
    const current = keys.filter((key) => active.has(key));
    if (!refreshed) current.forEach((key) => loaded.add(key));
    merge(current, indexItems(data.items));
  }

  function flush() {
    timer = null;
    active = new Set([...registrations.values()].flat());
    for (const key of loaded) {
      if (!active.has(key)) loaded.delete(key);
    }
    merge(Object.keys(snapshot).filter((key) => !active.has(key)), EMPTY);
    if (!listeners.size) return;
    const pending = [...active].filter((key) => !loaded.has(key) && !inflight.has(key));
    for (let i = 0; i < pending.length; i += BATCH) {
      void lookupBatch(pending.slice(i, i + BATCH), epoch);
    }
  }

  function schedule() {
    if (timer === null) timer = setTimeout(flush, 0);
  }

  function refresh() {
    epoch += 1;
    loaded.clear();
    schedule();
  }

  function setKeys(owner, keys) {
    if (keys.length) registrations.set(owner, keys);
    else registrations.delete(owner);
    schedule();
  }

  function retainKey(key) {
    const owner = {};
    if (!key) return undefined;
    setKeys(owner, [key]);
    return () => setKeys(owner, []);
  }

  function subscribe(listener) {
    listeners.add(listener);
    if (listeners.size === 1) {
      stopReconcile = subscribeSocketReconcile(refresh);
      if (event) stopEvent = subscribeSocketEvent(event, refresh);
      schedule();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      stopReconcile();
      stopEvent?.();
      refresh();
    };
  }

  const getSnapshot = () => snapshot;
  const useEntries = () => useSyncExternalStore(subscribe, getSnapshot);
  return { useEntries, setKeys, retainKey, refresh };
}
