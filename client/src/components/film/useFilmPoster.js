// The film's chosen poster (#25004): a gallery still the library, dashboard and featured cover show instead of the first shot's.
import { useCallback } from 'react';
import toast from '../ui/Toast';
import { updateWritersRoomWork } from '../../services/apiWritersRoom';

/** `setPoster(filename)` saves it on the work; '' clears it. The response is applied locally, so no reload is needed. */
export default function useFilmPoster({ workId, draft }) {
  const { publishMetadata, ownerKeyRef } = draft;
  return useCallback(async (filename) => {
    const startOwner = ownerKeyRef.current;
    const updated = await updateWritersRoomWork(workId, { posterFile: filename }, { silent: true }).catch((err) => {
      toast.error(`Poster save failed: ${err.message}`);
      return null;
    });
    if (publishMetadata(updated, ['posterFile'], startOwner)) toast.success(filename ? 'Poster set' : 'Poster cleared');
  }, [workId, publishMetadata, ownerKeyRef]);
}
