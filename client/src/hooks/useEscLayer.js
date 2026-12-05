/** Shared Escape-key stacking hook so nested overlays close innermost-first without importing Modal. */
import { useEffect, useId, useRef } from 'react';

// Module-scope stack of open overlay layer ids. A single bubble-phase keydown
// listener on `window` and `document` dispatches Esc only to the top-most layer.
//
// Bubble phase, not capture: an inner widget that wants to own Esc (native
// <select> closing its dropdown, custom popover) gets the event first and calls
// preventDefault(); we skip the close then, so Esc closes the menu, not the modal.
//
// The listener installs at module load so it runs before any window keydown
// handler that mounts later (`stopImmediatePropagation` only blocks listeners
// registered after it on the same target). A handler registered earlier at
// module load is not blocked.
//
// The listener guard AND its dispatch state live in one global record: Vite HMR
// and Vitest isolation can re-evaluate this module while keeping the same DOM
// globals, and a boolean-only guard would leave the old listener pointing at
// its module-local stack while new overlay instances push onto a fresh one,
// orphaning Escape dispatch.
const MODAL_ESC_STATE_KEY = '__portos_modal_esc_state';
const modalEscState = globalThis[MODAL_ESC_STATE_KEY] ?? {
  stack: [],
  handlers: new Map(),
  listener: null,
  windowTarget: null,
  documentTarget: null,
};
globalThis[MODAL_ESC_STATE_KEY] = modalEscState;

const modalStack = modalEscState.stack;
const escHandlers = modalEscState.handlers;

function handleGlobalEsc(e) {
  if (e.key !== 'Escape' || modalStack.length === 0) return;
  // Always swallow the keystroke so it can't reach window-level handlers behind
  // us (MediaLightbox, voice-widget capture). Dispatch the close only when no
  // child widget already consumed Esc via `defaultPrevented`.
  e.stopImmediatePropagation();
  if (e.defaultPrevented) return;
  const top = modalStack[modalStack.length - 1];
  escHandlers.get(top)?.onEsc();
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  // Install on both window AND document: a document-level handler from another
  // component (useKeyboardHelp, AddToCollectionMenu's click-away) fires before a
  // window listener and could dismiss the wrong layer, so we own the keystroke at
  // both phases. Reuse the listener on re-evaluation against the same DOM; if the
  // DOM targets changed (isolated test environments), detach from the old ones
  // and reset their stale stack first.
  const sameTargets = modalEscState.windowTarget === window
    && modalEscState.documentTarget === document;
  if (!sameTargets && modalEscState.listener) {
    modalEscState.windowTarget?.removeEventListener('keydown', modalEscState.listener);
    modalEscState.documentTarget?.removeEventListener('keydown', modalEscState.listener);
    modalStack.length = 0;
    escHandlers.clear();
    modalEscState.listener = null;
  }
  if (!modalEscState.listener) {
    window.addEventListener('keydown', handleGlobalEsc);
    document.addEventListener('keydown', handleGlobalEsc);
    modalEscState.listener = handleGlobalEsc;
    modalEscState.windowTarget = window;
    modalEscState.documentTarget = document;
  }
  // On HMR dispose, tear down both listeners; shared modal state is retained.
  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      if (modalEscState.listener !== handleGlobalEsc) return;
      modalEscState.windowTarget?.removeEventListener('keydown', handleGlobalEsc);
      modalEscState.documentTarget?.removeEventListener('keydown', handleGlobalEsc);
      modalEscState.listener = null;
      modalEscState.windowTarget = null;
      modalEscState.documentTarget = null;
    });
  }
}

function popModal(id) {
  const idx = modalStack.lastIndexOf(id);
  if (idx >= 0) modalStack.splice(idx, 1);
}

/**
 * Register an open overlay on the shared Esc stack so nested layered surfaces
 * (Modal, Drawer) close innermost-first and an inner widget's `preventDefault()`
 * on Esc is honoured uniformly.
 *
 * `onEsc` is read through a ref: handler identity may change every render, but
 * the push/pop must only happen when `open` toggles, or an unrelated render
 * would re-push a layer above one that opened later. Pass a handler that does
 * nothing when the surface opts out of Esc dismissal — the layer still registers
 * and absorbs the keystroke.
 */
export function useEscLayer(open, onEsc, highPriority = false) {
  const layerId = useId();
  const onEscRef = useRef(onEsc);
  onEscRef.current = onEsc;
  useEffect(() => {
    if (!open) return;
    const id = layerId;
    const priorityIndex = highPriority ? -1 : modalStack.findIndex(layer => escHandlers.get(layer)?.highPriority);
    escHandlers.set(id, { highPriority, onEsc: () => onEscRef.current?.() });
    modalStack.splice(priorityIndex === -1 ? modalStack.length : priorityIndex, 0, id);
    return () => {
      escHandlers.delete(id);
      popModal(id);
    };
  }, [open, layerId, highPriority]);
}
