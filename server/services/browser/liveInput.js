/**
 * Control of live PortOS Browser tabs: which viewer holds a tab, and the mouse, keys, text and navigation it sends.
 *
 * One viewer holds a tab, over the CDP session of its own view. Every way to lose control lets go of the held mouse
 * buttons and keys once, before that session closes, or the page would keep them pressed.
 *
 * Events run strictly one after another, because each one waits for the authority check and for Chrome. Keys, text,
 * points and addresses never reach a log: log only fixed messages here, as an error can echo what was sent.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { navigateWithChecks } from '../../lib/browser/navigationChecks.js';
import { navigateSchema } from '../../lib/browserValidation.js';
import { navigateOpenTabPinned } from './pinnedNavigation.js';

// A page that is busy or shows a dialog answers late or never. Chrome has the event by then.
const ANSWER_MS = 2000;
const RELEASE_MS = 1000;
// With one batch at a time this bounds the rate a viewer can send at.
const BATCH_MS = 15;

const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;
const BUTTON_BITS = { left: 1, right: 2, middle: 4 };
// Chrome on macOS runs these shortcuts only as commands. Elsewhere a command takes the place of the shortcut.
const EDIT_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', y: 'redo', z: 'undo' };
// A page that hangs gets no new presses: they would all land when it wakes up.
const ENDS_A_PRESS = new Set(['up', 'keyup', 'release']);

const LATE = Symbol('late');
async function within(promise, ms) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, LATE); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const keyId = ({ code, key }) => code || key;
const bitsOf = (buttons) => [...buttons.keys()].reduce((bits, button) => bits | BUTTON_BITS[button], 0);

function typedText({ key, modifiers }) {
  if (modifiers & (ALT | CTRL | META)) return undefined;
  if (key === 'Enter') return '\r';
  return [...key].length === 1 ? key : undefined;
}

function editCommands({ key, modifiers }) {
  if (!(modifiers & (CTRL | META)) || modifiers & ALT) return undefined;
  const command = EDIT_COMMANDS[key.toLowerCase()];
  return command && [command === 'undo' && modifiers & SHIFT ? 'redo' : command];
}

/** Let go of everything held. The commands leave in this tick, so the session may close once this settles. */
function releaseHeld({ view: { session }, buttons, keys }) {
  const sent = [];
  for (const [button, clickCount] of [...buttons]) {
    buttons.delete(button);
    // Away from the page: letting go where the button went down would complete the click.
    sent.push(session.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: -1, y: -1, button, buttons: bitsOf(buttons), clickCount,
    }));
  }
  for (const key of [...keys.values()].reverse()) sent.push(session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }));
  keys.clear();
  return within(Promise.allSettled(sent), RELEASE_MS);
}

/** Resolves to false when Chrome did not answer in time. */
async function perform(control, event) {
  const { view: { session }, buttons, keys } = control;
  const send = async (method, params) => await within(session.send(method, params), ANSWER_MS) !== LATE;
  const mouse = (type, params) => send('Input.dispatchMouseEvent', {
    type, x: event.x / control.scale, y: event.y / control.scale, modifiers: event.modifiers, buttons: bitsOf(buttons), ...params,
  });
  switch (event.type) {
    case 'move':
      return mouse('mouseMoved', { button: buttons.keys().next().value ?? 'none' });
    case 'wheel':
      return mouse('mouseWheel', { deltaX: event.dx / control.scale, deltaY: event.dy / control.scale });
    case 'down':
      if (buttons.has(event.button)) {
        // Its release never came.
        await releaseHeld(control);
        if (control.released) return true;
      }
      buttons.set(event.button, event.clicks);
      return mouse('mousePressed', { button: event.button, clickCount: event.clicks });
    case 'up':
      if (!buttons.delete(event.button)) return true;
      return mouse('mouseReleased', { button: event.button, clickCount: event.clicks });
    case 'keydown': {
      const autoRepeat = keys.has(keyId(event));
      const key = {
        key: event.key, code: event.code, windowsVirtualKeyCode: event.keyCode,
        ...(event.location === 3 ? { isKeypad: true } : { location: event.location }),
      };
      keys.set(keyId(event), key);
      const text = typedText(event);
      return send('Input.dispatchKeyEvent', {
        type: text ? 'keyDown' : 'rawKeyDown', ...key, modifiers: event.modifiers, autoRepeat, text, commands: editCommands(event),
      });
    }
    case 'keyup': {
      const key = keys.get(keyId(event));
      if (!keys.delete(keyId(event))) return true;
      return send('Input.dispatchKeyEvent', { type: 'keyUp', ...key, modifiers: event.modifiers });
    }
    case 'text':
      return send('Input.insertText', { text: event.text });
    default:
      return await releaseHeld(control) !== LATE;
  }
}

/**
 * Chrome takes points in CSS pixels, and the picture is not in them while the tab is zoomed. A frame does not tell the
 * browser zoom, so it is read before each batch. Resolves to false when the page does not answer.
 */
async function readScale(control) {
  const metrics = await within(control.view.session.send('Page.getLayoutMetrics'), ANSWER_MS);
  if (metrics === LATE) return false;
  const { scale = 1, zoom = 1 } = metrics.cssVisualViewport ?? {};
  control.scale = scale * zoom;
  return true;
}

async function stepHistory({ session }, offset) {
  const { currentIndex, entries } = await session.send('Page.getNavigationHistory');
  const entry = entries[currentIndex + offset];
  if (!entry) return 'NO_HISTORY';
  await session.send('Page.navigateToHistoryEntry', { entryId: entry.id });
  return null;
}

