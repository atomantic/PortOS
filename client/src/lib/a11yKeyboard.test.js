import { describe, it, expect, vi, afterEach } from 'vitest';
import { onActivateKeyDown, onRadioGroupKeyDown, clickableProps, isButtonActivation, isPressKey, isEditableTarget, shouldIgnoreGlobalKey, isPushToTalkKey, isFocusEscapeKey, noPointerFocusSurfaceProps, onRovingMenuKeyDown, commitOnEnter, isSingleCharKey, areSingleCharShortcutsEnabled, SINGLE_CHAR_SHORTCUTS_KEY } from './a11yKeyboard.js';

describe('onActivateKeyDown', () => {
  it('returns undefined when handler is not a function', () => {
    expect(onActivateKeyDown(undefined)).toBeUndefined();
    expect(onActivateKeyDown(null)).toBeUndefined();
    expect(onActivateKeyDown('nope')).toBeUndefined();
  });

  it('fires the handler and preventDefaults on Enter', () => {
    const handler = vi.fn();
    const preventDefault = vi.fn();
    onActivateKeyDown(handler)({ key: 'Enter', preventDefault });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });

  it('fires the handler on Space (both " " and legacy "Spacebar")', () => {
    const handler = vi.fn();
    const preventDefault = vi.fn();
    onActivateKeyDown(handler)({ key: ' ', preventDefault });
    onActivateKeyDown(handler)({ key: 'Spacebar', preventDefault });
    expect(handler).toHaveBeenCalledTimes(2);
    expect(preventDefault).toHaveBeenCalledTimes(2);
  });

  it('ignores other keys', () => {
    const handler = vi.fn();
    const preventDefault = vi.fn();
    onActivateKeyDown(handler)({ key: 'a', preventDefault });
    onActivateKeyDown(handler)({ key: 'Tab', preventDefault });
    expect(handler).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('passes the event through to the handler', () => {
    const handler = vi.fn();
    const event = { key: 'Enter', preventDefault: vi.fn() };
    onActivateKeyDown(handler)(event);
    expect(handler).toHaveBeenCalledWith(event);
  });

  it('activates when the event originated on the element itself (target === currentTarget)', () => {
    const handler = vi.fn();
    const el = {};
    const preventDefault = vi.fn();
    onActivateKeyDown(handler)({ key: 'Enter', target: el, currentTarget: el, preventDefault });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });

  it('ignores a key event that bubbled up from a focusable descendant (target !== currentTarget)', () => {
    const handler = vi.fn();
    const container = {};
    const innerButton = {};
    const preventDefault = vi.fn();
    // Enter on an inner <button> bubbles to the container's handler — it must
    // NOT fire the container action nor preventDefault the button's activation.
    onActivateKeyDown(handler)({ key: 'Enter', target: innerButton, currentTarget: container, preventDefault });
    expect(handler).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });
});

describe('clickableProps', () => {
  it('returns focusable button semantics by default', () => {
    const handler = vi.fn();
    const props = clickableProps(handler);
    expect(props.role).toBe('button');
    expect(props.tabIndex).toBe(0);
    expect(typeof props.onKeyDown).toBe('function');
    expect(props['aria-disabled']).toBeUndefined();
  });

  it('honors a custom role', () => {
    expect(clickableProps(vi.fn(), { role: 'tab' }).role).toBe('tab');
  });

  it('drops tabIndex/onKeyDown and marks aria-disabled when disabled', () => {
    const props = clickableProps(vi.fn(), { disabled: true });
    expect(props.role).toBe('button');
    expect(props['aria-disabled']).toBe(true);
    expect(props.tabIndex).toBeUndefined();
    expect(props.onKeyDown).toBeUndefined();
  });

  it('wires the same handler that onClick uses', () => {
    const handler = vi.fn();
    const props = clickableProps(handler);
    props.onKeyDown({ key: 'Enter', preventDefault: vi.fn() });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe('isButtonActivation', () => {
  // No DOM here (node env) — a stub target with .closest is exactly the
  // surface the helper uses.
  const target = (match) => ({ closest: (sel) => (sel.includes('button') ? match : null) });
  const button = {};

  it('is true for Space on a button-like target', () => {
    expect(isButtonActivation({ key: ' ', target: target(button) })).toBe(true);
    expect(isButtonActivation({ code: 'Space', target: target(button) })).toBe(true);
    expect(isButtonActivation({ key: 'Spacebar', target: target(button) })).toBe(true);
  });

  it('is true for Space on a player with native controls, which plays or pauses it', () => {
    const player = { closest: (sel) => (sel.includes('video[controls]') ? player : null) };
    expect(isButtonActivation({ code: 'Space', target: player })).toBe(true);
  });

  it('is false for Space away from a button — a global Space hotkey still fires', () => {
    expect(isButtonActivation({ key: ' ', target: target(null) })).toBe(false);
  });

  it('is false for keys that do not activate a button', () => {
    // Enter DOES activate a button natively, but it also activates links and
    // submits forms, and no global hotkey defaults to it — only Space needs
    // the carve-out, so widening this would silently disable Enter shortcuts.
    expect(isButtonActivation({ key: 'Enter', target: target(button) })).toBe(false);
    expect(isButtonActivation({ key: 'a', target: target(button) })).toBe(false);
  });

  it('is false when the target cannot be inspected', () => {
    expect(isButtonActivation({ key: ' ', target: null })).toBe(false);
    expect(isButtonActivation({ key: ' ' })).toBe(false);
    expect(isButtonActivation(null)).toBe(false);
  });
});

describe('isPressKey', () => {
  it('accepts Enter and every spelling of Space', () => {
    expect(isPressKey({ key: 'Enter' })).toBe(true);
    expect(isPressKey({ key: ' ' })).toBe(true);
    expect(isPressKey({ key: 'Spacebar' })).toBe(true);
    expect(isPressKey({ code: 'Space' })).toBe(true);
  });

  it('rejects other keys and a missing event', () => {
    expect(isPressKey({ code: 'KeyA', key: 'a' })).toBe(false);
    expect(isPressKey({ key: 'Escape' })).toBe(false);
    expect(isPressKey(null)).toBe(false);
  });
});


describe('isEditableTarget', () => {
  it('flags the standard form fields and contentEditable, not plain elements', () => {
    expect(isEditableTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isEditableTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV' })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget({})).toBe(false);
  });
});

describe('shouldIgnoreGlobalKey', () => {
  // Stand-ins for the two DOM surfaces the predicate reads. A stub `closest` is
  // exactly what isButtonActivation consults; the dialog is a real element,
  // because the predicate queries the document rather than any component.
  const buttonTarget = { tagName: 'BUTTON', closest: (sel) => (sel.includes('button') ? {} : null) };
  const appTarget = { tagName: 'svg', closest: (sel) => (sel.includes('application') ? {} : null) };
  const plainTarget = { tagName: 'DIV', closest: () => null };
  const openDialog = () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
  };

  afterEach(() => {
    document.querySelectorAll('[aria-modal="true"]').forEach((el) => el.remove());
    window.localStorage.removeItem(SINGLE_CHAR_SHORTCUTS_KEY);
  });

  it('lets an ordinary keystroke through', () => {
    expect(shouldIgnoreGlobalKey({ key: 'a', target: plainTarget })).toBe(false);
  });

  it('ignores typing in an editable target', () => {
    expect(shouldIgnoreGlobalKey({ key: 'a', target: { tagName: 'INPUT' } })).toBe(true);
  });

  // The guard useKeyCapture was missing (#4748): Space on a focused button
  // belongs to the browser, and no caller may opt out of that.
  it('always ignores native button activation, whatever the options say', () => {
    expect(shouldIgnoreGlobalKey({ key: ' ', target: buttonTarget })).toBe(true);
    expect(shouldIgnoreGlobalKey({ key: ' ', target: buttonTarget }, {
      allowChords: true, ignoreRepeat: false, enabledInDialog: true,
    })).toBe(true);
  });

  describe('Enter on interactive controls vs neutral containers', () => {
    const options = { allowChords: true, ignoreRepeat: false, enabledInDialog: true };
    const mountInside = (html) => {
      const wrap = document.createElement('div');
      wrap.innerHTML = html;
      const leaf = wrap.querySelector('[data-leaf]') || wrap.firstElementChild;
      return leaf;
    };

    it.each([
      ['native <button>', '<button><span data-leaf>Finish and save</span></button>'],
      ['<a href>', '<a href="/post"><span data-leaf>Back</span></a>'],
      ['details > summary:first-of-type', '<details><summary><span data-leaf>More</span></summary></details>'],
      ['role="button"', '<div role="button"><span data-leaf>Act</span></div>'],
      ['role="link"', '<div role="link"><span data-leaf>Go</span></div>'],
      ['role="tab"', '<div role="tab"><span data-leaf>Tab</span></div>'],
      ['role="menuitem"', '<div role="menuitem"><span data-leaf>Item</span></div>'],
      ['role="menuitemcheckbox"', '<div role="menuitemcheckbox"><span data-leaf>Check</span></div>'],
      ['role="menuitemradio"', '<div role="menuitemradio"><span data-leaf>Radio</span></div>'],
      ['role="option"', '<div role="option"><span data-leaf>Opt</span></div>'],
      ['role="switch"', '<div role="switch"><span data-leaf>Switch</span></div>'],
      ['role="checkbox"', '<div role="checkbox"><span data-leaf>Box</span></div>'],
      ['role="radio"', '<div role="radio"><span data-leaf>Rad</span></div>'],
      ['role="treeitem"', '<div role="treeitem"><span data-leaf>Node</span></div>'],
    ])('always ignores Enter inside %s, whatever the options say', (_label, html) => {
      const target = mountInside(html);
      expect(shouldIgnoreGlobalKey({ key: 'Enter', target })).toBe(true);
      expect(shouldIgnoreGlobalKey({ key: 'Enter', target }, options)).toBe(true);
    });

    it('still lets Enter through on document.body, non-interactive containers, href-less anchors, and non-first summaries', () => {
      const verdict = document.createElement('div');
      verdict.tabIndex = -1;
      const placeholderAnchor = mountInside('<a><span data-leaf>No href</span></a>');
      const secondSummary = mountInside('<details><summary>First</summary><summary><span data-leaf>Second</span></summary></details>');
      const standaloneSummary = mountInside('<summary><span data-leaf>Orphan</span></summary>');

      expect(shouldIgnoreGlobalKey({ key: 'Enter', target: document.body })).toBe(false);
      expect(shouldIgnoreGlobalKey({ key: 'Enter', target: verdict })).toBe(false);
      expect(shouldIgnoreGlobalKey({ key: 'Enter', target: placeholderAnchor })).toBe(false);
      expect(shouldIgnoreGlobalKey({ key: 'Enter', target: secondSummary })).toBe(false);
      expect(shouldIgnoreGlobalKey({ key: 'Enter', target: standaloneSummary })).toBe(false);
    });
  });

  it('always ignores keys inside a role="application" widget so it owns arrows and Space', () => {
    expect(shouldIgnoreGlobalKey({ key: ' ', target: appTarget })).toBe(true);
    expect(shouldIgnoreGlobalKey({ key: 'ArrowRight', target: appTarget }, {
      allowChords: true, ignoreRepeat: false, enabledInDialog: true,
    })).toBe(true);
  });

  describe('inside a control that moves by the arrow keys', () => {
    const options = { allowChords: true, ignoreRepeat: false, enabledInDialog: true };
    const inside = (attributes) => {
      const widget = document.createElement('div');
      for (const [name, value] of Object.entries(attributes)) widget.setAttribute(name, value);
      widget.append(document.createElement('span'));
      return widget.firstChild;
    };

    it.each([
      ['tab', { role: 'tab' }], ['focusable separator', { role: 'separator', tabindex: '0' }], ['slider', { role: 'slider' }],
      ['radio', { role: 'radio' }], ['option', { role: 'option' }], ['menuitem', { role: 'menuitem' }], ['menuitemradio', { role: 'menuitemradio' }],
      ['menuitemcheckbox', { role: 'menuitemcheckbox' }], ['treeitem', { role: 'treeitem' }], ['gridcell', { role: 'gridcell' }],
    ])('leaves the navigation keys to a %s, whatever the options say, and nothing else', (_name, attributes) => {
      const target = inside(attributes);
      for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']) {
        expect(shouldIgnoreGlobalKey({ key, target }, options), key).toBe(true);
      }
      expect(shouldIgnoreGlobalKey({ key: 's', target }, options)).toBe(false);
      expect(shouldIgnoreGlobalKey({ key: ' ', target }, options)).toBe(false);
    });

    it('still takes them on a plain divider, an ordinary button and the page', () => {
      expect(shouldIgnoreGlobalKey({ key: 'ArrowRight', target: inside({ role: 'separator' }) }, options)).toBe(false);
      expect(shouldIgnoreGlobalKey({ key: 'ArrowRight', target: document.createElement('button') }, options)).toBe(false);
      expect(shouldIgnoreGlobalKey({ key: 'Home', target: document.body }, options)).toBe(false);
    });
  });

  it('ignores modifier chords unless allowChords', () => {
    const chord = { key: 'a', ctrlKey: true, target: plainTarget };
    expect(shouldIgnoreGlobalKey(chord)).toBe(true);
    expect(shouldIgnoreGlobalKey(chord, { allowChords: true })).toBe(false);
    expect(shouldIgnoreGlobalKey({ key: 'a', metaKey: true, target: plainTarget })).toBe(true);
    expect(shouldIgnoreGlobalKey({ key: 'a', altKey: true, target: plainTarget })).toBe(true);
  });

  it('ignores auto-repeat unless ignoreRepeat is off', () => {
    const repeat = { key: 'a', repeat: true, target: plainTarget };
    expect(shouldIgnoreGlobalKey(repeat)).toBe(true);
    expect(shouldIgnoreGlobalKey(repeat, { ignoreRepeat: false })).toBe(false);
  });

  it('ignores keys while an aria-modal dialog is open unless enabledInDialog', () => {
    openDialog();
    expect(shouldIgnoreGlobalKey({ key: 'a', target: plainTarget })).toBe(true);
    expect(shouldIgnoreGlobalKey({ key: 'a', target: plainTarget }, { enabledInDialog: true })).toBe(false);
  });

  it('ignores bare single-character keys when single-character shortcuts are disabled, while keeping navigation and modifier chords active', () => {
    expect(areSingleCharShortcutsEnabled()).toBe(true);
    window.localStorage.setItem(SINGLE_CHAR_SHORTCUTS_KEY, '0');
    expect(areSingleCharShortcutsEnabled()).toBe(false);

    for (const key of ['a', 'k', 'j', 'd', 'f', 'g', 'm', 's', 'p', 'l', '0', '+', '=', '-', ',', '.', '[', ']', '?', ' ', 'Spacebar']) {
      expect(shouldIgnoreGlobalKey({ key, target: plainTarget }), key).toBe(true);
      expect(shouldIgnoreGlobalKey({ key, target: plainTarget }, { enabledInDialog: true }), `${key} in dialog`).toBe(true);
    }
    expect(shouldIgnoreGlobalKey({ key: '?', shiftKey: true, target: plainTarget })).toBe(true);

    for (const key of ['ArrowLeft', 'ArrowRight', 'Escape', 'Enter', 'Tab']) {
      expect(shouldIgnoreGlobalKey({ key, target: plainTarget }), key).toBe(false);
    }
    expect(shouldIgnoreGlobalKey({ key: 'k', metaKey: true, target: plainTarget }, { allowChords: true })).toBe(false);
    expect(shouldIgnoreGlobalKey({ key: 'z', ctrlKey: true, target: plainTarget }, { allowChords: true })).toBe(false);
    expect(shouldIgnoreGlobalKey({ key: 'N', altKey: true, shiftKey: true, target: plainTarget }, { allowChords: true })).toBe(false);
  });

  it('treats AltGraph-composed printable characters as printable when enabled and suppresses them when disabled', () => {
    const altGrQuestion = {
      key: '?',
      ctrlKey: true,
      altKey: true,
      metaKey: false,
      target: plainTarget,
      getModifierState: (mod) => mod === 'AltGraph',
    };
    const ctrlAltQuestion = {
      key: '?',
      ctrlKey: true,
      altKey: true,
      metaKey: false,
      target: plainTarget,
      getModifierState: () => false,
    };

    expect(shouldIgnoreGlobalKey(altGrQuestion)).toBe(false);
    expect(shouldIgnoreGlobalKey(ctrlAltQuestion)).toBe(true);

    window.localStorage.setItem(SINGLE_CHAR_SHORTCUTS_KEY, '0');
    expect(shouldIgnoreGlobalKey(altGrQuestion)).toBe(true);
    expect(shouldIgnoreGlobalKey(altGrQuestion, { enabledInDialog: true })).toBe(true);
  });
});

describe('isSingleCharKey', () => {
  it('matches printable single characters, Space, and AltGraph-composed characters without command modifiers', () => {
    for (const key of ['a', 'A', '0', '?', ',', '.', '[', ']', '+', '=', '-', ' ', 'Spacebar']) {
      expect(isSingleCharKey({ key }), key).toBe(true);
    }
    expect(isSingleCharKey({ key: '?', shiftKey: true })).toBe(true);
    expect(isSingleCharKey({
      key: '?',
      ctrlKey: true,
      altKey: true,
      metaKey: false,
      getModifierState: (mod) => mod === 'AltGraph',
    })).toBe(true);
  });

  it('rejects non-character keys, modifier chords, and missing events', () => {
    for (const key of ['ArrowLeft', 'ArrowRight', 'Escape', 'Enter', 'Tab', 'Backspace', 'F1', 'Shift', '']) {
      expect(isSingleCharKey({ key }), key).toBe(false);
    }
    expect(isSingleCharKey({ key: 's', metaKey: true })).toBe(false);
    expect(isSingleCharKey({ key: 'f', ctrlKey: true })).toBe(false);
    expect(isSingleCharKey({ key: 'n', altKey: true })).toBe(false);
    expect(isSingleCharKey({ key: '?', ctrlKey: true, altKey: true, getModifierState: () => false })).toBe(false);
    expect(isSingleCharKey({ key: '?', metaKey: true, getModifierState: (mod) => mod === 'AltGraph' })).toBe(false);
    expect(isSingleCharKey(null)).toBe(false);
    expect(isSingleCharKey({})).toBe(false);
  });
});

// Push-to-talk's own option set, pinned here because two listeners share it:
// the voice widget, and the gate that answers the hotkey while its chunk loads.
describe('isPushToTalkKey', () => {
  const plainTarget = { tagName: 'DIV', closest: () => null };
  const buttonTarget = { tagName: 'BUTTON', closest: (sel) => (sel.includes('button') ? {} : null) };

  afterEach(() => {
    document.querySelectorAll('[aria-modal="true"]').forEach((el) => el.remove());
  });

  it('matches only the configured key code', () => {
    expect(isPushToTalkKey({ code: 'Space', target: plainTarget }, 'Space')).toBe(true);
    expect(isPushToTalkKey({ code: 'KeyV', target: plainTarget }, 'Space')).toBe(false);
    expect(isPushToTalkKey({ code: 'KeyV', target: plainTarget }, 'KeyV')).toBe(true);
  });

  it('stays reachable in a chord and while a dialog is open', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    expect(isPushToTalkKey({ code: 'Space', ctrlKey: true, target: plainTarget }, 'Space')).toBe(true);
  });

  it('stands down for typing, auto-repeat, Space on a focused button, and role="application" widgets', () => {
    const appTarget = { tagName: 'svg', closest: (sel) => (sel.includes('application') ? {} : null) };
    expect(isPushToTalkKey({ code: 'Space', target: { tagName: 'SELECT' } }, 'Space')).toBe(false);
    expect(isPushToTalkKey({ code: 'Space', repeat: true, target: plainTarget }, 'Space')).toBe(false);
    expect(isPushToTalkKey({ code: 'Space', target: buttonTarget }, 'Space')).toBe(false);
    expect(isPushToTalkKey({ code: 'Space', target: appTarget }, 'Space')).toBe(false);
  });
});

describe('isFocusEscapeKey', () => {
  it('is true only for a backtab — Shift+Tab is the "leave this widget" gesture', () => {
    expect(isFocusEscapeKey({ key: 'Tab', shiftKey: true })).toBe(true);
    // Plain Tab stays with the widget (shell completion), as do other keys.
    expect(isFocusEscapeKey({ key: 'Tab', shiftKey: false })).toBe(false);
    expect(isFocusEscapeKey({ key: 'Tab' })).toBe(false);
    expect(isFocusEscapeKey({ key: 'Escape', shiftKey: true })).toBe(false);
    expect(isFocusEscapeKey({ key: 'a', shiftKey: true })).toBe(false);
  });

  it('does not exclude chords — a Ctrl/Alt+Shift+Tab belongs to the browser or OS, not the widget', () => {
    expect(isFocusEscapeKey({ key: 'Tab', shiftKey: true, ctrlKey: true })).toBe(true);
    expect(isFocusEscapeKey({ key: 'Tab', shiftKey: true, altKey: true })).toBe(true);
  });

  it('is false for a missing event', () => {
    expect(isFocusEscapeKey(null)).toBe(false);
    expect(isFocusEscapeKey(undefined)).toBe(false);
  });
});

describe('noPointerFocusSurfaceProps', () => {
  const press = (el) => {
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  };
  // React would call the handler during capture; dispatching from the target and
  // invoking it with the event is the same contract without a React tree.
  const surface = (html) => {
    const root = document.createElement('div');
    root.innerHTML = html;
    document.body.appendChild(root);
    root.addEventListener(
      'mousedown',
      (e) => noPointerFocusSurfaceProps.onMouseDownCapture(e),
      true,
    );
    return root;
  };

  it('cancels the mousedown default on a button, which is what would focus it', () => {
    const root = surface('<div><span><button id="b">go</button></span></div>');
    expect(press(root.querySelector('#b'))).toBe(true);

    // Only focus is suppressed — the click still reaches the handler.
    const clicked = vi.fn();
    root.querySelector('#b').addEventListener('click', clicked);
    root.querySelector('#b').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(clicked).toHaveBeenCalledTimes(1);
    root.remove();
  });

  it('covers a nested target inside the button, and role=button too', () => {
    const root = surface('<button id="b"><span id="icon">i</span></button><div id="r" role="button">r</div>');
    expect(press(root.querySelector('#icon'))).toBe(true);
    expect(press(root.querySelector('#r'))).toBe(true);
    root.remove();
  });

  it('leaves non-button targets alone, so text inputs still focus and select', () => {
    const root = surface('<input id="i" /><p id="p">text</p>');
    expect(press(root.querySelector('#i'))).toBe(false);
    expect(press(root.querySelector('#p'))).toBe(false);
    root.remove();
  });
});

describe('onRadioGroupKeyDown', () => {
  const mount = (html) => {
    const root = document.createElement('div');
    root.innerHTML = html;
    document.body.appendChild(root);
    const group = root.querySelector('[role="radiogroup"]');
    for (const radio of group.querySelectorAll('[role="radio"]')) {
      radio.addEventListener('click', () => { radio.dataset.clicked = '1'; });
    }
    return { root, group };
  };

  const key = (group, target, name, extra = {}) => {
    const event = { key: name, target, currentTarget: group, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...extra };
    onRadioGroupKeyDown(event);
    return event;
  };

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('moves forward and backward, wrapping, and activates the target radio', () => {
    const { root, group } = mount(`
      <div role="radiogroup">
        <button role="radio" id="a">A</button>
        <button role="radio" id="b">B</button>
        <button role="radio" id="c">C</button>
      </div>
    `);
    const a = root.querySelector('#a');
    const b = root.querySelector('#b');
    const c = root.querySelector('#c');
    a.focus();
    const right = key(group, a, 'ArrowRight');
    expect(right.preventDefault).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(b);
    expect(b.dataset.clicked).toBe('1');
    key(group, b, 'ArrowDown');
    expect(document.activeElement).toBe(c);
    key(group, c, 'ArrowRight');
    expect(document.activeElement).toBe(a);
    expect(a.dataset.clicked).toBe('1');
    key(group, a, 'ArrowLeft');
    expect(document.activeElement).toBe(c);
    key(group, c, 'ArrowUp');
    expect(document.activeElement).toBe(b);
  });

  it('jumps with Home and End and skips disabled radios', () => {
    const { root, group } = mount(`
      <div role="radiogroup">
        <button role="radio" id="a">A</button>
        <button role="radio" id="b" disabled>B</button>
        <button role="radio" id="c" aria-disabled="true">C</button>
        <button role="radio" id="d">D</button>
      </div>
    `);
    const a = root.querySelector('#a');
    const d = root.querySelector('#d');
    a.focus();
    key(group, a, 'End');
    expect(document.activeElement).toBe(d);
    expect(d.dataset.clicked).toBe('1');
    key(group, d, 'Home');
    expect(document.activeElement).toBe(a);
    key(group, a, 'ArrowRight');
    expect(document.activeElement).toBe(d);
    key(group, d, 'ArrowLeft');
    expect(document.activeElement).toBe(a);
  });

  it('ignores unrelated keys, chords, and keys from a non-radio descendant', () => {
    const { root, group } = mount(`
      <div role="radiogroup">
        <button role="radio" id="a">A</button>
        <button id="other">Gallery image…</button>
      </div>
    `);
    const a = root.querySelector('#a');
    a.focus();
    const tab = key(group, a, 'Tab');
    expect(tab.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(a);
    const chord = key(group, a, 'ArrowRight', { metaKey: true });
    expect(chord.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(a);
    const stray = key(group, root.querySelector('#other'), 'ArrowDown');
    expect(stray.preventDefault).not.toHaveBeenCalled();
    expect(a.dataset.clicked).toBeUndefined();
  });

  it('does not move a nested radiogroup when the outer group handles the event', () => {
    const { root } = mount(`
      <div role="radiogroup" id="outer">
        <button role="radio" id="a">A</button>
        <div role="radiogroup" id="inner">
          <button role="radio" id="b">B</button>
          <button role="radio" id="c">C</button>
        </div>
      </div>
    `);
    const outer = root.querySelector('#outer');
    const b = root.querySelector('#b');
    const c = root.querySelector('#c');
    b.focus();
    key(outer, b, 'ArrowRight');
    expect(document.activeElement).toBe(b);
    expect(c.dataset.clicked).toBeUndefined();
    const inner = root.querySelector('#inner');
    key(inner, b, 'ArrowRight');
    expect(document.activeElement).toBe(c);
    expect(c.dataset.clicked).toBe('1');
  });
});

describe('onRovingMenuKeyDown', () => {
  const press = (menu, keyName, extra = {}, close = vi.fn()) => {
    const event = { key: keyName, currentTarget: menu, preventDefault: vi.fn(), ...extra };
    onRovingMenuKeyDown(event, close);
    return { event, close };
  };
  const mountMenu = () => {
    const menu = document.createElement('div');
    menu.innerHTML = '<button role="menuitem">A</button><button role="menuitem" disabled>B</button><button role="menuitemradio">C</button>';
    document.body.append(menu);
    menu.querySelector('button').focus();
    return menu;
  };
  afterEach(() => { document.body.innerHTML = ''; });

  it('wraps with arrows, jumps with Home/End and skips disabled rows', () => {
    const menu = mountMenu();
    for (const [keyName, expected] of [['ArrowDown', 'C'], ['ArrowDown', 'A'], ['ArrowUp', 'C'], ['Home', 'A'], ['End', 'C']]) {
      press(menu, keyName);
      expect(document.activeElement.textContent).toBe(expected);
    }
  });

  it('closes on Tab and leaves modifier chords to the browser', () => {
    const menu = mountMenu();
    expect(press(menu, 'Tab').close).toHaveBeenCalledTimes(1);
    const chord = press(menu, 'ArrowDown', { metaKey: true });
    expect(chord.event.preventDefault).not.toHaveBeenCalled();
    expect(press(menu, 'Tab', { ctrlKey: true }).close).not.toHaveBeenCalled();
  });
});

describe('commitOnEnter', () => {
  afterEach(() => { document.body.replaceChildren(); });

  it('saves through onBlur and returns to the field, but not while a word is composed or for another key', () => {
    const field = document.body.appendChild(document.createElement('input'));
    const save = vi.fn();
    field.addEventListener('blur', save);
    field.addEventListener('keydown', commitOnEnter);
    field.focus();
    const press = (init) => field.dispatchEvent(new KeyboardEvent('keydown', { cancelable: true, ...init }));

    press({ key: 'Enter', isComposing: true });
    press({ key: 'a' });
    expect(save).not.toHaveBeenCalled();
    press({ key: 'Enter' });
    expect(save).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(field);
  });
});
