import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, renderHook } from '@testing-library/react';
import useBoardUndoShortcut from './useBoardUndoShortcut.js';

const platform = vi.hoisted(() => ({ isMac: false }));
vi.mock('../lib/platform.js', () => ({ get isMac() { return platform.isMac; } }));

// `fireEvent` returns false when the handler took the key from the browser.
const press = (init, target = document.body) => !fireEvent.keyDown(target, init);
const redoKeys = { key: 'Z', metaKey: true, shiftKey: true };
const ctrlY = { key: 'y', ctrlKey: true };

beforeEach(() => { platform.isMac = false; });

describe('useBoardUndoShortcut', () => {
  it('redoes with an empty undo list, on Cmd/Ctrl+Shift+Z and Ctrl+Y, and leaves text fields alone', () => {
    const onUndo = vi.fn();
    const onRedo = vi.fn();
    renderHook(() => useBoardUndoShortcut({ boardUndo: { count: 0, redoCount: 1 }, onUndo, onRedo }));
    expect(press(redoKeys)).toBe(true);
    expect(press({ ...redoKeys, metaKey: false, ctrlKey: true })).toBe(true);
    expect(press(ctrlY)).toBe(true);
    expect(press({ key: 'y', metaKey: true })).toBe(false);
    expect(press({ key: 'z', metaKey: true })).toBe(false);
    const field = document.body.appendChild(document.createElement('textarea'));
    expect(press(redoKeys, field)).toBe(false);
    expect(press(ctrlY, field)).toBe(false);
    field.remove();
    expect(onRedo).toHaveBeenCalledTimes(3);
    expect(onUndo).not.toHaveBeenCalled();
  });

  it.each([
    ['only from a slider by default', undefined, [false, false, true, false, false]],
    ['from a list or checkbox too with `fromChoices`, but not from a number field', true, [true, true, true, false, false]],
  ])('undoes %s', (_name, fromChoices, expected) => {
    const onUndo = vi.fn();
    renderHook(() => useBoardUndoShortcut({ boardUndo: { count: 1 }, onUndo, fromChoices }));
    const field = (tag, type) => Object.assign(document.createElement(tag), type && { type });
    const taken = [field('select'), field('input', 'checkbox'), field('input', 'range'), field('input', 'number'), field('input', 'text')].map((element) => {
      document.body.append(element);
      const took = press({ key: 'z', metaKey: true }, element);
      element.remove();
      return took;
    });
    expect(taken).toEqual(expected);
    expect(onUndo).toHaveBeenCalledTimes(expected.filter(Boolean).length);
  });

  it('leaves Ctrl+Y to the browser on macOS', () => {
    platform.isMac = true;
    const onRedo = vi.fn();
    renderHook(() => useBoardUndoShortcut({ boardUndo: { count: 0, redoCount: 1 }, onRedo }));
    expect(press(ctrlY)).toBe(false);
    expect(press(redoKeys)).toBe(true);
    expect(onRedo).toHaveBeenCalledOnce();
  });

  it('takes only Cmd/Ctrl+Z from a caller without redo', () => {
    const onUndo = vi.fn();
    renderHook(() => useBoardUndoShortcut({ boardUndo: { count: 1 }, onUndo }));
    expect(press(redoKeys)).toBe(false);
    expect(press(ctrlY)).toBe(false);
    expect(press({ key: 'z', metaKey: true })).toBe(true);
    expect(onUndo).toHaveBeenCalledOnce();
  });
});
