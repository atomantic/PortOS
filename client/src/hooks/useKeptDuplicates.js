/**
 * The duplicate groups the user chose to keep apart ("Keep both"), remembered in this browser.
 *
 * Use when: listing duplicate universes or series. `isKept(group)` hides a group, `keepBoth(group)` records the choice.
 * The choice belongs to the group's record ids, so another copy with the same name brings the question back.
 */

import { useState } from 'react';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../lib/safeStorage.js';

const STORAGE_KEY = 'portos-kept-duplicates';
const groupKey = (group) => group.records.map((record) => record.id).sort().join('|');

export default function useKeptDuplicates() {
  const [kept, setKept] = useState(() => {
    const saved = safeReadJsonStorage(STORAGE_KEY, []);
    return Array.isArray(saved) ? saved : [];
  });
  const keepBoth = (group) => {
    const next = [...kept, groupKey(group)];
    setKept(next);
    safeWriteJsonStorage(STORAGE_KEY, next);
  };
  return { isKept: (group) => kept.includes(groupKey(group)), keepBoth };
}
