// Persist the active draft version's 3D blocking one save at a time, against its saved screenplay.

import { useRef } from 'react';
import useDraftSlotSave from './useDraftSlotSave.js';
import { blockingChanges } from './undo/blockingChanges.js';
import { saveWritersRoomPreviz } from '../../services/apiFilm';
import { EMPTY_FILM_PREVIZ as EMPTY } from '../../../../server/lib/film/filmPreviz.js';

export default function useFilmPreviz({ work, onChange, ownSave, onConflict, onRecord }) {
  const draftId = work.activeDraftVersionId;
  const draft = work.drafts?.find((item) => item.id === draftId);
  const stored = draft?.previz;
  // Bind each edit to the screenplay it was authored against, including queued saves.
  const contentHash = useRef(null);
  contentHash.current = draft?.contentHash ?? null;
  const { pending, inFlight, commit: commitSlot, whenStored, retry, error } = useDraftSlotSave({
    work, draftId, slot: 'previz', baseRevision: stored?.revision, label: 'Blocking', onChange, ownSave, onConflict,
    save: ({ draftId: id, body, meta, baseRevision, options }) => saveWritersRoomPreviz(
      work.id, id, { previz: body, baseRevision, baseContentHash: meta.baseContentHash }, options,
    ),
  });

  const current = pending ?? (stored ? { cast: stored.cast, shots: stored.shots } : EMPTY);

  /**
   * Apply `transform(previz)` and save the result; edits made while a save runs are sent next, in order. A change made by hand has
   * a `label`: `onRecord({ previz, label, announce })` then lists what it changed for the page's Undo. With `announce` it also
   * shows a message with Undo.
   */
  const commit = (transform, { label, announce = false } = {}) => {
    if (!contentHash.current) return;
    const base = stored ? { cast: stored.cast, shots: stored.shots } : EMPTY;
    let changes = null;
    commitSlot((from) => {
      const next = transform(from);
      if (!next || next === from) return null;
      if (label) changes = blockingChanges(from, next);
      return { cast: next.cast, shots: next.shots };
    }, { base, meta: { baseContentHash: contentHash.current } });
    if (changes) onRecord?.({ previz: changes, label, announce });
  };

  return {
    previz: current,
    available: Boolean(draftId && draft?.contentHash),
    busy: pending !== null,
    inFlight,
    error,
    retry,
    commit,
    versions: { whenStored },
  };
}
