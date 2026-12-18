// Persist the active draft version's soundtrack bindings, one save at a time.

import { useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import { saveWritersRoomSoundtrack } from '../../services/apiWritersRoom';
import { uploadMusicLibraryFile } from '../../services/apiTracks';
import toast from '../ui/Toast';

const EMPTY = [];

export default function useFilmSoundtrack({ work, onChange, onConflict }) {
  const draftId = work.activeDraftVersionId;
  const stored = work.drafts?.find((draft) => draft.id === draftId)?.soundtrack;
  const serverTracks = Array.isArray(stored?.tracks) ? stored.tracks : EMPTY;
  const [pending, setPending] = useState(null);
  const [uploading, setUploading] = useState(false);
  const desired = useRef(null);
  const queued = useRef(null);
  const running = useRef(false);
  const mounted = useMounted();

  // Edits made while a save is in flight coalesce into the next one, so a
  // dragged level never races its own revision.
  const flush = async () => {
    running.current = true;
    // Revisions this run produced, ahead of the next render's `stored`.
    const saved = new Map();
    while (queued.current) {
      const next = queued.current;
      queued.current = null;
      const baseRevision = saved.has(next.draftId) ? saved.get(next.draftId) : next.baseRevision;
      const result = await saveWritersRoomSoundtrack(work.id, next.draftId, { tracks: next.tracks, baseRevision }, { silent: true })
        .catch((err) => {
          if (mounted.current) toast.error(`Soundtrack save failed: ${err.message}`);
          return null;
        });
      if (!result) {
        queued.current = null;
        onConflict?.();
        break;
      }
      saved.set(next.draftId, result.revision);
      // Merge only the bindings: adopting other server fields here would move
      // the prose editor's conflict baseline past text it has not loaded.
      onChange((current) => ({
        ...current,
        drafts: current.drafts.map((draft) => (draft.id === next.draftId ? { ...draft, soundtrack: result } : draft)),
      }));
    }
    running.current = false;
    desired.current = null;
    if (mounted.current) setPending(null);
  };

  const update = (change) => {
    const tracks = change(desired.current ?? serverTracks);
    desired.current = tracks;
    queued.current = { draftId, tracks, baseRevision: stored?.revision ?? null };
    setPending(tracks);
    if (!running.current) flush();
  };

  const bind = (role, filename, label) => update((tracks) => [
    ...tracks.filter((track) => track.role !== role),
    { role, filename, label: label.slice(0, 200), offsetSec: 0, gain: 1, muted: false },
  ]);

  // A finished upload must bind through the latest render's `update`.
  const bindRef = useRef(bind);
  bindRef.current = bind;

  const upload = async (role, file) => {
    setUploading(true);
    const result = await uploadMusicLibraryFile(file, { silent: true }).catch((err) => {
      if (mounted.current) toast.error(`Audio import failed: ${err.message}`);
      return null;
    });
    if (!mounted.current) return;
    setUploading(false);
    if (result) bindRef.current(role, result.filename, file.name);
  };

  return {
    tracks: pending ?? serverTracks,
    available: Boolean(draftId),
    uploading,
    busy: uploading || pending !== null,
    bind,
    upload,
    patch: (role, fields) => update((tracks) => tracks.map((track) => (track.role === role ? { ...track, ...fields } : track))),
    remove: (role) => update((tracks) => tracks.filter((track) => track.role !== role)),
  };
}
