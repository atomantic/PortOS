import { useCallback, useMemo, useRef, useState } from 'react';
import { LayoutGrid, Check } from '../icons';
import { resolveMoodBoardPin } from './mediaDetail.js';
import toast from '../ui/Toast';
import CollectionPickerShell from './CollectionPickerShell';
import { listMoodBoardPins, createMoodBoard, addMoodBoardItem, removeMoodBoardItem } from '../../services/apiMoodBoard.js';

// Self-contained "Pin to mood board" popover button, the mood-board sibling of
// AddToCollectionMenu (issue #1455, follow-up to #911). It reuses the shared
// CollectionPickerShell with the mood-board API injected as the data source, so
// the popover positioning / search / inline-create plumbing isn't duplicated.
//
// `item` is the normalized MediaCard shape: `item.previewUrl` is a renderable
// thumbnail URL (or null), and `item.key` is usually a `<kind>:<ref>` media-key
// (e.g. `image:foo.png`, `video:job-123`) — but NOT always: the lightbox is
// also used for synthetic items keyed `canon-sheet:…` that the server's
// media-key validator rejects. So we pin a real mediaKey only when the key is
// a valid `image:`/`video:` media-key (for source linkage + dedup), and fall
// back to an imageUrl-only pin otherwise — keying membership on whichever
// identifier we sent. The button hides only when NEITHER a valid media-key
// NOR a renderable thumbnail is available (nothing to pin).
//
// Pinning the same asset again removes it (toggle), matching the collection
// menu's behavior.

const SIZES = {
  sm: { button: 'shrink-0 min-h-[44px] min-w-[44px] px-1.5 py-1 text-[10px]', icon: 'w-3 h-3' },
  md: { button: 'shrink-0 min-h-[44px] min-w-[44px] px-2 py-1.5 text-xs', icon: 'w-3.5 h-3.5' },
  // See AddToCollectionMenu — the card file-row stretches this trigger to the
  // cell instead of reserving a 44px minimum that wraps the row.
  fill: { button: 'h-full w-full min-w-0 min-h-[44px] px-0 py-1 text-[10px]', icon: 'w-3.5 h-3.5' },
};

const boardName = (board) => board.name;

