/**
 * Input for the live view of a browser tab: pointer and key events as `browser-live:input` events, and their send queue.
 *
 * Limits and event shapes: `server/lib/socketContracts/browserLiveSchemas.js`.
 */
import { isMac } from './platform.js';
import { isRepeatedOrComposingKey } from './a11yKeyboard.js';

const MAX_EVENTS = 64;
const MAX_DISTANCE = 100_000;
// Code points, each at most two of the 10,000 units the server takes.
const TEXT_PARTS = /[\s\S]{1,5000}/gu;
/** What the **Paste text** box takes. */
export const PASTE_LIMIT = 100_000;

const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;
export const modifiersOf = (event) => (event.altKey ? ALT : 0) | (event.ctrlKey ? CTRL : 0) | (event.metaKey ? META : 0) | (event.shiftKey ? SHIFT : 0);

/** Pixels on this screen for one unit of the tab. The picture keeps its shape inside `box`, which can be wider or taller. */
export const pictureScale = (box, page) => Math.min(box.width / page.width, box.height / page.height);

/**
 * The point of the tab under a pointer, or null beside the picture. `clamp` gives the nearest point instead, for a drag
 * that left it.
 */
export function picturePoint({ clientX, clientY }, box, page, { clamp = false } = {}) {
  const scale = pictureScale(box, page);
  if (!(scale > 0)) return null;
  const x = page.width / 2 + (clientX - box.left - box.width / 2) / scale;
  const y = page.height / 2 + (clientY - box.top - box.height / 2) / scale;
  const inside = x >= 0 && y >= page.top && x < page.width && y < page.height;
  if (!inside && !clamp) return null;
  return {
    x: Math.min(Math.max(x, 0), page.width - 1),
    y: Math.min(Math.max(y, page.top), page.height - 1) - page.top,
  };
}

export const keyInput = (type, event) => ({
  type, key: event.key, code: event.code, keyCode: event.keyCode, location: event.location, modifiers: modifiersOf(event),
});

export const textInput = (text) => (text.match(TEXT_PARTS) ?? []).map((part) => ({ type: 'text', text: part }));

const BACKSPACE = { key: 'Backspace', code: 'Backspace', keyCode: 8, location: 0, modifiers: 0 };
export const backspaceInput = () => [{ type: 'keydown', ...BACKSPACE }, { type: 'keyup', ...BACKSPACE }];

/** True for a key whose text the input method or phone keyboard writes into the focused field. */
export const writesToField = (event) => (!event.repeat && isRepeatedOrComposingKey(event)) || ['Dead', 'Process', 'Unidentified'].includes(event.key);

/** True for a character typed with AltGr, or with Option on a Mac: the modifier belongs to the character. */
export const isAltCharacter = (event) => [...event.key].length === 1 && !event.metaKey
  && (event.getModifierState?.('AltGraph') === true || (isMac && event.altKey && !event.ctrlKey));

// Adds one event to the waiting ones. Only what a newer event replaces is dropped, never a button or a release.
function enqueue(events, event) {
  const last = events.at(-1);
  if (event.type === 'move' && last?.type === 'move') events[events.length - 1] = event;
  else if (event.type === 'wheel' && last?.type === 'wheel' && last.modifiers === event.modifiers) {
    events[events.length - 1] = { ...event, dx: bounded(last.dx + event.dx), dy: bounded(last.dy + event.dy) };
  } else if (event.type === 'keydown' && last?.type === 'keydown' && last.code === event.code && last.key === event.key) {
    // A held key must not go on after its release on a slow connection.
  } else events.push(event);
}
const bounded = (distance) => Math.min(Math.max(distance, -MAX_DISTANCE), MAX_DISTANCE);

/**
 * Sends events in order, one batch at a time: the next one leaves after `done(seq)`. A slow connection so merges moves
 * and scrolls instead of building a backlog, and nothing can overtake a release on the way.
 * @param {(batch: { seq: number, events: object[] }) => void} emit
 */
export function createInputQueue(emit) {
  let waiting = [];
  let seq = 0;
  let inFlight = false;
  const flush = () => {
    if (inFlight || !waiting.length) return;
    inFlight = true;
    seq += 1;
    emit({ seq, events: waiting.splice(0, MAX_EVENTS) });
  };
  return {
    push(events) {
      for (const event of events) enqueue(waiting, event);
      if (waiting.length > MAX_EVENTS) waiting = waiting.filter(({ type }) => type !== 'move');
      flush();
    },
    done(doneSeq) {
      if (doneSeq !== seq) return;
      inFlight = false;
      flush();
    },
  };
}
