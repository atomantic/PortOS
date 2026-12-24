import { afterEach, describe, expect, it } from 'vitest';
import { act, fireEvent, renderHook } from '@testing-library/react';
import { openKeyboardHelp, useKeyboardHelp } from './useKeyboardHelp.js';
import { SINGLE_CHAR_SHORTCUTS_KEY } from '../lib/a11yKeyboard.js';

afterEach(() => {
  window.localStorage.removeItem(SINGLE_CHAR_SHORTCUTS_KEY);
  document.querySelectorAll('[aria-modal="true"], select').forEach((el) => el.remove());
});

describe('useKeyboardHelp', () => {
  it('toggles open on bare ? and closes on Escape', () => {
    const { result } = renderHook(() => useKeyboardHelp());
    expect(result.current.open).toBe(false);

    act(() => { fireEvent.keyDown(document, { key: '?', shiftKey: true }); });
    expect(result.current.open).toBe(true);

    act(() => { fireEvent.keyDown(document, { key: 'Escape' }); });
    expect(result.current.open).toBe(false);
  });

  it('ignores ? when single-character shortcuts are disabled, while openKeyboardHelp and Escape still work', () => {
    window.localStorage.setItem(SINGLE_CHAR_SHORTCUTS_KEY, '0');
    const { result } = renderHook(() => useKeyboardHelp());

    act(() => { fireEvent.keyDown(document, { key: '?', shiftKey: true }); });
    expect(result.current.open).toBe(false);

    act(() => { openKeyboardHelp(); });
    expect(result.current.open).toBe(true);

    act(() => { fireEvent.keyDown(document, { key: '?', shiftKey: true }); });
    expect(result.current.open).toBe(true);

    act(() => { fireEvent.keyDown(document, { key: 'Escape' }); });
    expect(result.current.open).toBe(false);
  });

  it('ignores ? when focus is in a <select> element', () => {
    const { result } = renderHook(() => useKeyboardHelp());
    const select = document.createElement('select');
    document.body.appendChild(select);

    act(() => { fireEvent.keyDown(select, { key: '?', shiftKey: true }); });
    expect(result.current.open).toBe(false);
  });

  it('ignores ? while another aria-modal dialog is open', () => {
    const { result } = renderHook(() => useKeyboardHelp());
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);

    act(() => { fireEvent.keyDown(document, { key: '?', shiftKey: true }); });
    expect(result.current.open).toBe(false);
  });
});
