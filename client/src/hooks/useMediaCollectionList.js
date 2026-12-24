/**
 * `useMediaCollectionList(chosenId)` → `{ collections, collectionId, state, error, retry }`: every media collection by
 * name, read again when one changes. `collectionId` is `chosenId`, or '' for all media once that collection is gone.
 */

import { useCallback, useMemo } from 'react';
import { listMediaCollectionSummaries } from '../services/apiImageVideo.js';
import { UNSORTED_ID } from '../lib/unsorted';
import useCoalescedRead from './useCoalescedRead';
import useListResource from './useListResource';
import { useSocketEvent } from './useSocketEvent';

const loadCollections = () => listMediaCollectionSummaries({}, { silent: true });

export default function useMediaCollectionList(chosenId) {
  const { items, setItems, state, error, retry } = useListResource(loadCollections);
  const collections = useMemo(() => [...items].sort((a, b) => (a.name || '').localeCompare(b.name || '')), [items]);
  const reread = useCoalescedRead(useCallback(async () => {
    const rows = await loadCollections().catch(() => null);
    if (Array.isArray(rows)) setItems(rows);
  }, [setItems]));
  useSocketEvent('media-collection:changed', reread, { reconcile: reread });
  const gone = state === 'ready' && chosenId !== UNSORTED_ID && !collections.some((c) => c.id === chosenId);
  return { collections, collectionId: gone ? '' : chosenId, state, error, retry };
}
