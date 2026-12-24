/**
 * `entryKey(entry)` gives an object without an id a React key that stays the same while the list around it moves.
 *
 * Use when: A capped log drops its oldest lines. With the index as key every row changes content; with this one the
 * browser keeps the row a reader is looking at in place.
 */

const keys = new WeakMap();
let lastKey = 0;

export function entryKey(entry) {
  if (!keys.has(entry)) keys.set(entry, lastKey += 1);
  return keys.get(entry);
}
