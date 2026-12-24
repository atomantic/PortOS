/**
 * `useRangePick(items, setPicks, active)` → `(item, event)` click handler for a selection kept as a Map of items by key.
 *
 * A click toggles the item. A Shift-click adds every item of the list from the last one clicked to this one. Without
 * that one in the list, or after `active` was off, it is a plain click.
 */

import { useCallback, useEffect, useRef } from 'react';

export default function useRangePick(items, setPicks, active) {
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const lastKey = useRef(null);
  useEffect(() => { if (!active) lastKey.current = null; }, [active]);

  return useCallback((item, event) => {
    const list = itemsRef.current;
    const from = event?.shiftKey ? list.findIndex(({ key }) => key === lastKey.current) : -1;
    const to = list.findIndex(({ key }) => key === item.key);
    lastKey.current = item.key;
    setPicks((picks) => {
      const next = new Map(picks);
      if (from !== -1) for (const each of list.slice(Math.min(from, to), Math.max(from, to) + 1)) next.set(each.key, each);
      else if (!next.delete(item.key)) next.set(item.key, item);
      return next;
    });
  }, [setPicks]);
}
