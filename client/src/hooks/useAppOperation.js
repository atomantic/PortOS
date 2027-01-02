/**
 * Socket-based app ops (update, standardize) with step tracking.
 *
 * Use when: App operations UI.
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import socket from '../services/socket';
import { subscribeSocketEvent } from './useSocketEvent';
import toast from '../components/ui/Toast';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { usePortosRestartWatch } from './usePortosRestartWatch.js';

const CLEAR_DELAY_MS = 5000;
const NO_FILES = Object.freeze([]);

const mergeStep = (prev, data) => {
  const entry = { step: data.step, status: data.status, message: data.message, timestamp: data.timestamp };
  const existing = prev.findIndex(s => s.step === data.step);
  if (existing < 0) return [...prev, entry];
  const next = [...prev];
  next[existing] = entry;
  return next;
};

const isLive = (op) => !!op && !op.completed && !op.error;

/**
 * Hook for socket-based app operations (update, standardize) with live step tracking.
 *
 * The server owns the in-flight set (`app:operations:active`) because these
 * operations run for minutes and outlive the page that started them. The hook
 * subscribes for its whole lifetime and rehydrates on mount, so collapsing the
 * row — or navigating away from /apps and back — never loses a running
 * operation (#3435). Operations are tracked per app id, so two apps updating
 * from different tabs are both represented rather than one shadowing the other.
 *
 * `appId` scopes a single-app surface (an app's Overview tab) to its own
 * operation; omit it on the multi-app list, which reports every operation.
 *
 * PortOS is itself a managed app, and updating it runs its own update.sh —
 * which pm2-deletes this server partway through, so `app:update:complete` never
 * arrives and the operation stays "in flight" forever. That case is handled
 * HERE rather than at each surface: every caller of `startUpdate` inherits the
 * baseline capture, the restart detection, and the `restarting` flag, so a new
 * surface cannot regress to the hang by forgetting to wire them.
 */
