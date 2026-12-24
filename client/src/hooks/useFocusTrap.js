/**
 * `useFocusTrap(active, containerRef, { initialFocusRef })` moves focus into a container on open and
 * traps Tab and Shift+Tab inside it.
 *
 * Isolates obscured background subtrees (`inert` + `aria-hidden="true"`) by
 * default; pass `isolateBackground: false` only for genuinely non-modal
 * surfaces that intentionally permit simultaneous background interaction.
 */

import { createContext, useCallback, useContext, useEffect, useRef } from 'react';
import { pointerFocusOpener } from '../lib/a11yKeyboard.js';

// Keyboard focus management for modal surfaces (dialogs, drawers, lightboxes).
// When `active` flips true it:
//   1. remembers the element that had focus (to restore on close),
//   2. moves focus into the container — an explicit `initialFocusRef` if given,
//      else the first focusable descendant, else the container itself,
//   3. traps Tab / Shift+Tab so focus wraps at the edges and can't escape to
//      the page behind the modal (WCAG 2.4.3 / 2.1.2), and
//   4. on deactivate/unmount, returns focus to where it was before the modal
//      opened.
//
// The document receives Tab even when focus falls to <body>. Only the top
// trap handles it, after nested widgets have a chance to consume the key.
// Share the live stack across module re-evaluation, as with the Escape stack.
const trapsByDocument = (globalThis.__portos_focus_traps ??= new WeakMap());
const portalAnchors = new WeakMap();

// React ancestry keeps a nested dialog above its parent when both mount in the
// same commit, including when the child renders in a portal.
export const FocusTrapParent = createContext(null);

// Positioning portals stay under <body>, but belong to the layer containing
// their trigger. A menu behind a higher modal is isolated with its trigger.
export function useFocusTrapPortalRef(anchorRef, portalRef) {
  return useCallback(node => {
    if (portalRef) portalRef.current = node;
    if (node) portalAnchors.set(node, anchorRef);
  }, [portalRef, anchorRef]);
}

function getActiveModal(stack, body, connected = true) {
  return stack.findLast(({ container, isolateBackground }) =>
    isolateBackground && (!connected || body.contains(container)));
}

function belongsToModal(trap, modal) {
  return modal.container.contains(trap.container) || trap.parentRef === modal.containerRef;
}

function getActiveTrap({ stack, body }, connected = true) {
  const modal = getActiveModal(stack, body, connected);
  return stack.findLast((trap, index) =>
    (!connected || body.contains(trap.container))
    && (!modal || (index >= stack.indexOf(modal) && belongsToModal(trap, modal))));
}

function syncIsolation(state, moveFocus) {
  const { body, stack, isolated } = state;
  const modal = getActiveModal(stack, body);
  const background = new Set();
  if (modal) {
    const allowed = stack.slice(stack.indexOf(modal))
      .filter(trap => belongsToModal(trap, modal))
      .map(trap => trap.container);
    const ancestors = new Set([body]);
    const addAncestors = (el) => {
      for (let node = el.parentElement; node && node !== body; node = node.parentElement) {
        ancestors.add(node);
      }
    };
    for (const container of allowed) addAncestors(container);
    for (const exempt of body.querySelectorAll('[data-focus-trap-exempt]')) addAncestors(exempt);
    for (const parent of ancestors) {
      for (const child of parent.children) {
        if (ancestors.has(child) || child.hasAttribute('data-focus-trap-exempt')) continue;
        const anchor = portalAnchors.get(child)?.current;
        if (allowed.some(container => child.contains(container) || (anchor && container.contains(anchor)))) continue;
        background.add(child);
      }
    }
    // Include portals and dynamic siblings mounted while the same modal remains open.
    if (!state.observer) {
      state.observer = new body.ownerDocument.defaultView.MutationObserver(() => syncIsolation(state));
    } else {
      state.observer.disconnect();
    }
    for (const parent of ancestors) {
      state.observer.observe(parent, { childList: true });
    }
  } else {
    state.observer?.disconnect();
    state.observer = null;
  }

  for (const [element, attributes] of isolated) {
    if (background.has(element)) continue;
    for (const [name, value] of Object.entries(attributes)) {
      if (value === null) element.removeAttribute(name);
      else element.setAttribute(name, value);
    }
    isolated.delete(element);
  }
  // Release the new layer before focusing it, and move focus out of the old
  // layer before hiding it. Browsers may reject aria-hidden on a focused branch.
  moveFocus?.(background);
  for (const element of background) {
    if (isolated.has(element)) continue;
    isolated.set(element, {
      inert: element.getAttribute('inert'),
      'aria-hidden': element.getAttribute('aria-hidden'),
    });
    element.setAttribute('inert', '');
    element.setAttribute('aria-hidden', 'true');
  }
}

