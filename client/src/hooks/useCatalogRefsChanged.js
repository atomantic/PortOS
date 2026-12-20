// Calls `onChanged` when an ingredient is linked to or unlinked from the one host record (refKind, refId).

import { useEffect, useRef } from 'react';
import { subscribeSocketEvent } from './useSocketEvent';

export default function useCatalogRefsChanged(refKind, refId, enabled, onChanged) {
  const handler = useRef(onChanged);
  handler.current = onChanged;
  useEffect(() => {
    if (!enabled || !refId) return undefined;
    return subscribeSocketEvent('catalog:refs-changed', (event) => {
      if (event?.refKind === refKind && event?.refId === refId) handler.current();
    });
  }, [refKind, refId, enabled]);
}
