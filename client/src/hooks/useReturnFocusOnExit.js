/**
 * `useReturnFocusOnExit(active, targetRef)` returns keyboard focus to `targetRef.current` when an inline
 * editor or side panel (`active`) closes and the focused control inside it unmounted.
 *
 * Use when: a non-modal surface opens in place of, or beside, the control that opened it. Modals use
 * `useFocusTrap`. Focus the first field on open from the surface itself.
 */

import { useEffect, useRef } from 'react';

export default function useReturnFocusOnExit(active, targetRef) {
  const wasActive = useRef(active);
  useEffect(() => {
    const closed = wasActive.current && !active;
    wasActive.current = active;
    if (!closed) return;
    const target = targetRef.current;
    const doc = target?.ownerDocument;
    // Only recover focus that fell to <body> when the closed surface unmounted. A control the user already
    // moved to (a Tab press while a save was in flight) keeps it.
    if (!target || !target.isConnected || target.disabled) return;
    if (doc.activeElement && doc.activeElement !== doc.body) return;
    target.focus();
  }, [active, targetRef]);
}
