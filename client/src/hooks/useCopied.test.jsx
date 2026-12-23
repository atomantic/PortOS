import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

vi.mock('../lib/clipboard.js', () => ({ copyToClipboard: vi.fn() }));

import { copyToClipboard } from '../lib/clipboard.js';
import useCopied from './useCopied.js';

describe('useCopied', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    copyToClipboard.mockResolvedValue(true);
  });
  afterEach(() => { vi.useRealTimers(); });

  it('leaves no tick after a failed write, including one following a success', async () => {
    const { result } = renderHook(() => useCopied());
    await act(() => result.current[1]('first', 'a'));
    copyToClipboard.mockResolvedValue(false);
    await act(() => result.current[1]('second', 'a'));

    expect(result.current[0]).toBeNull();
    expect(copyToClipboard).toHaveBeenLastCalledWith('second', null);
  });

  it('ignores an earlier write that settles after a newer one', async () => {
    let settleFirst;
    copyToClipboard.mockReturnValueOnce(new Promise((resolve) => { settleFirst = resolve; }));
    const { result } = renderHook(() => useCopied());
    let first;
    act(() => { first = result.current[1]('first', 'a'); });
    await act(() => result.current[1]('second', 'b'));
    await act(async () => { settleFirst(true); await first; });

    expect(result.current[0]).toBe('b');
  });

  it('leaves no timer behind after unmount', async () => {
    const { result, unmount } = renderHook(() => useCopied());
    await act(() => result.current[1]('text'));
    unmount();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the tick for 2 s after a repeat copy', async () => {
    const { result } = renderHook(() => useCopied());
    await act(() => result.current[1]('text'));
    act(() => vi.advanceTimersByTime(1500));
    await act(() => result.current[1]('text'));
    act(() => vi.advanceTimersByTime(1999));
    expect(result.current[0]).toBe(true);

    act(() => vi.advanceTimersByTime(1));
    expect(result.current[0]).toBeNull();
  });
});
