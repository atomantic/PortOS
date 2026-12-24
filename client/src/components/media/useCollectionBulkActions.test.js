import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const mockBulkUpdateMediaCollectionItems = vi.fn();
const mockAddMediaCollectionItem = vi.fn();
const mockRemoveMediaCollectionItem = vi.fn();

vi.mock('../../services/apiImageVideo.js', () => ({
  bulkUpdateMediaCollectionItems: (...args) => mockBulkUpdateMediaCollectionItems(...args),
  addMediaCollectionItem: (...args) => mockAddMediaCollectionItem(...args),
  removeMediaCollectionItem: (...args) => mockRemoveMediaCollectionItem(...args),
}));

vi.mock('../../hooks/useBatchImageVerification', () => ({
  default: () => ({ verifying: false, progress: null, run: vi.fn(), cancel: vi.fn() }),
}));

vi.mock('../ui/Toast');

import toast from '../ui/Toast';
import useCollectionBulkActions from './useCollectionBulkActions.js';

const makeItems = (count) => Array.from({ length: count }, (_, i) => ({
  kind: 'image',
  key: `image:item-${i}.png`,
  filename: `item-${i}.png`,
}));

function setupHook({
  selectedItems = makeItems(50),
  pickerMode = null,
  isUnsorted = false,
  collection = { id: 'col-source', name: 'Source', items: [] },
  updateAnnotationsBulk = vi.fn().mockResolvedValue({ ok: true, updatedCount: selectedItems.length, failedCount: 0 }),
} = {}) {
  const setCollection = vi.fn();
  const setSelected = vi.fn();
  const setPickerMode = vi.fn();
  const returningBulkFocus = { current: false };
  const exitSelectMode = vi.fn();
  const refresh = vi.fn().mockResolvedValue(undefined);
  const refreshPage = vi.fn();

  const { result } = renderHook(() => useCollectionBulkActions({
    collection,
    setCollection,
    selectedItems,
    setSelected,
    updateAnnotationsBulk,
    isUnsorted,
    pickerMode,
    setPickerMode,
    returningBulkFocus,
    exitSelectMode,
    refresh,
    refreshPage,
  }));

  return {
    result,
    collection,
    setCollection,
    setSelected,
    setPickerMode,
    returningBulkFocus,
    exitSelectMode,
    refresh,
    refreshPage,
    updateAnnotationsBulk,
  };
}

