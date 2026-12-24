/**
 * Remembers which control the keyboard is on, so focus can come back when that control is disabled or replaced.
 *
 * A browser then drops focus to <body> and the next Tab starts at the top of the page. A mouse press clears the memory:
 * a mouse user keeps Space and the arrows for the page. Components use `useBusyControlFocus` and `useSwapFocus`.
 */

import { focusGroup, isEditableTarget } from './a11yKeyboard.js';

const CONTROLS = 'button, input, select, textarea, a[href], [tabindex]';

let control = null;
// The control and the elements around it, inner first. A removed control no longer tells where it stood.
let place = [];
// The change that removed the control: its `place`, and the nearest `target` so far that could take it.
let gap = null;
let byPointer = false;
// The last press came from a key or from assistive technology. False before the first press.
let byKeyboard = false;
// The page moved since the last key press, so its user reads somewhere else now.
let scrolled = false;
// The control that took a replaced one's place while a key was down.
let arrived = null;
// The first key that the page itself used while the control was disabled (Space in a player), else the last key pressed there.
let pageKey = null;
let observer = null;
let users = 0;

const nothingFocused = () => !document.activeElement || document.activeElement === document.body;
const isDisabled = (element) => element.matches(':disabled');

function remember(element) {
  if (element === control) return;
  observer.disconnect();
  pageKey = null;
  control = element?.matches?.(CONTROLS) ? element : null;
  place = [];
  for (let node = control; node; node = node.parentElement) {
    place.push(node);
    // A fieldset disables its controls without an attribute on them.
    if (node === control || node.matches('fieldset')) observer.observe(node, { attributes: true, attributeFilter: ['disabled'] });
  }
  // A browser need not send a focusout for a removed control.
  if (control) observer.observe(document, { childList: true, subtree: true });
}

function returnFocus(records) {
  // Gone and nothing took its place in the same change: a later control has no claim to it.
  // Its user gave the page a key meanwhile: the next Space belongs to the player, not to this control.
  if (!control?.isConnected || pageKey?.defaultPrevented) remember(null);
  // Only for a change of `disabled`: a control that was blurred on purpose stays so.
  else if (records.some(({ type }) => type === 'attributes') && !isDisabled(control) && nothingFocused()) control.focus({ preventScroll: true });
}

function onKeyboard() {
  byPointer = false;
  byKeyboard = true;
  scrolled = false;
  if (!nothingFocused()) remember(document.activeElement);
}

const listeners = {
  pointerdown: () => { byPointer = true; byKeyboard = false; remember(null); },
  keydown: (event) => {
    // A held Enter pressed the control that went away. It must not press the one that arrived.
    if (event.repeat && event.key === 'Enter' && event.target === arrived) event.preventDefault();
    if (!event.repeat) arrived = null;
    if (nothingFocused() && !pageKey?.defaultPrevented) pageKey = event;
    onKeyboard();
  },
  // Assistive technology clicks the focused control without a press.
  click: (event) => { if (event.detail === 0 && event.target.contains(document.activeElement)) onKeyboard(); },
  focusin: (event) => { if (!byPointer) remember(event.target); },
  scroll: () => { scrolled = true; },
  focusout: () => {
    const left = control;
    // Wait for the control to be gone: a removed one says so before it leaves. Only a disabled one is still waited for.
    queueMicrotask(() => {
      if (!left || control !== left || document.activeElement === left) return;
      if (!left.isConnected || !isDisabled(left)) remember(null);
    });
  },
};

// A player claims its keys on `window` (`useKeyCapture`), so they never reach the document.
const sourceOf = (type) => (type === 'keydown' ? window : document);

/** Start remembering; returns the function that stops. Several callers share one set of listeners. */
export function keepKeyboardControl() {
  users += 1;
  if (users === 1) {
    byPointer = false;
    byKeyboard = false;
    observer = new MutationObserver(returnFocus);
    for (const [type, listener] of Object.entries(listeners)) sourceOf(type).addEventListener(type, listener, true);
  }
  return () => {
    users -= 1;
    if (users) return;
    remember(null);
    for (const [type, listener] of Object.entries(listeners)) sourceOf(type).removeEventListener(type, listener, true);
  };
}

/** True while a disabled control still holds the keyboard's place, so focus returns to it when it is enabled again. */
export const awaitsKeyboardControl = () => Boolean(control?.isConnected && isDisabled(control));

/**
 * Call before `block` leaves the page. When the keyboard is on a control in it and nothing else takes focus in the same
 * change, the nearest element around it that stays gets it: a screen reader reads on from there and not from the page's top.
 */
export function keepPlaceAround(block) {
  if (!control || !block.contains(control) || (!nothingFocused() && document.activeElement !== control)) return;
  const around = place.filter((node) => !block.contains(node));
  queueMicrotask(() => {
    if (block.isConnected || !nothingFocused()) return;
    const next = around.find((node) => node.isConnected);
    if (!next?.closest('main, [role="dialog"]')) return;
    if (next.tabIndex < 0) focusGroup(next);
    else next.focus({ preventScroll: true });
  });
}

/** True when a question that appears now takes focus: the last press came from the keyboard, and its user is not typing in a field. */
export function questionTakesFocus() {
  const focused = document.activeElement;
  return byKeyboard && (!isEditableTarget(focused) || focused.type === 'checkbox');
}

function closeGap() {
  // It can sit lower than the control it replaces, below the edge of a short panel.
  if (gap?.target && document.activeElement === gap.target && !scrolled) gap.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  gap = null;
}

/**
 * Give the keyboard's place to `target` when the control that had it was removed and nothing else took focus.
 * One change can swap controls in several places (Edit in one card closes the form in another): the nearest one gets it.
 */
export function takeKeyboardPlace(target) {
  if (control && !control.isConnected && nothingFocused()) {
    gap = { place, distance: Infinity, target: null };
    queueMicrotask(closeGap);
  }
  if (!target || !gap || (!nothingFocused() && document.activeElement !== gap.target)) return;
  const distance = gap.place.findIndex((node) => node.contains(target));
  if (distance < 0 || distance >= gap.distance) return;
  Object.assign(gap, { distance, target });
  if (isDisabled(target)) {
    if (!nothingFocused()) document.activeElement.blur();
    remember(target);
    return;
  }
  if (target.tabIndex < 0) focusGroup(target);
  else target.focus({ preventScroll: true });
  arrived = target;
}
