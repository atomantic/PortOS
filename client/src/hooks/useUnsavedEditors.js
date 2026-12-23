/**
 * `useUnsavedEditors()` returns `{ guard, report }`: one unsaved-changes guard shared by the several editors a screen can have open at once.
 */

import { useCallback, useState } from 'react';
import useUnsavedChangesGuard from './useUnsavedChangesGuard';

// The router consults only one blocker per screen, so each editor reports `report(id, dirty)`
// (and `false` when it unmounts) and the screen renders the one confirm from `guard`.
export default function useUnsavedEditors() {
  const [dirtyIds, setDirtyIds] = useState(() => new Set());
  const report = useCallback((id, dirty) => {
    setDirtyIds(prev => {
      if (prev.has(id) === dirty) return prev;
      const next = new Set(prev);
      if (dirty) next.add(id); else next.delete(id);
      return next;
    });
  }, []);
  return { guard: useUnsavedChangesGuard(dirtyIds.size > 0), report };
}
