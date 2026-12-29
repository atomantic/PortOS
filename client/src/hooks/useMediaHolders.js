/**
 * `useMediaHolders()` returns holder entries by registered card key, refreshed on socket events.
 *
 * Use when: A media card shows where a file lives or offers Make primary.
 */
import { lookupMediaHolders } from '../services/apiMedia.js';
import { createMediaLookupStore } from './mediaLookupStore';

// The endpoint returns entries by filename. Video cards use their history id.
function indexByCardKey(items) {
  const byCardKey = Object.create(null);
  for (const entry of Object.values(items)) {
    for (const key of Array.isArray(entry?.cardKeys) ? entry.cardKeys : []) byCardKey[key] = entry;
  }
  return byCardKey;
}

const store = createMediaLookupStore((keys, options) => lookupMediaHolders(keys, options), {
  event: 'media:holders:changed',
  indexItems: indexByCardKey,
});

export const useMediaHolders = store.useEntries;
export const retainMediaHolderKey = store.retainKey;
export const refreshMediaHolders = store.refresh;
