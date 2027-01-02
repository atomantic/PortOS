/**
 * Batched git checkout state hook for the cross-app App Maintenance Git tab.
 *
 * Loads every app through one `/api/apps/git-checkouts` call and exposes a
 * per-app refresh helper for single-card actions without reloading siblings.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getAppGitCheckout, getAppsGitCheckouts } from '../../../services/apiApps.js';

export default function useAppsGitCheckouts(apps, { enabled = true } = {}) {
  const [entries, setEntries] = useState({});
  const generationRef = useRef(0);
  const startedRef = useRef(false);
  const entryRequestsRef = useRef(new Map());
  const appsRef = useRef(apps);
  appsRef.current = apps;
  const appKey = apps.map((app) => app.id).join('|');

  const setEntry = useCallback((generation, appId, request, patch) => {
    if (generationRef.current !== generation || entryRequestsRef.current.get(appId) !== request) return;
    setEntries((prev) => ({
      ...prev,
      [appId]: { ...prev[appId], ...patch },
    }));
  }, []);

  const runBatch = useCallback(async ({ refresh = false } = {}) => {
    const generation = generationRef.current;
    const appIds = appsRef.current.map(({ id }) => id);
    if (appIds.length === 0) return;
    const requests = new Map(appIds.map((appId) => [appId, Symbol()]));
    for (const [appId, request] of requests) {
      entryRequestsRef.current.set(appId, request);
      setEntry(generation, appId, request, { status: 'loading', error: null });
    }
    const batch = await getAppsGitCheckouts(appIds, { refresh, silent: true }).catch((err) => ({
      failure: err?.message || 'Request failed',
    }));
    for (const [appId, request] of requests) {
      const data = batch.results?.[appId];
      if (data) setEntry(generation, appId, request, { status: 'ok', data, error: null });
      else setEntry(generation, appId, request, { status: 'error', error: batch.errors?.[appId] || batch.failure || 'No answer for this app' });
    }
  }, [setEntry]);

  const refreshApp = useCallback(async (appId) => {
    if (!appId) return null;
    const generation = generationRef.current;
    const request = Symbol();
    entryRequestsRef.current.set(appId, request);
    setEntry(generation, appId, request, { status: 'loading', error: null });
    const data = await getAppGitCheckout(appId, { refresh: true, silent: true }).catch((err) => {
      setEntry(generation, appId, request, { status: 'error', error: err?.message || 'Request failed' });
      return null;
    });
    if (data) setEntry(generation, appId, request, { status: 'ok', data, error: null });
    return data;
  }, [setEntry]);

  const resetGeneration = useCallback(() => {
    generationRef.current += 1;
    startedRef.current = false;
    entryRequestsRef.current.clear();
  }, []);

  const refresh = useCallback(() => {
    resetGeneration();
    startedRef.current = true;
    return runBatch({ refresh: true });
  }, [resetGeneration, runBatch]);

  useEffect(() => {
    resetGeneration();
  }, [appKey, resetGeneration]);

  useEffect(() => {
    if (!enabled || !appKey || startedRef.current) return;
    startedRef.current = true;
    runBatch({ refresh: false });
  }, [enabled, appKey, runBatch]);

  const anyLoading = Object.values(entries).some((entry) => entry.status === 'loading');

  return { entries, refresh, refreshApp, anyLoading };
}
