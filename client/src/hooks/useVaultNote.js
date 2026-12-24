/**
 * Reads a URL-selected vault note with a sequence guard.
 *
 * Returns `{ note, setNote, loading, error, retry, reload, clear, prime, sequenceRef }` and reports failed reads
 * separately from empty selection. Use when: Brain Notes and Wiki Browse detail panes.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getNote } from '../services/apiNotes.js';

/** Read the note named by the URL, discarding responses from older selections. */
export default function useVaultNote(vaultId, notePath, { onReset, onLoad } = {}) {
  const [loadedNote, setLoadedNote] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const sequenceRef = useRef(0);
  const primedNote = useRef(null);
  const callbacks = useRef({ onReset, onLoad });
  callbacks.current = { onReset, onLoad };

  const clear = useCallback(() => {
    sequenceRef.current += 1;
    setLoadedNote(null);
    setLoading(false);
    setError(false);
    callbacks.current.onReset?.();
  }, []);

  // A create response already has everything needed to open the new editor.
  const prime = useCallback(note => { primedNote.current = note; }, []);

  const retry = useCallback(() => setAttempt(value => value + 1), []);

  // Replaces the open note with the file as it is now. The note stays until that has been read, with `loading` true.
  const reload = useCallback(async () => {
    const sequence = ++sequenceRef.current;
    setLoading(true);
    // A failed read shows its reason in the shared error toast.
    const data = await getNote(vaultId, notePath).catch(() => null);
    if (sequence !== sequenceRef.current) return;
    setLoading(false);
    if (data?.path !== notePath) return;
    setLoadedNote(data);
    callbacks.current.onLoad?.(data);
  }, [vaultId, notePath]);

  useEffect(() => {
    const sequence = ++sequenceRef.current;
    const seed = primedNote.current;
    primedNote.current = null;
    const seeded = vaultId && notePath && seed?.path === notePath;
    setLoadedNote(seeded ? seed : null);
    setError(false);
    setLoading(Boolean(vaultId && notePath && !seeded));
    callbacks.current.onReset?.();
    if (seeded) callbacks.current.onLoad?.(seed, { primed: true });
    else if (vaultId && notePath) {
      getNote(vaultId, notePath, { silent: true }).then(data => {
        if (sequence !== sequenceRef.current) return;
        if (data && !data.error && data.path === notePath) {
          setLoadedNote(data);
          callbacks.current.onLoad?.(data);
        } else setError(true);
        setLoading(false);
      }).catch(() => {
        if (sequence !== sequenceRef.current) return;
        setError(true);
        setLoading(false);
      });
    }
    return () => { ++sequenceRef.current; };
  }, [vaultId, notePath, attempt]);

  const note = loadedNote?.path === notePath ? loadedNote : null;
  return { note, setNote: setLoadedNote, loading, error, retry, reload, clear, prime, sequenceRef };
}
