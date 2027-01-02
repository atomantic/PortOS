import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const socketState = vi.hoisted(() => ({
  handlers: new Map(),
  reconciles: [],
}));

vi.mock('../services/apiCatalog', () => ({
  getCatalogLocalDepthStatus: vi.fn(),
}));

vi.mock('./useSocketEvent', () => ({
  useSocketEvent: vi.fn((event, handler, options = {}) => {
    if (options.enabled === false) return;
    socketState.handlers.set(event, handler);
    if (typeof options.reconcile === 'function') {
      socketState.reconciles.push(options.reconcile);
    }
  }),
}));

import { getCatalogLocalDepthStatus } from '../services/apiCatalog';
import { useLocalDepthStatus } from './useLocalDepthStatus';

beforeEach(() => {
  vi.clearAllMocks();
  socketState.handlers.clear();
  socketState.reconciles.length = 0;
  getCatalogLocalDepthStatus.mockResolvedValue({ runs: [] });
});

describe('useLocalDepthStatus', () => {
  it('hydrates active and recent runs on mount and updates live on socket events', async () => {
    getCatalogLocalDepthStatus.mockResolvedValueOnce({
      runs: [{ ingredientId: 'ing-1', mediaKey: 'front.png', status: 'running', startedAt: 100 }],
    });
    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));

    await waitFor(() => expect(result.current.isRunning('front.png')).toBe(true));
    expect(getCatalogLocalDepthStatus).toHaveBeenCalledWith('ing-1', expect.objectContaining({ silent: true, signal: expect.any(AbortSignal) }));

    // Ignores events for other ingredients.
    act(() => {
      socketState.handlers.get('catalog:local-depth')?.({
        ingredientId: 'ing-other',
        mediaKey: 'front.png',
        status: 'failed',
        error: 'wrong record',
      });
    });
    expect(result.current.isRunning('front.png')).toBe(true);

    // Applies completion and notifies consumer.
    const completed = {
      ingredientId: 'ing-1',
      mediaKey: 'front.png',
      status: 'completed',
      filename: 'depth-1.png',
      check: { ok: true, reasons: [] },
    };
    act(() => {
      socketState.handlers.get('catalog:local-depth')?.(completed);
    });
    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toEqual(completed);
    expect(onCompleted).toHaveBeenCalledWith(completed);
  });

  it('reconciles missed completions and failures on reconnect or visibility return', async () => {
    getCatalogLocalDepthStatus
      .mockResolvedValueOnce({
        runs: [{ ingredientId: 'ing-1', mediaKey: 'front.png', status: 'running', startedAt: 100 }],
      })
      .mockResolvedValueOnce({
        runs: [{
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'completed',
          filename: 'depth-2.png',
          check: { ok: false, reasons: ['Too flat.'] },
          endedAt: 200,
        }],
      });

    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));
    await waitFor(() => expect(result.current.isRunning('front.png')).toBe(true));

    await act(async () => {
      await socketState.reconciles.at(-1)?.();
    });
    expect(result.current.getRun('front.png')).toMatchObject({
      status: 'completed',
      filename: 'depth-2.png',
      check: { ok: false, reasons: ['Too flat.'] },
    });
    expect(onCompleted).toHaveBeenCalledTimes(1);
  });

  it('discards stale responses when ingredientId changes', async () => {
    let resolveFirst;
    getCatalogLocalDepthStatus
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({
        runs: [{ ingredientId: 'ing-2', mediaKey: 'side.png', status: 'failed', error: 'missing file' }],
      });

    const { result, rerender } = renderHook(({ id }) => useLocalDepthStatus(id), {
      initialProps: { id: 'ing-1' },
    });

    rerender({ id: 'ing-2' });
    await waitFor(() => expect(result.current.getRun('side.png')?.status).toBe('failed'));

    await act(async () => {
      resolveFirst({ runs: [{ ingredientId: 'ing-1', mediaKey: 'front.png', status: 'running', startedAt: 1 }] });
    });
    expect(result.current.getRun('front.png')).toBeNull();
    expect(result.current.getRun('side.png')?.status).toBe('failed');
  });

  it('does not let a deferred GET snapshot returning running overwrite a newer socket completion', async () => {
    let resolveSnapshot;
    getCatalogLocalDepthStatus.mockImplementationOnce(() => new Promise((resolve) => { resolveSnapshot = resolve; }));

    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));

    act(() => {
      socketState.handlers.get('catalog:local-depth')?.({
        runId: 'run-1',
        revision: 1,
        ingredientId: 'ing-1',
        mediaKey: 'front.png',
        status: 'running',
        startedAt: 100,
      });
      socketState.handlers.get('catalog:local-depth')?.({
        runId: 'run-1',
        revision: 2,
        ingredientId: 'ing-1',
        mediaKey: 'front.png',
        status: 'completed',
        startedAt: 100,
        filename: 'depth-1.png',
        check: { ok: true, reasons: [] },
      });
    });

    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(result.current.getRun('front.png')?.status).toBe('completed');

    await act(async () => {
      resolveSnapshot({
        revision: 1,
        runs: [{
          runId: 'run-1',
          revision: 1,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 100,
        }],
      });
    });

    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toMatchObject({
      runId: 'run-1',
      revision: 2,
      status: 'completed',
      filename: 'depth-1.png',
    });
    expect(onCompleted).toHaveBeenCalledTimes(1);
  });

  it('does not let an unversioned deferred GET snapshot overwrite or clear newer socket events', async () => {
    let resolveSnapshot;
    getCatalogLocalDepthStatus.mockImplementationOnce(() => new Promise((resolve) => { resolveSnapshot = resolve; }));

    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));

    act(() => {
      socketState.handlers.get('catalog:local-depth')?.({
        ingredientId: 'ing-1',
        mediaKey: 'front.png',
        status: 'running',
        startedAt: 100,
      });
      socketState.handlers.get('catalog:local-depth')?.({
        ingredientId: 'ing-1',
        mediaKey: 'front.png',
        status: 'completed',
        filename: 'depth-1.png',
        check: { ok: true, reasons: [] },
      });
    });

    await act(async () => {
      resolveSnapshot({
        runs: [{ ingredientId: 'ing-1', mediaKey: 'front.png', status: 'running', startedAt: 100 }],
      });
    });

    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')?.status).toBe('completed');
  });

  it('does not let a delayed POST markRunning overwrite a fast socket failure, while preserving legitimate retries', async () => {
    const { result } = renderHook(() => useLocalDepthStatus('ing-1'));
    await waitFor(() => expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(1));

    const firstAttempt = result.current.beginRequest('front.png');
    act(() => {
      socketState.handlers.get('catalog:local-depth')?.({
        runId: 'run-1',
        revision: 1,
        ingredientId: 'ing-1',
        mediaKey: 'front.png',
        status: 'running',
        startedAt: 100,
      });
      socketState.handlers.get('catalog:local-depth')?.({
        runId: 'run-1',
        revision: 2,
        ingredientId: 'ing-1',
        mediaKey: 'front.png',
        status: 'failed',
        startedAt: 100,
        error: 'Model exited',
      });
    });

    // Delayed POST response from run-1 arrives after the socket failure.
    act(() => {
      result.current.markRunning('front.png', {
        runId: 'run-1',
        revision: 1,
        startedAt: 100,
        attempt: firstAttempt,
      });
    });
    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toMatchObject({
      runId: 'run-1',
      revision: 2,
      status: 'failed',
      error: 'Model exited',
    });

    // Also guard fallback when ack omits runId/revision using the pre-request attempt token.
    act(() => {
      result.current.markRunning('front.png', { attempt: firstAttempt });
    });
    expect(result.current.getRun('front.png')?.status).toBe('failed');

    // A legitimate new retry starts a fresh run with a higher revision and transitions to running.
    const retryAttempt = result.current.beginRequest('front.png');
    act(() => {
      result.current.markRunning('front.png', {
        runId: 'run-2',
        revision: 3,
        startedAt: 200,
        attempt: retryAttempt,
      });
    });
    expect(result.current.isRunning('front.png')).toBe(true);
    expect(result.current.getRun('front.png')).toMatchObject({
      runId: 'run-2',
      revision: 3,
      status: 'running',
    });
  });
});
