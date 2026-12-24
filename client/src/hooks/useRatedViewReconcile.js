/**
 * Keeps a server-filtered Good/Bad view in step with rating changes made after it loaded.
 *
 * A row whose rating changes away from `filter` leaves at once, and the collection is
 * reconciled so counts and cursors catch up; a rating that newly matches (a peer's,
 * or a failed write reverting) reconciles too so the row can join. Only changes since
 * the annotations first loaded count: the server already chose the loaded rows.
 * `keyOf(item)` is the item's annotation key.
 */
import { useEffect, useRef } from 'react';

export default function useRatedViewReconcile({ filter, annotations, loaded, keyOf, items, setItems, reconcile }) {
  const previous = useRef(null);
  const latest = useRef({ items, keyOf, setItems, reconcile });
  latest.current = { items, keyOf, setItems, reconcile };
  useEffect(() => {
    const before = previous.current;
    previous.current = loaded ? annotations : null;
    if (!filter || !loaded || !before || before === annotations) return;
    const { items: rows, keyOf: key, setItems: set, reconcile: refresh } = latest.current;
    const departed = new Set(rows.filter((row) => before[key(row)]?.rating === filter && annotations[key(row)]?.rating !== filter).map((row) => row.id));
    const joined = Object.keys(annotations).some((k) => annotations[k]?.rating === filter && before[k]?.rating !== filter);
    if (departed.size > 0) set((current) => current.filter((row) => !departed.has(row.id)));
    if (departed.size > 0 || joined) refresh();
  }, [filter, annotations, loaded]);
}
