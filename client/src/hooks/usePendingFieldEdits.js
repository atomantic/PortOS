// Pending field edits over a live saved record, retained until their own save succeeds.
import { useEffect, useRef, useState } from 'react';

// A pending edit overrides only its own saved field. A successful (possibly
// normalized) server response releases it unless the user edited again.
// `submitOnUnmount(key, value)` opts in to saving edits still pending when the owner unmounts
// without a blur (Escape, a stage switch); edits already being saved are not sent twice.
export default function usePendingFieldEdits(saved, { submitOnUnmount } = {}) {
  const [edits, setEdits] = useState({});
  const inFlight = useRef(new Set());
  // The unmount cleanup runs once, so it reads the latest edits through a ref.
  const latest = useRef(null);
  latest.current = { edits, saved, submitOnUnmount };
  const flush = (submit = latest.current.submitOnUnmount) => {
    const current = latest.current;
    if (!submit) return;
    for (const [key, edit] of Object.entries(current.edits)) {
      if (inFlight.current.has(edit) || edit.value === current.saved[key]) continue;
      inFlight.current.add(edit);
      submit(key, edit.value);
    }
  };
  useEffect(() => () => flush(), []);
  const update = (key, value) => setEdits(current => ({ ...current, [key]: { value } }));
  const value = (key) => edits[key]?.value ?? saved[key];
  const clear = (key, edit) => setEdits(current => {
    if (current[key] !== edit) return current;
    const next = { ...current };
    delete next[key];
    return next;
  });
  const persist = (key, edit, submit) => {
    inFlight.current.add(edit);
    return Promise.resolve(submit(edit.value)).then(result => {
      inFlight.current.delete(edit);
      if (result) clear(key, edit);
    });
  };
  const commit = (key, submit) => {
    const edit = edits[key];
    if (!edit) return;
    if (edit.value === saved[key]) clear(key, edit);
    else return persist(key, edit, submit);
  };
  const choose = (key, value, submit) => {
    const edit = { value };
    setEdits(current => ({ ...current, [key]: edit }));
    return persist(key, edit, submit);
  };
  return { value, update, commit, choose, flush };
}
