/**
 * Subscribe to a socket payload or connection lifecycle event. Supply a
 * reconcile callback when the consumer can restore state missed offline.
 */

import { useEffect, useRef } from 'react';
import socket from '../services/socket';
import { subscribeVisibility } from './useVisibilityEvent';

export const isSocketViewVisible = () => document.visibilityState !== 'hidden';

export function subscribeSocketEvent(event, handler) {
  socket.on(event, handler);
  return () => socket.off(event, handler);
}

/** Reconcile once when visible. Room consumers get connect via resubscribe. */
export function subscribeSocketReconcile(reconcile, { onConnect = true } = {}) {
  let lastVisibility = document.visibilityState;
  let queued = false;
  let disposed = false;
  const schedule = () => {
    if (queued || !isSocketViewVisible()) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!disposed && isSocketViewVisible()) reconcile();
    });
  };
  const unsubscribeConnect = onConnect ? subscribeSocketEvent('connect', schedule) : undefined;
  const unsubscribeVisibility = subscribeVisibility(state => {
    if (state === lastVisibility) return;
    lastVisibility = state;
    if (state === 'visible') schedule();
  });
  return () => {
    disposed = true;
    unsubscribeConnect?.();
    unsubscribeVisibility();
  };
}

export function useSocketEvent(event, handler, { enabled = true, reconcile } = {}) {
  const latest = useRef({ handler, reconcile });
  latest.current = { handler, reconcile };
  const hasReconcile = typeof reconcile === 'function';
  useEffect(() => {
    if (!enabled) return;
    const unsubscribe = subscribeSocketEvent(event, (...args) => latest.current.handler(...args));
    const unsubscribeReconcile = hasReconcile
      ? subscribeSocketReconcile(() => latest.current.reconcile?.())
      : undefined;
    return () => {
      unsubscribe();
      unsubscribeReconcile?.();
    };
  }, [event, enabled, hasReconcile]);
}
