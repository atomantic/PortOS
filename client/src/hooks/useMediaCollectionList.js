/**
 * `useMediaCollectionList()` → `{ collections, state, error, retry }`: every media collection by name, without its
 * items, read again when one changes.
 */

import { useCallback, useMemo } from 'react';
import { listMediaCollectionSummaries } from '../services/apiImageVideo.js';
import useCoalescedRead from './useCoalescedRead';
import useListResource from './useListResource';
import { useSocketEvent } from './useSocketEvent';

const loadCollections = () => listMediaCollectionSummaries({}, { silent: true });

export default function useMediaCollectionList() {
  const { items, setItems, state, error, retry } = useListResource(loadCollections);
  const collections = useMemo(() => [...items].sort((a, b) => (a.name || '').localeCompare(b.name || '')), [items]);
  const reread = useCoalescedRead(useCallback(async () => {
    const rows = await loadCollections().catch(() => null);
    if (Array.isArray(rows)) setItems(rows);
  }, [setItems]));
  useSocketEvent('media-collection:changed', reread, { reconcile: reread });
  return { collections, state, error, retry };
}
