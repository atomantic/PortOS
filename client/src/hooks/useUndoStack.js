/**
 * Undo list for an editor that holds its own state: the value before each edit, newest last. Shared by the Film script
 * and the Timeline editor.
 *
 * `record(label, value)` remembers the state from before an edit and returns the entry's id, so a toast can undo exactly
 * that edit. `undo()` hands the newest state to `restore`. `clear()`, or a change of `baseline`, empties the list: call it
 * when the state changed outside the editor, so an undo can never overwrite that change. `applies(value)` refuses the
 * newest entry while it would overwrite something the list does not hold, such as typing; `top` is then null.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export const UNDO_LIMIT = 30;

export default function useUndoStack({ baseline, restore, applies = () => true }) {
  const stack = useRef([]);
  const nextId = useRef(0);
  // What the page shows; the ref answers several calls within one event.
  const [entries, setEntries] = useState([]);
  const latest = useRef({});
  latest.current = { restore, applies };

  const replace = useCallback((next) => {
    stack.current = next;
    setEntries(next);
  }, []);
  const clear = useCallback(() => { if (stack.current.length) replace([]); }, [replace]);

  useEffect(() => { clear(); }, [baseline, clear]);

  const record = useCallback((label, value) => {
    nextId.current += 1;
    replace([...stack.current, { id: nextId.current, label, value }].slice(-UNDO_LIMIT));
    return nextId.current;
  }, [replace]);

  /** Restore the newest entry (or only the entry `id`, when it is still the newest). Returns whether anything was undone. */
  const undo = useCallback((id) => {
    const top = stack.current.at(-1);
    if (!top || (id !== undefined && top.id !== id) || !latest.current.applies(top.value)) return false;
    replace(stack.current.slice(0, -1));
    latest.current.restore(top.value, top.label);
    return true;
  }, [replace]);

  const newest = entries.at(-1);
  return { count: entries.length, label: newest?.label, top: newest && applies(newest.value) ? newest : null, record, undo, clear };
}
