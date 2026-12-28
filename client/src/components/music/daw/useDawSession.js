/**
 * useDawSession — one DAW session with undo/redo, revision-checked debounced
 * autosave, live socket sync (`daw:changed`), and non-destructive conflict recovery.
 *
 * Every edit goes through `edit(change)` (a function of the session or a
 * partial session) and lands in the undo history. Saves are serialized and carry
 * `expectedRevision` so concurrent external edits never get silently clobbered.
 * Clean remote updates are adopted via `replace(session)` onto the local undo
 * history (reversible with ⌘Z); conflicting edits surface `conflict` with
 * `loadLatest()` and `overwriteWithMine()`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import useMounted from '../../../hooks/useMounted';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import { getDawSession, patchDawSession } from '../../../services/apiDaw.js';
import { emptyHistory, pushHistory, redoHistory, rewriteHistory, sessionPatch, undoHistory } from './dawArrangement.js';

export const AUTOSAVE_DELAY_MS = 700;

const knownRevision = (record) => (Number.isInteger(record?.revision) && record.revision >= 1 ? record.revision : null);

export default function useDawSession(id) {
  const [load, setLoad] = useState({ id: id ?? null, status: id ? 'loading' : 'idle', error: '' });
  const [history, setHistory] = useState(null);
  const [save, setSave] = useState({ status: 'saved', error: '' });
  const [conflict, setConflict] = useState(null);
  const [lastExternalEdit, setLastExternalEdit] = useState(null);

  const mountedRef = useMounted();
  const activeIdRef = useRef(id ?? null);
  activeIdRef.current = id ?? null;
  const saveRef = useRef(save);
  saveRef.current = save;
  const conflictRef = useRef(conflict);
  conflictRef.current = conflict;

  const pendingRef = useRef(null);
  const drainRef = useRef(null);
  const timerRef = useRef(null);
  // A state adopted from the server (load, import, live socket update) is already saved.
  const quietRef = useRef(null);
  // Authoritative server revision for the open session; independent of undo/redo snapshots.
  const revisionRef = useRef(null);
  // Remote change broadcast that arrived while our own PATCH was in flight.
  const deferredRemoteRef = useRef(null);
  // Generation counter discarding superseded remote fetches or session switches.
  const syncGenRef = useRef(0);
  const [attempt, setAttempt] = useState(0);

  const present = history?.present ?? null;
  const presentRef = useRef(present);
  presentRef.current = present;

  const enterConflict = useCallback(({ revision = null, lastExternalEdit: externalEdit = null } = {}) => {
    clearTimeout(timerRef.current);
    timerRef.current = null;
    const next = {
      revision: revision ?? conflictRef.current?.revision ?? null,
      lastExternalEdit: externalEdit ?? conflictRef.current?.lastExternalEdit ?? null,
      resolving: false,
    };
    conflictRef.current = next;
    setConflict(next);
    setSave({ status: 'conflict', error: 'Project changed elsewhere while you had unsaved edits' });
  }, []);

  const replace = useCallback((session) => {
    const rev = knownRevision(session);
    if (rev !== null) revisionRef.current = rev;
    setLastExternalEdit(session?.lastExternalEdit ?? null);
    quietRef.current = session;
    setHistory((prior) => {
      if (!prior) return emptyHistory(session);
      // Trust is one-way on the server, so an undo step must not show the source as inert again.
      const current = session?.importedCodeInert === false
        ? rewriteHistory(prior, (step) => (step.importedCodeInert ? { ...step, importedCodeInert: false } : step))
        : prior;
      if (
        rev !== null
        && current.present?.id === session?.id
        && current.present?.revision === rev
        && current.present?.updatedAt === session?.updatedAt
      ) {
        return { ...current, present: session };
      }
      return pushHistory(current, session);
    });
  }, []);

  const syncRemote = useCallback(async (targetId, { checkOnlyIfDirty = false } = {}) => {
    if (!targetId || activeIdRef.current !== targetId) return;
    const gen = ++syncGenRef.current;
    try {
      const fresh = await getDawSession(targetId, { silent: true });
      if (!mountedRef.current || activeIdRef.current !== targetId || syncGenRef.current !== gen) return;
      const freshRev = knownRevision(fresh);
      if (freshRev !== null && revisionRef.current !== null && freshRev <= revisionRef.current) return;
      const dirty = Boolean(
        pendingRef.current || drainRef.current || timerRef.current
        || saveRef.current.status === 'dirty' || saveRef.current.status === 'error' || conflictRef.current,
      );
      if (dirty) {
        if (checkOnlyIfDirty && freshRev === null) return;
        enterConflict({ revision: freshRev, lastExternalEdit: fresh.lastExternalEdit ?? null });
        return;
      }
      conflictRef.current = null;
      setConflict(null);
      setSave({ status: 'saved', error: '' });
      replace(fresh);
    } catch (err) {
      if (!mountedRef.current || activeIdRef.current !== targetId || syncGenRef.current !== gen) return;
      if (err?.status === 404 && !pendingRef.current && !drainRef.current) {
        setHistory(null);
        conflictRef.current = null;
        setConflict(null);
        setLastExternalEdit(null);
        setLoad({ id: targetId, status: 'missing', error: '' });
        setSave({ status: 'saved', error: '' });
      }
    }
  }, [enterConflict, mountedRef, replace]);

  const processRemoteEvent = useCallback((payload) => {
    if (!payload || payload.id !== activeIdRef.current) return;
    const targetId = payload.id;
    if (payload.deleted) {
      const dirty = Boolean(pendingRef.current || drainRef.current || timerRef.current);
      if (!dirty) {
        setHistory(null);
        conflictRef.current = null;
        setConflict(null);
        setLastExternalEdit(null);
        setLoad({ id: targetId, status: 'missing', error: '' });
        setSave({ status: 'saved', error: '' });
      } else {
        clearTimeout(timerRef.current);
        timerRef.current = null;
        setSave({ status: 'error', error: 'This project was deleted elsewhere.' });
      }
      return;
    }
    const remoteRev = knownRevision(payload);
    if (remoteRev !== null && revisionRef.current !== null && remoteRev <= revisionRef.current) return;
    if (drainRef.current) {
      const prev = deferredRemoteRef.current;
      const prevRev = knownRevision(prev);
      if (!prev || remoteRev === null || prevRev === null || remoteRev >= prevRev) {
        deferredRemoteRef.current = payload;
      }
      return;
    }
    const dirty = Boolean(
      pendingRef.current || timerRef.current
      || saveRef.current.status === 'dirty' || saveRef.current.status === 'error' || conflictRef.current,
    );
    if (dirty) {
      if (remoteRev !== null || revisionRef.current === null) {
        enterConflict({ revision: remoteRev, lastExternalEdit: payload.lastExternalEdit ?? null });
      } else {
        syncRemote(targetId, { checkOnlyIfDirty: true });
      }
      return;
    }
    syncRemote(targetId);
  }, [enterConflict, syncRemote]);

  useEffect(() => {
    syncGenRef.current += 1;
    deferredRemoteRef.current = null;
    revisionRef.current = null;
    conflictRef.current = null;
    setConflict(null);
    setLastExternalEdit(null);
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
        revisionRef.current = knownRevision(session);
        setLastExternalEdit(session.lastExternalEdit ?? null);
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
      while (pendingRef.current && !conflictRef.current) {
        const { sessionId, session } = pendingRef.current;
        pendingRef.current = null;
        if (mountedRef.current) setSave({ status: 'saving', error: '' });
        try {
          const patchBody = {
            ...sessionPatch(session),
            ...(revisionRef.current !== null && activeIdRef.current === sessionId ? { expectedRevision: revisionRef.current } : {}),
          };
          const saved = await patchDawSession(sessionId, patchBody, { silent: true });
          if (activeIdRef.current === sessionId) {
            const nextRev = knownRevision(saved);
            if (nextRev !== null) revisionRef.current = nextRev;
            if (mountedRef.current) {
              setLastExternalEdit(saved?.lastExternalEdit ?? null);
              if (!pendingRef.current) setSave({ status: 'saved', error: '' });
            }
          }
        } catch (err) {
          // Keep the unsaved state queued unless a newer edit replaced it; Retry or conflict resolution sends it.
          pendingRef.current ??= { sessionId, session };
          if (err?.status === 409 && err?.code === 'REVISION_CONFLICT' && activeIdRef.current === sessionId) {
            const deferred = deferredRemoteRef.current;
            deferredRemoteRef.current = null;
            const currentRev = Number.isInteger(err.context?.revision) && err.context.revision >= 1
              ? err.context.revision
              : knownRevision(deferred);
            if (mountedRef.current) {
              enterConflict({ revision: currentRev, lastExternalEdit: deferred?.lastExternalEdit ?? null });
            }
          } else if (mountedRef.current) {
            setSave({ status: 'error', error: err?.message || 'Could not save the session' });
          }
          throw err;
        }
      }
    })().finally(() => {
      drainRef.current = null;
      const deferred = deferredRemoteRef.current;
      deferredRemoteRef.current = null;
      if (deferred && mountedRef.current && !conflictRef.current) {
        processRemoteEvent(deferred);
      }
    });
    return drainRef.current;
  }, [enterConflict, mountedRef, processRemoteEvent]);

  const schedule = useCallback((session) => {
    pendingRef.current = { sessionId: session.id, session };
    if (conflictRef.current) {
      setSave({ status: 'conflict', error: 'Project changed elsewhere while you had unsaved edits' });
      return;
    }
    setSave((prev) => (prev.status === 'error' ? prev : { status: 'dirty', error: '' }));
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      drain().catch(() => {});
    }, AUTOSAVE_DELAY_MS);
  }, [drain]);

  // Leaving the session sends its last edit rather than dropping it, unless a conflict awaits user choice.
  // A failed save leaves no timer but keeps the edit queued, so drain whenever something is pending.
  useEffect(() => () => {
    clearTimeout(timerRef.current);
    timerRef.current = null;
    if (pendingRef.current && !conflictRef.current) drain().catch(() => {});
  }, [id, drain]);

  useEffect(() => {
    if (!present) return;
    // Skip only the adoption itself: undoing back to that state later must still save.
    if (present === quietRef.current) {
      quietRef.current = null;
      return;
    }
    schedule(present);
  }, [present, schedule]);

  useSocketEvent('daw:changed', processRemoteEvent, {
    enabled: Boolean(id),
    reconcile: () => {
      if (id) syncRemote(id, { checkOnlyIfDirty: true });
    },
  });

  const edit = useCallback((change) => setHistory((current) => {
    if (!current) return current;
    const next = typeof change === 'function' ? change(current.present) : { ...current.present, ...change };
    return next ? pushHistory(current, next) : current;
  }), []);

  const loadLatest = useCallback(async () => {
    const targetId = activeIdRef.current;
    if (!targetId) return null;
    const gen = ++syncGenRef.current;
    clearTimeout(timerRef.current);
    timerRef.current = null;
    pendingRef.current = null;
    if (conflictRef.current) {
      const next = { ...conflictRef.current, resolving: true };
      conflictRef.current = next;
      setConflict(next);
    }
    try {
      const fresh = await getDawSession(targetId, { silent: true });
      if (!mountedRef.current || activeIdRef.current !== targetId || syncGenRef.current !== gen) return null;
      conflictRef.current = null;
      setConflict(null);
      setSave({ status: 'saved', error: '' });
      replace(fresh);
      return fresh;
    } catch (err) {
      if (!mountedRef.current || activeIdRef.current !== targetId) return null;
      if (err?.status === 404) {
        conflictRef.current = null;
        setConflict(null);
        setHistory(null);
        setLastExternalEdit(null);
        setLoad({ id: targetId, status: 'missing', error: '' });
        return null;
      }
      if (conflictRef.current) {
        const next = { ...conflictRef.current, resolving: false };
        conflictRef.current = next;
        setConflict(next);
      }
      setSave({ status: 'error', error: err?.message || 'Could not load the latest session' });
      throw err;
    }
  }, [mountedRef, replace]);

  const overwriteWithMine = useCallback(async () => {
    const targetId = activeIdRef.current;
    const localSession = pendingRef.current?.session ?? presentRef.current;
    if (!targetId || !localSession) return;
    clearTimeout(timerRef.current);
    timerRef.current = null;
    if (conflictRef.current) {
      const next = { ...conflictRef.current, resolving: true };
      conflictRef.current = next;
      setConflict(next);
    }
    let targetRev = conflictRef.current?.revision ?? null;
    if (targetRev === null) {
      try {
        const fresh = await getDawSession(targetId, { silent: true });
        if (!mountedRef.current || activeIdRef.current !== targetId) return;
        targetRev = knownRevision(fresh);
      } catch (err) {
        if (!mountedRef.current || activeIdRef.current !== targetId) return;
        if (conflictRef.current) {
          const next = { ...conflictRef.current, resolving: false };
          conflictRef.current = next;
          setConflict(next);
        }
        setSave({ status: 'error', error: err?.message || 'Could not resolve the conflict' });
        throw err;
      }
    }
    if (targetRev !== null) revisionRef.current = targetRev;
    conflictRef.current = null;
    setConflict(null);
    pendingRef.current = { sessionId: targetId, session: localSession };
    return drain();
  }, [drain, mountedRef]);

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
    conflict,
    lastExternalEdit,
    loadLatest,
    overwriteWithMine,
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
      deferredRemoteRef.current = null;
      conflictRef.current = null;
      setConflict(null);
      setSave({ status: 'saved', error: '' });
    }, []),
  };
}
