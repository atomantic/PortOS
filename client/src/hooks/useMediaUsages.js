/**
 * `useMediaUsages(keys?)` → `{ '<kind>:<ref>': usages[] }`, the records using each media file, shared
 * by every mounted consumer. Only the keys on screen are looked up (`POST /media/usages/lookup`), so a
 * page never downloads the whole cross-app index; `keys` adds a consumer's keys to that set.
 *
 * `noteMediaUsageKey(key)` registers one card's key (`useMediaAnnotations().getCardProps`);
 * `refreshMediaUsages()` re-checks the active keys after a delete. Use when: A media card or viewer
 * that shows where an item is used, or guards its delete.
 */

import { subscribeSocketReconcile } from './useSocketEvent';
import { useEffect, useSyncExternalStore } from 'react';
import { lookupMediaUsages } from '../services/apiMedia.js';

// Server cap per lookup (MEDIA_USAGE_LOOKUP_MAX).
const BATCH = 500;
const EMPTY = Object.freeze({});
let snapshot = EMPTY;
let consumers = 0;
const listeners = new Set();
// Keys on screen this visit, the subset already looked up, and the subset mid-request.
const wanted = new Set();
const loaded = new Set();
const inflight = new Set();
// Bumped by refreshMediaUsages so a lookup that started before it cannot mark its keys current.
let epoch = 0;
let flushTimer = null;

const publish = (next) => {
  snapshot = next;
  for (const listener of listeners) listener();
};

// Keep entries for keys outside the batch; replace (or drop) the batch's own.
function merge(keys, items) {
  const next = { ...snapshot };
  let changed = false;
  for (const key of keys) {
    const usages = Object.hasOwn(items, key) && Array.isArray(items[key]) ? items[key] : null;
    if (usages) {
      next[key] = usages;
      changed = true;
    } else if (key in next) {
      delete next[key];
      changed = true;
    }
  }
  if (changed) publish(next);
}

async function lookupBatch(keys) {
  const started = epoch;
  keys.forEach((key) => inflight.add(key));
  const data = await Promise.resolve()
    .then(() => lookupMediaUsages(keys, { silent: true }))
    .catch(() => null);
  keys.forEach((key) => inflight.delete(key));
  if (!data || typeof data.items !== 'object' || !data.items) return;
  merge(keys, data.items);
  if (started === epoch) keys.forEach((key) => loaded.add(key));
}

function flush() {
  flushTimer = null;
  const started = epoch;
  const pending = [...wanted].filter((key) => !loaded.has(key) && !inflight.has(key));
  const batches = [];
  for (let i = 0; i < pending.length; i += BATCH) batches.push(pending.slice(i, i + BATCH));
  Promise.all(batches.map(lookupBatch)).then(() => {
    // A refresh landed mid-flight: its keys were skipped as in flight, so go again. (A failed lookup
    // stays unloaded without rescheduling; the next request or reconnect retries it.)
    if (epoch !== started && wanted.size) schedule();
  });
}

function schedule() {
  if (flushTimer === null) flushTimer = setTimeout(flush, 0);
}

/**
 * Ask for one card's usages. Idempotent bookkeeping only (a Set add, a coalesced timer), so it is safe
 * to call while rendering.
 */
export function noteMediaUsageKey(key) {
  if (!key || wanted.has(key)) return;
  wanted.add(key);
  schedule();
}

/** Re-check every active key; a call mid-lookup re-runs the keys it was fetching. */
export function refreshMediaUsages() {
  epoch += 1;
  loaded.clear();
  schedule();
}

const onConnect = () => { refreshMediaUsages(); };

let stopReconcile;

function retain() {
  consumers += 1;
  if (consumers > 1) return;
  stopReconcile = subscribeSocketReconcile(onConnect);
}

function release() {
  consumers -= 1;
  if (consumers > 0) return;
  stopReconcile();
  stopReconcile = undefined;
  // The next visit shows a different page of media: forget this one so it is looked up fresh.
  wanted.clear();
  loaded.clear();
  epoch += 1;
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const getSnapshot = () => snapshot;

/** `{ '<kind>:<ref>': [{ source, label, id, title, role, href }] }` for the keys requested so far. */
export function useMediaUsages(keys) {
  useEffect(() => {
    retain();
    return release;
  }, []);
  const keyList = Array.isArray(keys) ? keys.filter(Boolean).join('\n') : '';
  useEffect(() => {
    if (keyList) keyList.split('\n').forEach(noteMediaUsageKey);
  }, [keyList]);
  return useSyncExternalStore(subscribe, getSnapshot);
}
