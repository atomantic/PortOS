import { useEffect, useRef } from 'react';

/**
 * Moves focus into an inline confirmation group when a branch row's confirm
 * opens, and restores focus to its trigger button when cancelled or closed.
 */
export function useRowConfirmFocus(isConfirming, confirmValue) {
  const triggerRef = useRef(null);
  const confirmRef = useRef(null);
  const wasConfirming = useRef(false);

  useEffect(() => {
    if (isConfirming && !wasConfirming.current) {
      confirmRef.current?.focus();
    } else if (!confirmValue && wasConfirming.current) {
      triggerRef.current?.focus();
    }
    wasConfirming.current = isConfirming;
  }, [isConfirming, confirmValue]);

  return { triggerRef, confirmRef };
}
