/**
 * Subscribe to a socket payload or connection lifecycle event. Supply a
 * reconcile callback when the consumer can restore state missed offline.
 */

import { useEffect, useRef } from 'react';
import socket from '../services/socket';
import { useSocketSubscription } from './useSocketSubscription';
import { subscribeVisibility } from './useVisibilityEvent';

const ON_SOCKET_RECONNECT = Symbol.for('portos.socket.onReconnect');

export const isSocketViewVisible = () => document.visibilityState !== 'hidden';

export function subscribeSocketEvent(event, handler, source = socket) {
  source.on(event, handler);
  return () => source.off(event, handler);
}

/**
 * Subscribe to true socket reconnects (skipping the initial cold-boot `connect`
 * handshake so mounted hooks don't double-fetch right after their entry read).
 * Falls back to raw `connect` for custom/mocked socket sources without the
 * reconnect hook attached.
 */
export function defaultSubscribeReconnect(handler, source = socket) {
  const onReconnect = source?.[ON_SOCKET_RECONNECT];
  if (typeof onReconnect === 'function') return onReconnect(handler);
  return subscribeSocketEvent('connect', handler, source);
}

/** Reconcile once when visible. Room consumers get connect via resubscribe. */
export function subscribeSocketReconcile(reconcile, { onConnect = true, source = socket, subscribeConnect } = {}) {
  const listenConnect = subscribeConnect ?? (handler => defaultSubscribeReconnect(handler, source));
  let lastVisibility = document.visibilityState;
  let reconciledThisTurn = false;
  const reconcileVisible = () => {
    if (reconciledThisTurn || !isSocketViewVisible()) return;
    reconciledThisTurn = true;
    queueMicrotask(() => { reconciledThisTurn = false; });
    reconcile();
  };
  const unsubscribeConnect = onConnect ? listenConnect(reconcileVisible) : undefined;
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
