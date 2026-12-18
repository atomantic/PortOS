// Persist the active draft version's film look and per-shot finishing effects, one save at a time.

import { useCallback, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import { isFilmLookNeutral, normalizeFilmLook } from '../../lib/filmLook.js';
import { saveWritersRoomFinishing } from '../../services/apiWritersRoom';
import toast from '../ui/Toast';

const EMPTY_SHOTS = {};

function applyShotPatch(shots, sceneId, patch) {
  const prev = shots[sceneId] || {};
  const merged = { ...prev, ...patch };
  const cleaned = {};
  if (merged.filmLook != null) {
    const normalized = normalizeFilmLook(merged.filmLook);
    if (normalized) cleaned.filmLook = normalized;
  }
  if (merged.transitionIn) cleaned.transitionIn = merged.transitionIn;
  if (merged.transitionOut) cleaned.transitionOut = merged.transitionOut;
  if (merged.wipeIn) cleaned.wipeIn = merged.wipeIn;
  if (merged.wipeOut) cleaned.wipeOut = merged.wipeOut;
  if (merged.cutEffect) cleaned.cutEffect = merged.cutEffect;
  if (Array.isArray(merged.glitches) && merged.glitches.length > 0) cleaned.glitches = merged.glitches;
  const next = { ...shots };
  if (Object.keys(cleaned).length > 0) next[sceneId] = cleaned;
  else delete next[sceneId];
  return next;
}

export default function useFilmFinishing({ work, onChange, onConflict }) {
  const draftId = work.activeDraftVersionId;
  const stored = work.drafts?.find((draft) => draft.id === draftId)?.finishing;
  const serverLook = stored?.filmLook ?? null;
  const serverShots = stored?.shots && typeof stored.shots === 'object' ? stored.shots : EMPTY_SHOTS;

  // `liveLook` updates on every slider drag; `pending` holds the latest committed payload in flight.
  const [liveLook, setLiveLook] = useState(undefined);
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
      const result = await saveWritersRoomFinishing(
        work.id,
        next.draftId,
        { filmLook: next.filmLook, shots: next.shots, baseRevision },
        { silent: true },
      ).catch((err) => {
        if (mounted.current) toast.error(`Finishing save failed: ${err.message}`);
        return null;
      });
      if (!result) {
        queued.current = null;
        onConflict?.();
        break;
      }
      saved.set(next.draftId, result.revision);
      // Merge only `finishing`: adopting other server fields could move the prose conflict baseline.
      onChange((current) => ({
        ...current,
        drafts: current.drafts.map((draft) => (draft.id === next.draftId ? { ...draft, finishing: result } : draft)),
      }));
    }
    running.current = false;
    desired.current = null;
    if (mounted.current) {
      setPending(null);
      setLiveLook(undefined);
    }
  };

  const commit = useCallback((transform) => {
    if (!draftId) return;
    const current = desired.current ?? { filmLook: serverLook, shots: serverShots };
    const next = transform(current);
    desired.current = next;
    queued.current = { draftId, filmLook: next.filmLook, shots: next.shots, baseRevision: stored?.revision ?? null };
    setPending(next);
    setLiveLook(undefined);
    if (!running.current) flushRef.current();
  }, [draftId, serverLook, serverShots, stored?.revision]);

  const setFilmLookLocal = useCallback((nextLook) => {
    const normalized = nextLook ? normalizeFilmLook(nextLook) : null;
    setLiveLook(normalized && !isFilmLookNeutral(normalized) ? normalized : null);
  }, []);

  const saveFilmLook = useCallback((nextLook) => {
    const normalized = nextLook ? normalizeFilmLook(nextLook) : null;
    const cleaned = normalized && !isFilmLookNeutral(normalized) ? normalized : null;
    commit((state) => ({ ...state, filmLook: cleaned }));
  }, [commit]);

  const patchShot = useCallback((sceneId, patch) => {
    commit((state) => ({ ...state, shots: applyShotPatch(state.shots, sceneId, patch) }));
  }, [commit]);

  const activeLook = liveLook !== undefined ? liveLook : (pending ? pending.filmLook : serverLook);
  const activeShots = pending ? pending.shots : serverShots;

  return {
    filmLook: activeLook,
    shots: activeShots,
    available: Boolean(draftId),
    busy: pending !== null,
    setFilmLookLocal,
    saveFilmLook,
    patchShot,
  };
}
