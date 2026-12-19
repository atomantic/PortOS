// Persist the active draft version's soundtrack bindings, one save at a time.

import { useRef, useState } from 'react';
import useDraftSlotSave from './useDraftSlotSave.js';
import useMounted from '../../hooks/useMounted';
import { saveWritersRoomSoundtrack } from '../../services/apiWritersRoom';
import { uploadMusicLibraryFile } from '../../services/apiTracks';
import toast from '../ui/Toast';

const EMPTY = [];

export default function useFilmSoundtrack({ work, onChange, onConflict }) {
  const draftId = work.activeDraftVersionId;
  const stored = work.drafts?.find((draft) => draft.id === draftId)?.soundtrack;
  const serverTracks = Array.isArray(stored?.tracks) ? stored.tracks : EMPTY;
  const [uploading, setUploading] = useState(false);
  const mounted = useMounted();
  const { pending, commit, retry, error } = useDraftSlotSave({
    work, draftId, slot: 'soundtrack', baseRevision: stored?.revision, label: 'Soundtrack', onChange, onConflict,
    save: ({ draftId: id, body, baseRevision }) => saveWritersRoomSoundtrack(work.id, id, { tracks: body, baseRevision }, { silent: true }),
  });

  const update = (change) => commit(change, { base: serverTracks });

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
    error,
    retry,
    busy: uploading || pending !== null,
    bind,
    upload,
    patch: (role, fields) => update((tracks) => tracks.map((track) => (track.role === role ? { ...track, ...fields } : track))),
    remove: (role) => update((tracks) => tracks.filter((track) => track.role !== role)),
  };
}
