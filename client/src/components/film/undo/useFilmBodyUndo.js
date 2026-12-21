// Undo stack for the unsaved Film script: the body before each timeline or take edit, cleared whenever the saved baseline moves.
import { useCallback, useEffect, useRef, useState } from 'react';

export const FILM_UNDO_LIMIT = 30;

/**
 * Undo stack for the unsaved Film script. Each entry is the body as it was before a structural edit (timeline cut, split,
 * reorder, add shot, take action). Typing is not recorded: the script editor keeps its own undo while it stays mounted.
 *
 * `baseline` identifies the saved text the stack was built on; any change to it (save, version switch, reload, a render's
 * take replayed onto the buffer) empties the stack so an undo can never drop a take that landed later or resurrect text
 * the server no longer has as its base.
 */
export default function useFilmBodyUndo({ bodyRef, baseline, restore }) {
  const stack = useRef([]);
  const nextId = useRef(0);
  const [count, setCount] = useState(0);
  const latest = useRef({});
  latest.current = { restore };

  const clear = useCallback(() => {
    stack.current = [];
    setCount(0);
  }, []);

  useEffect(() => { clear(); }, [baseline, clear]);

  /** Remember the body before an edit; returns the entry id so a toast can undo exactly that edit. */
  const record = useCallback((label) => {
    nextId.current += 1;
    const entry = { id: nextId.current, label, body: bodyRef.current };
    stack.current = [...stack.current, entry].slice(-FILM_UNDO_LIMIT);
    setCount(stack.current.length);
    return entry.id;
  }, [bodyRef]);

  /** Restore the newest entry (or only the entry `id`, when it is still the newest). Returns whether anything was undone. */
  const undo = useCallback((id) => {
    const top = stack.current.at(-1);
    if (!top || (id !== undefined && top.id !== id)) return false;
    stack.current = stack.current.slice(0, -1);
    setCount(stack.current.length);
    latest.current.restore(top.body);
    return true;
  }, []);

  return { count, record, undo, clear };
}
