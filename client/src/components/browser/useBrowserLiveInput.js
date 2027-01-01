/**
 * Turns the mouse, touch and keys on the live picture of a tab into input for that tab, while `active`.
 *
 * A mouse is passed on as it is. A finger taps or scrolls, as sites for a desktop browser expect. Keys go out as key
 * events; text that an input method, a phone keyboard or a dead key composes lands in a hidden field and goes out as
 * text, once.
 */
import { useCallback, useEffect, useRef } from 'react';
import useKeyCapture from '../../hooks/useKeyCapture.js';
import { isFocusEscapeKey } from '../../lib/a11yKeyboard.js';
import {
  backspaceInput, isAltCharacter, keyInput, modifiersOf, picturePoint, pictureScale, textInput, writesToField,
} from '../../lib/browserLiveInput.js';

const BUTTONS = [[1, 'left'], [2, 'right'], [4, 'middle']];
// Less than this is a tap.
const SCROLL_START_PX = 8;
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_PX = 5;
// Wheels that count in lines or pages.
const WHEEL_UNIT_PX = [1, 16, 400];
// Stands before the caret, so a phone keyboard has something to delete and Backspace shows up at all.
const SENTINEL = String.fromCharCode(0x200b);

const keyId = (event) => event.code || event.key;

/**
 * @param {object} options
 * @param {boolean} options.active
 * @param {{ width: number, height: number, top: number } | null} options.page - what the picture shows
 * @param {(events: object[]) => void} options.send
 * @param {() => void} options.onPaste - the paste shortcut was pressed
 * @returns {{ surfaceRef, imageRef, fieldRef, surfaceProps: object, fieldProps: object, showKeyboard: () => void }}
 */
