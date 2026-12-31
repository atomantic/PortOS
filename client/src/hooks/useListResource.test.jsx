import { describe, it, expect, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import useListResource from './useListResource';

describe('useListResource', () => {
  it('reports loading, then ready with the list, and keeps a failure distinct from an empty list', async () => {
    const fetcher = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
    const { result } = renderHook(() => useListResource(fetcher));
    expect(result.current).toMatchObject({ items: [], state: 'loading', error: null });
    await waitFor(() => expect(result.current.state).toBe('error'));
    expect(result.current.items).toEqual([]);
    expect(result.current.error.message).toBe('offline');

    act(() => { result.current.retry(); });
    expect(result.current.state).toBe('loading');
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.items).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('drops a superseded response and applies local mutations without a refetch', async () => {
    const answers = [];
    const fetcher = vi.fn(() => new Promise((resolve, reject) => answers.push({ resolve, reject })));
    const { result } = renderHook(() => useListResource(fetcher));
    await waitFor(() => expect(answers).toHaveLength(1));
    act(() => { result.current.retry(); });
    await waitFor(() => expect(answers).toHaveLength(2));
    // The first run's late answer must not overwrite the retry's.
    await act(async () => { answers[0].resolve([{ id: 'stale' }]); });
    expect(result.current.state).toBe('loading');
    await act(async () => { answers[1].resolve([{ id: 'fresh' }]); });
    expect(result.current).toMatchObject({ state: 'ready', items: [{ id: 'fresh' }] });

    act(() => { result.current.setItems((items) => [...items, { id: 'imported' }]); });
    expect(result.current.items.map((i) => i.id)).toEqual(['fresh', 'imported']);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('keeps a local mutation made during a retained reload and reads again after it', async () => {
    const answers = [];
    const fetcher = vi.fn(() => new Promise((resolve) => answers.push(resolve)));
    const { result } = renderHook(() => useListResource(fetcher, { retainOnRetry: true }));
    await waitFor(() => expect(answers).toHaveLength(1));
    await act(async () => { answers[0]([{ id: 'a' }]); });
    act(() => { result.current.retry(); });
    await waitFor(() => expect(answers).toHaveLength(2));
    act(() => { result.current.setItems((items) => [...items, { id: 'saved' }]); });
    // The reload that began before the mutation answers late; it must not erase the mutation.
    await act(async () => { answers[1]([{ id: 'a' }]); });
    expect(result.current.items.map((i) => i.id)).toEqual(['a', 'saved']);
    await waitFor(() => expect(answers).toHaveLength(3));
    await act(async () => { answers[2]([{ id: 'a' }, { id: 'saved' }]); });
    expect(result.current).toMatchObject({ state: 'ready', items: [{ id: 'a' }, { id: 'saved' }] });
  });

  it('holds at loading without a request while disabled', async () => {
    const fetcher = vi.fn(async () => [1]);
    const { result, rerender } = renderHook(({ enabled }) => useListResource(fetcher, { enabled }), { initialProps: { enabled: false } });
    await act(async () => {});
    expect(fetcher).not.toHaveBeenCalled();
    expect(result.current.state).toBe('loading');
    rerender({ enabled: true });
    await waitFor(() => expect(result.current).toMatchObject({ state: 'ready', items: [1] }));
  });

  it('recovers from error state and supersedes an in-flight load without rereading when hydrate is called', async () => {
    const answers = [];
    const fetcher = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => new Promise((resolve, reject) => answers.push({ resolve, reject })));
    const { result } = renderHook(() => useListResource(fetcher));
    await waitFor(() => expect(result.current.state).toBe('error'));

    act(() => { result.current.hydrate([{ id: 'hydrated' }]); });
    expect(result.current).toMatchObject({ state: 'ready', error: null, items: [{ id: 'hydrated' }] });

    act(() => { result.current.retry(); });
    await waitFor(() => expect(answers).toHaveLength(1));
    act(() => { result.current.hydrate([{ id: 'fresh' }]); });
    await act(async () => { answers[0].reject(new Error('late failure')); });
    expect(result.current).toMatchObject({ state: 'ready', error: null, items: [{ id: 'fresh' }] });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('reconciles with a reread when setItems receives a rollback array snapshot during a retained reload', async () => {
    const answers = [];
    const fetcher = vi.fn(() => new Promise((resolve) => answers.push(resolve)));
    const { result } = renderHook(() => useListResource(fetcher, { retainOnRetry: true }));
    await waitFor(() => expect(answers).toHaveLength(1));
    const initial = [{ id: 'a' }, { id: 'b' }];
    await act(async () => { answers[0](initial); });

    // Start a retained reload, then simulate an optimistic-delete rollback passing a captured snapshot array.
    act(() => { result.current.retry(); });
    await waitFor(() => expect(answers).toHaveLength(2));
    act(() => { result.current.setItems(initial); });
    expect(result.current.items).toEqual(initial);

    // The superseded reload's late answer is dropped and a reread reconciles authoritative server state.
    await act(async () => { answers[1]([{ id: 'stale' }]); });
    expect(result.current.items).toEqual(initial);
    await waitFor(() => expect(answers).toHaveLength(3));
    await act(async () => { answers[2]([{ id: 'a' }, { id: 'b' }, { id: 'c' }]); });
    expect(result.current).toMatchObject({ state: 'ready', error: null, items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
  });
});
