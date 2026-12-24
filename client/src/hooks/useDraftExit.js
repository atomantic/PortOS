/**
 * `useDraftExit(isDirty)` returns `{ leave, exit, discard }`: one question before typed text is lost, for a button in the page and for a navigation.
 */

import { useCallback, useEffect, useState } from 'react';
import useUnsavedChangesGuard from './useUnsavedChangesGuard';

// `leave(action)` runs `action` at once, or after the user agrees to drop the draft.
//   <UnsavedChangesConfirm guard={draft.exit} onDiscard={draft.discard} question="…" />
export default function useDraftExit(isDirty) {
  const { blocked, proceed, reset } = useUnsavedChangesGuard(isDirty);
  const [pending, setPending] = useState(null); // { action }
  // Saved or emptied meanwhile: nothing is left to ask about.
  useEffect(() => { if (!isDirty) setPending(null); }, [isDirty]);
  const keep = useCallback(() => { setPending(null); reset(); }, [reset]);
  return {
    leave: (action) => { if (isDirty) setPending({ action }); else action(); },
    exit: { blocked: blocked || pending !== null, reset: keep },
    discard: () => {
      setPending(null);
      if (blocked) proceed();
      else pending?.action();
    },
  };
}