export default function useBrowserLiveInput({ active, page, send, onPaste }) {
  const surfaceRef = useRef(null);
  const imageRef = useRef(null);
  const fieldRef = useRef(null);
  const buttonsRef = useRef(new Map());
  const keysRef = useRef(new Map());
  const touchRef = useRef(null);
  const clickRef = useRef({ count: 0 });
  const composingRef = useRef(false);

  const pointAt = (event, options) => {
    const box = imageRef.current?.getBoundingClientRect();
    return box && page ? picturePoint(event, box, page, options) : null;
  };

  const sendField = () => {
    const field = fieldRef.current;
    const text = field.value.replaceAll(SENTINEL, '');
    const deleted = !field.value.includes(SENTINEL);
    if (!text && !deleted) return;
    field.value = SENTINEL;
    send(text ? textInput(text) : backspaceInput());
  };
  // A word still being composed belongs to the place where it was typed, not to the one tapped next.
  const finishComposing = () => {
    if (!composingRef.current) return;
    fieldRef.current.blur();
    composingRef.current = false;
    sendField();
    fieldRef.current.focus({ preventScroll: true });
  };

  const countClick = (event, button) => {
    const last = clickRef.current;
    const again = last.button === button && event.timeStamp - last.time < MULTI_CLICK_MS
      && Math.hypot(event.clientX - last.x, event.clientY - last.y) < MULTI_CLICK_PX;
    clickRef.current = { button, time: event.timeStamp, x: event.clientX, y: event.clientY, count: again ? (last.count % 3) + 1 : 1 };
    return clickRef.current.count;
  };

  // A second button reports no pointerdown of its own, and a release outside the window no pointerup, so every event is
  // compared with what is held.
  const syncMouse = (event) => {
    const held = buttonsRef.current;
    const modifiers = modifiersOf(event);
    const changes = [];
    for (const [bit, button] of BUTTONS) {
      const pressed = Boolean(event.buttons & bit);
      if (pressed && !held.has(button) && event.button >= 0) {
        const point = pointAt(event);
        if (!point) continue;
        const clicks = countClick(event, button);
        held.set(button, clicks);
        changes.push({ type: 'down', ...point, button, clicks, modifiers });
      } else if (!pressed && held.has(button)) {
        changes.push({ type: 'up', ...pointAt(event, { clamp: true }), button, clicks: held.get(button), modifiers });
        held.delete(button);
      }
    }
    if (!changes.length) {
      const point = pointAt(event, { clamp: held.size > 0 });
      if (point) changes.push({ type: 'move', ...point, modifiers });
    }
    if (changes.length) send(changes);
  };

  const scrollTouch = (event) => {
    const touch = touchRef.current;
    if (touch?.id !== event.pointerId) return;
    if (!touch.scrolling && Math.hypot(event.clientX - touch.startX, event.clientY - touch.startY) < SCROLL_START_PX) return;
    touch.scrolling = true;
    const scale = pictureScale(imageRef.current.getBoundingClientRect(), page);
    send([{ type: 'wheel', ...touch.point, dx: (touch.x - event.clientX) / scale, dy: (touch.y - event.clientY) / scale, modifiers: 0 }]);
    touch.x = event.clientX;
    touch.y = event.clientY;
  };
  const endTouch = (event) => {
    const touch = touchRef.current;
    if (touch?.id !== event.pointerId) return;
    touchRef.current = null;
    if (touch.scrolling) return;
    finishComposing();
    const press = { ...touch.point, button: 'left', clicks: countClick(event, 'left'), modifiers: 0 };
    send([{ type: 'move', ...touch.point, modifiers: 0 }, { type: 'down', ...press }, { type: 'up', ...press }]);
  };

  const letGo = useCallback(() => {
    touchRef.current = null;
    if (!buttonsRef.current.size && !keysRef.current.size) return;
    buttonsRef.current.clear();
    keysRef.current.clear();
    send([{ type: 'release' }]);
  }, [send]);

  // Another window takes the releases that this one waits for.
  useEffect(() => {
    if (!active) return undefined;
    fieldRef.current?.focus({ preventScroll: true });
    window.addEventListener('blur', letGo);
    return () => {
      window.removeEventListener('blur', letGo);
      letGo();
    };
  }, [active, letGo]);

  const onWheelRef = useRef(null);
  onWheelRef.current = (event) => {
    // The browser zooms PortOS with it.
    if (event.ctrlKey) return;
    const point = pointAt(event);
    if (!point) return;
    event.preventDefault();
    const unit = WHEEL_UNIT_PX[event.deltaMode] ?? 1;
    send([{ type: 'wheel', ...point, dx: event.deltaX * unit, dy: event.deltaY * unit, modifiers: modifiersOf(event) }]);
  };
  // React listens for wheels passively, and then the page scrolls as well.
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!active || !surface) return undefined;
    const onWheel = (event) => onWheelRef.current(event);
    surface.addEventListener('wheel', onWheel, { passive: false });
    return () => surface.removeEventListener('wheel', onWheel);
  }, [active]);

  useKeyCapture({
    enabled: active,
    ownFieldRef: fieldRef,
    onKeyDown: (event) => {
      // Tab moves between PortOS's own controls, and Shift+Tab is the way out of the picture.
      if (event.key === 'Tab' && (isFocusEscapeKey(event) || event.target !== fieldRef.current)) return false;
      if (event.key === 'CapsLock' || writesToField(event)) return false;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'v') {
        onPaste();
        return true;
      }
      if (isAltCharacter(event)) {
        send(textInput(event.key));
        return true;
      }
      // The Enter that pressed Control this tab can still be down.
      if (event.repeat && !keysRef.current.has(keyId(event))) return true;
      const down = keyInput('keydown', event);
      // macOS reports no release of a key pressed with Command. It is let go here, and a release elsewhere is only claimed.
      const chord = event.metaKey && event.key !== 'Meta';
      keysRef.current.set(keyId(event), chord ? null : down);
      send(chord ? [down, { ...down, type: 'keyup' }] : [down]);
      return true;
    },
    onKeyUp: (event) => {
      const keys = keysRef.current;
      const key = keys.get(keyId(event));
      if (!keys.delete(keyId(event))) return false;
      if (!key) return true;
      const released = [keyInput('keyup', event)];
      if (event.key === 'Meta') {
        // Nor one of a key that was down before it.
        for (const held of keys.values()) if (held) released.push({ ...held, type: 'keyup' });
        keys.clear();
      }
      send(released);
      return true;
    },
  });

  const surfaceProps = active ? {
    onPointerDown: (event) => {
      if (event.pointerType === 'touch') {
        const point = touchRef.current ? null : pointAt(event);
        // A second finger zooms PortOS, so the first one is no tap.
        touchRef.current = point && { id: event.pointerId, point, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, scrolling: false };
        return;
      }
      finishComposing();
      fieldRef.current.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture?.(event.pointerId);
      syncMouse(event);
    },
    onPointerMove: (event) => (event.pointerType === 'touch' ? scrollTouch(event) : syncMouse(event)),
    onPointerUp: (event) => (event.pointerType === 'touch' ? endTouch(event) : syncMouse(event)),
    onPointerCancel: letGo,
    // Keeps focus, and with it the phone keyboard, in the hidden field.
    onMouseDown: (event) => event.preventDefault(),
    onContextMenu: (event) => event.preventDefault(),
  } : {};

  const fieldProps = {
    defaultValue: SENTINEL,
    onInput: (event) => { if (!event.nativeEvent.isComposing) sendField(); },
    onCompositionStart: () => { composingRef.current = true; },
    onCompositionEnd: () => { composingRef.current = false; sendField(); },
  };

  const showKeyboard = () => {
    const field = fieldRef.current;
    field.inputMode = 'text';
    // A focused field does not open the keyboard again.
    field.blur();
    field.focus({ preventScroll: true });
  };

  return { surfaceRef, imageRef, fieldRef, surfaceProps, fieldProps, showKeyboard };
}
