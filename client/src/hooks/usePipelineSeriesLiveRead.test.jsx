import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import socket from '../services/socket';
import { usePipelineSeriesLiveRead } from './usePipelineSeriesLiveRead';
import { getPipelineSeries, listPipelineIssues } from '../services/apiPipeline.js';

vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
vi.mock('../services/apiPipeline.js', () => ({
  getPipelineSeries: vi.fn(),
  listPipelineIssues: vi.fn(),
}));

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

describe('usePipelineSeriesLiveRead', () => {
  const onSeries = vi.fn();
  const onIssues = vi.fn();
  const setup = (props = {}) => renderHook((p) => usePipelineSeriesLiveRead({
    seriesId: 'series-a', enabled: true, onSeries, onIssues, ...p,
  }), { initialProps: props });

  beforeEach(() => {
    vi.clearAllMocks();
    getPipelineSeries.mockResolvedValue({ id: 'series-a', premise: 'server' });
    listPipelineIssues.mockResolvedValue([{ id: 'issue-1' }]);
  });

  it('re-reads series and issues when the event names this series', async () => {
    setup();
    act(() => { socket.emit('pipeline-series:changed', { id: 'series-a' }); });
    await waitFor(() => expect(onIssues).toHaveBeenCalledWith([{ id: 'issue-1' }]));
    expect(onSeries).toHaveBeenCalledWith({ id: 'series-a', premise: 'server' });
    expect(getPipelineSeries).toHaveBeenCalledWith('series-a', { silent: true });
  });

  it('ignores another series', () => {
    setup();
    act(() => { socket.emit('pipeline-series:changed', { id: 'series-b' }); });
    expect(getPipelineSeries).not.toHaveBeenCalled();
  });

  it('ignores events while the host is not enabled', () => {
    setup({ enabled: false });
    act(() => { socket.emit('pipeline-series:changed', { id: 'series-a' }); });
    expect(getPipelineSeries).not.toHaveBeenCalled();
  });

  it('coalesces a burst into one read in flight plus one trailing read', async () => {
    const first = deferred();
    listPipelineIssues.mockReturnValueOnce(first.promise);
    setup();
    act(() => {
      for (let i = 0; i < 5; i += 1) socket.emit('pipeline-series:changed', { id: 'series-a' });
    });
    expect(listPipelineIssues).toHaveBeenCalledTimes(1);
    await act(async () => { first.resolve([{ id: 'old' }]); });
    await waitFor(() => expect(listPipelineIssues).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onIssues).toHaveBeenLastCalledWith([{ id: 'issue-1' }]));
  });

  it('drops a response that lands after the host moved to another series', async () => {
    const slow = deferred();
    listPipelineIssues.mockReturnValueOnce(slow.promise);
    const { rerender } = setup();
    act(() => { socket.emit('pipeline-series:changed', { id: 'series-a' }); });
    rerender({ seriesId: 'series-b' });
    await act(async () => { slow.resolve([{ id: 'stale' }]); });
    expect(onIssues).not.toHaveBeenCalled();
    expect(onSeries).not.toHaveBeenCalled();
  });

  it('keeps the host usable when a read fails', async () => {
    listPipelineIssues.mockRejectedValueOnce(new Error('offline'));
    setup();
    act(() => { socket.emit('pipeline-series:changed', { id: 'series-a' }); });
    await waitFor(() => expect(listPipelineIssues).toHaveBeenCalledTimes(1));
    act(() => { socket.emit('pipeline-series:changed', { id: 'series-a' }); });
    await waitFor(() => expect(onIssues).toHaveBeenCalledWith([{ id: 'issue-1' }]));
  });
});
