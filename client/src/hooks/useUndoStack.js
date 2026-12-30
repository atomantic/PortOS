/**
 * Undo list for an editor that holds its own state: the value before each edit, newest last. Shared by the Film script
 * and the Timeline editor.
 *
 * `record(label, value)` remembers the state from before an edit and returns the entry's id, so a toast can undo exactly
 * that edit. `undo()` hands the newest state to `restore`. `clear()`, or a change of `baseline`, empties both lists: call
 * it when the state changed outside the editor, so neither can overwrite that change. `applies(value)` refuses the newest
 * entry while restoring it would overwrite something the lists do not hold, such as typing; `top` is then null.
 *
 * Redo is off unless `capture(value)` is given. `undo` calls it before restoring `value`, and it returns the value that
 * brings the current state back: `redo()` hands that to the same `restore` (third argument true), and `applies` guards
 * it too. A new `record` empties the redo list, so both lists together never hold more than `UNDO_LIMIT` entries.
 * `forgetRedo()` is for a change that records no entry. `announcement` says what the last undo or redo did; its id
 * changes each time, so a live region repeats an identical message.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export const UNDO_LIMIT = 30;

const EMPTY = { done: [], undone: [] };

export default function useUndoStack({ baseline, restore, applies = () => true, capture }) {
  const stacks = useRef(EMPTY);
  const nextId = useRef(0);
  // What the page shows; the ref answers several calls within one event.
  const [shown, setShown] = useState(EMPTY);
  const [announcement, setAnnouncement] = useState({ id: 0, message: '' });
  const latest = useRef({});
  latest.current = { restore, applies, capture };

  const replace = useCallback((done, undone) => {
    stacks.current = { done, undone };
    setShown(stacks.current);
  }, []);
  const clear = useCallback(() => {
    const { done, undone } = stacks.current;
    if (done.length || undone.length) replace([], []);
  }, [replace]);
  const forgetRedo = useCallback(() => {
    if (stacks.current.undone.length) replace(stacks.current.done, []);
  }, [replace]);

  useEffect(() => { clear(); }, [baseline, clear]);

  const record = useCallback((label, value) => {
    nextId.current += 1;
    replace([...stacks.current.done, { id: nextId.current, label, value }].slice(-UNDO_LIMIT), []);
    return nextId.current;
  }, [replace]);

  const announce = useCallback((message) => setAnnouncement((prev) => ({ id: prev.id + 1, message })), []);

  /** Restore the newest entry (or only the entry `id`, when it is still the newest). Returns whether anything was undone. */
  const undo = useCallback((id) => {
    const { done, undone } = stacks.current;
    const top = done.at(-1);
    if (!top || (id !== undefined && top.id !== id) || !latest.current.applies(top.value)) return false;
    const { capture: forwardOf } = latest.current;
    replace(done.slice(0, -1), forwardOf ? [...undone, { ...top, forward: forwardOf(top.value) }] : undone);
    latest.current.restore(top.value, top.label);
    announce(top.label ? `Undid ${top.label}` : 'Undid last change');
    return true;
  }, [replace, announce]);

  /** Make the last undone edit again. Returns whether anything was redone. */
  const redo = useCallback(() => {
    const { done, undone } = stacks.current;
    const next = undone.at(-1);
    if (!next || !latest.current.applies(next.forward)) return false;
    const { forward, ...entry } = next;
    replace([...done, entry], undone.slice(0, -1));
    latest.current.restore(forward, entry.label, true);
    announce(entry.label ? `Redid ${entry.label}` : 'Redid last change');
    return true;
  }, [replace, announce]);

  const newest = shown.done.at(-1);
  const again = shown.undone.at(-1);
  return {
    count: shown.done.length, label: newest?.label, top: newest && applies(newest.value) ? newest : null,
    redoCount: shown.undone.length, redoLabel: again?.label, redoTop: again && applies(again.forward) ? again : null,
    record, undo, redo, clear, forgetRedo, announcement,
  };
}
