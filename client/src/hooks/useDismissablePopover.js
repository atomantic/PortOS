/**
 * Dismiss a popover on an outside press or Escape; only Escape returns focus to the trigger.
 *
 * Escape joins the shared innermost-first stack, so a popover inside a Drawer or Modal closes alone.
 * An outside press leaves focus wherever the user put it. `ref` is what counts as inside (one ref or
 * an array), and `event` is the outside-press event, as in `useClickOutside`.
 * Use when: a popover or menu that owns its trigger and is not built on `ui/OverflowMenu`.
 */

import useClickOutside from './useClickOutside.js';
import useEscapeKey from './useEscapeKey.js';

export default function useDismissablePopover(open, onClose, { triggerRef, ref = triggerRef, event } = {}) {
  useClickOutside(ref, open, onClose, { event });
  useEscapeKey(open, () => {
    onClose();
    triggerRef?.current?.focus();
  });
}
