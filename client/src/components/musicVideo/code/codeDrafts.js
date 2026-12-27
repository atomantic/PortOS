/** Unsaved edits of code files, kept while the page is open, so closing a file, a shot or a drawer loses none. */

import { useSyncExternalStore } from 'react';
import { saveMusicVideoShotCodeFile } from '../../../services/apiMusicVideo.js';

const drafts = new Map(); // draftKey → { text, baseRevision }
let keys = []; // of the drafts, a new array only when one comes or goes
const listeners = new Set();
const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
const askBeforeLeaving = (event) => { event.preventDefault(); event.returnValue = ''; };

const draftKey = (projectId, path) => `${projectId}/${path}`;

/** Keep `{ text, baseRevision }` for a file, or drop it with null. */
export function setCodeDraft(projectId, path, draft) {
  if (draft) drafts.set(draftKey(projectId, path), draft); else drafts.delete(draftKey(projectId, path));
  if (drafts.size !== keys.length) keys = [...drafts.keys()];
  if (drafts.size) window.addEventListener('beforeunload', askBeforeLeaving);
  else window.removeEventListener('beforeunload', askBeforeLeaving);
  listeners.forEach((listener) => listener());
}

export const codeDraft = (projectId, path) => drafts.get(draftKey(projectId, path)) || null;
export const useCodeDraft = (projectId, path) => useSyncExternalStore(subscribe, () => codeDraft(projectId, path));

/** The paths of a project's files with unsaved edits. Typing in one of them does not render the caller again. */
export function useUnsavedCode(projectId) {
  const prefix = draftKey(projectId, '');
  return useSyncExternalStore(subscribe, () => keys).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

const savingCounts = new Map(); // draftKey → number of in-flight bulk saves
const savingListeners = new Set();
const subscribeSaving = (listener) => { savingListeners.add(listener); return () => savingListeners.delete(listener); };
const notifySaving = () => { savingListeners.forEach((listener) => listener()); };

function updateSavingCounts(projectId, paths, delta) {
  let changed = false;
  for (const path of paths) {
    const key = draftKey(projectId, path);
    const next = (savingCounts.get(key) || 0) + delta;
    if (next > 0) savingCounts.set(key, next);
    else savingCounts.delete(key);
    changed = true;
  }
  if (changed) notifySaving();
}

export const isCodeDraftSaving = (projectId, path) => (savingCounts.get(draftKey(projectId, path)) || 0) > 0;
export const useIsCodeDraftSaving = (projectId, path) => useSyncExternalStore(subscribeSaving, () => isCodeDraftSaving(projectId, path));

/**
 * Save every listed draft path for a project.
 * Marks all listed paths as saving while in flight so open editors can lock editing.
 * If a draft changes while its save request is in flight, preserves the newer text, rebases its
 * `baseRevision` onto the saved revision, and reports it in `remaining` so callers do not launch
 * a stale render or switch versions over unsaved edits.
 * Throws the first error with `error.failedPath` attached so callers can focus the conflicting file.
 */
export async function saveCodeDrafts(projectId, paths) {
  const uniquePaths = [...new Set(paths)];
  updateSavingCounts(projectId, uniquePaths, 1);
  try {
    for (const path of uniquePaths) {
      const draft = codeDraft(projectId, path);
      if (!draft) continue;
      try {
        const result = await saveMusicVideoShotCodeFile(projectId, { path, content: draft.text, baseRevision: draft.baseRevision }, { silent: true });
        const current = codeDraft(projectId, path);
        if (!current) continue;
        if (current.text === draft.text) {
          setCodeDraft(projectId, path, null);
        } else {
          setCodeDraft(projectId, path, { text: current.text, baseRevision: result?.file?.revision ?? current.baseRevision });
        }
      } catch (err) {
        if (err && typeof err === 'object') err.failedPath = path;
        throw err;
      }
    }
    const remaining = uniquePaths.filter((path) => codeDraft(projectId, path) !== null);
    return { remaining };
  } finally {
    updateSavingCounts(projectId, uniquePaths, -1);
  }
}

// Cross-panel navigation target so review findings or render warnings can open a file at a specific line.
const locations = new Map(); // projectId → { path, line, seq }
let locationSeq = 0;
const locationListeners = new Set();
const subscribeLocations = (listener) => { locationListeners.add(listener); return () => locationListeners.delete(listener); };

export function requestCodeLocation(projectId, path, line = null) {
  if (!projectId || !path) return;
  locationSeq += 1;
  locations.set(projectId, { path, line: Number.isFinite(Number(line)) && Number(line) > 0 ? Math.trunc(Number(line)) : null, seq: locationSeq });
  locationListeners.forEach((listener) => listener());
}

export function clearCodeLocation(projectId) {
  if (!locations.delete(projectId)) return;
  locationListeners.forEach((listener) => listener());
}

export const useCodeLocation = (projectId) => useSyncExternalStore(subscribeLocations, () => (projectId ? locations.get(projectId) || null : null));
