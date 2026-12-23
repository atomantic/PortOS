/**
 * `useBusyControlFocus()` gives keyboard focus back to a button or field that disables itself while it works.
 *
 * A browser drops focus to <body> when the focused control becomes disabled, so the next Tab starts at the top of the
 * page. `App` mounts this once for every page. Focus returns only when nothing else took it, and never after a mouse
 * press: a mouse user keeps Space and the arrows for the page.
 */

import { useEffect } from 'react';

const CONTROLS = 'button, input, select, textarea';

export default function useBusyControlFocus() {
  useEffect(() => {
    let watched = null;
    let byPointer = false;
    const observer = new MutationObserver(() => {
      if (watched.matches(':disabled') || !watched.isConnected) return;
      if (document.activeElement && document.activeElement !== document.body) return;
      watched.focus({ preventScroll: true });
    });
    const watch = (control) => {
      if (control === watched) return;
      observer.disconnect();
      watched = control?.matches?.(CONTROLS) ? control : null;
      // A fieldset disables its controls without an attribute on them.
      for (let node = watched; node; node = node.parentElement?.closest('fieldset')) {
        observer.observe(node, { attributes: true, attributeFilter: ['disabled'] });
      }
    };
    const onPointerDown = () => { byPointer = true; watch(null); };
    const onKeyboard = () => { byPointer = false; watch(document.activeElement === document.body ? watched : document.activeElement); };
    const onFocusIn = (event) => { if (!byPointer) watch(event.target); };
    // Focus that leaves an enabled control was moved on purpose. A control that became disabled still waits for it.
    const onFocusOut = () => { if (watched && !watched.matches(':disabled')) watch(null); };
    // Assistive technology clicks the focused control without a press.
    const onClick = (event) => { if (event.detail === 0 && event.target.contains(document.activeElement)) onKeyboard(); };

    const listeners = { pointerdown: onPointerDown, keydown: onKeyboard, click: onClick, focusin: onFocusIn, focusout: onFocusOut };
    for (const [type, listener] of Object.entries(listeners)) document.addEventListener(type, listener, true);
    return () => {
      observer.disconnect();
      for (const [type, listener] of Object.entries(listeners)) document.removeEventListener(type, listener, true);
    };
  }, []);
}
