/**
 * useDawSession — one DAW session with undo/redo and debounced autosave.
 *
 * Every edit goes through `edit(change)` (a function of the session or a
 * partial session) and lands in the undo history. Saves are serialized: one
 * PATCH is in flight at a time and the newest state is sent next, so a slow
 * save can never overwrite a later edit. `replace(session)` adopts a server
 * result (a track import) as a new undoable state without saving it again.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getDawSession, patchDawSession } from '../../../services/apiDaw.js';
import { emptyHistory, pushHistory, redoHistory, rewriteHistory, sessionPatch, undoHistory } from './dawArrangement.js';

export const AUTOSAVE_DELAY_MS = 700;

export default function useDawSession(id) {
  const [load, setLoad] = useState({ id: id ?? null, status: id ? 'loading' : 'idle', error: '' });
  const [history, setHistory] = useState(null);
  const [save, setSave] = useState({ status: 'saved', error: '' });
  const pendingRef = useRef(null);
  const drainRef = useRef(null);
  const timerRef = useRef(null);
  // A state adopted from the server (load, import) is already saved.
  const quietRef = useRef(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!id) {
      setLoad({ id: null, status: 'idle', error: '' });
      setHistory(null);
      setSave({ status: 'saved', error: '' });
      return undefined;
    }
    let live = true;
    setLoad({ id, status: 'loading', error: '' });
    setHistory(null);
    getDawSession(id, { silent: true })
      .then((session) => {
        if (!live) return;
        quietRef.current = session;
        setHistory(emptyHistory(session));
        setLoad({ id, status: 'ready', error: '' });
        setSave({ status: 'saved', error: '' });
      })
      .catch((err) => {
        if (live) setLoad({ id, status: err?.status === 404 ? 'missing' : 'error', error: err?.message || 'Could not load the DAW session' });
      });
    return () => { live = false; };
  }, [id, attempt]);

  // One drain at a time; callers that must see every edit saved await the same promise.
  const drain = useCallback(() => {
    drainRef.current ??= (async () => {
      while (pendingRef.current) {
        const { sessionId, session } = pendingRef.current;
        pendingRef.current = null;
        setSave({ status: 'saving', error: '' });
        try {
          await patchDawSession(sessionId, sessionPatch(session), { silent: true });
          if (!pendingRef.current) setSave({ status: 'saved', error: '' });
        } catch (err) {
          // Keep the unsaved state queued unless a newer edit replaced it; Retry sends it.
          pendingRef.current ??= { sessionId, session };
          setSave({ status: 'error', error: err?.message || 'Could not save the session' });
          throw err;
        }
      }
    })().finally(() => { drainRef.current = null; });
    return drainRef.current;
  }, []);

  const schedule = useCallback((session) => {
    pendingRef.current = { sessionId: session.id, session };
    setSave((prev) => (prev.status === 'error' ? prev : { status: 'dirty', error: '' }));
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      drain().catch(() => {});
    }, AUTOSAVE_DELAY_MS);
  }, [drain]);

  // Leaving the session sends its last edit rather than dropping it.
  // A failed save leaves no timer but keeps the edit queued, so drain whenever something is pending.
  useEffect(() => () => {
    clearTimeout(timerRef.current);
    timerRef.current = null;
    if (pendingRef.current) drain().catch(() => {});
  }, [id, drain]);

  const present = history?.present ?? null;
  useEffect(() => {
    if (!present) return;
    // Skip only the adoption itself: undoing back to that state later must still save.
    if (present === quietRef.current) {
      quietRef.current = null;
      return;
    }
    schedule(present);
  }, [present, schedule]);

  const edit = useCallback((change) => setHistory((current) => {
    if (!current) return current;
    const next = typeof change === 'function' ? change(current.present) : { ...current.present, ...change };
    return next ? pushHistory(current, next) : current;
  }), []);

  const replace = useCallback((session) => {
    quietRef.current = session;
    setHistory((current) => (current ? pushHistory(current, session) : emptyHistory(session)));
  }, []);

  return {
    load,
    reload: useCallback(() => setAttempt((n) => n + 1), []),
    session: present,
    canUndo: !!history?.past.length,
    canRedo: !!history?.future.length,
    edit,
    replace,
    /** Change every undo step, for a reference that undo must not bring back. Saves like an edit. */
    rewrite: useCallback((change) => setHistory((current) => current && rewriteHistory(current, change)), []),
    undo: useCallback(() => setHistory((current) => current && undoHistory(current)), []),
    redo: useCallback(() => setHistory((current) => current && redoHistory(current)), []),
    save,
    retrySave: useCallback(() => { drain().catch(() => {}); }, [drain]),
    /** Send every pending edit now; rejects when the save fails. */
    flush: useCallback(() => {
      clearTimeout(timerRef.current);
      timerRef.current = null;
      return drain();
    }, [drain]),
    /** Drop queued edits (for example after deleting the active session). */
    discard: useCallback(() => {
      clearTimeout(timerRef.current);
      timerRef.current = null;
      pendingRef.current = null;
      setSave({ status: 'saved', error: '' });
    }, []),
  };
}
