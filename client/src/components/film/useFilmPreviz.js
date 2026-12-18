// Persist the active draft version's 3D blocking one save at a time, against its saved screenplay.

import { useCallback, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import { saveWritersRoomPreviz } from '../../services/apiWritersRoom';
import toast from '../ui/Toast';
import { EMPTY_FILM_PREVIZ as EMPTY } from '../../../../server/lib/film/filmPreviz.js';

export default function useFilmPreviz({ work, onChange, onConflict }) {
  const draftId = work.activeDraftVersionId;
  const draft = work.drafts?.find((item) => item.id === draftId);
  const stored = draft?.previz;
  // Bind each edit to the screenplay it was authored against, including queued saves.
  const contentHash = useRef(null);
  contentHash.current = draft?.contentHash ?? null;
  const [pending, setPending] = useState(null);
  const desired = useRef(null);
  const queued = useRef(null);
  const running = useRef(false);
  const mounted = useMounted();

  const flushRef = useRef(null);
  flushRef.current = async () => {
    running.current = true;
    const saved = new Map();
    while (queued.current) {
      const next = queued.current;
      queued.current = null;
      const baseRevision = saved.has(next.draftId) ? saved.get(next.draftId) : next.baseRevision;
      const result = await saveWritersRoomPreviz(
        work.id,
        next.draftId,
        { previz: next.previz, baseRevision, baseContentHash: next.baseContentHash },
        { silent: true },
      ).catch((err) => {
        if (mounted.current) toast.error(`Blocking save failed: ${err.message}`);
        return null;
      });
      if (!result) {
        queued.current = null;
        onConflict?.();
        break;
      }
      saved.set(next.draftId, result.revision);
      // Merge only `previz`: adopting other server fields could move the prose conflict baseline.
      onChange((current) => ({
        ...current,
        drafts: current.drafts.map((item) => (item.id === next.draftId ? { ...item, previz: result } : item)),
      }));
    }
    running.current = false;
    desired.current = null;
    if (mounted.current) setPending(null);
  };

  const current = pending ?? (stored ? { cast: stored.cast, shots: stored.shots } : EMPTY);

  /** Apply `transform(previz)` and save the result; edits made while a save runs are sent next, in order. */
  const commit = useCallback((transform) => {
    if (!draftId || !contentHash.current) return;
    const base = desired.current ?? (stored ? { cast: stored.cast, shots: stored.shots } : EMPTY);
    const next = transform(base);
    if (!next || next === base) return;
    const body = { cast: next.cast, shots: next.shots };
    desired.current = body;
    queued.current = { draftId, previz: body, baseRevision: stored?.revision ?? null, baseContentHash: contentHash.current };
    setPending(body);
    if (!running.current) flushRef.current();
  }, [draftId, stored]);

  return {
    previz: current,
    available: Boolean(draftId && draft?.contentHash),
    busy: pending !== null,
    commit,
  };
}
