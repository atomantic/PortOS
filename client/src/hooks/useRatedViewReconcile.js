/**
 * Keeps a server-filtered Good/Bad view in step with rating changes made after it loaded.
 *
 * A row whose rating changes away from `filter` leaves at once. The pages and counts
 * are re-read only from confirmed state: after this view's own write settles (the
 * returned `updateAnnotation` wraps `update`), or at once for a change that arrived
 * from elsewhere, such as a peer. A rating that newly matches re-reads so the row can
 * join. Only changes since the annotations first loaded count. `keyOf(item)` is the
 * item's annotation key.
 */
import { useCallback, useEffect, useRef } from 'react';

export default function useRatedViewReconcile({ filter, annotations, loaded, keyOf, items, setItems, reconcile, update }) {
  const previous = useRef(null);
  // Keys with a write of ours in flight: their map changes are optimistic, not confirmed.
  const writing = useRef(new Map());
  const latest = useRef({ filter, items, keyOf, setItems, reconcile, update });
  latest.current = { filter, items, keyOf, setItems, reconcile, update };

  useEffect(() => {
    const before = previous.current;
    previous.current = loaded ? annotations : null;
    if (!filter || !loaded || !before || before === annotations) return;
    const { items: rows, keyOf: key, setItems: set, reconcile: refresh } = latest.current;
    const departed = rows.filter((row) => before[key(row)]?.rating === filter && annotations[key(row)]?.rating !== filter);
    const joined = Object.keys(annotations).filter((k) => annotations[k]?.rating === filter && before[k]?.rating !== filter);
    if (departed.length > 0) {
      const gone = new Set(departed.map((row) => row.id));
      set((current) => current.filter((row) => !gone.has(row.id)));
    }
    const confirmed = [...departed.map(key), ...joined].some((k) => !writing.current.has(k));
    if (confirmed) refresh();
  }, [filter, annotations, loaded]);

  return useCallback(async (key, patch, options) => {
    writing.current.set(key, (writing.current.get(key) || 0) + 1);
    try {
      return await latest.current.update(key, patch, options);
    } finally {
      const left = writing.current.get(key) - 1;
      if (left > 0) writing.current.set(key, left); else writing.current.delete(key);
      // Re-read once the server holds the outcome, whether the write landed or reverted.
      if (latest.current.filter) latest.current.reconcile();
    }
  }, []);
}
