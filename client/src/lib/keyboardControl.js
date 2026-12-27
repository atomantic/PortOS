/**
 * Remembers which control the keyboard is on, so focus can come back when that control is disabled, replaced or removed.
 *
 * A browser then drops focus to <body> and the next Tab starts at the top of the page or dialog. When nothing takes a
 * removed control's place, what stayed around it gets focus, and Tab goes on from where the control stood. A mouse press
 * clears the memory: a mouse user keeps Space and the arrows for the page. Components use `useBusyControlFocus`, which
 * `App` mounts for every page, and `useSwapFocus`.
 */

import { focusGroup, isEditableTarget } from './a11yKeyboard.js';

const CONTROLS = 'button, input, select, textarea, a[href], [tabindex]';

let control = null;
// The control and the elements around it, inner first. A removed control no longer tells where it stood.
let place = [];
// For each of them, what stood before it in its parent, nearest first.
let earlier = [];
// The element that took a removed control's place, and what stood before the gap in it.
let standIn = null;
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

function precedingSiblings(node) {
  const siblings = [];
  for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) siblings.push(sibling);
  return siblings;
}

/** An element that is no control takes focus as a group. */
function focusPlace(element) {
  if (element.tabIndex < 0) focusGroup(element);
  else element.focus({ preventScroll: true });
}

function remember(element) {
  if (element === control) return;
  observer.disconnect();
  pageKey = null;
  control = element?.matches?.(CONTROLS) ? element : null;
  place = [];
  earlier = [];
  for (let node = control; node; node = node.parentElement) {
    place.push(node);
    earlier.push(precedingSiblings(node));
    // A fieldset disables its controls without an attribute on them.
    if (node === control || node.matches('fieldset')) observer.observe(node, { attributes: true, attributeFilter: ['disabled'] });
  }
  // A browser need not send a focusout for a removed control.
  if (control) observer.observe(document, { childList: true, subtree: true });
}

function takeStandIn(around, preceding) {
  // `byPointer` and `pageKey`: a press or a key for the page since the control left.
  if (!users || byPointer || pageKey?.defaultPrevented || !nothingFocused()) return;
  const level = around.findIndex((node) => node.isConnected);
  const group = around[level];
  if (!group?.closest('main, [role="dialog"]')) return;
  focusPlace(group);
  standIn = { group, before: preceding[level - 1]?.find((node) => node.parentElement === group) };
}

/**
 * The remembered control left the page. A later control has no claim to its place, but what stayed around it takes the
 * keyboard: in a later task, so `autoFocus`, `useSwapFocus` and the effects of the same change come first.
 */
function dropControl() {
  const around = place;
  const preceding = earlier;
  const used = pageKey?.defaultPrevented;
  remember(null);
  if (!used) setTimeout(() => takeStandIn(around, preceding));
}

// The browser would Tab from a group to its first control. Go on from where the removed one stood instead.
function tabFromStandIn(event) {
  const { group, before } = standIn;
  const scope = group.closest('main, [role="dialog"]');
  if (!scope || !before?.isConnected) return;
  const controls = [...scope.querySelectorAll(`${CONTROLS}, summary`)];
  const following = controls.findIndex((element) => !before.contains(element)
    && before.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING);
  const gapAt = following < 0 ? controls.length : following;
  const ring = [...controls.slice(gapAt), ...controls.slice(0, gapAt)];
  if (event.shiftKey) ring.reverse();
  for (const element of ring) {
    if (element.tabIndex < 0) continue;
    element.focus();
    // A disabled or hidden control refuses focus.
    if (document.activeElement !== element) continue;
    event.preventDefault();
    return;
  }
}

function returnFocus(records) {
  if (control && !control.isConnected) dropControl();
  // Its user gave the page a key meanwhile: the next Space belongs to the player, not to this control.
  else if (pageKey?.defaultPrevented) remember(null);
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
    if (event.key === 'Tab' && event.target === standIn?.group && !event.ctrlKey && !event.metaKey && !event.altKey) tabFromStandIn(event);
    onKeyboard();
  },
  // Assistive technology clicks the focused control without a press.
  click: (event) => { if (event.detail === 0 && event.target.contains(document.activeElement)) onKeyboard(); },
  focusin: (event) => {
    if (event.target !== standIn?.group) standIn = null;
    if (!byPointer) remember(event.target);
  },
  scroll: () => { scrolled = true; },
  focusout: () => {
    const left = control;
    // Wait for the control to be gone: a removed one says so before it leaves. Only a disabled one is still waited for.
    queueMicrotask(() => {
      if (!left || control !== left || document.activeElement === left) return;
      if (!left.isConnected) dropControl();
      else if (!isDisabled(left)) remember(null);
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
    standIn = null;
    for (const [type, listener] of Object.entries(listeners)) sourceOf(type).removeEventListener(type, listener, true);
  };
}

/** True while a disabled control still holds the keyboard's place, so focus returns to it when it is enabled again. */
export const awaitsKeyboardControl = () => Boolean(control?.isConnected && isDisabled(control));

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
  focusPlace(target);
  arrived = target;
}
