import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';

vi.mock('../../services/apiPipeline.js', () => ({
  getReaderPanel: vi.fn(),
  getReaderPanelStatus: vi.fn(),
  runReaderPanel: vi.fn(),
  cancelReaderPanel: vi.fn(),
  readerPanelSseUrl: (id) => `/sse/${id}`,
}));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn() } }));
vi.mock('../../hooks/usePipelineProgress', () => ({ usePipelineProgress: vi.fn() }));

import {
  getReaderPanel,
  getReaderPanelStatus,
  runReaderPanel,
  cancelReaderPanel,
} from '../../services/apiPipeline.js';
import toast from '../ui/Toast';
import { usePipelineProgress } from '../../hooks/usePipelineProgress';
import { useReaderPanel } from './useReaderPanel';

const panel = { status: 'complete', personas: [{ persona: 'a' }], disagreements: {} };

let sse;
beforeEach(() => {
  vi.clearAllMocks();
  sse = { latest: null, closed: false };
  usePipelineProgress.mockImplementation(() => sse);
  getReaderPanelStatus.mockResolvedValue({ active: false });
  runReaderPanel.mockResolvedValue({ started: true });
  cancelReaderPanel.mockResolvedValue({ canceled: true });
});

describe('useReaderPanel wrapper contract', () => {
  it('maps snapshot and loadError and returns null progressText when idle', async () => {
    getReaderPanel.mockResolvedValueOnce(panel);
    const { result } = renderHook(() => useReaderPanel('s1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.panel).toBe(panel);
    expect(result.current.loadError).toBeNull();
    expect(result.current.progressText).toBeNull();
  });

  it('formats progressText from SSE frames while running', async () => {
    getReaderPanel.mockResolvedValue(panel);
    getReaderPanelStatus.mockResolvedValue({ active: true });
    const { result, rerender } = renderHook(() => useReaderPanel('s1'));
    await waitFor(() => expect(result.current.running).toBe(true));
    expect(result.current.progressText).toBe('Convening panel…');

    sse = { latest: { label: 'Reading as Critic', done: 2, total: 4 }, closed: false };
    rerender();
    expect(result.current.progressText).toBe('Reading as Critic… (2/4)');
  });

  it('delegates convene with empty payload and fallback error message, and cancel to cancelReaderPanel', async () => {
    getReaderPanel.mockResolvedValue(panel);
    runReaderPanel.mockRejectedValueOnce(new Error('')).mockResolvedValueOnce({ started: true });
    const { result } = renderHook(() => useReaderPanel('s1'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => { result.current.convene(); });
    await waitFor(() => expect(result.current.starting).toBe(false));
    expect(runReaderPanel).toHaveBeenCalledWith('s1', {}, { silent: true });
    expect(toast.error).toHaveBeenCalledWith('Failed to convene panel');

    await act(async () => { result.current.convene(); });
    await waitFor(() => expect(result.current.running).toBe(true));

    await act(async () => { result.current.cancel(); });
    expect(cancelReaderPanel).toHaveBeenCalledWith('s1');
    expect(result.current.running).toBe(false);
  });
});
