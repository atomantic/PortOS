// The setting fields an edit changed, so its Undo and Redo put back those fields and nothing else.
//
// `changes` is `{ [id]: { before: { field: value }, after: { field: value } } }`, where `id` names an entry of a settings
// map (a shot's finishing, a soundtrack track). Both sides list the same fields; `undefined` means the field was absent.

import { canonicalStringify } from '../../../../../server/lib/objects.js';

export const same = (a, b) => canonicalStringify(a) === canonicalStringify(b);
const pick = (entry, fields) => Object.fromEntries(fields.map((field) => [field, entry[field]]));

/** The fields that differ between two versions of a settings map. */
export function fieldChanges(before, after) {
  const changes = {};
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[id] === after[id]) continue;
    const from = before[id] ?? {};
    const to = after[id] ?? {};
    const fields = [...new Set([...Object.keys(from), ...Object.keys(to)])].filter((field) => !same(from[field], to[field]));
    if (fields.length) changes[id] = { before: pick(from, fields), after: pick(to, fields) };
  }
  return changes;
}

/** Two changes made one after the other, as one. */
export function joinChanges(first = {}, second = {}) {
  const joined = { ...first };
  for (const [id, { before, after }] of Object.entries(second)) {
    joined[id] = { before: { ...before, ...joined[id]?.before }, after: { ...joined[id]?.after, ...after } };
  }
  return joined;
}

/** `changes` of a step that took an edit back, as the edit would make them again. */
export const swapChanges = (changes = {}) => Object.fromEntries(Object.entries(changes).map(([id, { before, after }]) => [id, { before: after, after: before }]));

/**
 * Whether `entries` are a copy of `own` that has the edit `changes`: each of its fields is as the edit left it, or as
 * `own` has it now. One field alone proves nothing, as a field that the edit cleared can have been cleared by hand. A field
 * that is on record although the edit did not change it says nothing either.
 */
export const hasEdit = (entries, own, changes, direction) => Object.entries(changes).every(([id, { before, after }]) => (
  Object.entries(direction === 'redo' ? before : after).every(([field, left]) => same(before[field], after[field])
    || same(entries[id]?.[field], left) || same(entries[id]?.[field], own[id]?.[field]))
));

/**
 * `entries` with the fields of `changes` put back (`direction` 'undo') or made again ('redo'). A field whose value is no
 * longer the one the edit left was changed since, so it is kept. An entry left with no field is dropped. Returns the
 * same object when nothing changes.
 */
export function restoreChanges(entries, changes, direction) {
  const [left, wanted] = direction === 'redo' ? ['before', 'after'] : ['after', 'before'];
  let next = entries;
  for (const [id, change] of Object.entries(changes)) {
    const entry = { ...entries[id] };
    const fields = Object.keys(change[wanted]).filter((field) => same(entry[field], change[left][field]) && !same(entry[field], change[wanted][field]));
    if (!fields.length) continue;
    for (const field of fields) {
      if (change[wanted][field] === undefined) delete entry[field];
      else entry[field] = change[wanted][field];
    }
    next = { ...next };
    if (Object.keys(entry).length) next[id] = entry;
    else delete next[id];
  }
  return next;
}
