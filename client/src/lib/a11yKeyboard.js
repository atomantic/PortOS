/**
 * Keyboard-activation helpers for non-`<button>` clickables and global key handlers.
 *
 * Makes an element with `onClick` keyboard-operable (Enter/Space, `role`, `tabIndex`), plus predicates global key handlers consult: `<div onClick={select} {...clickableProps(select)}>`.
 */

import { safeReadBoolStorage } from './safeStorage.js';

/** Storage key for the persisted single-character shortcuts preference (default enabled). */
export const SINGLE_CHAR_SHORTCUTS_KEY = 'portos:singleCharShortcuts';

/**
 * True when bare single-character shortcuts are enabled (default `true` when unset).
 * Reads through `safeReadBoolStorage` so restricted storage environments share the
 * in-memory fallback with `useLocalStorageBool` controls.
 * @returns {boolean}
 */
export function areSingleCharShortcutsEnabled() {
  return safeReadBoolStorage(SINGLE_CHAR_SHORTCUTS_KEY, true);
}

function isPrintableSingleChar(key) {
  if (key === 'Spacebar') return true;
  if (typeof key !== 'string' || key.length === 0) return false;
  const chars = Array.from(key);
  if (chars.length !== 1) return false;
  const code = chars[0].codePointAt(0);
  return code >= 0x20 && code !== 0x7f;
}

function isAltGraphPrintable(event) {
  // Windows international layouts report AltGr as ctrlKey+altKey alongside AltGraph;
  // Linux reports AltGraph without ctrlKey/altKey (already not a command chord).
  return !event.metaKey
    && Boolean(event.ctrlKey && event.altKey)
    && isPrintableSingleChar(event.key)
    && event.getModifierState?.('AltGraph') === true;
}

function isCommandChord(event) {
  if (!event) return false;
  if (event.metaKey) return true;
  if (event.ctrlKey || event.altKey) return !isAltGraphPrintable(event);
  return false;
}

/**
 * True for a bare single-character printable key (letters, numbers, punctuation, symbols, and Space)
 * without a command modifier (`metaKey`, `ctrlKey`, `altKey`). Shift+character (such as `?`, `+`, `A`)
 * and AltGraph-composed printable characters (which Windows reports with `ctrlKey`+`altKey` and
 * `getModifierState('AltGraph')`) still count as single-character shortcuts under WCAG 2.2 SC 2.1.4.
 * @param {KeyboardEvent} event
 * @returns {boolean}
 */
export function isSingleCharKey(event) {
  if (!event || isCommandChord(event)) return false;
  return isPrintableSingleChar(event.key);
}

/**
 * Build an `onKeyDown` handler that invokes `handler` on Enter or Space (Space is `preventDefault`ed so the page doesn't scroll); `undefined` when `handler` isn't a function.
 * @param {(event: KeyboardEvent) => void} handler
 * @returns {((event: KeyboardEvent) => void) | undefined}
 */
const RADIO_GROUP_KEYS = new Set(['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End']);

/**
 * Enabled `role="radio"` controls this radiogroup owns. A nested radiogroup's radios stay with that group.
 * @param {EventTarget} root
 * @returns {HTMLElement[]}
 */
function radiosOwnedBy(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  return [...root.querySelectorAll('[role="radio"]')].filter((el) => {
    if (typeof el.closest === 'function' && el.closest('[role="radiogroup"]') !== root) return false;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    return true;
  });
}

/**
 * Roving-focus keyboard contract for a `role="radiogroup"` (WAI-ARIA 1.2 / WCAG 4.1.2).
 * ArrowRight/ArrowDown move to the next enabled radio, ArrowLeft/ArrowUp to the previous, both wrapping;
 * Home and End jump to the ends. The target is focused and clicked so the caller's `onClick` selects it.
 * Pair with a roving `tabIndex`: `0` on the checked radio (or the first when none is checked), `-1` on the rest.
 * @param {KeyboardEvent} event - keydown bubbling from a radio to the radiogroup (`onKeyDown={onRadioGroupKeyDown}`)
 */
