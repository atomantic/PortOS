/**
 * Subscribe to a socket payload or connection lifecycle event. Supply a
 * reconcile callback when the consumer can restore state missed offline.
 */

import { useEffect, useRef } from 'react';
import socket from '../services/socket';
import { isInitialSocketConnect } from '../lib/socketInitialConnect';
import { useSocketSubscription } from './useSocketSubscription';
import { subscribeVisibility } from './useVisibilityEvent';

export const isSocketViewVisible = () => document.visibilityState !== 'hidden';

export function subscribeSocketEvent(event, handler, source = socket) {
  source.on(event, handler);
  return () => source.off(event, handler);
}

/** Reconcile once when visible. The page's first connect is skipped (mount-time fetches cover it). Room consumers get connect via resubscribe. */
export function subscribeSocketReconcile(reconcile, { onConnect = true, source = socket, subscribeConnect = handler => subscribeSocketEvent('connect', () => { if (!isInitialSocketConnect(source)) handler(); }, source) } = {}) {
  let lastVisibility = document.visibilityState;
  let reconciledThisTurn = false;
  const reconcileVisible = () => {
    if (reconciledThisTurn || !isSocketViewVisible()) return;
    reconciledThisTurn = true;
    queueMicrotask(() => { reconciledThisTurn = false; });
    reconcile();
  };
  const unsubscribeConnect = onConnect ? subscribeConnect(reconcileVisible) : undefined;
  const unsubscribeVisibility = subscribeVisibility(state => {
    if (state === lastVisibility) return;
    lastVisibility = state;
    if (state === 'visible') reconcileVisible();
  });
  return () => {
    unsubscribeConnect?.();
    unsubscribeVisibility();
  };
}

export function useSocketEvent(event, handler, { namespace, enabled = true, reconcile } = {}) {
  const latest = useRef({ handler, reconcile });
  latest.current = { handler, reconcile };
  const hasReconcile = typeof reconcile === 'function';
  useSocketSubscription(namespace, { enabled, onResubscribe: () => {
    if (isSocketViewVisible()) latest.current.reconcile?.();
  } });
  useEffect(() => {
    if (!enabled) return;
    const unsubscribe = subscribeSocketEvent(event, (...args) => latest.current.handler(...args));
    const unsubscribeReconcile = hasReconcile
      ? subscribeSocketReconcile(() => latest.current.reconcile?.(), { onConnect: !namespace })
      : undefined;
    return () => {
      unsubscribe();
      unsubscribeReconcile?.();
    };
  }, [event, enabled, hasReconcile, namespace]);
}
