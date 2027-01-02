import { useCallback, useRef } from 'react';
import { CATALOG_REFRESH_DELAY_MS } from '../../hooks/useCatalogCards';
import useCoalescedRead from '../../hooks/useCoalescedRead';
import { useSocketEvent } from '../../hooks/useSocketEvent';

/** Calls `onChange` once after a burst of catalog item changes, and after a reconnect. */
export default function useCatalogChanges(onChange) {
  const latest = useRef(onChange);
  latest.current = onChange;
  const changed = useCoalescedRead(useCallback(() => latest.current(), []), { delay: CATALOG_REFRESH_DELAY_MS });
  useSocketEvent('catalog:primitive-changed', changed, { reconcile: changed });
}
