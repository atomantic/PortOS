// `useRecordForm(key, values)` — form state that follows the saved record wherever the author has no unsaved edit.
//
// `values` is the record mapped to the form's shape. The hook remembers the last
// values taken from it: when the record changes, whatever in the form still
// equals them takes the new value and everything else stays as typed. Objects
// merge per key and lists of rows per row, so one unsaved edit does not hold the
// rest of a structured field back. A new `key` replaces the whole form.
import { useState } from 'react';
import { canonicalStringify, isPlainObject } from '../../../../server/lib/objects.js';

export const sameValues = (a, b) => canonicalStringify(a) === canonicalStringify(b);
const rowKey = (row) => row?.id ?? row?.characterId ?? row?.key;
const isRowList = (value) => Array.isArray(value) && value.every((row) => rowKey(row) != null);
const byKey = (rows) => new Map(rows.map((row) => [rowKey(row), row]));

// Three-way merge of the form with a record that moved from `base` to `next`.
export function followRecord(form, base, next) {
  if (sameValues(form, base)) return next;
  if (sameValues(base, next)) return form;
  if ([form, base, next].every(isPlainObject)) {
    return Object.fromEntries(Object.keys({ ...form, ...next })
      .map((key) => [key, followRecord(form[key], base[key], next[key])]));
  }
  if (![form, base, next].every(isRowList)) return form;
  const mine = byKey(form);
  const seen = byKey(base);
  const theirs = byKey(next);
  const rows = next.flatMap((row) => {
    const key = rowKey(row);
    if (mine.has(key)) return [followRecord(mine.get(key), seen.get(key), row)];
    return seen.has(key) ? [] : [row]; // removed here, or new on the record
  });
  // Rows added here that the record does not hold yet.
  return [...rows, ...form.filter((row) => !theirs.has(rowKey(row)) && !seen.has(rowKey(row)))];
}

// What was just sent counts as taken from the record. A row list may be sent in
// part (one path saves on its own), so only the sent rows are replaced.
function overlay(base, sent) {
  if (!isRowList(base) || !isRowList(sent)) return sent;
  const rows = byKey(sent);
  const seen = byKey(base);
  return [
    ...base.map((row) => rows.get(rowKey(row)) ?? row),
    ...sent.filter((row) => !seen.has(rowKey(row))),
  ];
}

export default function useRecordForm(recordKey, values) {
  const [state, setState] = useState(() => ({ key: recordKey, base: values, form: values }));
  // Adjusted during render, so a stale value is never painted or blurred back.
  if (state.key !== recordKey) {
    setState({ key: recordKey, base: values, form: values });
  } else if (!sameValues(state.base, values)) {
    setState((current) => ({ ...current, base: values, form: followRecord(current.form, current.base, values) }));
  }

  const setForm = (update) => setState((current) => ({
    ...current,
    form: typeof update === 'function' ? update(current.form) : update,
  }));

  // Call after a save succeeds, in the same tick as the record update: a field
  // still holding what was sent takes what was stored (the server may trim or
  // normalize it), and one edited again meanwhile stays as typed.
  const settle = (sent, saved) => setState((current) => {
    const base = { ...current.base };
    for (const [key, value] of Object.entries(sent)) base[key] = overlay(base[key], value);
    return { ...current, base: saved, form: followRecord(current.form, base, saved) };
  });

  return [state.form, setForm, settle];
}