export function onRadioGroupKeyDown(event) {
  if (!RADIO_GROUP_KEYS.has(event?.key)) return;
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const root = event.currentTarget;
  const radios = radiosOwnedBy(root);
  if (radios.length === 0) return;
  const fromTarget = radios.indexOf(event.target);
  // Arrows typed on a non-radio inside the group (a label, an action) are not radio navigation.
  if (fromTarget < 0 && event.target !== root) return;
  const current = fromTarget >= 0 ? fromTarget : radios.indexOf(document.activeElement);
  event.preventDefault();
  event.stopPropagation();
  let next;
  if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = radios.length - 1;
  else if (current < 0) next = (event.key === 'ArrowLeft' || event.key === 'ArrowUp') ? radios.length - 1 : 0;
  else {
    const direction = (event.key === 'ArrowRight' || event.key === 'ArrowDown') ? 1 : -1;
    next = (current + direction + radios.length) % radios.length;
  }
  const target = radios[next];
  target.focus();
  target.click();
}

/** The rows `onRovingMenuKeyDown` moves between. */
export const MENU_ITEM_SELECTOR = '[role^="menuitem"]:not(:disabled)';

/**
 * Roving-focus keyboard contract for a `role="menu"`: ArrowUp/ArrowDown wrap, Home/End jump to the ends,
 * and Tab calls `closeToTrigger` (close and refocus the trigger) before the browser moves focus on.
 * Ctrl, ⌘ and Alt chords are left to the browser.
 * @param {KeyboardEvent} event - keydown on the menu container (`event.currentTarget`)
 * @param {() => void} closeToTrigger
 */
export function onRovingMenuKeyDown(event, closeToTrigger) {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === 'Tab') {
    closeToTrigger();
    return;
  }
  const nodes = [...event.currentTarget.querySelectorAll(MENU_ITEM_SELECTOR)];
  if (!nodes.length) return;
  const idx = nodes.indexOf(document.activeElement);
  let next;
  if (event.key === 'ArrowDown') next = idx === -1 ? 0 : (idx + 1) % nodes.length;
  else if (event.key === 'ArrowUp') next = idx === -1 ? nodes.length - 1 : (idx - 1 + nodes.length) % nodes.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = nodes.length - 1;
  else return;
  event.preventDefault();
  nodes[next]?.focus();
}

/**
 * Up, Down, Home and End move focus between the buttons of a long list that is one Tab stop, and stop at its ends.
 * Moving presses nothing. Pair with a roving `tabIndex` and a group label that names the arrow keys.
 * @param {KeyboardEvent} event - keydown on the list container (`onKeyDown={onRovingListKeyDown}`)
 */
export function onRovingListKeyDown(event) {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const buttons = [...event.currentTarget.querySelectorAll('button:not(:disabled)')];
  const current = buttons.indexOf(event.target);
  if (current < 0) return;
  const next = { ArrowUp: current - 1, ArrowDown: current + 1, Home: 0, End: buttons.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  buttons[next]?.focus();
}

/**
 * `onRovingListKeyDown` for buttons laid out in rows: Left and Right move by one button, Up and Down by one row, Home and End
 * go to the ends; none wraps. Rows are told apart by `offsetTop`, so the column count may change with the width.
 * Pair with a roving `tabIndex` and a list label that names the arrow keys.
 * @param {KeyboardEvent} event - keydown on the grid container (`onKeyDown={onRovingGridKeyDown}`)
 */
export function onRovingGridKeyDown(event) {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const buttons = [...event.currentTarget.querySelectorAll('button:not(:disabled)')];
  const current = buttons.indexOf(event.target);
  if (current < 0) return;
  let next;
  if (event.key === 'ArrowLeft') next = current - 1;
  else if (event.key === 'ArrowRight') next = current + 1;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = buttons.length - 1;
  else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    const rows = [];
    for (const button of buttons) {
      if (rows.at(-1)?.[0].offsetTop === button.offsetTop) rows.at(-1).push(button);
      else rows.push([button]);
    }
    const row = rows.findIndex((cells) => cells.includes(event.target));
    const cells = rows[row + (event.key === 'ArrowDown' ? 1 : -1)];
    // A shorter last row gives its last button.
    if (cells) next = buttons.indexOf(cells[Math.min(rows[row].indexOf(event.target), cells.length - 1)]);
  } else return;
  event.preventDefault();
  buttons[next]?.focus();
}

export function onActivateKeyDown(handler) {
  if (typeof handler !== 'function') return undefined;
  return (event) => {
    // Ignore keys bubbled from a focusable descendant (e.g. a row's Delete button), or we'd preventDefault its native activation.
    if (event.currentTarget != null && event.target !== event.currentTarget) return;
    // `' '` is the modern key value; `'Spacebar'` covers legacy engines.
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      handler(event);
    }
  };
}