export function useAppOperation({ onComplete, appId: scopeAppId } = {}) {
  const [operations, setOperations] = useState({});
  const clearTimersRef = useRef({});
  const onCompleteRef = useRef(onComplete);

  // A surface scoped to another app can never see a PortOS update, so it
  // registers no listeners at all.
  const watchable = !scopeAppId || scopeAppId === PORTOS_APP_ID;
  const portosOperation = operations[PORTOS_APP_ID];
  const { polling: restarting, captureBaseline, arm } = usePortosRestartWatch({
    enabled: watchable,
    active: watchable && portosOperation?.type === 'update' && isLive(portosOperation),
  });

  useEffect(() => { onCompleteRef.current = onComplete; });

  useEffect(() => () => {
    for (const timer of Object.values(clearTimersRef.current)) clearTimeout(timer);
  }, []);

  const drop = useCallback((appId) => {
    clearTimeout(clearTimersRef.current[appId]);
    delete clearTimersRef.current[appId];
    setOperations(prev => {
      if (!prev[appId]) return prev;
      const next = { ...prev };
      delete next[appId];
      return next;
    });
  }, []);

  useEffect(() => {
    const inScope = (appId) => !scopeAppId || appId === scopeAppId;
    // Frames from an older server carry no appId; attribute them to the app we
    // are scoped to (or the only live operation) rather than dropping them.
    const resolveAppId = (data, current) => {
      if (data?.appId) return data.appId;
      if (scopeAppId) return scopeAppId;
      const live = Object.values(current).filter(isLive);
      return live.length === 1 ? live[0].appId : null;
    };

    const patch = (data, updater, fallbackType = 'update') => setOperations(prev => {
      const appId = resolveAppId(data, prev);
      if (!appId || !inScope(appId)) return prev;
      const current = prev[appId] || { appId, appName: null, type: fallbackType, steps: [] };
      return { ...prev, [appId]: updater(current) };
    });

    const onActive = ({ operations: active = [] } = {}) => {
      setOperations(prev => {
        const next = {};
        for (const op of active) {
          if (!inScope(op.appId)) continue;
          const current = prev[op.appId];
          next[op.appId] = {
            appId: op.appId,
            appName: op.appName ?? current?.appName ?? null,
            type: op.type,
            steps: op.steps?.length ? op.steps : (current?.steps || []),
            error: null,
            errorCode: null,
            errorContext: null,
            completed: false
          };
        }
        // The server drops an operation from the set the moment it ends, so keep
        // entries that already reported a terminal outcome — they're mid-display
        // and their own clear timer removes them. Anything else we still believed
        // was running is genuinely gone (e.g. the server restarted).
        for (const [appId, op] of Object.entries(prev)) {
          if (!next[appId] && !isLive(op)) next[appId] = op;
        }
        return next;
      });
    };

    const onStep = (data) => {
      // The last frame that can reach us from a PortOS self-update: the script's
      // own `pm2 delete` kills this server moments later. Gated on `watchable`
      // for the same reason the subscriptions are — `app:update:step` is a
      // broadcast, so without it a surface scoped to some OTHER app would arm
      // the watch (and reload the page) off a PortOS update it has no part in.
      if (watchable && data?.appId === PORTOS_APP_ID && data.status !== 'error' && data.status !== 'skipped'
        && (data.step === 'pm2-stop' || data.step === 'restart' || data.step === 'restarting')) arm();
      patch(data, current => ({ ...current, steps: mergeStep(current.steps, data) }));
    };

    const onError = (data) => {
      // A refused duplicate dispatch says nothing about the run already in
      // flight — surface it without marking that run failed.
      if (data?.duplicate) {
        toast.error(data.message || 'That operation is already running');
        // Re-sync so the optimistic entry this dispatch created is replaced by
        // the operation the server is actually running.
        socket.emit('app:operations:list');
        return;
      }
      patch(data, current => ({ ...current, error: data?.message || 'Operation failed', errorCode: data?.code || null, errorContext: data?.code === 'FORGE_TOKEN_SCOPE_MISSING' ? data.context ?? null : null }));
    };

    const onDone = (data) => {
      patch(data, current => {
        const warning = data?.steps?.find(s => s.warning)?.warning;
        const steps = warning
          ? current.steps.map(s => (s.step === 'restart' && s.status === 'running' ? { ...s, status: 'warning', message: warning } : s))
          : current.steps;
        // `success: false` is a failed run, not a finished one — don't report it
        // as "complete" the way the pre-#3435 hook did.
        return data?.success === false
          ? { ...current, steps, error: 'Operation did not complete successfully' }
          : { ...current, steps, completed: true, filesPreserved: data?.result?.filesPreserved || [] };
      });
      const appId = data?.appId || scopeAppId;
      if (appId && inScope(appId)) {
        // Scoped consumer in scope, or unscoped consumer with a resolvable app ID.
        clearTimeout(clearTimersRef.current[appId]);
        clearTimersRef.current[appId] = setTimeout(() => drop(appId), CLEAR_DELAY_MS);
        onCompleteRef.current?.(appId);
      } else if (!scopeAppId) {
        // Unscoped consumer always fires the callback, even for legacy frames with no app ID.
        // Still schedule the timer only if we have an app ID to clean up.
        onCompleteRef.current?.(appId);
        if (appId) {
          clearTimeout(clearTimersRef.current[appId]);
          clearTimersRef.current[appId] = setTimeout(() => drop(appId), CLEAR_DELAY_MS);
        }
      }
    };

    // Deploy frames carry `phase` rather than `step`, and a failed deploy ends in
    // `app:deploy:error` or a `success: false` completion instead of the update
    // frames' shapes, so they get their own handlers.
    const onDeployStatus = (data) => {
      const complete = data?.phase === 'complete';
      patch(data, current => ({
        ...current,
        steps: mergeStep(current.steps, { step: data?.phase ?? 'deploy', status: complete ? 'done' : 'running', message: data?.message, timestamp: data?.timestamp })
      }), 'deploy');
    };

    const onDeployError = (data) => {
      if (data?.duplicate) {
        toast.error(data.message || 'That operation is already running');
        socket.emit('app:operations:list');
        return;
      }
      patch(data, current => ({ ...current, error: data?.message || 'Deploy failed' }), 'deploy');
    };

    const onDeployComplete = (data) => {
      patch(data, current => {
        if (data?.success === true) return { ...current, completed: true, error: null, cancelled: false };
        const reason = data?.cancelled ? 'Deploy cancelled' : data?.timedOut ? 'Deploy timed out' : 'Deploy failed';
        return { ...current, cancelled: Boolean(data?.cancelled), error: data?.error || current.error || reason };
      }, 'deploy');
      const appId = data?.appId || scopeAppId;
      if (appId && inScope(appId)) {
        clearTimeout(clearTimersRef.current[appId]);
        clearTimersRef.current[appId] = setTimeout(() => drop(appId), CLEAR_DELAY_MS);
        onCompleteRef.current?.(appId);
      }
    };

    const requestActive = () => socket.emit('app:operations:list');

    const stopOperationsActive = subscribeSocketEvent('app:operations:active', onActive);
    const stopUpdateStep = subscribeSocketEvent('app:update:step', onStep);
    const stopUpdateError = subscribeSocketEvent('app:update:error', onError);
    const stopUpdateComplete = subscribeSocketEvent('app:update:complete', onDone);
    const stopStandardizeStep = subscribeSocketEvent('app:standardize:step', onStep);
    const stopStandardizeError = subscribeSocketEvent('app:standardize:error', onError);
    const stopStandardizeComplete = subscribeSocketEvent('app:standardize:complete', onDone);
    const stopDeployStatus = subscribeSocketEvent('app:deploy:status', onDeployStatus);
    const stopDeployError = subscribeSocketEvent('app:deploy:error', onDeployError);
    const stopDeployComplete = subscribeSocketEvent('app:deploy:complete', onDeployComplete);
    const stopConnect = subscribeSocketEvent('connect', requestActive);
    // The socket is normally connected long before this page mounts, so the
    // server's connect-time push already fired — ask for the set again.
    requestActive();

    return () => {
      stopOperationsActive();
      stopUpdateStep();
      stopUpdateError();
      stopUpdateComplete();
      stopStandardizeStep();
      stopStandardizeError();
      stopStandardizeComplete();
      stopDeployStatus();
      stopDeployError();
      stopDeployComplete();
      stopConnect();
    };
  }, [arm, watchable, scopeAppId, drop]);

  const start = useCallback((type, appId, appName, options = {}) => {
    clearTimeout(clearTimersRef.current[appId]);
    delete clearTimersRef.current[appId];
    setOperations(prev => ({ ...prev, [appId]: { appId, appName, type, steps: [], error: null, errorCode: null, errorContext: null, completed: false } }));
    // Record the running server's version and uptime while it can still answer —
    // the restart watch compares against them. Deliberately NOT awaited: nothing
    // reads the baseline for at least a second, and blocking the dispatch on a
    // health round-trip is visible latency on every click (PortOS is normally
    // driven remotely over Tailscale).
    if (type === 'update' && appId === PORTOS_APP_ID) captureBaseline();
    socket.emit(type === 'update' ? 'app:update' : 'app:standardize', { appId, ...options });
  }, [captureBaseline]);

  const startUpdate = useCallback((appId, appName, options = {}) => start('update', appId, appName, options), [start]);
  const startStandardize = useCallback((appId, appName, options = {}) => start('standardize', appId, appName, options), [start]);

  const list = Object.values(operations);
  // Single-operation view, for surfaces scoped to one app (Overview tab).
  const primary = list.find(isLive) || list[0] || null;

  return {
    operations: list,
    // Derived, not a separate flag: a stale `isOperating` was how the old hook
    // let a finished operation keep every row's buttons disabled.
    isOperating: list.some(isLive),
    // PortOS is restarting itself out from under this page; it reloads when the
    // server answers again.
    restarting,
    steps: primary?.steps || [],
    error: primary?.error ?? null,
    errorCode: primary?.errorCode ?? null,
    errorContext: primary?.errorContext ?? null,
    completed: primary?.completed ?? false,
    // Files a standardize run left untouched (a hand-authored ecosystem config).
    filesPreserved: primary?.filesPreserved ?? NO_FILES,
    cancelled: primary?.cancelled ?? false,
    operatingAppId: primary?.appId ?? null,
    operatingAppName: primary?.appName ?? null,
    operationType: primary?.type ?? null,
    startUpdate,
    startStandardize,
    dismiss: drop
  };
}
