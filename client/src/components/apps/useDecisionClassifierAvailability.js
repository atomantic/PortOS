/**
 * Shared read of whether a decision classifier can answer, so every scope-check row on a page costs one fetch.
 *
 * The feature toggle is one of three conditions. This is the other two, from the server's one availability read:
 * an engine that may answer is installed, and it is ready. Re-read when an engine reports a status change
 * (`jev:status`, `laya:status`) and when the first consumer mounts, never on a timer.
 */

import { useSyncExternalStore } from 'react';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import { getDecisionClassifiers } from '../../services/apiLocalLlm.js';

const ENGINE_EVENTS = ['jev:status', 'laya:status'];

// `availability: null` with no error is "not read yet"; with `error` the read failed.
const INITIAL = Object.freeze({ availability: null, error: false });
let snapshot = INITIAL;
let generation = 0;
let release = null;
const subscribers = new Set();

const getSnapshot = () => snapshot;

function read() {
  generation += 1;
  const requested = generation;
  getDecisionClassifiers({ silent: true })
    .then(
      (overview) => (overview?.availability ? { availability: overview.availability, error: false } : { availability: null, error: true }),
      () => ({ availability: null, error: true }),
    )
    .then((next) => {
      // A newer read, or the last consumer leaving, supersedes this one.
      if (requested !== generation) return;
      snapshot = next;
      subscribers.forEach((notify) => notify());
    });
}

function subscribe(notify) {
  if (subscribers.size === 0) {
    const unsubscribes = ENGINE_EVENTS.map((event) => subscribeSocketEvent(event, read));
    release = () => unsubscribes.forEach((unsubscribe) => unsubscribe());
    // Status events were not heard while nothing was mounted, so the remembered answer may be stale.
    read();
  }
  subscribers.add(notify);
  return () => {
    subscribers.delete(notify);
    if (subscribers.size > 0) return;
    release();
    release = null;
    generation += 1;
  };
}

const subscribeNothing = () => () => {};

/** Test seam: forget the shared answer so each case starts from "not read yet". */
export function __resetDecisionClassifierAvailability() {
  generation += 1;
  snapshot = INITIAL;
}

/**
 * @param {boolean} [enabled] Read only when true: a caller whose feature toggle is off needs no engine status.
 * @returns {{ availability: object|null, error: boolean }} The route's `availability` (`profiles.<profile>.available`,
 *   `engines`, `summary`), `null` until read or when the read failed.
 */
export default function useDecisionClassifierAvailability(enabled = true) {
  return useSyncExternalStore(enabled ? subscribe : subscribeNothing, getSnapshot);
}
