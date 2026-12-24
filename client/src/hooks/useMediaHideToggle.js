/**
 * `useMediaHideToggle(onHidden)` → `toggle(item)`, the one hide/unhide action for a gallery image or
 * video, shared by the media cards and the preview lightbox on every page.
 *
 * `onHidden(item, hidden)` runs after the server accepts a change, also for the Undo in the message, so
 * the host can update, drop or read back the row (MediaPreview then opens the neighbor). `toggle`
 * resolves true on success. Use when: A media card or lightbox offering Hide/Unhide.
 */

import { useCallback, useRef } from 'react';
import toast from '../components/ui/Toast';
import { showBoardUndoToast } from '../components/ui/BoardUndoToast';
import { setImageHidden, setVideoHidden } from '../services/apiImageVideo';

export function useMediaHideToggle(onHidden) {
  // Undo can come after the page went on to another list.
  const onHiddenRef = useRef(onHidden);
  onHiddenRef.current = onHidden;
  return useCallback(async (item) => {
    const raw = item?.raw || item;
    const isVideo = item?.kind === 'video';
    const save = async (hidden) => {
      const saved = await (isVideo
        ? setVideoHidden(raw.id, hidden, { silent: true })
        : setImageHidden(raw.filename, hidden, { silent: true })
      ).then(() => true).catch((error) => {
        toast.error(error.message || 'Failed to update visibility');
        return false;
      });
      if (saved) onHiddenRef.current?.(item, hidden);
      return saved;
    };
    const hidden = !(item?.hidden ?? raw?.hidden);
    if (!await save(hidden)) return false;
    showBoardUndoToast(`${isVideo ? 'Video' : 'Image'} ${hidden ? 'hidden' : 'unhidden'}`, () => save(!hidden));
    return true;
  }, []);
}