async function openAddress({ targetId }, url) {
  if (!navigateSchema.safeParse({ url }).success) return 'UNSAFE_URL';
  await navigateWithChecks(url, (address, pin) => navigateOpenTabPinned(targetId, address, pin));
  return null;
}

const NAVIGATIONS = {
  back: (view) => stepHistory(view, -1),
  forward: (view) => stepHistory(view, 1),
  reload: async ({ session }) => { await session.send('Page.reload'); return null; },
  address: openAddress,
};

/**
 * @param {object} views
 * @param {(view: object) => Promise<boolean>} views.isAllowed - current host control of an open view; ends the view without it
 * @param {(targetId: string) => object[]} views.watching - the attached views of a tab
 */
export function createLiveInput({ isAllowed, watching }) {
  // By tab. A control that ended stays until Chrome has its releases, so the next holder starts after them.
  const controls = new Map();

  const holderOf = (targetId) => {
    const control = controls.get(targetId);
    return control && !control.released ? control : null;
  };
  const heldBy = (view, controlId) => {
    const control = holderOf(view.targetId);
    return control?.view === view && (!controlId || control.id === controlId) ? control : null;
  };

  /** Tell a view who holds its tab. Read after the check, so the last message sent is always the current state. */
  async function tell(view, takeSeq) {
    if (!await isAllowed(view)) return;
    const control = holderOf(view.targetId);
    const own = control?.view === view;
    view.socket.emit('browser-live:control', {
      viewId: view.id,
      holder: own ? 'you' : control ? 'other' : 'none',
      controlId: own ? control.id : null,
      ended: view.controlEnd ?? null,
      ...(takeSeq != null ? { takeSeq } : {}),
    });
  }
  const tellAll = (targetId, { originView, takeSeq } = {}) => {
    for (const view of watching(targetId)) void tell(view, view === originView ? takeSeq : undefined);
  };

  function end(control, reason) {
    if (control.released) return control.released;
    const { view } = control;
    view.controlEnd = reason;
    console.log(`🖱️ Live browser control ended: ${reason}`);
    const held = releaseHeld(control);
    view.session.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
    control.released = held.then(() => { controls.delete(view.targetId); });
    tellAll(view.targetId);
    return control.released;
  }

  async function take(view, { takeover, takeSeq }) {
    if (!view.attached || !await isAllowed(view)) return;
    for (let current = controls.get(view.targetId); current; current = controls.get(view.targetId)) {
      if (!current.released && (current.view === view || !takeover)) return tell(view, takeSeq);
      await end(current, 'taken-over');
      if (view.closed) return;
    }
    const control = {
      id: randomUUID(), view, buttons: new Map(), keys: new Map(), scale: 1, released: null, batch: null, navigating: false,
    };
    controls.set(view.targetId, control);
    view.controlEnd = null;
    console.log('🖱️ Live browser control started');
    // The browser window is rarely in front on the host, and a page without focus takes no keys.
    view.session.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    tellAll(view.targetId, { originView: view, takeSeq });
  }

  async function runBatch(control, events) {
    let answered = events.every(({ type }) => ENDS_A_PRESS.has(type)) || await readScale(control);
    for (const event of events) {
      if (!answered && !ENDS_A_PRESS.has(event.type)) continue;
      // Authority and control can end between two events.
      if (!await isAllowed(control.view) || control.released) return answered;
      if (!await perform(control, event)) answered = false;
    }
    return answered;
  }

  function fail(control) {
    // Losing control, or the tab itself, rejects what was under way.
    if (control.released) return;
    console.error('❌ Live browser input failed');
    end(control, 'failed');
  }

  async function input(view, { controlId, seq, events }) {
    const control = heldBy(view, controlId);
    if (!control) return tell(view);
    if (control.batch) {
      console.log('🚫 Live browser control refused a batch sent before the last one was done');
      return end(control, 'failed');
    }
    let answered = true;
    if (!control.navigating) {
      control.batch = Promise.all([runBatch(control, events), sleep(BATCH_MS)]).then(([result]) => { answered = result; }, () => fail(control));
      await control.batch;
      control.batch = null;
    }
    if (!control.released) view.socket.emit('browser-live:input-done', { viewId: view.id, controlId, seq, answered });
  }

  async function navigate(view, { controlId, action, url }) {
    const control = heldBy(view, controlId);
    if (!control) return tell(view);
    if (control.navigating) return;
    control.navigating = true;
    await control.batch;
    // The page that held them is about to go.
    await releaseHeld(control);
    if (!await isAllowed(view) || control.released) return;
    const code = await NAVIGATIONS[action](view, url)
      .catch((error) => (error?.code === 'UNSAFE_URL' ? 'UNSAFE_URL' : 'NAVIGATION_FAILED'));
    control.navigating = false;
    if (await isAllowed(view)) view.socket.emit('browser-live:navigated', { viewId: view.id, controlId, code });
  }

  return {
    tell, take, input, navigate,
    release: (view, controlId) => { const control = heldBy(view, controlId); if (control) end(control, 'released'); },
    fail: (view) => { const control = heldBy(view); if (control) end(control, 'failed'); },
    letGo: (view) => { const control = heldBy(view); if (control) void releaseHeld(control); },
    /** The view ended. Undefined when it had no control, else settles when its session may close. */
    close: (view) => { const control = heldBy(view); return control && end(control, 'view closed'); },
  };
}
