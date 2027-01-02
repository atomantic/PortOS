/**
 * Calls `onRefresh` after a change to one of the linked catalog records (`idsKey`: their ids as a
 * JSON array) and on socket reconcile. Use when: A view reads catalog records it must keep current.
 */

import { useEffect, useRef } from 'react';
import { subscribeSocketEvent, subscribeSocketReconcile } from './useSocketEvent';

export default function useCatalogChangeRefresh(idsKey, onRefresh, enabled = true) {
  // Read through a ref so a new callback never resubscribes and drops a pending refresh.
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;
  useEffect(() => {
    if (!enabled) return undefined;
    const linked = new Set(JSON.parse(idsKey));
    let timer;
    const changed = (event) => {
      if (!linked.has(event?.ingredientId)) return;
      clearTimeout(timer);
      // Catalog notifications precede their transaction commit.
      timer = setTimeout(() => {
        timer = null;
        refreshRef.current();
      }, 1000);
    };
    const stopPrimitiveChanged = subscribeSocketEvent('catalog:primitive-changed', changed);
    const stopAssetsChanged = subscribeSocketEvent('catalog:assets-changed', changed);
    const stopReconcile = subscribeSocketReconcile(() => {
      if (!timer) refreshRef.current();
    });
    return () => {
      clearTimeout(timer);
      stopPrimitiveChanged();
      stopAssetsChanged();
      stopReconcile();
    };
  }, [enabled, idsKey]);
}
