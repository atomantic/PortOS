import { useEffect, useRef } from 'react';

/**
 * Moves focus into an inline confirmation group when it opens, restores focus
 * to its trigger button when cancelled or closed, and cancels on Escape.
 * Spread `confirmProps` on the group element (add its own `aria-label`).
 */
export function useRowConfirmFocus(isConfirming, confirmValue, onCancel) {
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

  const confirmProps = {
    ref: confirmRef,
    role: 'group',
    tabIndex: -1,
    onKeyDown: (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    },
  };

  return { triggerRef, confirmProps };
}
