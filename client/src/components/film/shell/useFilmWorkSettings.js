// Saves the work's poster and picture style in place: each response is applied locally, so no reload is needed.
import toast from '../../ui/Toast';
import { updateWritersRoomWork } from '../../../services/apiWritersRoom';

export default function useFilmWorkSettings({ workId, draft, mounted, onChange }) {
  // The chosen poster saves at once; '' clears it.
  const setPoster = async (filename) => {
    const startOwner = draft.ownerKeyRef.current;
    const updated = await updateWritersRoomWork(workId, { posterFile: filename }, { silent: true }).catch((err) => {
      toast.error(`Poster save failed: ${err.message}`);
      return null;
    });
    if (draft.publishMetadata(updated, ['posterFile'], startOwner)) toast.success(filename ? 'Poster set' : 'Poster cleared');
  };

  const saveStyle = async (next) => {
    const updated = await updateWritersRoomWork(workId, { imageStyle: next }, { silent: true }).catch((err) => {
      if (mounted.current) toast.error(`Style save failed: ${err.message}`);
      return null;
    });
    if (updated && mounted.current) onChange(previous => ({ ...previous, imageStyle: updated.imageStyle, updatedAt: updated.updatedAt }));
    return updated?.imageStyle;
  };
  return { setPoster, saveStyle };
}
