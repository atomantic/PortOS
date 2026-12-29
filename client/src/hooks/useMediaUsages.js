/**
 * `useMediaUsages(keys?)` returns the records using each registered media key.
 *
 * Use when: A media card or viewer shows where an item is used or guards its delete.
 * `refreshMediaUsages()` rechecks active keys after a delete.
 */
import { useEffect, useRef } from 'react';
import { lookupMediaUsages } from '../services/apiMedia.js';
import { createMediaLookupStore } from './mediaLookupStore';

const store = createMediaLookupStore((keys, options) => lookupMediaUsages(keys, options), {
  indexItems: (items) => Object.fromEntries(Object.entries(items).filter(([, usages]) => Array.isArray(usages))),
});

export const refreshMediaUsages = store.refresh;
export const retainMediaUsageKey = store.retainKey;

export function useMediaUsages(keys) {
  const owner = useRef(null);
  const keyList = JSON.stringify(Array.isArray(keys) ? keys.filter(Boolean) : []);
  useEffect(() => () => store.setKeys(owner, []), []);
  useEffect(() => {
    store.setKeys(owner, JSON.parse(keyList));
  }, [keyList]);
  return store.useEntries();
}