describe('useCollectionBulkActions — O(1) bulk requests and chunking', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('bulkStar of 50 items issues 1 updateAnnotationsBulk call', async () => {
    const items = makeItems(50);
    const { result, updateAnnotationsBulk } = setupHook({ selectedItems: items });

    await act(async () => {
      await result.current.bulkStar(true);
    });

    expect(updateAnnotationsBulk).toHaveBeenCalledTimes(1);
    expect(updateAnnotationsBulk).toHaveBeenCalledWith(
      items.map((it) => it.key),
      { starred: true },
      { silent: true },
    );
    expect(toast.success).toHaveBeenCalledWith('Favorited 50 items');
  });

  it('bulkRemove of 50 items issues 1 bulk request and never calls single-item delete', async () => {
    const items = makeItems(50);
    mockBulkUpdateMediaCollectionItems.mockResolvedValue({
      collection: { id: 'col-source', name: 'Source', items: [] },
      added: 0,
      removed: 50,
    });
    const { result, setCollection, exitSelectMode } = setupHook({ selectedItems: items });

    await act(async () => {
      await result.current.bulkRemove();
    });

    expect(mockBulkUpdateMediaCollectionItems).toHaveBeenCalledTimes(1);
    expect(mockBulkUpdateMediaCollectionItems).toHaveBeenCalledWith(
      'col-source',
      { remove: items.map((it) => it.key) },
      { silent: true },
    );
    expect(mockRemoveMediaCollectionItem).not.toHaveBeenCalled();
    expect(setCollection).toHaveBeenCalledTimes(1);
    expect(exitSelectMode).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('Removed 50 items from "Source"');
  });

  it('bulkMoveOrCopy copy of 50 items issues 1 bulk request and tallies duplicates from res.added', async () => {
    const items = makeItems(50);
    mockBulkUpdateMediaCollectionItems.mockResolvedValue({
      collection: { id: 'col-target', name: 'Target', items: [] },
      added: 42,
      removed: 0,
    });
    const { result, exitSelectMode } = setupHook({ selectedItems: items, pickerMode: 'copy' });

    await act(async () => {
      await result.current.bulkMoveOrCopy('col-target', 'Target');
    });

    expect(mockBulkUpdateMediaCollectionItems).toHaveBeenCalledTimes(1);
    expect(mockBulkUpdateMediaCollectionItems).toHaveBeenCalledWith(
      'col-target',
      { add: items.map((it) => ({ kind: 'image', ref: it.filename })) },
      { silent: true },
    );
    expect(mockAddMediaCollectionItem).not.toHaveBeenCalled();
    expect(exitSelectMode).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('Copied 42 to "Target" (8 already there)');
  });

  it('adds to a collection without a source, rereads the list and keeps what failed', async () => {
    const items = makeItems(1050);
    mockBulkUpdateMediaCollectionItems
      .mockResolvedValueOnce({ collection: { id: 'col-target' }, added: 990, removed: 0 })
      .mockRejectedValueOnce(new Error('disk full'));
    const { result, setSelected, exitSelectMode, refreshPage } = setupHook({ selectedItems: items, pickerMode: 'copy', collection: null });

    await act(async () => { await result.current.bulkMoveOrCopy('col-target', 'Target'); });

    expect(refreshPage).toHaveBeenCalledTimes(1);
    expect([...setSelected.mock.calls[0][0].keys()]).toEqual(items.slice(1000).map((it) => it.key));
    expect(exitSelectMode).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('Added 990 to "Target" (10 already there); 50 failed: disk full');
  });

  it('bulkMoveOrCopy move of 50 items between real collections issues 2 bulk requests', async () => {
    const items = makeItems(50);
    mockBulkUpdateMediaCollectionItems
      .mockResolvedValueOnce({ collection: { id: 'col-target', name: 'Target', items: [] }, added: 50, removed: 0 })
      .mockResolvedValueOnce({ collection: { id: 'col-source', name: 'Source', items: [] }, added: 0, removed: 50 });
    const { result, exitSelectMode } = setupHook({ selectedItems: items, pickerMode: 'move' });

    await act(async () => {
      await result.current.bulkMoveOrCopy('col-target', 'Target');
    });

    expect(mockBulkUpdateMediaCollectionItems).toHaveBeenCalledTimes(2);
    expect(mockBulkUpdateMediaCollectionItems).toHaveBeenNthCalledWith(
      1,
      'col-target',
      { add: items.map((it) => ({ kind: 'image', ref: it.filename })) },
      { silent: true },
    );
    expect(mockBulkUpdateMediaCollectionItems).toHaveBeenNthCalledWith(
      2,
      'col-source',
      { remove: items.map((it) => it.key) },
      { silent: true },
    );
    expect(exitSelectMode).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('Moved 50 to "Target"');
  });

  it.each([['bulkRemove', null], ['bulkMoveOrCopy', 'copy']])('%s keeps the selection when the request fails', async (action, pickerMode) => {
    const items = makeItems(3);
    mockBulkUpdateMediaCollectionItems.mockRejectedValueOnce(new Error('disk full'));
    const { result, setSelected, exitSelectMode } = setupHook({ selectedItems: items, pickerMode });

    await act(async () => { await result.current[action]('col-target', 'Target'); });

    expect(exitSelectMode).not.toHaveBeenCalled();
    expect([...setSelected.mock.calls[0][0].keys()]).toEqual(items.map((it) => it.key));
  });

  it('chunks >1000 items into batches of 1000 and aggregates counts and partial failures', async () => {
    const items = makeItems(1050);
    mockBulkUpdateMediaCollectionItems
      // Add chunk 1 (1000): 980 added, 20 dupes
      .mockResolvedValueOnce({ collection: { id: 'col-target', name: 'Target', items: [] }, added: 980, removed: 0 })
      // Add chunk 2 (50): fails
      .mockRejectedValueOnce(new Error('target full'))
      // Remove chunk 1 (1000): fails
      .mockRejectedValueOnce(new Error('source locked'));

    const { result, setSelected, exitSelectMode } = setupHook({ selectedItems: items, pickerMode: 'move' });

    await act(async () => {
      await result.current.bulkMoveOrCopy('col-target', 'Target');
    });

    // 2 add chunks + 1 remove chunk (only for the 1000 items that were placed)
    expect(mockBulkUpdateMediaCollectionItems).toHaveBeenCalledTimes(3);
    expect(mockBulkUpdateMediaCollectionItems.mock.calls[0][1].add).toHaveLength(1000);
    expect(mockBulkUpdateMediaCollectionItems.mock.calls[1][1].add).toHaveLength(50);
    expect(mockBulkUpdateMediaCollectionItems.mock.calls[2][1].remove).toHaveLength(1000);
    expect(exitSelectMode).not.toHaveBeenCalled();
    expect(setSelected).toHaveBeenCalledTimes(1);
    // Everything that failed, in either half, stays selected for a retry.
    expect(setSelected.mock.calls[0][0].size).toBe(1050);
    expect(toast.error).toHaveBeenCalledWith(
      'Copied 980 to "Target" (20 already there), but 1000 could not be removed from "Source"; 50 failed to add: target full; source locked',
    );
  });
});
