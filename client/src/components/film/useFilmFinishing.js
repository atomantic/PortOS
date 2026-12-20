// Persist the active draft version's film look and per-shot finishing effects, one save at a time.

import { useCallback, useState } from 'react';
import useDraftSlotSave from './useDraftSlotSave.js';
import { isFilmLookNeutral, normalizeFilmLook } from '../../lib/filmLook.js';
import { cleanShotFinishing } from '../../../../server/lib/film/shotFinishing.js';
import { isDefaultFrame, normalizeFrame } from '../../../../server/lib/film/filmFrame.js';
import { saveWritersRoomFinishing } from '../../services/apiWritersRoom';

const EMPTY_SHOTS = {};

function applyShotPatch(shots, sceneId, patch) {
  const cleaned = cleanShotFinishing({ ...shots[sceneId], ...patch });
  const next = { ...shots };
  if (cleaned) next[sceneId] = cleaned;
  else delete next[sceneId];
  return next;
}

export default function useFilmFinishing({ work, onChange, onConflict }) {
  const draftId = work.activeDraftVersionId;
  const stored = work.drafts?.find((draft) => draft.id === draftId)?.finishing;
  const serverLook = stored?.filmLook ?? null;
  const serverFrame = normalizeFrame(stored?.frame);
  const serverShots = stored?.shots && typeof stored.shots === 'object' ? stored.shots : EMPTY_SHOTS;

  // `liveLook` updates on every slider drag; `pending` holds the latest committed payload in flight.
  const [liveLook, setLiveLook] = useState(undefined);
  const { pending, inFlight, commit: commitSlot, retry, error } = useDraftSlotSave({
    work, draftId, slot: 'finishing', baseRevision: stored?.revision, label: 'Finishing', onChange, onConflict,
    onSettled: () => setLiveLook(undefined),
    save: ({ draftId: id, body, baseRevision }) => saveWritersRoomFinishing(
      work.id, id, { filmLook: body.filmLook, frame: isDefaultFrame(body.frame) ? undefined : body.frame, shots: body.shots, baseRevision }, { silent: true },
    ),
  });

  const commit = (transform) => {
    setLiveLook(undefined);
    commitSlot(transform, { base: { filmLook: serverLook, frame: serverFrame, shots: serverShots } });
  };

  const setFilmLookLocal = useCallback((nextLook) => {
    const normalized = nextLook ? normalizeFilmLook(nextLook) : null;
    setLiveLook(normalized && !isFilmLookNeutral(normalized) ? normalized : null);
  }, []);

  const saveFilmLook = useCallback((nextLook) => {
    const normalized = nextLook ? normalizeFilmLook(nextLook) : null;
    const cleaned = normalized && !isFilmLookNeutral(normalized) ? normalized : null;
    commit((state) => ({ ...state, filmLook: cleaned }));
  }, [commit]);

  const saveFrame = useCallback((nextFrame) => {
    const frame = normalizeFrame(nextFrame);
    commit((state) => (isDefaultFrame(state.frame) && isDefaultFrame(frame) ? state : { ...state, frame }));
  }, [commit]);

  const patchShot = useCallback((sceneId, patch) => {
    commit((state) => ({ ...state, shots: applyShotPatch(state.shots, sceneId, patch) }));
  }, [commit]);

  const activeLook = liveLook !== undefined ? liveLook : (pending ? pending.filmLook : serverLook);
  const activeShots = pending ? pending.shots : serverShots;

  return {
    filmLook: activeLook,
    shots: activeShots,
    frame: normalizeFrame(pending ? pending.frame : serverFrame),
    available: Boolean(draftId),
    busy: pending !== null,
    inFlight,
    error,
    retry,
    setFilmLookLocal,
    saveFilmLook,
    saveFrame,
    patchShot,
  };
}
