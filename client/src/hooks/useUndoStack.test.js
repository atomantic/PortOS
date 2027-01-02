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

describe('useUndoStack with entries of their own', () => {
  // An entry is `{ id, own }`: an `own` one does not depend on the baseline, and `dead` lists the ones that can change nothing.
  function setupOwn() {
    const dead = new Set();
    const restore = vi.fn();
    const hook = renderHook(({ baseline }) => useUndoStack({
      baseline, restore, capture: (value) => value, passes: ({ id }) => dead.has(id), survives: ({ own }) => own,
    }), { initialProps: { baseline: 1 } });
    const api = () => hook.result.current;
    const run = (name, ...args) => { let done; act(() => { done = api()[name](...args); }); return done; };
    return { dead, restore, hook, api, run };
  }

  it('keeps them in both lists when the baseline moves', () => {
    const { api, run, hook } = setupOwn();
    run('record', 'Look', { id: 'a', own: true });
    run('record', 'Split', { id: 'b' });
    run('record', 'Speed', { id: 'c', own: true });
    run('undo');
    hook.rerender({ baseline: 2 });
    expect(api()).toMatchObject({ count: 1, label: 'Look', redoCount: 1, redoLabel: 'Speed' });
  });

  it('steps over entries that can change nothing, and leaves the list alone when none can', () => {
    const { dead, restore, api, run, hook } = setupOwn();
    run('record', 'Look', { id: 'a' });
    run('record', 'Speed', { id: 'b' });
    dead.add('a').add('b');
    expect(run('undo')).toBe(false);
    dead.delete('a');
    hook.rerender({ baseline: 1 });
    expect(api().top.label).toBe('Look');
    expect(run('undo')).toBe(true);
    expect(restore).toHaveBeenCalledExactlyOnceWith({ id: 'a' }, 'Look');
    expect(api()).toMatchObject({ count: 0, redoCount: 1 });
  });

  it('amends only the newest entry, and then has nothing to redo', () => {
    const { restore, api, run } = setupOwn();
    const first = run('record', 'Speed', { id: 'a', to: 1 });
    run('record', 'Look', { id: 'b' });
    expect(run('amend', first, () => ({}))).toBe(false);
    run('undo');
    expect(run('amend', first, (value) => ({ ...value, to: 2 }))).toBe(true);
    expect(api().redoCount).toBe(0);
    run('undo');
    expect(restore.mock.lastCall[0]).toEqual({ id: 'a', to: 2 });
  });
});

describe('useUndoStack redo', () => {
  // The value of an entry is the state to restore; `capture` returns the state the undo leaves behind.
  function setupRedo(baseline = 1) {
    const page = { value: 'start' };
    const hook = renderHook(({ baseline: key }) => useUndoStack({
      baseline: key, restore: (value) => { page.value = value; }, capture: () => page.value,
    }), { initialProps: { baseline } });
    const api = () => hook.result.current;
    const edit = (label, next) => { let id; act(() => { id = api().record(label, page.value); }); page.value = next; return id; };
    const run = (name, ...args) => { let done; act(() => { done = api()[name](...args); }); return done; };
    return { page, hook, api, edit, run };
  }

  it('redoes undone edits in order and announces each one', () => {
    const { page, api, edit, run } = setupRedo();
    edit('Split shot', 'one');
    edit('Move cut', 'two');
    run('undo');
    run('undo');
    expect(api()).toMatchObject({ count: 0, redoCount: 2, redoLabel: 'Split shot' });
    expect(run('redo')).toBe(true);
    expect(page.value).toBe('one');
    expect(api().announcement.message).toBe('Redid Split shot');
    run('redo');
    expect(page.value).toBe('two');
    expect(api()).toMatchObject({ count: 2, redoCount: 0, label: 'Move cut' });
    expect(run('redo')).toBe(false);
    run('undo');
    expect(page.value).toBe('one');
    expect(api().announcement.message).toBe('Undid Move cut');
  });

  it('empties the redo list on a new edit, on forgetRedo and when the baseline moves', () => {
    const { api, edit, run, hook } = setupRedo();
    edit('Split shot', 'one');
    run('undo');
    edit('Move cut', 'two');
    expect(api().redoCount).toBe(0);
    run('undo');
    run('forgetRedo');
    expect(run('redo')).toBe(false);
    edit('Trim', 'three');
    run('undo');
    // Only the redo list holds anything here.
    hook.rerender({ baseline: 2 });
    expect(api()).toMatchObject({ count: 0, redoCount: 0 });
    expect(run('redo')).toBe(false);
  });

  it('keeps a toast id valid only while its entry is the newest', () => {
    const { api, edit, run } = setupRedo();
    const first = edit('Split shot', 'one');
    const second = edit('Move cut', 'two');
    run('undo');
    run('undo');
    run('redo');
    run('redo');
    expect(run('undo', first)).toBe(false);
    expect(run('undo', second)).toBe(true);
    run('undo');
    edit('Trim', 'three');
    expect(run('undo', first)).toBe(false);
    expect(run('undo', second)).toBe(false);
    expect(api().count).toBe(1);
  });

  it('never holds more than 30 steps across both lists', () => {
    const { page, api, edit, run } = setupRedo();
    for (let i = 1; i <= UNDO_LIMIT + 5; i += 1) edit(`Edit ${i}`, `body-${i}`);
    for (let i = 0; i < UNDO_LIMIT + 5; i += 1) run('undo');
    expect(api()).toMatchObject({ count: 0, redoCount: UNDO_LIMIT });
    for (let i = 0; i < UNDO_LIMIT + 5; i += 1) run('redo');
    expect(api()).toMatchObject({ count: UNDO_LIMIT, redoCount: 0 });
    expect(page.value).toBe(`body-${UNDO_LIMIT + 5}`);
  });

  it('has nothing to redo without capture', () => {
    const { hook, edit } = setup();
    edit('Split shot', 'one');
    act(() => { hook.result.current.undo(); });
    expect(hook.result.current.redoCount).toBe(0);
    expect(hook.result.current.redo()).toBe(false);
  });
});
