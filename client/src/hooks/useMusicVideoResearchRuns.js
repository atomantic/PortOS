// Shared, push-updated list of active Music Video photo research runs, read once per open project.

import { createContext, useContext, useEffect, useState } from 'react';
import { subscribeSocketEvent } from './useSocketEvent';
import { getMusicVideoResearchRuns } from '../services/apiMusicVideoStories.js';

// One entry per project with a mounted research form: a single GET lists every active run for the
// project, and `music-video:research-seed` events keep it current (push, not poll). The entry is
// dropped with its last subscriber so a later visit re-reads the server.
const stores = new Map();
const NONE = Object.freeze([]);

/** Mounted once per open project; research forms outside it (isolated renders) read no run list. */
export const ResearchRunsScope = createContext(null);

const publish = (store) => {
  store.snapshot = [...store.runs.values()];
  store.listeners.forEach((listener) => listener(store.snapshot));
};

function openStore(projectId) {
  const store = { runs: new Map(), touched: new Set(), listeners: new Set(), snapshot: NONE, stop: null };
  // Events win over the response: a run that started or ended while the GET was in flight is newer.
  const stopSocket = subscribeSocketEvent('music-video:research-seed', (event) => {
    if (event?.projectId !== projectId || !event.runId) return;
    store.touched.add(event.runId);
    if (event.status === 'running') store.runs.set(event.runId, { runId: event.runId, sceneId: event.sceneId, cameoId: event.cameoId, status: 'running' });
    else store.runs.delete(event.runId);
    publish(store);
  });
  let closed = false;
  getMusicVideoResearchRuns(projectId, { silent: true }).then((result) => {
    if (closed) return;
    for (const run of Array.isArray(result?.runs) ? result.runs : []) {
      if (run?.runId && !store.touched.has(run.runId)) store.runs.set(run.runId, run);
    }
    publish(store);
  }).catch(() => {});
  store.stop = () => { closed = true; stopSocket(); };
  return store;
}

/** Active research runs for the open Music Video project, shared by every research form beneath its scope. */
export default function useMusicVideoResearchRuns(projectId) {
  const scoped = useContext(ResearchRunsScope) === projectId;
  const [runs, setRuns] = useState(() => stores.get(projectId)?.snapshot ?? NONE);
  useEffect(() => {
    if (!scoped || !projectId) return undefined;
    let store = stores.get(projectId);
    if (!store) { store = openStore(projectId); stores.set(projectId, store); }
    store.listeners.add(setRuns);
    setRuns(store.snapshot);
    return () => {
      store.listeners.delete(setRuns);
      if (store.listeners.size === 0) { store.stop(); if (stores.get(projectId) === store) stores.delete(projectId); }
    };
  }, [scoped, projectId]);
  return scoped ? runs : NONE;
}
