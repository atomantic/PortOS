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

  it('resets stale running state on server restart epoch transition, fences delayed old-epoch messages, and accepts retries in the new epoch', async () => {
    getCatalogLocalDepthStatus
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-1',
        revision: 40,
        runs: [{
          serverEpoch: 'epoch-1',
          runId: 'run-old',
          revision: 40,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 100,
        }],
      })
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-2',
        revision: 0,
        runs: [],
      });

    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));
    await waitFor(() => expect(result.current.isRunning('front.png')).toBe(true));

    const oldAttempt = result.current.beginRequest('front.png');

    // Server restarts into epoch-2 with revision reset to 0 and empty runs; reconnect triggers reconcile.
    await act(async () => {
      await socketState.reconciles.at(-1)?.();
    });
    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toBeNull();

    // Delayed socket events and POST acks from old epoch-1 do not mutate state; the ambiguous socket event reconciles cleanly.
    await act(async () => {
      socketState.handlers.get('catalog:local-depth')?.({
        serverEpoch: 'epoch-1',
        runId: 'run-old',
        revision: 41,
        ingredientId: 'ing-1',
        mediaKey: 'front.png',
        status: 'running',
        startedAt: 100,
      });
      result.current.markRunning('front.png', {
        serverEpoch: 'epoch-1',
        runId: 'run-old',
        revision: 40,
        startedAt: 100,
        attempt: oldAttempt,
      });
    });
    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toBeNull();

    // A valid new retry on the restarted server (revision 1 < old revision 40) is accepted and completes.
    const retryAttempt = result.current.beginRequest('front.png');
    act(() => {
      result.current.markRunning('front.png', {
        serverEpoch: 'epoch-2',
        runId: 'run-new',
        revision: 1,
        startedAt: 500,
        attempt: retryAttempt,
      });
    });
    expect(result.current.isRunning('front.png')).toBe(true);
    expect(result.current.getRun('front.png')).toMatchObject({
      serverEpoch: 'epoch-2',
      runId: 'run-new',
      revision: 1,
      status: 'running',
    });

    const completed = {
      serverEpoch: 'epoch-2',
      runId: 'run-new',
      revision: 2,
      ingredientId: 'ing-1',
      mediaKey: 'front.png',
      status: 'completed',
      startedAt: 500,
      filename: 'depth-new.png',
      check: { ok: true, reasons: [] },
    };
    act(() => {
      socketState.handlers.get('catalog:local-depth')?.(completed);
    });
    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toEqual(completed);
    expect(onCompleted).toHaveBeenCalledWith(completed);
  });

  it('fences stale captured markRunning and attempt tokens across A->B, A->B->A, disabled, and unmount', async () => {
    const { result, rerender, unmount } = renderHook(
      ({ id, enabled }) => useLocalDepthStatus(id, { enabled }),
      { initialProps: { id: 'ing-1', enabled: true } },
    );
    await waitFor(() => expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(1));

    // Capture attempt and callback for ing-1 (generation 1).
    const attempt1 = result.current.beginRequest('front.png');
    const capturedMarkRunning1 = result.current.markRunning;

    // Switch A -> B (ing-1 -> ing-2).
    rerender({ id: 'ing-2', enabled: true });
    await waitFor(() => expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(2));

    act(() => {
      capturedMarkRunning1('front.png', {
        serverEpoch: 'epoch-1',
        runId: 'run-ing-1',
        revision: 1,
        startedAt: 100,
        attempt: attempt1,
      });
      capturedMarkRunning1('front.png', {
        serverEpoch: 'epoch-1',
        runId: 'run-ing-1',
        revision: 1,
        startedAt: 100,
      });
      result.current.markRunning('front.png', {
        serverEpoch: 'epoch-1',
        runId: 'run-ing-1',
        revision: 1,
        startedAt: 100,
        attempt: attempt1,
      });
    });
    expect(result.current.getRun('front.png')).toBeNull();
    expect(result.current.isRunning('front.png')).toBe(false);

    // Switch back B -> A (ing-2 -> ing-1): A->B->A generation still fences generation-1 ack.
    rerender({ id: 'ing-1', enabled: true });
    await waitFor(() => expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(3));

    act(() => {
      capturedMarkRunning1('front.png', {
        serverEpoch: 'epoch-1',
        runId: 'run-ing-1',
        revision: 1,
        startedAt: 100,
        attempt: attempt1,
      });
      result.current.markRunning('front.png', {
        serverEpoch: 'epoch-1',
        runId: 'run-ing-1',
        revision: 1,
        startedAt: 100,
        attempt: attempt1,
      });
    });
    expect(result.current.getRun('front.png')).toBeNull();

    // Disable hook while an attempt is in flight: stale ack must not mutate disabled state.
    const attempt3 = result.current.beginRequest('front.png');
    const capturedMarkRunning3 = result.current.markRunning;
    rerender({ id: 'ing-1', enabled: false });
    act(() => {
      capturedMarkRunning3('front.png', {
        serverEpoch: 'epoch-1',
        runId: 'run-disabled',
        revision: 2,
        startedAt: 200,
        attempt: attempt3,
      });
    });
    expect(result.current.getRun('front.png')).toBeNull();

    // Re-enable, capture callback, unmount, and verify delayed ack is a safe no-op.
    rerender({ id: 'ing-1', enabled: true });
    await waitFor(() => expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(4));
    const attempt5 = result.current.beginRequest('front.png');
    const capturedMarkRunning5 = result.current.markRunning;
    unmount();
    expect(() => {
      act(() => {
        capturedMarkRunning5('front.png', {
          serverEpoch: 'epoch-1',
          runId: 'run-unmounted',
          revision: 3,
          startedAt: 300,
          attempt: attempt5,
        });
      });
    }).not.toThrow();
  });

  it('reconciles on ambiguous conflicting epoch without retiring the known authoritative epoch', async () => {
    getCatalogLocalDepthStatus
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-current',
        revision: 10,
        runs: [{
          serverEpoch: 'epoch-current',
          runId: 'run-current-1',
          revision: 10,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 500,
        }],
      })
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-current',
        revision: 10,
        runs: [{
          serverEpoch: 'epoch-current',
          runId: 'run-current-1',
          revision: 10,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 500,
        }],
      })
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-current',
        revision: 12,
        runs: [{
          serverEpoch: 'epoch-current',
          runId: 'run-current-2',
          revision: 12,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'failed',
          startedAt: 600,
          error: 'Format check failed',
        }],
      });

    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));
    await waitFor(() => expect(result.current.getRun('front.png')?.runId).toBe('run-current-1'));

    // An unfenced conflicting-epoch ack triggers authoritative reconciliation instead of retiring epoch-current.
    await act(async () => {
      result.current.markRunning('front.png', {
        serverEpoch: 'epoch-old-unseen',
        runId: 'run-old',
        revision: 1,
        startedAt: 100,
      });
    });
    await waitFor(() => expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(2));

    // Current-server state remains intact.
    expect(result.current.isRunning('front.png')).toBe(true);
    expect(result.current.getRun('front.png')).toMatchObject({
      serverEpoch: 'epoch-current',
      runId: 'run-current-1',
      revision: 10,
      status: 'running',
    });

    // Subsequent current-server socket event still applies cleanly.
    const completed = {
      serverEpoch: 'epoch-current',
      runId: 'run-current-1',
      revision: 11,
      ingredientId: 'ing-1',
      mediaKey: 'front.png',
      status: 'completed',
      startedAt: 500,
      filename: 'depth-current.png',
      check: { ok: true, reasons: [] },
    };
    act(() => {
      socketState.handlers.get('catalog:local-depth')?.(completed);
    });
    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toEqual(completed);
    expect(onCompleted).toHaveBeenCalledWith(completed);

    // An ambiguous conflicting-epoch socket event triggers authoritative reconciliation and accepts fresh status.
    await act(async () => {
      socketState.handlers.get('catalog:local-depth')?.({
        serverEpoch: 'epoch-old-unseen',
        runId: 'run-old',
        revision: 2,
        ingredientId: 'ing-1',
        mediaKey: 'front.png',
        status: 'running',
        startedAt: 100,
      });
    });
    await waitFor(() => expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(3));
    expect(result.current.getRun('front.png')).toMatchObject({
      serverEpoch: 'epoch-current',
      runId: 'run-current-2',
      revision: 12,
      status: 'failed',
      error: 'Format check failed',
    });
  });

  it('fences pre-hydration late pre-restart POST acks after reconnect GET and accepts subsequent NEW status', async () => {
    let resolveInitialSnapshot;
    getCatalogLocalDepthStatus
      .mockImplementationOnce(() => new Promise((resolve) => { resolveInitialSnapshot = resolve; }))
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-new',
        revision: 0,
        runs: [],
      })
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-new',
        revision: 1,
        runs: [{
          serverEpoch: 'epoch-new',
          runId: 'run-new-1',
          revision: 1,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'completed',
          startedAt: 500,
          filename: 'depth-new.png',
          check: { ok: true, reasons: [] },
        }],
      });

    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));

    // Mount GET is still in flight; begin a local request pre-hydration (attempt.epoch === null).
    const preHydrationAttempt = result.current.beginRequest('front.png');
    expect(preHydrationAttempt?.epoch).toBeNull();

    // Server restarts and reconnect triggers a newer GET showing epoch-new, revision 0.
    await act(async () => {
      await socketState.reconciles.at(-1)?.();
    });
    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toBeNull();

    // Even if the aborted initial GET later resolves, it is discarded.
    await act(async () => {
      resolveInitialSnapshot({
        serverEpoch: 'epoch-old',
        revision: 40,
        runs: [{
          serverEpoch: 'epoch-old',
          runId: 'run-old',
          revision: 40,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 100,
        }],
      });
    });

    // Delayed pre-restart POST ack arrives with never-observed OLD epoch / revision 40 (and unversioned fallback).
    act(() => {
      result.current.markRunning('front.png', {
        serverEpoch: 'epoch-old',
        runId: 'run-old',
        revision: 40,
        startedAt: 100,
        attempt: preHydrationAttempt,
      });
      result.current.markRunning('front.png', {
        attempt: preHydrationAttempt,
      });
    });
    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toBeNull();

    // Subsequent NEW socket event applies cleanly (epoch-new was never retired).
    act(() => {
      socketState.handlers.get('catalog:local-depth')?.({
        serverEpoch: 'epoch-new',
        runId: 'run-new-1',
        revision: 1,
        ingredientId: 'ing-1',
        mediaKey: 'front.png',
        status: 'running',
        startedAt: 500,
      });
    });
    expect(result.current.isRunning('front.png')).toBe(true);
    expect(result.current.getRun('front.png')).toMatchObject({
      serverEpoch: 'epoch-new',
      runId: 'run-new-1',
      revision: 1,
      status: 'running',
    });

    // Another fresh authoritative GET with NEW/revision 1 applies cleanly and fires onCompleted.
    await act(async () => {
      await result.current.reconcile();
    });
    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toMatchObject({
      serverEpoch: 'epoch-new',
      runId: 'run-new-1',
      revision: 1,
      status: 'completed',
      filename: 'depth-new.png',
    });
    expect(onCompleted).toHaveBeenCalledTimes(1);
  });

  it('reconciles and transitions to a restarted server epoch when an ambiguous socket event arrives before reconnect reconcile', async () => {
    getCatalogLocalDepthStatus
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-old',
        revision: 40,
        runs: [{
          serverEpoch: 'epoch-old',
          runId: 'run-old',
          revision: 40,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 100,
        }],
      })
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-new',
        revision: 1,
        runs: [{
          serverEpoch: 'epoch-new',
          runId: 'run-new',
          revision: 1,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 500,
        }],
      });

    const { result } = renderHook(() => useLocalDepthStatus('ing-1'));
    await waitFor(() => expect(result.current.getRun('front.png')?.serverEpoch).toBe('epoch-old'));

    // Server restarted to epoch-new and emitted a socket event before reconnect reconcile ran.
    await act(async () => {
      socketState.handlers.get('catalog:local-depth')?.({
        serverEpoch: 'epoch-new',
        runId: 'run-new',
        revision: 1,
        ingredientId: 'ing-1',
        mediaKey: 'front.png',
        status: 'running',
        startedAt: 500,
      });
    });

    await waitFor(() => expect(result.current.getRun('front.png')?.serverEpoch).toBe('epoch-new'));
    expect(result.current.getRun('front.png')).toMatchObject({
      serverEpoch: 'epoch-new',
      runId: 'run-new',
      revision: 1,
      status: 'running',
    });
  });

  it('accepts a valid pre-hydration same-epoch POST ack when its revision is strictly newer than the mount snapshot', async () => {
    let resolveInitialSnapshot;
    getCatalogLocalDepthStatus.mockImplementationOnce(() => new Promise((resolve) => {
      resolveInitialSnapshot = resolve;
    }));

    const { result } = renderHook(() => useLocalDepthStatus('ing-1'));
    const preHydrationAttempt = result.current.beginRequest('front.png');
    expect(preHydrationAttempt?.epoch).toBeNull();

    await act(async () => {
      resolveInitialSnapshot({
        serverEpoch: 'epoch-1',
        revision: 0,
        runs: [],
      });
    });

    act(() => {
      result.current.markRunning('front.png', {
        serverEpoch: 'epoch-1',
        runId: 'run-1',
        revision: 1,
        startedAt: 200,
        attempt: preHydrationAttempt,
      });
    });
    expect(result.current.isRunning('front.png')).toBe(true);
    expect(result.current.getRun('front.png')).toMatchObject({
      serverEpoch: 'epoch-1',
      runId: 'run-1',
      revision: 1,
      status: 'running',
    });
  });

  it('recovers via authoritative fresh HTTP reconciliation when an older ack arrived before the first snapshot', async () => {
    let resolveInitialSnapshot;
    getCatalogLocalDepthStatus
      .mockImplementationOnce(() => new Promise((resolve) => { resolveInitialSnapshot = resolve; }))
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-current',
        revision: 3,
        runs: [{
          serverEpoch: 'epoch-current',
          runId: 'run-current-1',
          revision: 3,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'completed',
          startedAt: 500,
          filename: 'depth-recovered.png',
          check: { ok: true, reasons: [] },
        }],
      });

    const { result } = renderHook(() => useLocalDepthStatus('ing-1'));

    // Before the initial HTTP snapshot resolves, an older ack provisionally sets an old epoch.
    act(() => {
      result.current.markRunning('front.png', {
        serverEpoch: 'epoch-old-unseen',
        runId: 'run-old',
        revision: 40,
        startedAt: 100,
      });
    });
    expect(result.current.getRun('front.png')?.serverEpoch).toBe('epoch-old-unseen');

    // Authoritative initial HTTP snapshot arrives with the current server epoch and recovers.
    await act(async () => {
      resolveInitialSnapshot({
        serverEpoch: 'epoch-current',
        revision: 2,
        runs: [{
          serverEpoch: 'epoch-current',
          runId: 'run-current-1',
          revision: 2,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 500,
        }],
      });
    });
    expect(result.current.getRun('front.png')).toMatchObject({
      serverEpoch: 'epoch-current',
      runId: 'run-current-1',
      revision: 2,
      status: 'running',
    });

    // Fresh HTTP reconciliation continues to update on the current server epoch.
    await act(async () => {
      await result.current.reconcile();
    });
    expect(result.current.getRun('front.png')).toMatchObject({
      serverEpoch: 'epoch-current',
      runId: 'run-current-1',
      revision: 3,
      status: 'completed',
      filename: 'depth-recovered.png',
    });
  });

  it('retains a valid first completion from a new epoch arriving while reconnect GET is in flight without stranding running UI', async () => {
    let resolveReconnectSnapshot;
    getCatalogLocalDepthStatus
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-old',
        revision: 40,
        runs: [{
          serverEpoch: 'epoch-old',
          runId: 'run-old',
          revision: 40,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 100,
        }],
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveReconnectSnapshot = resolve;
      }));

    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));
    await waitFor(() => expect(result.current.isRunning('front.png')).toBe(true));

    // Reconnect starts authoritative GET #2 (in flight, will return epoch-new rev 1 running).
    let reconnectPromise;
    act(() => {
      reconnectPromise = socketState.reconciles.at(-1)?.();
    });
    expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(2);

    // While reconnect GET #2 is in flight, the restarted server emits running -> completed on epoch-new.
    const newCompleted = {
      serverEpoch: 'epoch-new',
      runId: 'run-new-1',
      revision: 2,
      ingredientId: 'ing-1',
      mediaKey: 'front.png',
      status: 'completed',
      startedAt: 500,
      filename: 'depth-new.png',
      check: { ok: true, reasons: [] },
    };
    act(() => {
      socketState.handlers.get('catalog:local-depth')?.({
        serverEpoch: 'epoch-new',
        runId: 'run-new-1',
        revision: 1,
        ingredientId: 'ing-1',
        mediaKey: 'front.png',
        status: 'running',
        startedAt: 500,
      });
      socketState.handlers.get('catalog:local-depth')?.(newCompleted);
    });

    // Reconcile is coalesced with the in-flight reconnect GET rather than aborting it.
    expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(2);
    expect(onCompleted).not.toHaveBeenCalled();

    // Authoritative reconnect GET resolves with earlier epoch-new rev 1 running snapshot.
    await act(async () => {
      resolveReconnectSnapshot({
        serverEpoch: 'epoch-new',
        revision: 1,
        runs: [{
          serverEpoch: 'epoch-new',
          runId: 'run-new-1',
          revision: 1,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 500,
        }],
      });
      await reconnectPromise;
    });

    // Buffered epoch-new completion is applied once identity is verified; UI is not stranded in running.
    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toEqual(newCompleted);
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(onCompleted).toHaveBeenCalledWith(newCompleted);
    // No redundant extra GET was needed once epoch-new was verified.
    expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(2);
  });

  it('triggers one bounded follow-up reconcile if an in-flight pre-restart GET returns the old epoch while a new epoch completed', async () => {
    let resolvePreRestartSnapshot;
    getCatalogLocalDepthStatus
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-old',
        revision: 40,
        runs: [{
          serverEpoch: 'epoch-old',
          runId: 'run-old',
          revision: 40,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 100,
        }],
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolvePreRestartSnapshot = resolve;
      }))
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-new',
        revision: 0,
        runs: [],
      });

    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));
    await waitFor(() => expect(result.current.isRunning('front.png')).toBe(true));

    // A reconcile GET starts before restart completes.
    let firstReconcile;
    act(() => {
      firstReconcile = result.current.reconcile();
    });
    expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(2);

    // Server restarts to epoch-new and emits completion while GET #2 is still in flight.
    const newCompleted = {
      serverEpoch: 'epoch-new',
      runId: 'run-new-1',
      revision: 1,
      ingredientId: 'ing-1',
      mediaKey: 'front.png',
      status: 'completed',
      startedAt: 600,
      filename: 'depth-after-restart.png',
      check: { ok: true, reasons: [] },
    };
    act(() => {
      socketState.handlers.get('catalog:local-depth')?.(newCompleted);
    });
    expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(2);

    // Pre-restart GET #2 resolves with epoch-old; hook performs one bounded follow-up GET #3 that verifies epoch-new.
    await act(async () => {
      resolvePreRestartSnapshot({
        serverEpoch: 'epoch-old',
        revision: 40,
        runs: [{
          serverEpoch: 'epoch-old',
          runId: 'run-old',
          revision: 40,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 100,
        }],
      });
      await firstReconcile;
    });

    await waitFor(() => expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(3));
    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toEqual(newCompleted);
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(onCompleted).toHaveBeenCalledWith(newCompleted);
  });

  it('prunes buffered stale-epoch socket completions after bounded reconciliation confirms the current epoch', async () => {
    let resolveInFlightSnapshot;
    getCatalogLocalDepthStatus
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-current',
        revision: 10,
        runs: [{
          serverEpoch: 'epoch-current',
          runId: 'run-current',
          revision: 10,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 500,
        }],
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveInFlightSnapshot = resolve;
      }))
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-current',
        revision: 10,
        runs: [{
          serverEpoch: 'epoch-current',
          runId: 'run-current',
          revision: 10,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 500,
        }],
      });

    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));
    await waitFor(() => expect(result.current.isRunning('front.png')).toBe(true));

    let inFlight;
    act(() => {
      inFlight = result.current.reconcile();
    });

    // Delayed completion from an old unseen epoch arrives during the in-flight GET.
    act(() => {
      socketState.handlers.get('catalog:local-depth')?.({
        serverEpoch: 'epoch-stale-unseen',
        runId: 'run-stale',
        revision: 99,
        ingredientId: 'ing-1',
        mediaKey: 'front.png',
        status: 'completed',
        startedAt: 100,
        filename: 'stale.png',
        check: { ok: true, reasons: [] },
      });
    });

    await act(async () => {
      resolveInFlightSnapshot({
        serverEpoch: 'epoch-current',
        revision: 10,
        runs: [{
          serverEpoch: 'epoch-current',
          runId: 'run-current',
          revision: 10,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 500,
        }],
      });
      await inFlight;
    });

    // Bounded follow-up reconcile confirms epoch-current and prunes epoch-stale-unseen without looping.
    await waitFor(() => expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(3));
    expect(result.current.isRunning('front.png')).toBe(true);
    expect(result.current.getRun('front.png')).toMatchObject({
      serverEpoch: 'epoch-current',
      runId: 'run-current',
      revision: 10,
      status: 'running',
    });
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it('invokes onCompleted exactly once when an authoritative epoch-transition snapshot delivers a newly observed completion', async () => {
    const newCompleted = {
      serverEpoch: 'epoch-new',
      runId: 'run-new-1',
      revision: 2,
      ingredientId: 'ing-1',
      mediaKey: 'front.png',
      status: 'completed',
      startedAt: 500,
      filename: 'depth-new.png',
      check: { ok: true, reasons: [] },
    };
    getCatalogLocalDepthStatus
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-old',
        revision: 40,
        runs: [{
          serverEpoch: 'epoch-old',
          runId: 'run-old',
          revision: 40,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 100,
        }],
      })
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-new',
        revision: 2,
        runs: [newCompleted],
      })
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-new',
        revision: 2,
        runs: [newCompleted],
      });

    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));
    await waitFor(() => expect(result.current.isRunning('front.png')).toBe(true));

    // Reconnect snapshot transitions to epoch-new with a terminal completed run (no socket event received).
    await act(async () => {
      await socketState.reconciles.at(-1)?.();
    });
    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toEqual(newCompleted);
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(onCompleted).toHaveBeenCalledWith(newCompleted);

    // Subsequent reconcile and duplicate socket event for the same completion do not re-fire onCompleted.
    await act(async () => {
      await result.current.reconcile();
      socketState.handlers.get('catalog:local-depth')?.(newCompleted);
    });
    expect(onCompleted).toHaveBeenCalledTimes(1);
  });

  it('invokes onCompleted once without duplicates when both a buffered new-epoch event and authoritative snapshot contain the completion', async () => {
    const newCompleted = {
      serverEpoch: 'epoch-new',
      runId: 'run-new-1',
      revision: 2,
      ingredientId: 'ing-1',
      mediaKey: 'front.png',
      status: 'completed',
      startedAt: 500,
      filename: 'depth-new.png',
      check: { ok: true, reasons: [] },
    };
    getCatalogLocalDepthStatus
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-old',
        revision: 40,
        runs: [{
          serverEpoch: 'epoch-old',
          runId: 'run-old',
          revision: 40,
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'running',
          startedAt: 100,
        }],
      })
      .mockResolvedValueOnce({
        serverEpoch: 'epoch-new',
        revision: 2,
        runs: [newCompleted],
      });

    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));
    await waitFor(() => expect(result.current.isRunning('front.png')).toBe(true));

    // Socket completion from epoch-new arrives and triggers authoritative reconciliation that also returns rev 2 completed.
    await act(async () => {
      socketState.handlers.get('catalog:local-depth')?.(newCompleted);
    });
    await waitFor(() => expect(getCatalogLocalDepthStatus).toHaveBeenCalledTimes(2));

    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toEqual(newCompleted);
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(onCompleted).toHaveBeenCalledWith(newCompleted);
  });
});