/**
 * ARIA + keyboard props making a non-`<button>` clickable keyboard-accessible; spread alongside the element's `onClick`.
 * @param {(event: Event) => void} handler - The same activation handler wired to `onClick`.
 * @param {object} [options]
 * @param {string} [options.role='button'] - ARIA role to advertise.
 * @param {boolean} [options.disabled=false] - When true, marks the element `aria-disabled` and keeps it out of the tab order.
 * @returns {{ role: string, tabIndex?: number, onKeyDown?: Function, 'aria-disabled'?: boolean }}
 */
export function clickableProps(handler, { role = 'button', disabled = false } = {}) {
  if (disabled) {
    return { role, 'aria-disabled': true };
  }
  return {
    role,
    tabIndex: 0,
    onKeyDown: onActivateKeyDown(handler),
  };
}

/**
 * True when a keystroke is a Space press on a focused button-like element, native disclosure summary or player with native controls, where the browser activates the control.
 * App-global Space handlers (push-to-talk, shortcut maps) must stand down for these or they swallow every keyboard button press; anchors activate on Enter only.
 * @param {KeyboardEvent} event
 * @returns {boolean}
 */
export function isButtonActivation(event) {
  const isSpace = event?.key === ' ' || event?.key === 'Spacebar' || event?.code === 'Space';
  if (!isSpace) return false;
  const target = event.target;
  if (typeof target?.closest !== 'function') return false;
  return target.closest('button, [role="button"], details > summary:first-of-type, video[controls], audio[controls]') != null;
}

