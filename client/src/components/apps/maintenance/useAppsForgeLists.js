import { useCallback, useEffect, useRef, useState } from 'react';
import { getAppIssues, getAppPullRequests } from '../../../services/apiApps.js';

// The cross-app Issues / Pull Requests page reads each managed app through the
// same per-app endpoints its own tabs use, so the forge, reason and transient
// contracts stay identical. One request per app and kind, at most
// MAX_IN_FLIGHT at once: a forge list shells out to gh/glab on the server, and
// a burst of one per app would queue behind the browser's per-host limit anyway.
export const FORGE_LIST_KINDS = {
  issues: { fetch: getAppIssues, field: 'issues' },
  pullRequests: { fetch: getAppPullRequests, field: 'pullRequests' },
};
const KIND_IDS = Object.keys(FORGE_LIST_KINDS);
const MAX_IN_FLIGHT = 4;

const emptyState = () => Object.fromEntries(KIND_IDS.map(kind => [kind, {}]));

/**
 * Per-kind, per-app forge list state: `lists[kind][appId]` is
 * `{ status: 'loading' | 'ok' | 'error', data, error }`. Each app lands as soon
 * as its own request answers, so one slow or unreachable forge never holds the
 * rest of the page. Only the selected kind is fetched. A refresh keeps the last good
 * data on screen until the new answer replaces it.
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

  const run = useCallback((jobs) => {
    const generation = generationRef.current;
    const setEntry = (kind, appId, request, patch) => {
      if (generationRef.current !== generation || entryRequests.current[kind].get(appId) !== request) return;
      setLists(prev => ({
        ...prev,
        [kind]: { ...prev[kind], [appId]: { ...prev[kind][appId], ...patch } },
      }));
    };
    const queue = [...jobs];
    const worker = async () => {
      while (queue.length && generationRef.current === generation) {
        const { kind, appId } = queue.shift();
        const request = Symbol();
        entryRequests.current[kind].set(appId, request);
        setEntry(kind, appId, request, { status: 'loading', error: null });
        const data = await FORGE_LIST_KINDS[kind].fetch(appId, { silent: true }).catch(err => {
          setEntry(kind, appId, request, { status: 'error', error: err?.message || 'Request failed' });
          return null;
        });
        if (data) setEntry(kind, appId, request, { status: 'ok', data, error: null });
      }
    };
    return Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, jobs.length) }, worker));
  }, []);

  const resetGeneration = useCallback(() => {
    generationRef.current += 1;
    startedKinds.current.clear();
    for (const requests of Object.values(entryRequests.current)) requests.clear();
  }, []);

  const loadKind = useCallback(kind => {
    if (startedKinds.current.has(kind)) return;
    startedKinds.current.add(kind);
    // Opening another tab does not supersede a section still loading.
    return run(appsRef.current.map(({ id: appId }) => ({ kind, appId })));
  }, [run]);

  const refresh = useCallback(() => {
    resetGeneration();
    return loadKind(activeKind);
  }, [resetGeneration, activeKind, loadKind]);

  const retryApp = useCallback((appId) => run([{ kind: activeKind, appId }]), [run, activeKind]);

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
    if (appKey) loadKind(activeKind);
  }, [appKey, activeKind, loadKind]);

  return { lists, refresh, retryApp, refreshPullRequests, onPullRequestMerged };
}