// Rows are `{ id, name, pinnedItemId }`: the server finds the board item this asset is pinned as —
// by mediaKey when we have a real one, else by the imageUrl we pinned it under — so the menu never
// downloads the boards' items.
export default function PinToMoodBoardMenu({ item, size = 'sm', open: openProp, onOpenChange, anchorRef: externalAnchorRef, hideTrigger = false }) {
  const [innerOpen, setInnerOpen] = useState(false);
  const open = openProp ?? innerOpen;
  const setOpen = useCallback((next) => {
    const value = typeof next === 'function' ? next(open) : next;
    if (onOpenChange) onOpenChange(value);
    else setInnerOpen(value);
  }, [onOpenChange, open]);
  const [busyId, setBusyId] = useState(null);
  const triggerRef = useRef(null);
  const pickerAnchorRef = externalAnchorRef || triggerRef;

  const { mediaKey = null, thumbUrl = null } = resolveMoodBoardPin(item) ?? {};
  // The board item payload: a real media-key for source linkage + dedup when we
  // have one, plus the thumbnail as imageUrl so the board renders directly (and
  // so a video pin shows a frame its key can't resolve). Built once so the
  // toggle + create-and-pin paths can't drift. Null when there's nothing to pin.
  // A clip is pinned by its file name, as the board's own video picker does, so it plays there.
  const clipFile = item?.kind === 'video' && /\.\w+$/.test(item.filename || '') ? item.filename : null;
  const pinPayload = useMemo(() => {
    if (!mediaKey && !thumbUrl) return null;
    const payload = clipFile ? { type: 'video', mediaKey: `video:${clipFile}` } : { type: 'image' };
    if (mediaKey && !clipFile) payload.mediaKey = mediaKey;
    if (thumbUrl) payload.imageUrl = thumbUrl;
    const promptText = typeof item?.prompt === 'string' && item.prompt !== '(no prompt)' ? item.prompt.trim() : '';
    const captionText = typeof item?.caption === 'string' ? item.caption.trim() : '';
    const effectiveCaption = captionText || promptText || null;
    if (promptText) payload.prompt = promptText;
    if (effectiveCaption) payload.caption = effectiveCaption;
    return payload;
  }, [clipFile, mediaKey, thumbUrl, item?.prompt, item?.caption]);
  // The identifiers membership/dedup keys on (mirror the payload). A clip goes by its poster, which also
  // finds the still that older versions pinned under `video:<id>`.
  const pinKey = useMemo(() => ({ mediaKey: clipFile ? (thumbUrl ? null : `video:${clipFile}`) : mediaKey, imageUrl: thumbUrl }), [clipFile, mediaKey, thumbUrl]);

  const handleToggleOpen = (e) => {
    e.stopPropagation();
    setOpen((prev) => !prev);
  };

  // Re-read the rows whenever the asset's identity changes, since `pinnedItemId` is per asset.
  const loadBoardPins = useCallback((options) => listMoodBoardPins(pinKey, options), [pinKey]);

  const handleTogglePin = useCallback(async (board, updateBoards) => {
    setBusyId(board.id);
    if (board.pinnedItemId) {
      const updated = await removeMoodBoardItem(board.id, board.pinnedItemId, { silent: true }).catch((err) => {
        toast.error(err?.message || 'Unpin failed');
        return null;
      });
      setBusyId(null);
      if (!updated) return;
      updateBoards((prev) => (prev || []).map((b) => (b.id === board.id ? { ...b, pinnedItemId: null } : b)));
      toast.success(`Removed from ${board.name}`);
      return;
    }
    const created = await addMoodBoardItem(board.id, pinPayload, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Pin failed');
      return null;
    });
    setBusyId(null);
    if (!created) return;
    // The add endpoint returns the new item — record its id so the checkmark flips without a refetch.
    updateBoards((prev) => (prev || []).map((b) => (b.id === board.id ? { ...b, pinnedItemId: created.id } : b)));
    toast.success(`Pinned to ${board.name}`);
  }, [pinPayload]);

  const renderItem = (board, { updateCollections }) => {
    const pinned = !!board.pinnedItemId;
    return (
      <button
        type="button"
        disabled={busyId === board.id}
        onClick={() => handleTogglePin(board, updateCollections)}
        className="w-full min-h-[44px] flex items-center justify-between gap-2 px-2 py-1.5 text-left text-[12px] text-gray-200 hover:bg-port-border rounded disabled:opacity-50"
        aria-pressed={pinned}
      >
        <span className="break-words min-w-0 flex-1">{board.name}</span>
        {pinned && <Check className="w-3.5 h-3.5 text-port-success shrink-0" />}
      </button>
    );
  };

  const handleCreated = useCallback(async (created, { addToCollectionsState }) => {
    // Creating a board from this popover means "pin the current item to the new
    // board." Surface the pin failure separately so the user still learns the
    // board exists if only the auto-pin failed.
    let pinError = null;
    const pinnedItem = await addMoodBoardItem(created.id, pinPayload, { silent: true }).catch((err) => {
      pinError = err;
      return null;
    });
    addToCollectionsState((prev) => ([...(prev || []), { id: created.id, name: created.name, pinnedItemId: pinnedItem?.id ?? null }]));
    if (pinError) {
      toast.error(`Created "${created.name}" but failed to pin: ${pinError.message}`);
    } else {
      toast.success(`Pinned to ${created.name}`);
    }
  }, [pinPayload]);

  // Nothing pinnable (no valid media-key and no renderable thumbnail) — hide the
  // button rather than render a control that would 400 on click.
  if (!pinPayload) return null;

  const sizeCls = SIZES[size] || SIZES.sm;

  return (
    <>
      {!hideTrigger && (
        <button
          ref={triggerRef}
          type="button"
          onClick={handleToggleOpen}
          className={`port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${sizeCls.button} bg-port-border hover:bg-port-border/70 text-white rounded flex items-center justify-center`}
          title="Pin to mood board" aria-label="Pin to mood board"
          aria-expanded={open}
        >
          <LayoutGrid className={sizeCls.icon} />
        </button>
      )}
      <CollectionPickerShell
        anchorRef={pickerAnchorRef}
        open={open}
        onClose={() => setOpen(false)}
        title="Mood boards"
        width={240}
        minWidth={180}
        emptyMessage="No mood boards yet — create one below."
        newCollectionPlaceholder="New board name"
        createTitle="Create and pin"
        searchPlaceholder="Search boards…"
        noun="mood board"
        renderItem={renderItem}
        onCreated={handleCreated}
        loadItems={loadBoardPins}
        createItem={createMoodBoard}
        getSortLabel={boardName}
      />
    </>
  );
}
