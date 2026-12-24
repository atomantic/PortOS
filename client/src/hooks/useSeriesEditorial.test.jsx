import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';

vi.mock('../services/apiPipeline.js', () => ({
  getSeriesEditorial: vi.fn(),
  getSeriesEditorialStatus: vi.fn(),
  analyzeSeriesEditorial: vi.fn(),
  cancelSeriesEditorial: vi.fn(),
  pipelineEditorialSseUrl: (id) => `/sse/${id}`,
}));
vi.mock('../components/ui/Toast', () => ({ default: { error: vi.fn() } }));
vi.mock('./usePipelineProgress', () => ({ usePipelineProgress: vi.fn() }));

import {
  getSeriesEditorial,
  getSeriesEditorialStatus,
  analyzeSeriesEditorial,
  cancelSeriesEditorial,
} from '../services/apiPipeline.js';
import toast from '../components/ui/Toast';
import { usePipelineProgress } from './usePipelineProgress';
import { useSeriesEditorial } from './useSeriesEditorial';

const withDrafts = {
  coverage: { analyzed: 1, total: 2, withContent: 2, stale: 0, noContent: 0 },
  roadmap: [
    { issueId: 'i1', analyzed: true, plot: 7 },
    { issueId: 'i2', analyzed: false, plot: null },
  ],
};
const noDrafts = { coverage: { analyzed: 0, total: 1, withContent: 0, stale: 0, noContent: 1 }, roadmap: [] };

let sse;
beforeEach(() => {
  vi.clearAllMocks();
  sse = { latest: null, closed: false };
  usePipelineProgress.mockImplementation(() => sse);
  getSeriesEditorialStatus.mockResolvedValue({ active: false });
  analyzeSeriesEditorial.mockResolvedValue({ started: true });
  cancelSeriesEditorial.mockResolvedValue({ canceled: true });
});

describe('useSeriesEditorial wrapper contract', () => {
  it('derives coverage, roadmap, analyzedPoints, and noDraftedContent from the loaded aggregate', async () => {
    getSeriesEditorial.mockResolvedValue(withDrafts);
    const { result } = renderHook(() => useSeriesEditorial('s1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.aggregate).toBe(withDrafts);
    expect(result.current.coverage).toBe(withDrafts.coverage);
    expect(result.current.roadmap).toBe(withDrafts.roadmap);
    expect(result.current.analyzedPoints).toEqual([{ issueId: 'i1', analyzed: true, plot: 7, frac: 0 }]);
    expect(result.current.noDraftedContent).toBe(false);
    expect(result.current.progressText).toBeNull();
  });

  it('keeps noDraftedContent false on a rejected first read and true on a successful empty aggregate', async () => {
    getSeriesEditorial.mockRejectedValueOnce(new Error('boom'));
    const { result } = renderHook(() => useSeriesEditorial('s1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.loadError.message).toBe('boom');
    expect(result.current.aggregate).toBeNull();
    expect(result.current.noDraftedContent).toBe(false);
    expect(result.current.coverage).toEqual({ analyzed: 0, total: 0, withContent: 0, stale: 0, noContent: 0 });

    getSeriesEditorial.mockResolvedValueOnce(noDrafts);
    await act(() => result.current.reload());
    expect(result.current.loadError).toBeNull();
    expect(result.current.noDraftedContent).toBe(true);
  });

  it('formats progressText when running with a total count', async () => {
    getSeriesEditorial.mockResolvedValue(withDrafts);
    getSeriesEditorialStatus.mockResolvedValue({ active: true });
    const { result, rerender } = renderHook(() => useSeriesEditorial('s1'));
    await waitFor(() => expect(result.current.running).toBe(true));
    expect(result.current.progressText).toBeNull();

    sse = { latest: { done: 3, total: 5 }, closed: false };
    rerender();
    expect(result.current.progressText).toBe('Analyzing 3/5…');
  });

  it('delegates startAnalysis with force payload and fallback error, and cancelAnalysis to cancelSeriesEditorial', async () => {
    getSeriesEditorial.mockResolvedValue(withDrafts);
    analyzeSeriesEditorial.mockRejectedValueOnce(new Error('')).mockResolvedValueOnce({ started: true });
    const { result } = renderHook(() => useSeriesEditorial('s1'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => { result.current.startAnalysis(); });
    await waitFor(() => expect(result.current.starting).toBe(false));
    expect(analyzeSeriesEditorial).toHaveBeenCalledWith('s1', { force: true }, { silent: true });
    expect(toast.error).toHaveBeenCalledWith('Failed to start analysis');

    await act(async () => { result.current.startAnalysis(); });
    await waitFor(() => expect(result.current.running).toBe(true));

    await act(async () => { result.current.cancelAnalysis(); });
    expect(cancelSeriesEditorial).toHaveBeenCalledWith('s1');
    expect(result.current.running).toBe(false);
  });
});
