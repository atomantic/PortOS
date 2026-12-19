/**
 * Initial resource read plus global/room-event, reconnect and tab-show reconciliation.
 *
 * Single-flight reads, identity guards, an enabled gate and immediate mutation updates. Use when:
 * Views replacing content polls with existing socket invalidations.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { coalesce } from '../lib/coalesce';
import socket from '../services/socket';
import { useSocketSubscription } from './useSocketSubscription';
import { isSocketViewVisible as visible, subscribeSocketEvent, subscribeSocketReconcile } from './useSocketEvent';

const ON_SOCKET_RECONNECT = Symbol.for('portos.socket.onReconnect');

/**
 * Read once, then reconcile a resource on room events, reconnect and tab show.
 * Omit namespace for globally broadcast events. fetchFn receives
 * { reconcile, events: [{ event, payload }], signal } for targeted invalidation reads.
 * Set immediate=false when the caller already owns its entry read.
 * Keep events stable (module-level). fetchFn returns data without setting state.
 * resourceKey cancels old reads; updateData applies mutation responses and
 * prevents an older in-flight read from overwriting them. A partial update can use
 * { reconcilePending: true } to replace a superseded read. enabled=false releases
 * subscriptions and cancels reads for closed or otherwise inactive consumers.
 * subscribeWhen gates room membership on the current data while keeping reads active.
 * Pass subscribeConnect to customize global connection reconciliation.
 * Optional coalesceMs batches socket events arriving across multiple turns.
 * Optional requestTimeoutMs bounds a read; navigation/unmount aborts its signal
 * even without a timeout.
 */
export function useSocketResource(fetchFn, { namespace, events, subscribeConnect, resourceKey = null, matchesEvent = () => true, compare, enabled = true, subscribeWhen, requestTimeoutMs, coalesceMs = 0, immediate = true }) {
  const [state, setState] = useState({ key: resourceKey, data: null, loading: true, error: null });
  const hasSubscriptionGate = Boolean(subscribeWhen);
  const roomEnabled = enabled && (!subscribeWhen || subscribeWhen(state.key === resourceKey ? state.data : null));
  const fetchRef = useRef(fetchFn);
  const matchesRef = useRef(matchesEvent);
  const compareRef = useRef(compare);
  compareRef.current = compare;
  fetchRef.current = fetchFn;
  matchesRef.current = matchesEvent;
  const controller = useRef(null);

  const refetch = useCallback(() => controller.current?.read(), []);
  useSocketSubscription(namespace, { enabled: roomEnabled, onResubscribe: () => {
    if (!hasSubscriptionGate && visible()) refetch();
  } });

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let pending = null;
    let activeRequest = null;
    let dirty = false;
    let revision = 0;
    let reconcile = false;
    let invalidations = [];
    let lastFailed = false;
    const read = (invalidation = null) => {
      if (invalidation) invalidations.push(invalidation);
      else reconcile = true;
      if (disposed) return Promise.resolve();
      // A newer invalidation makes the active read obsolete, even while its
      // trailing reconciliation waits for that request to settle.
      revision += 1;
      if (pending) {
        dirty = true;
        return pending;
      }
      // Defer invocation one microtask so a synchronous event burst is one read.
      pending = Promise.resolve().then(async () => {
        if (disposed) return;
        do {
          dirty = false;
          const started = revision;
          const abortController = new AbortController();
          activeRequest = abortController;
          const request = { reconcile, events: invalidations, signal: abortController.signal };
          const timeout = requestTimeoutMs
            ? setTimeout(() => abortController.abort(), requestTimeoutMs) : null;
          const aborted = new Promise((_, reject) => {
            abortController.signal.addEventListener('abort', () => reject(
              new DOMException('Resource read canceled or timed out', 'AbortError')
            ), { once: true });
          });
          reconcile = false;
          invalidations = [];
          try {
            const data = await Promise.race([Promise.resolve().then(() => fetchRef.current(request)), aborted]);
            if (!disposed && started === revision) {
              lastFailed = false;
              setState(previous => ({
                key: resourceKey,
                data: compareRef.current?.(previous.data, data) ? previous.data : data,
                loading: false, error: null
              }));
            }
          } catch (error) {
            if (!disposed && started === revision) {
              lastFailed = true;
              setState(previous => ({ ...previous, loading: false, error }));
            }
          }
          clearTimeout(timeout);
          activeRequest = null;
          if (dirty && !disposed) {
            // The superseding read must cover the dropped read's work too.
            reconcile ||= request.reconcile;
            invalidations = [...request.events, ...invalidations];
          }
        } while (dirty && !disposed && visible());
        pending = null;
      });
      return pending;
    };
    controller.current = {
      read,
      key: resourceKey,
      update: (updater, { reconcilePending = false } = {}) => {
        revision += 1;
        setState(previous => ({ key: resourceKey, data: typeof updater === 'function' ? updater(previous.data) : updater, loading: false, error: null }));
        // When a partial mutation response invalidates an active read, preserve the
        // remote work that read may have been reconciling.
        if (reconcilePending && pending) read();
      },
    };
    setState({ key: resourceKey, data: null, loading: true, error: null });
    let burst = [];
    const flushBurst = coalesce(() => {
      const changes = burst;
      burst = [];
      if (visible()) changes.forEach(change => read(change));
    }, coalesceMs);
    const unsubscribe = events.map(event => subscribeSocketEvent(event, payload => {
      if (!visible() || !matchesRef.current(payload, event)) return;
      const change = { event, payload };
      if (!coalesceMs) {
        read(change);
        return;
      }
      burst.push(change);
      flushBurst();
    }));
    const stopReconcile = subscribeSocketReconcile(read, { onConnect: !namespace || hasSubscriptionGate, subscribeConnect });
    // When using reconnect-only reconciliation (production socket), recover if
    // the entry read failed while the initial connection was still in flight.
    const needsInitialErrorRecovery = !subscribeConnect && typeof socket?.[ON_SOCKET_RECONNECT] === 'function';
    let stopErrorRecovery = null;
    if (needsInitialErrorRecovery) {
      stopErrorRecovery = subscribeSocketEvent('connect', () => {
        stopErrorRecovery?.();
        stopErrorRecovery = null;
        if (lastFailed && visible()) read();
      });
    }
    if (immediate && visible()) read();
    return () => {
      disposed = true;
      activeRequest?.abort();
      flushBurst.cancel();
      controller.current = null;
      unsubscribe.forEach(stop => stop());
      stopReconcile();
      stopErrorRecovery?.();
    };
  }, [namespace, events, subscribeConnect, resourceKey, enabled, requestTimeoutMs, coalesceMs, immediate, hasSubscriptionGate]);

  // Cover changes between the initial snapshot and joining a data-gated room.
  useEffect(() => {
    if (namespace && hasSubscriptionGate && roomEnabled && visible()) refetch();
  }, [namespace, hasSubscriptionGate, roomEnabled, refetch]);

  const updateData = useCallback((updater, options) => {
    if (controller.current?.key === resourceKey) controller.current.update(updater, options);
  }, [resourceKey]);

  const current = state.key === resourceKey ? state : { data: null, loading: true, error: null };
  return { ...current, refetch, updateData };
}
