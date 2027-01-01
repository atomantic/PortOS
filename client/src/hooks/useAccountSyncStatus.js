/**
 * Per-account busy/auth state and deduplicated HTTP/socket sync outcomes.
 *
 * Use when: Calendar and Messages sync controls.
 */

import { subscribeSocketEvent } from './useSocketEvent';
import { useCallback, useEffect, useRef, useState } from 'react';
import { signInToast } from '../lib/signInToast.js';
import useMounted from './useMounted';

const STATUS_TEXT = {
  'api-error': 'The provider API could not complete the sync',
  'no-browser': 'No browser tab available — open the Browser page and try again',
  'extraction-failed': 'Could not extract messages from the browser page',
  skipped: 'Sync skipped — no usable token is available; authenticate and try again',
  'push-only': 'This account receives pushed updates; use its provider sync control',
};

// HTTP and socket results share one terminal decision, including older frames
// with no status. An error body must never be mistaken for legacy success.
export function outcome(result, label, successText) {
  const status = result?.status ?? (result?.error ? 'error' : 'success');
  const reason = result?.reason || result?.error || STATUS_TEXT[status] || status;
  if (status === 'success') return { type: 'success', text: successText(result ?? {}), refresh: true };
  if (status === 'auth-required') return {
    type: 'warning', auth: true, text: 'Login required — open Browser page to authenticate',
  };
  if (status === 'partial') return { type: 'warning', text: `${label} incomplete: ${reason}`, refresh: true };
  if (status === 'skipped' || status === 'push-only') return { type: 'warning', text: reason };
  return { type: 'error', text: `${label} failed: ${reason}` };
}

/** One per-account cycle joins manual HTTP and socket terminal notifications. */
export function useAccountSyncStatus({ eventPrefix, label, successText, onRefresh, onStart, onTerminal, isStandaloneCompletion, getAccountName }) {
  const [syncing, setSyncing] = useState({});
  // accountId -> live view path of the tab to sign in on, after a sync that needs it.
  const [signInPaths, setSignInPaths] = useState({});
  const mounted = useMounted();
  const cycles = useRef(new Map());
  const callbacks = useRef({});
  callbacks.current = { label, successText, onRefresh, onStart, onTerminal, isStandaloneCompletion, getAccountName };

  const begin = useCallback((accountId, manual = false) => {
    const cycle = { awaitingStart: manual, settled: false };
    cycles.current.set(accountId, cycle);
    setSyncing(prev => ({ ...prev, [accountId]: 'syncing' }));
    callbacks.current.onStart?.(accountId);
    return cycle;
  }, []);

  const finish = useCallback((accountId, result, expectedCycle, standalone = false) => {
    if (!mounted.current) return;
    let cycle = cycles.current.get(accountId);
    if (expectedCycle && cycle !== expectedCycle) return;
    if (!standalone && cycle?.settled) return;
    if (!standalone && !cycle) {
      cycle = {};
      cycles.current.set(accountId, cycle);
    }
    if (!standalone) cycle.settled = true;
    const current = callbacks.current;
    const terminal = outcome(result, current.label, current.successText);
    // Standalone pushes notify independently and cannot settle a manual sync.
    if (!standalone) {
      setSyncing(prev => ({ ...prev, [accountId]: terminal.auth ? 'auth-required' : null }));
      setSignInPaths(prev => ({ ...prev, [accountId]: (terminal.auth && result.livePath) || null }));
      current.onTerminal?.(accountId);
    }
    const accountName = current.getAccountName?.(accountId);
    signInToast(terminal.type, accountName ? `${accountName}: ${terminal.text}` : terminal.text, result?.livePath);
    if (terminal.refresh) current.onRefresh?.();
  }, [mounted]);

  useEffect(() => {
    const started = ({ accountId }) => {
      const cycle = cycles.current.get(accountId);
      // A server start acknowledges the manual cycle; it must not orphan its
      // pending HTTP response, or reopen it if HTTP settled first. Later starts
      // open a fresh notification cycle.
      if (cycle?.awaitingStart) cycle.awaitingStart = false;
      else begin(accountId);
    };
    const completed = ({ accountId, ...result }) =>
      finish(accountId, result, undefined, callbacks.current.isStandaloneCompletion?.(result));
    const failed = ({ accountId, error }) => finish(accountId, { status: 'error', error: error ?? 'unknown error' });
    const authRequired = ({ accountId, livePath }) => finish(accountId, { status: 'auth-required', livePath });
    const handlers = { started, completed, failed, 'auth-required': authRequired };
    const unsubscribe = Object.entries(handlers).map(([event, handler]) => subscribeSocketEvent(`${eventPrefix}:sync:${event}`, handler));
    return () => {
      unsubscribe.forEach(stop => stop());
      cycles.current.clear();
    };
  }, [eventPrefix, begin, finish]);

  const sync = useCallback(async (accountId, request) => {
    const cycle = begin(accountId, true);
    // Callers use silent API requests: this hook owns the single outcome toast.
    const result = await request().catch(error => ({
      status: 'error', error: error?.message || 'Sync request failed',
    }));
    finish(accountId, result, cycle);
  }, [begin, finish]);

  return { syncing, signInPaths, sync };
}
