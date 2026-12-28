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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import useMounted from '../../../hooks/useMounted';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import { sameJsonShape } from '../../../lib/sameJsonShape';
import { getDawSession, patchDawSession } from '../../../services/apiDaw.js';
import { emptyHistory, pushHistory, redoHistory, rewriteHistory, sessionPatch, undoHistory } from './dawArrangement.js';

const AUTOSAVE_DELAY_MS = 700;

const knownRevision = (record) => (Number.isInteger(record?.revision) && record.revision >= 1 ? record.revision : null);
const undoContent = ({ revision: _revision, updatedAt: _updatedAt, lastExternalEdit: _lastExternalEdit, ...content }) => content;

export default function useDawSession(id) {
  const [load, setLoad] = useState({ id: id ?? null, status: id ? 'loading' : 'idle', error: '' });
  const [history, setRenderedHistory] = useState(null);
  const [attempt, setAttempt] = useState(0);
  // Update the ref before React renders so a server response cannot replace an edit
  // in the same batch before the autosave effect sees it.
  const historyRef = useRef(null);
  const setHistory = useCallback((update) => {
    const next = typeof update === 'function' ? update(historyRef.current) : update;
    historyRef.current = next;
    setRenderedHistory(next);
  }, []);
  const [save, setSave] = useState({ status: 'saved', error: '' });
  const [conflict, setConflict] = useState(null);
  const [lastExternalEdit, setLastExternalEdit] = useState(null);

  const mountedRef = useMounted();
  const scope = useMemo(() => ({ id: id ?? null, attempt }), [id, attempt]);
  const activeScopeRef = useRef(scope);
  activeScopeRef.current = scope;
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

  const present = history?.present ?? null;
  const scheduledPresentRef = useRef(null);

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

  const isDirty = useCallback(() => {
    const current = historyRef.current?.present;
    const unscheduled = current && current !== quietRef.current && current !== scheduledPresentRef.current;
    return Boolean(
      unscheduled || pendingRef.current || drainRef.current || timerRef.current
      || saveRef.current.status === 'dirty' || saveRef.current.status === 'error' || conflictRef.current,
    );
  }, []);

  const replace = useCallback((session, rewrite) => {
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
      if (rewrite) return { ...rewriteHistory(current, rewrite), present: session };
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
  }, [setHistory]);

  const syncRemote = useCallback(async (targetId, { checkOnlyIfDirty = false } = {}) => {
    if (!targetId || activeScopeRef.current.id !== targetId) return;
    const gen = ++syncGenRef.current;
    try {
      const fresh = await getDawSession(targetId, { silent: true });
      if (!mountedRef.current || activeScopeRef.current.id !== targetId || syncGenRef.current !== gen) return;
      const freshRev = knownRevision(fresh);
      if (freshRev !== null && revisionRef.current !== null && freshRev <= revisionRef.current) return;
      if (isDirty()) {
        if (checkOnlyIfDirty && freshRev === null) return;
        enterConflict({ revision: freshRev, lastExternalEdit: fresh.lastExternalEdit ?? null });
        return;
      }
      conflictRef.current = null;
      setConflict(null);
      setSave({ status: 'saved', error: '' });
      replace(fresh);
    } catch (err) {
      if (!mountedRef.current || activeScopeRef.current.id !== targetId || syncGenRef.current !== gen) return;
      if (err?.status === 404 && !pendingRef.current && !drainRef.current) {
        setHistory(null);
        conflictRef.current = null;
        setConflict(null);
        setLastExternalEdit(null);
        setLoad({ id: targetId, status: 'missing', error: '' });
        setSave({ status: 'saved', error: '' });
      }
    }
  }, [enterConflict, isDirty, mountedRef, replace, setHistory]);

  // A completed server action (bounce, ingredient, submission, or track merge)
  // already wrote the session. Reconcile it without creating a local edit.
  const syncFromServer = useCallback(async ({ rewrite } = {}) => {
    const currentScope = () => mountedRef.current && activeScopeRef.current === scope;
    if (!scope.id || !currentScope()) return false;
    const fresh = await getDawSession(scope.id, { silent: true }).catch((error) => {
      if (currentScope()) throw error;
      return null;
    });
    if (!currentScope() || !fresh) return false;

    const freshRev = knownRevision(fresh);
    const newer = freshRev === null || revisionRef.current === null || freshRev > revisionRef.current;
    if (isDirty()) {
      const conflictRev = conflictRef.current?.revision ?? null;
      if (newer && (conflictRev === null || freshRev > conflictRev)) {
        enterConflict({ revision: freshRev, lastExternalEdit: fresh.lastExternalEdit ?? null });
      }
      // Keep the draft intact except for references to the track the merge removed.
      if (rewrite) setHistory((current) => current && rewriteHistory(current, rewrite));
    } else if (newer) {
      replace(fresh, rewrite);
    } else if (rewrite) {
      // A socket update may have adopted this revision before the action returned.
      setHistory((current) => {
        if (!current) return current;
        const past = current.past.map(rewrite);
        const previous = past.at(-1);
        // Remove the merge's undo step only if repointing made it identical
        // to the present. A socket update can carry unrelated session changes.
        if (previous && previous !== current.past.at(-1) && sameJsonShape(undoContent(previous), undoContent(current.present))) {
          past.pop();
        }
        return { ...current, past, future: current.future.map(rewrite) };
      });
    }
    return true;
  }, [enterConflict, isDirty, mountedRef, replace, scope, setHistory]);

  const processRemoteEvent = useCallback((payload) => {
    if (!payload || payload.id !== activeScopeRef.current.id) return;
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
    if (isDirty()) {
      if (remoteRev !== null || revisionRef.current === null) {
        enterConflict({ revision: remoteRev, lastExternalEdit: payload.lastExternalEdit ?? null });
      } else {
        syncRemote(targetId, { checkOnlyIfDirty: true });
      }
      return;
    }
    syncRemote(targetId);
  }, [enterConflict, isDirty, setHistory, syncRemote]);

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
  }, [id, attempt, setHistory]);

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
            ...(revisionRef.current !== null && activeScopeRef.current.id === sessionId ? { expectedRevision: revisionRef.current } : {}),
          };
          const saved = await patchDawSession(sessionId, patchBody, { silent: true });
          if (activeScopeRef.current.id === sessionId) {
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
          if (err?.status === 409 && err?.code === 'REVISION_CONFLICT' && activeScopeRef.current.id === sessionId) {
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
    scheduledPresentRef.current = present;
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
  }), [setHistory]);

  const loadLatest = useCallback(async () => {
    const targetId = activeScopeRef.current.id;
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
      if (!mountedRef.current || activeScopeRef.current.id !== targetId || syncGenRef.current !== gen) return null;
      conflictRef.current = null;
      setConflict(null);
      setSave({ status: 'saved', error: '' });
      replace(fresh);
      return fresh;
    } catch (err) {
      if (!mountedRef.current || activeScopeRef.current.id !== targetId) return null;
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
  }, [mountedRef, replace, setHistory]);

  const overwriteWithMine = useCallback(async () => {
    const targetId = activeScopeRef.current.id;
    const localSession = pendingRef.current?.session ?? historyRef.current?.present;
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
        if (!mountedRef.current || activeScopeRef.current.id !== targetId) return;
        targetRev = knownRevision(fresh);
      } catch (err) {
        if (!mountedRef.current || activeScopeRef.current.id !== targetId) return;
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
    syncFromServer,
    undo: useCallback(() => setHistory((current) => current && undoHistory(current)), [setHistory]),
    redo: useCallback(() => setHistory((current) => current && redoHistory(current)), [setHistory]),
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
