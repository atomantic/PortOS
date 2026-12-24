import { useCallback, useRef, useState } from 'react';
import { FolderPlus, Check } from '../icons';
import toast from '../ui/Toast';
import CollectionPickerShell from './CollectionPickerShell';
import CollectionRowLabel from './CollectionRowLabel';
import { addMediaCollectionItem, listMediaCollectionSummaries, removeMediaCollectionItem } from '../../services/apiImageVideo.js';

// Self-contained popover button used by MediaCard. The popover is portalled
// into <body> by CollectionPickerShell with fixed positioning so it escapes
// the parent grid's `overflow-auto` clip and stacks above the sidebar.
//
// `itemKey` is "<kind>:<ref>" — the same format the server uses for coverKey
// and for the DELETE /items/:key route.
//
// The shell is now shared with BulkTargetPicker (see CollectionPickerShell.jsx).

// Only the trigger button varies by size — popover styling is fixed.
// A collection that holds the item is listed first, so the tick is in view when the menu opens.
const listFirst = (collection) => collection.hasMember === true;

const SIZES = {
  sm: { button: 'shrink-0 min-h-[44px] min-w-[44px] px-1.5 py-1 text-[10px]', icon: 'w-3 h-3' },
  md: { button: 'shrink-0 min-h-[44px] min-w-[44px] px-2 py-1.5 text-xs', icon: 'w-3.5 h-3.5' },
  // MediaCard's file row sizes the trigger to its grid cell. A 44px min-width
  // here is what pushed Delete onto its own line on a five-up render card.
  fill: { button: 'h-full w-full min-w-0 min-h-[44px] px-0 py-1 text-[10px]', icon: 'w-3.5 h-3.5' },
};

export default function AddToCollectionMenu({ item, size = 'sm', open: openProp, onOpenChange, anchorRef: externalAnchorRef, hideTrigger = false }) {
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

  const itemKey = item.key;
  const itemRef = item.kind === 'video' ? item.id : item.filename;

  const handleToggleOpen = (e) => {
    e.stopPropagation();
    setOpen((prev) => !prev);
  };

  // Summaries with a server-computed `hasMember` for this item: the menu never needs the item lists.
  const loadItems = useCallback((options) => listMediaCollectionSummaries({ member: itemKey }, options), [itemKey]);

  const handleToggleMembership = useCallback(async (collection, updateCollections) => {
    const inIt = collection.hasMember === true;
    setBusyId(collection.id);
    const updated = inIt
      ? await removeMediaCollectionItem(collection.id, itemKey, { silent: true }).catch((err) => {
        toast.error(err.message || 'Remove failed');
        return null;
      })
      : await addMediaCollectionItem(collection.id, { kind: item.kind, ref: itemRef }, { silent: true }).catch((err) => {
        toast.error(err.message || 'Add failed');
        return null;
      });
    setBusyId(null);
    if (!updated) return;
    updateCollections((prev) => (prev || []).map((c) => (c.id === collection.id
      ? { ...c, hasMember: !inIt, itemCount: updated.items.length }
      : c)));
    toast.success(inIt ? `Removed from ${collection.name}` : `Added to ${collection.name}`);
  }, [itemKey, itemRef, item.kind]);

  const renderItem = (c, { updateCollections }) => {
    const inIt = c.hasMember === true;
    return (
      <button
        type="button"
        disabled={busyId === c.id}
        onClick={() => handleToggleMembership(c, updateCollections)}
        className="w-full min-h-[44px] flex items-center justify-between gap-2 px-2 py-1.5 text-left text-[12px] text-gray-200 hover:bg-port-border rounded disabled:opacity-50"
        aria-pressed={inIt}
      >
        <CollectionRowLabel name={c.name} />
        {inIt && <Check className="w-3.5 h-3.5 text-port-success shrink-0" />}
      </button>
    );
  };

  const handleCreated = useCallback(async (created, { addToCollectionsState }) => {
    // For this variant of the picker, creating a collection means "add the
    // current item to the new collection." Surface the underlying-add failure
    // separately from the create itself so the user knows the collection
    // exists even if the auto-add failed.
    let addError = null;
    const withItem = await addMediaCollectionItem(created.id, { kind: item.kind, ref: itemRef }, { silent: true }).catch((err) => {
      addError = err;
      return created;
    });
    addToCollectionsState((prev) => ([...(prev || []), {
      id: created.id,
      name: created.name,
      description: created.description,
      itemCount: withItem.items?.length ?? 0,
      hasMember: !addError,
    }]));
    if (addError) {
      toast.error(`Created "${created.name}" but failed to add: ${addError.message}`);
    } else {
      toast.success(`Added to ${created.name}`);
    }
  }, [item.kind, itemRef]);

  const sizeCls = SIZES[size] || SIZES.sm;

  return (
    <>
      {!hideTrigger && (
        <button
          ref={triggerRef}
          type="button"
          onClick={handleToggleOpen}
          className={`port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${sizeCls.button} bg-port-border hover:bg-port-border/70 text-white rounded flex items-center justify-center`}
          title="Add to collection" aria-label="Add to collection"
          aria-expanded={open}
        >
          <FolderPlus className={sizeCls.icon} />
        </button>
      )}
      <CollectionPickerShell
        anchorRef={pickerAnchorRef}
        open={open}
        onClose={() => setOpen(false)}
        title="Collections"
        width={240}
        minWidth={180}
        newCollectionPlaceholder="New collection name"
        createTitle="Create and add"
        loadItems={loadItems}
        listFirst={listFirst}
        renderItem={renderItem}
        onCreated={handleCreated}
      />
    </>
  );
}