function getDocumentTraps(doc) {
  const existing = trapsByDocument.get(doc);
  if (existing) return existing;
  const stack = [];
  const onKeyDown = (event) => {
    if (event.key === 'Tab' && !event.defaultPrevented) getActiveTrap(state)?.onTab(event);
  };
  const state = { stack, onKeyDown, body: doc.body, isolated: new Map(), observer: null };
  doc.addEventListener('keydown', onKeyDown);
  trapsByDocument.set(doc, state);
  return state;
}

// The selector drops disabled controls, hidden inputs, and tabindex="-1". It
// does NOT filter by layout geometry (offsetWidth/offsetParent) — those are
// always zero under jsdom, which would make the trap untestable — but it MUST
// still exclude CSS-hidden subtrees: a `display:none` panel (e.g. a retained
// but inactive tab panel in a tabbed Drawer) still matches querySelectorAll,
// so without this filter the trap's computed last element diverges from the
// browser's real tab order and Tab fails to wrap, letting focus escape.
const FOCUSABLE_SELECTOR = [
  'a[href]:not([tabindex="-1"])',
  'button:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'details > summary:first-of-type:not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

// Walk from the element up to (but not including) the container, treating it as
// untabbable if it or any ancestor along the way is removed from rendering via
// `display:none`, `visibility:hidden/collapse`, or the `hidden` attribute. Uses
// computed style (reflects inline styles under jsdom and stylesheet rules in the
// browser) rather than offset geometry so it works in both. The container itself
// is the open dialog and assumed visible, so the walk stops there.
function isTabbable(el, container) {
  // Fieldsets disable their form controls without adding a disabled attribute
  // to each descendant. Use native semantics (including the first-legend
  // exception), also covering disabled controls matched by [tabindex].
  if (el.matches(':disabled')) return false;
  for (let node = el; node && node !== container; node = node.parentElement) {
    if (node.nodeType !== 1) return false;
    if (node.hasAttribute('hidden')) return false;
    // Check the attribute too: jsdom lacks the `inert` IDL property. The walk
    // stops at the container, so the trap's own isolation never rejects it.
    if (node.inert || node.hasAttribute('inert')) return false;
    // Closed disclosures keep their descendants in the DOM and computed
    // styles, but only their summary participates in native keyboard focus.
    if (node.tagName === 'DETAILS' && !node.open) {
      const summary = Array.from(node.children).find(child => child.tagName === 'SUMMARY');
      if (!summary?.contains(el)) return false;
    }
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) {
      return false;
    }
  }
  return true;
}

function getFocusable(container) {
  if (!container) return [];
  const tabbable = Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter((el) => isTabbable(el, container));
  // Browsers keep only the checked radio of a named group in the Tab order. A
  // group with no checked radio keeps every member (Tab enters at the first).
  const checkedByGroup = new Map();
  const radioGroup = (el) => el.tagName === 'INPUT' && el.type === 'radio' && el.name
    ? (checkedByGroup.get(el.form) ?? checkedByGroup.set(el.form, new Map()).get(el.form))
    : null;
  for (const el of tabbable) {
    const groups = radioGroup(el);
    if (groups && el.checked) groups.set(el.name, el);
  }
  return tabbable.filter((el) => {
    const checked = radioGroup(el)?.get(el.name);
    return !checked || checked === el;
  });
}

