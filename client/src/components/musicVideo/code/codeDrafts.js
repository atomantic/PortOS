/** Unsaved edits of code files, kept while the page is open, so closing a file, a shot or a drawer loses none. */

import { useSyncExternalStore } from 'react';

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
