import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import useUndoStack, { UNDO_LIMIT } from './useUndoStack.js';

function setup(baseline = 'v1\nsaved') {
  let value = 'start';
  const restore = vi.fn((before) => { value = before; });
  const hook = renderHook(({ baseline: key }) => useUndoStack({ baseline: key, restore }), { initialProps: { baseline } });
  const edit = (label, next) => { let id; act(() => { id = hook.result.current.record(label, value); }); value = next; return id; };
  return { restore, hook, edit };
}

describe('useUndoStack', () => {
  it('restores edits newest first', () => {
    const { hook, edit, restore } = setup();
    edit('Split shot', 'one');
    edit('Move cut', 'two');
    expect(hook.result.current).toMatchObject({ count: 2, label: 'Move cut' });
    act(() => { hook.result.current.undo(); });
    expect(hook.result.current).toMatchObject({ count: 1, label: 'Split shot' });
    act(() => { hook.result.current.undo(); });
    expect(restore.mock.calls).toEqual([
      ['one', 'Move cut'],
      ['start', 'Split shot'],
    ]);
    expect(hook.result.current.count).toBe(0);
    expect(hook.result.current.undo()).toBe(false);
  });

  it('keeps only the newest 30 steps', () => {
    const { hook, edit, restore } = setup();
    for (let i = 1; i <= UNDO_LIMIT + 5; i += 1) edit(`Edit ${i}`, `body-${i}`);
    expect(hook.result.current).toMatchObject({ count: UNDO_LIMIT, label: `Edit ${UNDO_LIMIT + 5}` });
    for (let i = 0; i < UNDO_LIMIT + 3; i += 1) act(() => { hook.result.current.undo(); });
    expect(restore).toHaveBeenCalledTimes(UNDO_LIMIT);
    expect(restore.mock.calls.at(-1)[0]).toBe('body-5');
  });

  it('holds the newest edit back while it does not apply', () => {
    const restore = vi.fn();
    const { result, rerender } = renderHook(({ typed }) => useUndoStack({ baseline: 1, restore, applies: () => !typed }), { initialProps: { typed: false } });
    act(() => { result.current.record('Reject', 'before'); });
    rerender({ typed: true });
    expect(result.current.top).toBeNull();
    expect(result.current.undo()).toBe(false);
    rerender({ typed: false });
    expect(result.current.top.label).toBe('Reject');
    act(() => { result.current.undo(); });
    expect(restore).toHaveBeenCalledExactlyOnceWith('before', 'Reject');
  });

  it('refuses a toast undo once a later edit is on top', () => {
    const { hook, edit, restore } = setup();
    const first = edit('Split shot', 'one');
    edit('Move cut', 'two');
    expect(hook.result.current.undo(first)).toBe(false);
    expect(restore).not.toHaveBeenCalled();
  });

  it('empties when the saved baseline moves (save, version switch, reload, replayed take)', () => {
    const { hook, edit } = setup();
    edit('Split shot', 'one');
    hook.rerender({ baseline: 'v1\nsaved with a filed take' });
    expect(hook.result.current.count).toBe(0);
    expect(hook.result.current.undo()).toBe(false);
  });
});
