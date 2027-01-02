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
 *
 * A list can also hold edits that do not depend on `baseline`: an entry for which `survives(value)` is true stays when
 * it moves. `passes(value)` true means that restoring the entry would change nothing any more: undo and redo step over
 * it and drop it, so it does not block the entries under it. `amend(id, update)` changes the value of the newest entry,
 * for an edit that continues it, and `drop(test)` removes the entries whose value passes `test`.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export const UNDO_LIMIT = 30;

const EMPTY = { done: [], undone: [] };
const never = () => false;

export default function useUndoStack({ baseline, restore, applies = () => true, capture, passes = never, survives = never }) {
  const stacks = useRef(EMPTY);
  const nextId = useRef(0);
  // What the page shows; the ref answers several calls within one event.
  const [shown, setShown] = useState(EMPTY);
  const [announcement, setAnnouncement] = useState({ id: 0, message: '' });
  const latest = useRef({});
  latest.current = { restore, applies, capture, passes, survives };

  const replace = useCallback((done, undone) => {
    stacks.current = { done, undone };
    setShown(stacks.current);
  }, []);
  const drop = useCallback((test) => {
    const { done, undone } = stacks.current;
    const keep = ({ value }) => !test(value);
    if (!done.every(keep) || !undone.every(keep)) replace(done.filter(keep), undone.filter(keep));
  }, [replace]);
  const clear = useCallback(() => drop(() => true), [drop]);
  const forgetRedo = useCallback(() => {
    if (stacks.current.undone.length) replace(stacks.current.done, []);
  }, [replace]);

  useEffect(() => { drop((value) => !latest.current.survives(value)); }, [baseline, drop]);

  const record = useCallback((label, value) => {
    nextId.current += 1;
    replace([...stacks.current.done, { id: nextId.current, label, value }].slice(-UNDO_LIMIT), []);
    return nextId.current;
  }, [replace]);

  /** Returns whether `id` was still the newest entry, so that its value was changed. */
  const amend = useCallback((id, update) => {
    const { done } = stacks.current;
    const top = done.at(-1);
    if (!top || top.id !== id) return false;
    replace([...done.slice(0, -1), { ...top, value: update(top.value) }], []);
    return true;
  }, [replace]);

  const announce = useCallback((message) => setAnnouncement((prev) => ({ id: prev.id + 1, message })), []);

  /** Restore the newest entry (or only the entry `id`, when it is still the newest). Returns whether anything was undone. */
  const undo = useCallback((id) => {
    const { done, undone } = stacks.current;
    const at = done.findLastIndex(({ value }) => !latest.current.passes(value));
    const top = done[at];
    if (!top || (id !== undefined && top.id !== id) || !latest.current.applies(top.value)) return false;
    const { capture: forwardOf } = latest.current;
    replace(done.slice(0, at), forwardOf ? [...undone, { ...top, forward: forwardOf(top.value) }] : undone);
    latest.current.restore(top.value, top.label);
    announce(top.label ? `Undid ${top.label}` : 'Undid last change');
    return true;
  }, [replace, announce]);

  /** The values of the edits that must be undone before the entry `id`, oldest first; null when `id` is not in the list. */
  const newerThan = useCallback((id) => {
    const { done } = stacks.current;
    const at = done.findIndex((entry) => entry.id === id);
    return at < 0 ? null : done.slice(at + 1).map(({ value }) => value).filter((value) => !latest.current.passes(value));
  }, []);

  /** Make the last undone edit again. Returns whether anything was redone. */
  const redo = useCallback(() => {
    const { done, undone } = stacks.current;
    const at = undone.findLastIndex((item) => !latest.current.passes(item.forward));
    const next = undone[at];
    if (!next || !latest.current.applies(next.forward)) return false;
    const { forward, ...entry } = next;
    replace([...done, entry], undone.slice(0, at));
    latest.current.restore(forward, entry.label, true);
    announce(entry.label ? `Redid ${entry.label}` : 'Redid last change');
    return true;
  }, [replace, announce]);

  const newest = shown.done.findLast(({ value }) => !passes(value));
  const again = shown.undone.findLast(({ forward }) => !passes(forward));
  return {
    count: shown.done.length, label: newest?.label, top: newest && applies(newest.value) ? newest : null,
    redoCount: shown.undone.length, redoLabel: again?.label, redoTop: again && applies(again.forward) ? again : null,
    record, amend, undo, redo, newerThan, clear, drop, forgetRedo, announcement,
  };
}
