import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import useFilmBodyUndo, { FILM_UNDO_LIMIT } from './useFilmBodyUndo.js';

function setup(baseline = 'v1\nsaved') {
  const bodyRef = { current: 'start' };
  const restore = vi.fn((body) => { bodyRef.current = body; });
  const hook = renderHook(({ baseline: key }) => useFilmBodyUndo({ bodyRef, baseline: key, restore }), { initialProps: { baseline } });
  const edit = (label, body) => { let id; act(() => { id = hook.result.current.record(label); }); bodyRef.current = body; return id; };
  return { bodyRef, restore, hook, edit };
}

describe('useFilmBodyUndo', () => {
  it('restores edits newest first', () => {
    const { hook, edit, restore } = setup();
    edit('Split shot', 'one');
    edit('Move cut', 'two');
    expect(hook.result.current.count).toBe(2);
    act(() => { hook.result.current.undo(); });
    act(() => { hook.result.current.undo(); });
    expect(restore.mock.calls.map(([body]) => body)).toEqual(['one', 'start']);
    expect(hook.result.current.count).toBe(0);
    expect(hook.result.current.undo()).toBe(false);
  });

  it('keeps only the newest 30 steps', () => {
    const { hook, edit, restore } = setup();
    for (let i = 1; i <= FILM_UNDO_LIMIT + 5; i += 1) edit('Edit', `body-${i}`);
    expect(hook.result.current.count).toBe(FILM_UNDO_LIMIT);
    for (let i = 0; i < FILM_UNDO_LIMIT + 3; i += 1) act(() => { hook.result.current.undo(); });
    expect(restore).toHaveBeenCalledTimes(FILM_UNDO_LIMIT);
    expect(restore.mock.calls.at(-1)[0]).toBe('body-5');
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
