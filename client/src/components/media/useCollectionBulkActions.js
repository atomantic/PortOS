import { useState } from 'react';
import toast from '../ui/Toast';
import { bulkUpdateMediaCollectionItems } from '../../services/apiImageVideo.js';
import useBatchImageVerification from '../../hooks/useBatchImageVerification';
import { DEFAULT_VERIFICATION_PROFILE } from '../../lib/imageVerificationProfiles';
import { MEDIA_COLLECTION_BULK_MAX } from '../../../../server/lib/mediaItemKey.js';

function chunkItems(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

// Without a source `collection` (Media History) a selection can only be added to a collection: leave out
// `setCollection`, `isUnsorted` and `refresh`, and use the 'copy' picker mode.
export default function useCollectionBulkActions({
  collection, setCollection, selectedItems, setSelected, updateAnnotationsBulk, isUnsorted,
  pickerMode, setPickerMode, returningBulkFocus, exitSelectMode, refresh, refreshPage,
}) {
  const [bulkBusy, setBulkBusy] = useState(false);
  const verification = useBatchImageVerification({ onSettled: refreshPage });

  const bulkStar = async (starred) => {
    if (selectedItems.length === 0) return;
    setBulkBusy(true);
    const keys = selectedItems.map((it) => it.key);
    const { updatedCount = 0, failedCount = 0 } = await updateAnnotationsBulk(keys, { starred }, { silent: true });
    setBulkBusy(false);
    const verb = starred ? 'Favorited' : 'Unfavorited';
    if (failedCount === 0) {
      toast.success(`${verb} ${updatedCount} item${updatedCount === 1 ? '' : 's'}`);
    } else if (updatedCount === 0) {
      toast.error(`Failed to ${starred ? 'favorite' : 'unfavorite'} items`);
    } else {
      toast.error(`${verb} ${updatedCount} item${updatedCount === 1 ? '' : 's'}; ${failedCount} failed`);
    }
  };

  // What failed stays selected, so the user can run the action again on exactly those items.
  const settleSelection = (failedItems) => {
    if (failedItems.length) setSelected(new Map(failedItems.map(item => [item.key, item])));
    else exitSelectMode();
  };

  const bulkRemove = async () => {
    if (selectedItems.length === 0) return;
    returningBulkFocus.current = true;
    setBulkBusy(true);
    let lastOk = null;
    const failedItems = [];
    const errors = new Set();
    for (const chunk of chunkItems(selectedItems, MEDIA_COLLECTION_BULK_MAX)) {
      const keys = chunk.map((it) => it.key);
      const res = await bulkUpdateMediaCollectionItems(collection.id, { remove: keys }, { silent: true }).catch((error) => {
        if (!error.toasted) errors.add(error.message);
        return null;
      });
      if (res?.collection) lastOk = res.collection;
      else failedItems.push(...chunk);
    }
    if (lastOk) { setCollection(lastOk); refreshPage(); }
    setBulkBusy(false);
    const failed = failedItems.length;
    settleSelection(failedItems);
    if (failed && errors.size) toast.error(`Removed ${selectedItems.length - failed}; ${failed} failed: ${[...errors].join('; ')}`);
    if (!failed) toast.success(`Removed ${selectedItems.length} item${selectedItems.length === 1 ? '' : 's'} from "${collection.name}"`);
  };

  const bulkVerify = () => {
    const filenames = selectedItems.filter((it) => it.kind === 'image' && it.filename).map((it) => it.filename);
    if (filenames.length === 0) {
      toast.info('No images selected for verification');
      return;
    }
    returningBulkFocus.current = true;
    verification.run(DEFAULT_VERIFICATION_PROFILE, undefined, filenames);
  };

  const bulkMoveOrCopy = async (targetId, targetName) => {
    if (selectedItems.length === 0 || !pickerMode) return;
    const mode = pickerMode;
    returningBulkFocus.current = true;
    setPickerMode(null);
    setBulkBusy(true);
    const placedItems = [];
    const strandedItems = [];
    const errors = new Set();
    let added = 0;
    let dupes = 0;
    for (const chunk of chunkItems(selectedItems, MEDIA_COLLECTION_BULK_MAX)) {
      const addPayload = chunk.map((it) => ({ kind: it.kind, ref: it.kind === 'video' ? it.id : it.filename }));
      const res = await bulkUpdateMediaCollectionItems(targetId, { add: addPayload }, { silent: true }).catch((err) => {
        if (!err.toasted) errors.add(err.message);
        return null;
      });
      if (res) {
        const chunkAdded = res.added ?? 0;
        added += chunkAdded;
        dupes += Math.max(0, chunk.length - chunkAdded);
        placedItems.push(...chunk);
      } else strandedItems.push(...chunk);
    }
    // A move is two writes: add to the target, then remove from here. When the
    // second half fails the items now live in BOTH collections — that is a
    // half-completed move, not a success, so track those keys separately from
    // the add failures and keep them selected for a retry.
    const removeFailedKeys = new Set();
    if (mode === 'move' && placedItems.length > 0) {
      if (isUnsorted) {
        // Source is synthetic — placing items in any real collection takes
        // them out of Unsorted automatically. Just re-derive the view.
        await refresh();
      } else {
        let lastOk = null;
        for (const chunk of chunkItems(placedItems, MEDIA_COLLECTION_BULK_MAX)) {
          const keys = chunk.map((it) => it.key);
          const res = await bulkUpdateMediaCollectionItems(collection.id, { remove: keys }, { silent: true }).catch((error) => {
            if (!error.toasted) errors.add(error.message);
            return null;
          });
          if (res?.collection) lastOk = res.collection;
          else chunk.forEach((it) => removeFailedKeys.add(it.key));
        }
        // The last successful removal carries the authoritative server state,
        // so a partial failure still reconciles the items that did move out.
        if (lastOk) { setCollection(lastOk); refreshPage(); }
      }
    }
    if (!collection && placedItems.length > 0) refreshPage();
    setBulkBusy(false);
    settleSelection([...placedItems.filter(item => removeFailedKeys.has(item.key)), ...strandedItems]);
    const verb = !collection ? 'Added' : mode === 'move' ? (isUnsorted ? 'Filed' : 'Moved') : 'Copied';
    const note = dupes > 0 ? ` (${dupes} already there)` : '';
    const stranded = strandedItems.length;
    const addNote = stranded > 0 ? `; ${stranded} failed to add` : '';
    if (removeFailedKeys.size > 0) {
      // Deliberately says "Copied" — calling a half-completed move a "Move"
      // is the false success this branch exists to prevent.
      if (errors.size) toast.error(`Copied ${added} to "${targetName}"${note}, but ${removeFailedKeys.size} could not be removed from "${collection.name}"${addNote}: ${[...errors].join('; ')}`);
    } else if (stranded > 0) {
      if (errors.size) toast.error(`${verb} ${added} to "${targetName}"${note}; ${stranded} failed: ${[...errors].join('; ')}`);
    } else {
      toast.success(`${verb} ${added} to "${targetName}"${note}`);
    }
  };

  return {
    bulkBusy: bulkBusy || verification.verifying, bulkStar, bulkRemove, bulkVerify, bulkMoveOrCopy,
    verifying: verification.verifying, verifyProgress: verification.progress, cancelVerify: verification.cancel,
  };
}