export default function useFocusTrap(
  active, containerRef, { initialFocusRef, highPriority = false, isolateBackground = true } = {},
) {
  const parentRef = useContext(FocusTrapParent);
  // Capture the element to return focus to at the RENDER where `active` flips
  // true — before the dialog commits to the DOM and any child `autoFocus`
  // fires. Capturing in the effect below (which runs after commit) would grab
  // the modal's own auto-focused input instead of the control that opened it,
  // breaking restoration for autoFocus modals like ResumeAgentModal.
  const restoreRef = useRef(null);
  const releaseRef = useRef(false);
  const wasActive = useRef(false);
  if (active && !wasActive.current) {
    const focused = typeof document !== 'undefined' ? document.activeElement : null;
    // Nothing focused means the opener may have been a control on a surface that
    // refuses pointer focus (`noPointerFocusSurfaceProps` — e.g. an OpenWorld HUD
    // button opening this very drawer). Fall back to it so closing still returns
    // the user to what they clicked instead of stranding focus on <body>.
    const opener = focused && focused !== document.body ? { control: focused, passed: false } : pointerFocusOpener();
    restoreRef.current = opener.control || focused;
    releaseRef.current = opener.passed;
  }
  wasActive.current = active;

  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (!container) return;

    const doc = container.ownerDocument;
    const previouslyFocused = restoreRef.current;
    const releaseOpener = releaseRef.current;

    // An empty panel remains focusable if its controls disappear while open.
    const focusContainer = () => {
      container.setAttribute('tabindex', '-1');
      container.focus();
    };

    const focusInitial = () => {
      if (initialFocusRef?.current) {
        initialFocusRef.current.focus();
        return;
      }
      // Respect focus a child already claimed — React applies a child's
      // `autoFocus` during commit, before this passive effect runs, so if
      // focus is already inside the dialog leave it there rather than yanking
      // it to the first focusable (which would defeat the author's autoFocus).
      if (container.contains(doc.activeElement) && doc.activeElement !== container) {
        return;
      }
      const target = getFocusable(container)[0];
      if (target) {
        target.focus();
      } else {
        // Nothing focusable inside — make the container itself the focus target
        // so the reader/keyboard lands in the dialog rather than on the page.
        focusContainer();
      }
    };
    const onTab = (e) => {
      const activeEl = doc.activeElement;
      const outside = !container.contains(activeEl);
      if (!highPriority && outside && activeEl?.closest('[role="menu"], [role="tooltip"]')) return;
      const focusable = getFocusable(container);
      if (focusable.length === 0) {
        e.preventDefault();
        focusContainer();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      // A target we deliberately focused outside the tab order needs steering
      // too: an `initialFocusRef` aimed at a `tabIndex={-1}` element (or the
      // container's own fallback tabindex) sits inside the dialog but outside
      // `focusable`, and without this Shift+Tab from there fell through to the
      // browser and walked straight out of the modal.
      //
      // Only when it is absent from `focusable`: a tabbable initial input must
      // let forward Tab reach its next sibling and wrap only at the boundaries.
      //
      // Scoped to THAT element on purpose. Other unlisted-but-focusable
      // descendants — chiefly `<video controls>`, which the selector doesn't
      // match — must keep falling through, or Tab yanks focus off the video
      // instead of walking into its native controls.
      const steerTarget = initialFocusRef?.current || (container.getAttribute('tabindex') === '-1' ? container : null);
      // The same goes for backtab from an unlisted descendant with no control before it, such as a focused dialog card.
      const leavesAtStart = e.shiftKey && !focusable.includes(activeEl)
        && (activeEl.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING);
      const adrift = outside || leavesAtStart || (activeEl === steerTarget && !focusable.includes(steerTarget));
      if (!adrift && activeEl !== (e.shiftKey ? first : last)) return;
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    };

    const state = getDocumentTraps(doc);
    const { stack, onKeyDown } = state;
    const trap = { container, containerRef, parentRef, onTab, highPriority, isolateBackground, focusInitial };
    const childIndex = stack.findIndex(layer =>
      (!highPriority && layer.highPriority)
      || (layer.highPriority === highPriority && (layer.parentRef === containerRef || container.contains(layer.container))));
    stack.splice(childIndex < 0 ? stack.length : childIndex, 0, trap);
    const top = getActiveTrap(state);
    syncIsolation(state, () => {
      if (top === trap || (top?.highPriority && !top.container.contains(doc.activeElement))) top.focusInitial();
    });
    return () => {
      const wasTop = getActiveTrap(state, false) === trap;
      stack.splice(stack.indexOf(trap), 1);
      if (stack.length === 0) {
        doc.removeEventListener('keydown', onKeyDown);
        trapsByDocument.delete(doc);
      }
      // Drop the fallback tabindex we may have added so the container doesn't
      // linger as a programmatic focus target after close.
      if (container.getAttribute('tabindex') === '-1') {
        container.removeAttribute('tabindex');
      }
      // Restore focus to the pre-open element so keyboard users return to where
      // they were. Guard: it may have been removed from the DOM while open.
      // <body> is not a real target (nothing was focused at open) — focusing it
      // would blur whatever the caller just moved focus to, e.g. a trigger.
      const next = getActiveTrap(state);
      const nextModal = getActiveModal(stack, state.body);
      syncIsolation(state, background => {
        if (!wasTop && (next?.highPriority || nextModal)) return;
        if (previouslyFocused && previouslyFocused !== doc.body
          && ![...background].some(element => element.contains(previouslyFocused))) {
          previouslyFocused.focus?.();
          if (doc.activeElement === previouslyFocused) {
            // Clicked on a surface that owns Space and the arrows: Tab goes on from the opener, the keys go back to the surface.
            if (releaseOpener) previouslyFocused.blur();
            return;
          }
        }
        if (next && (highPriority || nextModal) && !next.container.contains(doc.activeElement)) next.focusInitial();
      });
    };
  }, [active, containerRef, parentRef, highPriority, initialFocusRef, isolateBackground]);
}