const ENTER_ACTIVATABLE_CONTROLS = [
  'button',
  'a[href]',
  'details > summary:first-of-type',
  ...['button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'switch', 'checkbox', 'radio', 'treeitem'].map((role) => `[role="${role}"]`),
].join(', ');

/**
 * True when an Enter press targets a natively Enter-activatable control (button, link with `href`,
 * disclosure summary) or interactive ARIA control, where the browser or control owns activation.
 * @param {KeyboardEvent} event
 * @returns {boolean}
 */
function isEnterActivation(event) {
  if (event?.key !== 'Enter') return false;
  const target = event.target;
  if (typeof target?.closest !== 'function') return false;
  return target.closest(ENTER_ACTIVATABLE_CONTROLS) != null;
}

export function isRepeatedOrComposingKey(event) {
  const native = event.nativeEvent ?? event;
  return event.repeat || native.isComposing || native.keyCode === 229;
}

function blurOnEnter(event, focusAfter) {
  if (event.key !== 'Enter' || isRepeatedOrComposingKey(event)) return;
  event.preventDefault();
  const field = event.currentTarget;
  field.blur();
  focusAfter(field);
}

/** `onKeyDown` for a one-line field that saves on blur: Enter saves through the field's own `onBlur` and keeps focus in the field. */
export function commitOnEnter(event) {
  blurOnEnter(event, (field) => field.focus({ preventScroll: true }));
}

/**
 * `commitOnEnter` for a page that plays with Space (the DAW, a timeline). Wrap the field in its own named `role="group"`:
 * focus goes there after Enter, so Space plays and Tab returns to the field.
 */
export function commitOnEnterToGroup(event) {
  blurOnEnter(event, (field) => focusGroup(field.closest('[role="group"]')));
}

// Native buttons synthesize clicks from Enter, including repeats.
export function preventAccidentalEnter(event) {
  if (event.key === 'Enter' && isRepeatedOrComposingKey(event)) event.preventDefault();
}

/**
 * True for "press this control" keys: Enter or Space, matched on `code` as well as `key` so raw `KeyboardEvent.code` surfaces (game/drill input) agree.
 * @param {KeyboardEvent} event
 * @returns {boolean}
 */
export function isPressKey(event) {
  return event?.key === 'Enter'
    || event?.key === ' '
    || event?.key === 'Spacebar'
    || event?.code === 'Space';
}

/**
 * True when an event came from a field the user is typing into (standard form fields or contentEditable), so single-key shortcuts and bare arrows never steal a keystroke.
 * @param {EventTarget | null} el
 * @returns {boolean}
 */
export function isEditableTarget(el) {
  if (!el || typeof el.tagName !== 'string') return false;
  if (el.isContentEditable) return true;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
}

/**
 * True when an event originated inside an interactive `role="application"` widget (such as the world map), which handles its own arrow/Space/Enter keys.
 * @param {EventTarget | null} el
 * @returns {boolean}
 */
function isApplicationTarget(el) {
  return typeof el?.closest === 'function' && el.closest('[role="application"]') != null;
}

/**
 * Give focus to a named group before the focused control inside or beside it goes away (a row deleted, an editor closed).
 * Tab continues from the group. The group is no tab stop and takes no keys, so page shortcuts such as Space still work.
 * After a mouse press on a `passPointerFocusProps` surface only Tab's place moves: no ring appears around the group.
 * @param {HTMLElement | null | undefined} group
 */
export function focusGroup(group) {
  if (!group) return;
  group.tabIndex = -1;
  group.focus({ preventScroll: true });
  if (pointerSurface?.contains(group)) group.blur();
}

// The `passPointerFocusProps` surface the mouse was last pressed on, until a key is pressed there.
let pointerSurface = null;

const NAVIGATION_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
const NAVIGATION_WIDGETS = [
  '[role="separator"][tabindex]',
  'input[type="range"]',
  ...['tab', 'slider', 'radio', 'option', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'treeitem', 'gridcell'].map((role) => `[role="${role}"]`),
].join(', ');

/**
 * True for an arrow, Home, End or Page key pressed inside a control that moves by those keys itself (a tab strip, splitter, slider, menu, list, tree or grid).
 * @param {KeyboardEvent} event
 * @returns {boolean}
 */
function isWidgetNavigation(event) {
  return NAVIGATION_KEYS.has(event.key) && typeof event.target?.closest === 'function' && event.target.closest(NAVIGATION_WIDGETS) != null;
}

/**
 * The one predicate every app-global key handler (`useKeyboardShortcuts`, `useKeyCapture`) consults before acting on a window keystroke. Add new guards here, never at one caller (#4748).
 * Always ignored: editable targets (a range slider is not one), native button Space activation (`isButtonActivation`), focused-control Enter activation (`isEnterActivation`),
 * `role="application"` widgets (`isApplicationTarget`), and the arrow, Home, End and Page keys of a control that moves by them (`isWidgetNavigation`).
 * Ignored by default, opt out per handler:
 * - ⌘/Ctrl/Alt chords (`allowChords`); a raw physical-key handler (keyer, game) passes `true` because dropping a chorded keydown strands it with no keyup.
 * - OS auto-repeat (`ignoreRepeat`); a handler tracking press/release itself passes `false`.
 * - An open `aria-modal` dialog (`enabledInDialog`); a surface INSIDE the dialog opts back in.
 * None of it applies to `ownField`, the text field a surface puts behind itself to take composed text: its keys are the surface's.
 * @param {KeyboardEvent} event
 * @param {object}  [options]
 * @param {boolean} [options.enabledInDialog=false] act even while a dialog is open
 * @param {boolean} [options.ignoreRepeat=true]     drop OS auto-repeat keydowns
 * @param {boolean} [options.allowChords=false]     act on ⌘/Ctrl/Alt chords too
 * @param {Element | null} [options.ownField]       the surface's own hidden text field
 * @returns {boolean} true when the handler must stand down
 */
export function shouldIgnoreGlobalKey(event, { enabledInDialog = false, ignoreRepeat = true, allowChords = false, ownField = null } = {}) {
  if (ownField && event.target === ownField) return false;
  // Cheapest guards first: runs on every keystroke of every mounted consumer.
  if (!allowChords && isCommandChord(event)) return true;
  if (ignoreRepeat && event.repeat) return true;
  if (!areSingleCharShortcutsEnabled() && isSingleCharKey(event)) return true;
  // A range slider moves by the navigation keys only (`isWidgetNavigation`): Space and letters stay with the page.
  if (isEditableTarget(event.target) && !event.target.matches?.('input[type="range"]')) return true;
  if (isButtonActivation(event)) return true;
  if (isEnterActivation(event)) return true;
  if (isApplicationTarget(event.target)) return true;
  if (isWidgetNavigation(event)) return true;
  if (!enabledInDialog && document.querySelector('[aria-modal="true"]')) return true;
  return false;
}

/**
 * True when a window keydown is the voice push-to-talk hotkey and nothing else owns the key. The voice widget and the gate that stands in for it while its chunk loads must agree, so both ask here.
 * Chords and open dialogs are let through on purpose: push-to-talk stays reachable while a modal is up. Editable targets (SELECT included), auto-repeat and Space on a focused button still stand it down.
 * @param {KeyboardEvent} event
 * @param {string} hotkey - the configured `KeyboardEvent.code` (default `Space`)
 * @returns {boolean}
 */
export function isPushToTalkKey(event, hotkey) {
  return event.code === hotkey && !shouldIgnoreGlobalKey(event, { allowChords: true, enabledInDialog: true });
}

/**
 * True for a backtab (Shift+Tab), the gesture a key-capturing widget must release to the browser (WCAG 2.1.2): `term.attachCustomKeyEventHandler((e) => !isFocusEscapeKey(e))`
 * for the Shell xterm; plain Tab stays claimed for completion. Chorded variants pass through to browser/OS shortcuts.
 * @param {KeyboardEvent} event
 * @returns {boolean}
 */
export function isFocusEscapeKey(event) {
  return event?.key === 'Tab' && event?.shiftKey === true;
}

/**
 * Props for the ROOT of a surface that owns a key globally (drill, keyer, rig): suppressing `mousedown` focus stops a clicked button taking the key over.
 */
// Last control whose pointer focus was suppressed: `useFocusTrap` restores focus to it (WCAG 2.4.3) when nothing holds focus; only `isConnected` is checked.
let pointerFocusSuppressed = null;

export const noPointerFocusSurfaceProps = {
  onMouseDownCapture: (event) => {
    const control = event.target?.closest?.('button, [role="button"]');
    if (!control) return;
    event.preventDefault();
    pointerFocusSuppressed = control;
  },
};

/** Controls that would hold Space or the arrows after a mouse press. */
const KEY_HOLDING_CONTROLS = 'button, [role="button"], [role="separator"][tabindex], summary';
let pointerPassed = null;

/**
 * Props for the ROOT of a workspace that owns keys and is full of controls (the DAW): the mouse leaves no button, tab, divider, picker or checkbox holding Space and the arrows.
 * Unlike `noPointerFocusSurfaceProps`, focus passes through the pressed control: a field that had it commits its text, and Tab goes on from the control.
 * A key press never moves focus. Portaled menus and dialogs, and a nested `noPointerFocusSurfaceProps` surface, keep their own behavior.
 */
export const passPointerFocusProps = {
  onMouseDown: (event) => {
    pointerSurface = event.currentTarget;
    const doc = event.currentTarget.ownerDocument;
    if (event.defaultPrevented) {
      // A nested surface left focus where it was. A one-line field commits its text; a code editor keeps its caret.
      if (doc.activeElement?.tagName === 'INPUT' && event.currentTarget.contains(event.target)) doc.activeElement.blur();
      return;
    }
    const control = event.target.closest(KEY_HOLDING_CONTROLS);
    if (!control || !event.currentTarget.contains(control)) return;
    event.preventDefault();
    control.focus({ preventScroll: true });
    doc.activeElement?.blur();
    pointerFocusSuppressed = control;
    pointerPassed = control;
  },
  onKeyDownCapture: () => { pointerSurface = null; },
  // Assistive technology clicks without a press.
  onClickCapture: (event) => { if (event.detail === 0) pointerSurface = null; },
  onChange: (event) => {
    if (pointerSurface?.contains(event.target) && event.target.matches('select, input[type="checkbox"], input[type="radio"]')) event.target.blur();
  },
};

/**
 * Give focus back to the control that opened a menu. After a mouse press on a `passPointerFocusProps` surface only Tab's
 * place moves there: the page keeps Space, which would otherwise open the menu again.
 * @param {{ focus: () => void } | null | undefined} control
 */
export function returnFocus(control) {
  control?.focus();
  const focused = document.activeElement;
  if (!pointerSurface?.contains(focused)) return;
  focused.blur();
  pointerFocusSuppressed = focused;
  pointerPassed = focused;
}

/**
 * The control a pointer press last kept focus off, if still in the document; focus restoration reads it when nothing is focused.
 * `passed` is true on a `passPointerFocusProps` surface, which wants its keys back afterwards.
 * @returns {{ control: Element | null, passed: boolean }}
 */
export function pointerFocusOpener() {
  const control = pointerFocusSuppressed?.isConnected ? pointerFocusSuppressed : null;
  return { control, passed: !!control && control === pointerPassed };
}
