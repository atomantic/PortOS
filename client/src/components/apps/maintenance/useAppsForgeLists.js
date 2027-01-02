import { useCallback, useEffect, useRef, useState } from 'react';
import { getAppIssues, getAppPullRequests, getAppsIssues, getAppsPullRequests } from '../../../services/apiApps.js';

// The cross-app Issues / Pull Requests page loads the selected tab through ONE
// batch request (the server caches per app, bounds forge concurrency and reads
// the CoS state once); the other tab loads lazily when it is first opened. A
// single app's Retry or post-merge reload goes through the same per-app
// endpoints its own tab uses, so the forge, reason and transient contracts stay
// identical either way.
export const FORGE_LIST_KINDS = {
  issues: { fetch: getAppIssues, fetchBatch: getAppsIssues, field: 'issues' },
  pullRequests: { fetch: getAppPullRequests, fetchBatch: getAppsPullRequests, field: 'pullRequests' },
};
const KIND_IDS = Object.keys(FORGE_LIST_KINDS);

const emptyState = () => Object.fromEntries(KIND_IDS.map(kind => [kind, {}]));

/**
 * Per-kind, per-app forge list state: `lists[kind][appId]` is
 * `{ status: 'loading' | 'ok' | 'error', data, error }`. The batch answer lands
 * every app at once; one app's forge failure arrives as that app's own error
 * entry and never fails the rest. Only the selected kind is fetched. A refresh
 * bypasses the server cache and keeps the last good data on screen until the new
 * answer replaces it.
 */
export default function useAppsForgeLists(apps, { activeKind = 'issues' } = {}) {
  const [lists, setLists] = useState(emptyState);
  // Generation guard: a refresh (or a changed app list) supersedes every
  // request still in flight, so a slow older answer can't overwrite a newer one.
  const generationRef = useRef(0);
  const startedKinds = useRef(new Set());
  const entryRequests = useRef({ issues: new Map(), pullRequests: new Map() });
  // The app list is re-derived on every socket push; only its ids decide
  // whether the page has to load again.
  const appsRef = useRef(apps);
  appsRef.current = apps;
  const appKey = apps.map(app => app.id).join('|');

  const setEntry = useCallback((generation, kind, appId, request, patch) => {
    if (generationRef.current !== generation || entryRequests.current[kind].get(appId) !== request) return;
    setLists(prev => ({
      ...prev,
      [kind]: { ...prev[kind], [appId]: { ...prev[kind][appId], ...patch } },
    }));
  }, []);

  // One app at a time through its own endpoint: Retry and the post-merge reload.
  const run = useCallback((jobs) => {
    const generation = generationRef.current;
    return Promise.all(jobs.map(async ({ kind, appId }) => {
      const request = Symbol();
      entryRequests.current[kind].set(appId, request);
      setEntry(generation, kind, appId, request, { status: 'loading', error: null });
      const data = await FORGE_LIST_KINDS[kind].fetch(appId, { silent: true }).catch(err => {
        setEntry(generation, kind, appId, request, { status: 'error', error: err?.message || 'Request failed' });
        return null;
      });
      if (data) setEntry(generation, kind, appId, request, { status: 'ok', data, error: null });
    }));
  }, [setEntry]);

  const runBatch = useCallback(async (kind, { refresh = false } = {}) => {
    const generation = generationRef.current;
    const appIds = appsRef.current.map(({ id }) => id);
    const requests = new Map(appIds.map(appId => [appId, Symbol()]));
    for (const [appId, request] of requests) {
      entryRequests.current[kind].set(appId, request);
      setEntry(generation, kind, appId, request, { status: 'loading', error: null });
    }
    const batch = await FORGE_LIST_KINDS[kind].fetchBatch(appIds, { refresh }).catch(err => ({
      failure: err?.message || 'Request failed',
    }));
    for (const [appId, request] of requests) {
      const data = batch.results?.[appId];
      if (data) setEntry(generation, kind, appId, request, { status: 'ok', data, error: null });
      else setEntry(generation, kind, appId, request, { status: 'error', error: batch.errors?.[appId] || batch.failure || 'No answer for this app' });
    }
  }, [setEntry]);

  const resetGeneration = useCallback(() => {
    generationRef.current += 1;
    startedKinds.current.clear();
    for (const requests of Object.values(entryRequests.current)) requests.clear();
  }, []);

  const loadKind = useCallback((kind, options) => {
    if (startedKinds.current.has(kind)) return;
    startedKinds.current.add(kind);
    // Opening another tab does not supersede a section still loading.
    return runBatch(kind, options);
  }, [runBatch]);

  const refresh = useCallback(() => {
    if (!activeKind) return undefined;
    resetGeneration();
    return loadKind(activeKind, { refresh: true });
  }, [resetGeneration, activeKind, loadKind]);

  const retryApp = useCallback((appId) => (activeKind ? run([{ kind: activeKind, appId }]) : undefined), [run, activeKind]);

  const refreshPullRequests = useCallback(appId => run([{ kind: 'pullRequests', appId }]), [run]);

  const onPullRequestMerged = useCallback((appId, number) => {
    setLists(prev => {
      const entry = prev.pullRequests[appId];
      if (!entry?.data) return prev;
      return {
        ...prev,
        pullRequests: {
          ...prev.pullRequests,
          [appId]: {
            ...entry,
            data: { ...entry.data, pullRequests: entry.data.pullRequests.filter(pr => pr.number !== number) },
          },
        },
      };
    });
    return refreshPullRequests(appId);
  }, [refreshPullRequests]);

  useEffect(() => { resetGeneration(); }, [appKey, resetGeneration]);

  useEffect(() => {
    if (appKey && activeKind) loadKind(activeKind);
  }, [appKey, activeKind, loadKind]);

  return { lists, refresh, retryApp, refreshPullRequests, onPullRequestMerged };
}
