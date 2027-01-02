import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useModelInputPreview } from './useModelInputPreview';

afterEach(() => vi.useRealTimers());

describe('useModelInputPreview', () => {
  // Typing fires one request after the pause, and an older answer arriving
  // late must never replace the preview of what the form says now.
  it('asks once per pause and keeps only the newest answer', async () => {
    vi.useFakeTimers();
    const resolvers = [];
    const fetchPreview = vi.fn(() => new Promise((resolve) => resolvers.push(resolve)));
    const { result, rerender } = renderHook(({ body }) => useModelInputPreview(fetchPreview, body), { initialProps: { body: { prompt: 'a' } } });

    rerender({ body: { prompt: 'a fox' } });
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(fetchPreview).toHaveBeenCalledTimes(1);
    expect(fetchPreview).toHaveBeenLastCalledWith({ prompt: 'a fox' }, { silent: true });

    rerender({ body: { prompt: 'a red fox' } });
    await act(async () => { vi.advanceTimersByTime(500); });
    await act(async () => { resolvers[1]({ sentPrompt: 'a red fox' }); });
    await act(async () => { resolvers[0]({ sentPrompt: 'a fox' }); });
    expect(result.current.preview).toEqual({ sentPrompt: 'a red fox' });
    rerender({ body: { prompt: 'another character' } });
    expect(result.current.preview).toBeNull();
  });

  it('reports a refusal as the error to show', async () => {
    vi.useFakeTimers();
    const fetchPreview = vi.fn(async () => { throw new Error('Codex Imagegen is disabled'); });
    const { result } = renderHook(() => useModelInputPreview(fetchPreview, { prompt: 'a fox' }));
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(result.current).toEqual({ preview: null, error: 'Codex Imagegen is disabled', retry: expect.any(Function) });
  });

  it('invalidates saved previews and drops old context responses when the library revision changes', async () => {
    vi.useFakeTimers();
    const resolvers = [];
    const fetchPreview = vi.fn(() => new Promise(resolve => resolvers.push(resolve)));
    const { result, rerender } = renderHook(({ revision }) => useModelInputPreview(fetchPreview,
      { mediaKey: 'source.png', feedback: 'Keep identity' }, { revision }), { initialProps: { revision: 'old' } });
    await act(async () => { vi.advanceTimersByTime(500); });
    rerender({ revision: 'new' });
    expect(result.current.preview).toBeNull();
    await act(async () => { vi.advanceTimersByTime(500); });
    await act(async () => { resolvers[1]({ sentPrompt: 'new age and guides' }); });
    await act(async () => { resolvers[0]({ sentPrompt: 'old age and guides' }); });
    expect(result.current.preview).toEqual({ sentPrompt: 'new age and guides' });
    expect(fetchPreview).toHaveBeenCalledTimes(2);
    expect(fetchPreview).toHaveBeenLastCalledWith({ mediaKey: 'source.png', feedback: 'Keep identity' }, { silent: true });
  });

  it('hides the preview when disabled and drops an in-flight refusal', async () => {
    vi.useFakeTimers();
    let rejectPreview;
    const fetchPreview = vi.fn(() => new Promise((_resolve, reject) => { rejectPreview = reject; }));
    const { result, rerender } = renderHook(
      ({ enabled }) => useModelInputPreview(fetchPreview, { prompt: 'a fox' }, { enabled }),
      { initialProps: { enabled: true } },
    );
    await act(async () => { vi.advanceTimersByTime(500); });
    rerender({ enabled: false });
    expect(result.current).toEqual({ preview: null, error: null, retry: expect.any(Function) });
    await act(async () => { rejectPreview(new Error('stale refusal')); });
    rerender({ enabled: true });
    expect(result.current).toEqual({ preview: null, error: null, retry: expect.any(Function) });
  });

  it('retries a failed preview, clears the prior error while pending, and updates on success', async () => {
    vi.useFakeTimers();
    let resolveRetry;
    const fetchPreview = vi.fn()
      .mockRejectedValueOnce(new Error('Temporary preview outage'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));
    const { result } = renderHook(() => useModelInputPreview(fetchPreview, { prompt: 'a fox' }));
    const initialRetry = result.current.retry;

    await act(async () => { vi.advanceTimersByTime(500); });
    expect(result.current).toEqual({ preview: null, error: 'Temporary preview outage', retry: initialRetry });
    expect(fetchPreview).toHaveBeenCalledTimes(1);

    await act(async () => { result.current.retry(); });
    expect(result.current).toEqual({ preview: null, error: null, retry: initialRetry });
    expect(fetchPreview).toHaveBeenCalledTimes(2);
    expect(fetchPreview).toHaveBeenLastCalledWith({ prompt: 'a fox' }, { silent: true });

    await act(async () => { resolveRetry({ sentPrompt: 'a fox' }); });
    expect(result.current).toEqual({ preview: { sentPrompt: 'a fox' }, error: null, retry: initialRetry });
  });

  it('drops a superseded retry response when inputs change before it settles', async () => {
    vi.useFakeTimers();
    const resolvers = [];
    const fetchPreview = vi.fn()
      .mockRejectedValueOnce(new Error('Temporary outage'))
      .mockImplementation(() => new Promise((resolve) => resolvers.push(resolve)));
    const { result, rerender } = renderHook(({ body }) => useModelInputPreview(fetchPreview, body), { initialProps: { body: { prompt: 'a fox' } } });

    await act(async () => { vi.advanceTimersByTime(500); });
    expect(result.current.error).toBe('Temporary outage');

    await act(async () => { result.current.retry(); });
    expect(fetchPreview).toHaveBeenCalledTimes(2);

    rerender({ body: { prompt: 'a silver fox' } });
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(fetchPreview).toHaveBeenCalledTimes(3);

    await act(async () => { resolvers[0]({ sentPrompt: 'stale retry fox' }); });
    expect(result.current.preview).toBeNull();

    await act(async () => { resolvers[1]({ sentPrompt: 'a silver fox' }); });
    expect(result.current.preview).toEqual({ sentPrompt: 'a silver fox' });
  });

  it('does not fetch when retry is called while disabled', async () => {
    vi.useFakeTimers();
    const fetchPreview = vi.fn(async () => ({ sentPrompt: 'a fox' }));
    const { result } = renderHook(() => useModelInputPreview(fetchPreview, { prompt: 'a fox' }, { enabled: false }));
    await act(async () => { result.current.retry(); });
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(fetchPreview).not.toHaveBeenCalled();
  });

  it('does not resurrect a previous preview when returning to the same serialized body key (A→B→A)', async () => {
    vi.useFakeTimers();
    let resolveSecond;
    const fetchPreview = vi.fn()
      .mockResolvedValueOnce({ sentPrompt: 'first A' })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));
    const { result, rerender } = renderHook(
      ({ body }) => useModelInputPreview(fetchPreview, body),
      { initialProps: { body: { prompt: 'A' } } },
    );

    await act(async () => { vi.advanceTimersByTime(500); });
    expect(fetchPreview).toHaveBeenCalledTimes(1);
    expect(result.current.preview).toEqual({ sentPrompt: 'first A' });

    rerender({ body: { prompt: 'B' } });
    expect(result.current.preview).toBeNull();

    // Immediately return to A before B debounces or settles.
    rerender({ body: { prompt: 'A' } });
    expect(fetchPreview).toHaveBeenCalledTimes(1);
    expect(result.current.preview).toBeNull();

    // Still null through the debounce window and while the fresh A fetch is in flight.
    await act(async () => { vi.advanceTimersByTime(499); });
    expect(fetchPreview).toHaveBeenCalledTimes(1);
    expect(result.current.preview).toBeNull();

    await act(async () => { vi.advanceTimersByTime(1); });
    expect(fetchPreview).toHaveBeenCalledTimes(2);
    expect(fetchPreview).toHaveBeenLastCalledWith({ prompt: 'A' }, { silent: true });
    expect(result.current.preview).toBeNull();

    await act(async () => { resolveSecond({ sentPrompt: 'fresh A' }); });
    expect(result.current.preview).toEqual({ sentPrompt: 'fresh A' });
  });

  it('does not resurrect a previous preview across disable and re-enable with the same body', async () => {
    vi.useFakeTimers();
    let resolveSecond;
    const fetchPreview = vi.fn()
      .mockResolvedValueOnce({ sentPrompt: 'first A' })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));
    const { result, rerender } = renderHook(
      ({ enabled }) => useModelInputPreview(fetchPreview, { prompt: 'A' }, { enabled }),
      { initialProps: { enabled: true } },
    );

    await act(async () => { vi.advanceTimersByTime(500); });
    expect(fetchPreview).toHaveBeenCalledTimes(1);
    expect(result.current.preview).toEqual({ sentPrompt: 'first A' });

    rerender({ enabled: false });
    expect(result.current.preview).toBeNull();

    rerender({ enabled: true });
    expect(fetchPreview).toHaveBeenCalledTimes(1);
    expect(result.current.preview).toBeNull();

    await act(async () => { vi.advanceTimersByTime(500); });
    expect(fetchPreview).toHaveBeenCalledTimes(2);
    expect(result.current.preview).toBeNull();

    await act(async () => { resolveSecond({ sentPrompt: 'fresh A' }); });
    expect(result.current.preview).toEqual({ sentPrompt: 'fresh A' });
  });
});
