/** Unsaved edits of code files, kept while the page is open, so closing a file, a shot or a drawer loses none. */

import { useSyncExternalStore } from 'react';

const drafts = new Map(); // draftKey → { text, baseRevision }
const listeners = new Set();
const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
const askBeforeLeaving = (event) => { event.preventDefault(); event.returnValue = ''; };

const draftKey = (projectId, path) => `${projectId}/${path}`;

/** Keep `{ text, baseRevision }` for a file, or drop it with null. */
export function setCodeDraft(projectId, path, draft) {
  if (draft) drafts.set(draftKey(projectId, path), draft); else drafts.delete(draftKey(projectId, path));
  if (drafts.size) window.addEventListener('beforeunload', askBeforeLeaving);
  else window.removeEventListener('beforeunload', askBeforeLeaving);
  listeners.forEach((listener) => listener());
}

export const useCodeDraft = (projectId, path) => useSyncExternalStore(subscribe, () => drafts.get(draftKey(projectId, path)) || null);
