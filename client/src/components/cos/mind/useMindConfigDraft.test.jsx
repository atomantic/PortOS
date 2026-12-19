import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import useMindConfigDraft, { MindDraftReportContext, useMindDraftTracker } from './useMindConfigDraft.js';

const wrapperFor = (report) => ({ children }) => <MindDraftReportContext.Provider value={report}>{children}</MindDraftReportContext.Provider>;

describe('useMindConfigDraft', () => {
  it('adopts a new server value only while clean, and surfaces one that moves under a dirty draft', () => {
    const { result, rerender } = renderHook(({ server }) => useMindConfigDraft({ id: 'x', server }), { initialProps: { server: { a: 1 } } });
    rerender({ server: { a: 2 } });
    expect(result.current.values).toEqual({ a: 2 });

    act(() => result.current.set('a', 5));
    expect(result.current.isDirty).toBe(true);
    rerender({ server: { a: 3 } });
    expect(result.current.values).toEqual({ a: 5 });
    expect(result.current.serverChanged).toBe(true);

    act(() => result.current.discard());
    expect(result.current.values).toEqual({ a: 3 });
    expect(result.current.serverChanged).toBe(false);
  });

  it('adopts a server value that arrived under a dirty draft once the user types back to the saved value', () => {
    const { result, rerender } = renderHook(({ server }) => useMindConfigDraft({ id: 'x', server }), { initialProps: { server: { a: 1 } } });
    act(() => result.current.set('a', 5));
    rerender({ server: { a: 3 } });
    act(() => result.current.set('a', 1));
    expect(result.current.values).toEqual({ a: 3 });
  });

  it('keeps an optimistic value through a stale refresh while a save is in flight and counts overlapping saves', async () => {
    const onSavingChange = vi.fn();
    const { result, rerender } = renderHook(({ server }) => useMindConfigDraft({ id: 'x', server, onSavingChange }), { initialProps: { server: { a: 1 } } });
    let finishFirst;
    let finishSecond;
    let first;
    let second;
    act(() => {
      result.current.replace({ a: 2 });
      first = result.current.runSave(() => new Promise((resolve) => { finishFirst = resolve; }));
      second = result.current.runSave(() => new Promise((resolve) => { finishSecond = resolve; }));
    });
    expect(result.current.saving).toBe(true);
    rerender({ server: { a: 1, stale: true } });
    expect(result.current.values).toEqual({ a: 2 });
    expect(result.current.serverChanged).toBe(false);
    await act(async () => { finishFirst(); await first; });
    expect(result.current.saving).toBe(true);
    await act(async () => { finishSecond(); await second; });
    expect(result.current.saving).toBe(false);
    expect(onSavingChange.mock.calls.map(([saving]) => saving)).toEqual([true, false]);
  });

  it('reports dirty and saving to the tracker and clears its entry on unmount', () => {
    const report = vi.fn();
    const { result, unmount } = renderHook(() => useMindConfigDraft({ id: 'profile', server: { a: 1 } }), { wrapper: wrapperFor(report) });
    expect(report).toHaveBeenLastCalledWith('profile', { dirty: false, saving: false });
    act(() => result.current.set('a', 2));
    expect(report).toHaveBeenLastCalledWith('profile', { dirty: true, saving: false });
    unmount();
    expect(report).toHaveBeenLastCalledWith('profile', null);
  });
});

describe('useMindDraftTracker', () => {
  it('derives anyDirty and anySaving across editor ids', () => {
    const { result } = renderHook(() => useMindDraftTracker());
    expect(result.current).toMatchObject({ anyDirty: false, anySaving: false });
    act(() => result.current.report('a', { dirty: true, saving: false }));
    act(() => result.current.report('b', { dirty: false, saving: true }));
    expect(result.current).toMatchObject({ anyDirty: true, anySaving: true });
    act(() => result.current.report('a', null));
    expect(result.current).toMatchObject({ anyDirty: false, anySaving: true });
    act(() => result.current.report('b', null));
    expect(result.current).toMatchObject({ anyDirty: false, anySaving: false });
  });
});
