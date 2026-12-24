import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';

vi.mock('../components/ui/Toast', () => ({ default: { error: vi.fn() } }));
vi.mock('./usePipelineProgress', () => ({ usePipelineProgress: vi.fn() }));

import toast from '../components/ui/Toast';
import { usePipelineProgress } from './usePipelineProgress';
import { useSeriesSnapshotRun } from './useSeriesSnapshotRun';

const snapshotA = { id: 'a', items: [1, 2] };
const snapshotB = { id: 'b', items: [3] };

let sse;
let config;

beforeEach(() => {
  vi.clearAllMocks();
  sse = { latest: null, closed: false };
  usePipelineProgress.mockImplementation(() => sse);
  config = {
    fetchSnapshot: vi.fn(),
    fetchStatus: vi.fn().mockResolvedValue({ active: false }),
    startRun: vi.fn().mockResolvedValue({ started: true }),
    cancelRun: vi.fn().mockResolvedValue({ canceled: true }),
    sseUrlBuilder: (id) => `/sse/${id}`,
    startPayload: { force: true },
    startErrorMessage: 'Failed to start job',
  };
});

describe('useSeriesSnapshotRun load failures and reload', () => {
  it('reports a rejected first read as loadError with null data', async () => {
    config.fetchSnapshot.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useSeriesSnapshotRun('s1', config));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.loadError.message).toBe('boom');
    expect(result.current.data).toBeNull();
  });

  it('treats a successful empty read as no loadError', async () => {
    config.fetchSnapshot.mockResolvedValue(null);
    const { result } = renderHook(() => useSeriesSnapshotRun('s1', config));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.loadError).toBeNull();
    expect(result.current.data).toBeNull();
  });

  it('keeps loaded data when reload fails and clears loadError on a subsequent success', async () => {
    config.fetchSnapshot.mockResolvedValueOnce(snapshotA);
    const { result } = renderHook(() => useSeriesSnapshotRun('s1', config));
    await waitFor(() => expect(result.current.data).toBe(snapshotA));

    config.fetchSnapshot.mockRejectedValueOnce(new Error('offline'));
    await act(() => result.current.reload());
    expect(result.current.loadError.message).toBe('offline');
    expect(result.current.data).toBe(snapshotA);

    config.fetchSnapshot.mockResolvedValueOnce(snapshotB);
    await act(() => result.current.reload());
    expect(result.current.loadError).toBeNull();
    expect(result.current.data).toBe(snapshotB);
  });

  it('keeps loaded data when the reload after the SSE stream closes fails', async () => {
    config.fetchSnapshot.mockResolvedValueOnce(snapshotA);
    config.fetchStatus.mockResolvedValue({ active: true });
    const { result, rerender } = renderHook(() => useSeriesSnapshotRun('s1', config));
    await waitFor(() => expect(result.current.running).toBe(true));

    config.fetchSnapshot.mockRejectedValueOnce(new Error('offline'));
    sse = { latest: null, closed: true };
    rerender();
    await waitFor(() => expect(result.current.running).toBe(false));
    await waitFor(() => expect(result.current.loadError).not.toBeNull());
    expect(result.current.data).toBe(snapshotA);
  });
});

describe('useSeriesSnapshotRun series switch', () => {
  it('never subscribes the next series to the previous series run', async () => {
    config.fetchSnapshot.mockResolvedValue(snapshotA);
    config.fetchStatus.mockResolvedValueOnce({ active: true }).mockResolvedValue({ active: false });
    const { result, rerender } = renderHook(
      ({ id }) => useSeriesSnapshotRun(id, config),
      { initialProps: { id: 's1' } },
    );
    await waitFor(() => expect(result.current.running).toBe(true));
    usePipelineProgress.mockClear();

    rerender({ id: 's2' });
    expect(result.current.running).toBe(false);
    const forS2 = usePipelineProgress.mock.calls.filter(([, ids]) => ids[0] === 's2');
    expect(forS2.length).toBeGreaterThan(0);
    expect(forS2.every(([, , opts]) => opts.enabled === false)).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
  });

  it('does not show the previous series data when the new series read fails', async () => {
    config.fetchSnapshot.mockResolvedValueOnce(snapshotA).mockRejectedValueOnce(new Error('boom'));
    const { result, rerender } = renderHook(
      ({ id }) => useSeriesSnapshotRun(id, config),
      { initialProps: { id: 's1' } },
    );
    await waitFor(() => expect(result.current.data).toBe(snapshotA));

    rerender({ id: 's2' });
    await waitFor(() => expect(result.current.loadError).not.toBeNull());
    expect(result.current.data).toBeNull();
  });

  it('skips fetches and clears loading when seriesId is falsy', async () => {
    const { result } = renderHook(() => useSeriesSnapshotRun(null, config));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(config.fetchSnapshot).not.toHaveBeenCalled();
    expect(config.fetchStatus).not.toHaveBeenCalled();

    act(() => { result.current.start(); });
    expect(config.startRun).not.toHaveBeenCalled();
  });
});

describe('useSeriesSnapshotRun start and cancel', () => {
  it('sets starting, calls startRun with payload and silent option, and marks running on success', async () => {
    let resolveStart;
    config.fetchSnapshot.mockResolvedValue(snapshotA);
    config.startRun.mockImplementation(() => new Promise((resolve) => { resolveStart = resolve; }));

    const { result } = renderHook(() => useSeriesSnapshotRun('s1', config));
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => { result.current.start(); });
    expect(result.current.starting).toBe(true);
    expect(config.startRun).toHaveBeenCalledWith('s1', { force: true }, { silent: true });

    await act(async () => { resolveStart(); });
    expect(result.current.starting).toBe(false);
    expect(result.current.running).toBe(true);
    expect(result.current.runSeriesId).toBe('s1');
  });

  it('toasts error message or fallback when startRun rejects and clears starting', async () => {
    config.fetchSnapshot.mockResolvedValue(snapshotA);
    config.startRun.mockRejectedValueOnce(new Error('rate limited')).mockRejectedValueOnce(new Error(''));

    const { result } = renderHook(() => useSeriesSnapshotRun('s1', config));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => { result.current.start(); });
    await waitFor(() => expect(result.current.starting).toBe(false));
    expect(toast.error).toHaveBeenCalledWith('rate limited');
    expect(result.current.running).toBe(false);

    await act(async () => { result.current.start(); });
    await waitFor(() => expect(result.current.starting).toBe(false));
    expect(toast.error).toHaveBeenCalledWith('Failed to start job');
  });

  it('cancels the active run, ignores cancelRun rejection, clears running, and reloads', async () => {
    config.fetchSnapshot.mockResolvedValueOnce(snapshotA).mockResolvedValueOnce(snapshotB);
    config.fetchStatus.mockResolvedValue({ active: true });
    config.cancelRun.mockRejectedValueOnce(new Error('already stopped'));

    const { result } = renderHook(() => useSeriesSnapshotRun('s1', config));
    await waitFor(() => expect(result.current.running).toBe(true));

    await act(async () => { result.current.cancel(); });
    expect(config.cancelRun).toHaveBeenCalledWith('s1');
    expect(result.current.running).toBe(false);
    expect(result.current.runSeriesId).toBeNull();
    await waitFor(() => expect(result.current.data).toBe(snapshotB));
  });
});
