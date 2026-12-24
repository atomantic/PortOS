/**
 * `useDraftExit(isDirty, options)` returns `{ leave, exit, discard }`: one question before typed text is lost, for a button in the page and for a navigation.
 */

import { useCallback, useEffect, useState } from 'react';
import useUnsavedChangesGuard from './useUnsavedChangesGuard';

// `leave(action)` runs `action` at once, or after the user agrees to drop the draft.
//   <UnsavedChangesConfirm guard={draft.exit} onDiscard={draft.discard} question="…" />
// `options` go to `useUnsavedChangesGuard`.
export default function useDraftExit(isDirty, options) {
  const { blocked, proceed, reset } = useUnsavedChangesGuard(isDirty, options);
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
