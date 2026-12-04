import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

vi.mock('../ui/Toast', () => ({
  default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), loading: vi.fn(() => 'tid'), dismiss: vi.fn() })
}));
vi.mock('../../services/apiAgents.js', () => ({
  toggleCosJob: vi.fn(), triggerCosJob: vi.fn(), deleteCosJob: vi.fn()
}));

import toast from '../ui/Toast';
import { toggleCosJob, triggerCosJob, deleteCosJob } from '../../services/apiAgents.js';
import { useJobActions } from './useJobActions';

const setup = (jobs = [{ id: 'j1', enabled: true }]) => {
  const setJobs = vi.fn();
  const refresh = vi.fn();
  const onStats = vi.fn();
  const hook = renderHook(() => useJobActions({ jobs, setJobs, refresh, onStats }));
  return { ...hook, setJobs, refresh, onStats };
};

describe('useJobActions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('toggle merges the response and reports the enabled delta', async () => {
    toggleCosJob.mockResolvedValue({ job: { id: 'j1', enabled: false } });
    const { result, setJobs, onStats } = setup();
    await act(() => result.current.toggle('j1'));
    expect(toast.success).toHaveBeenCalledWith('Job disabled');
    expect(setJobs).toHaveBeenCalled();
    expect(onStats).toHaveBeenCalledWith({ total: 0, enabled: -1 });
  });

  it('a failed trigger reports the HTTP error once and clears the pending id', async () => {
    triggerCosJob.mockRejectedValue(Object.assign(new Error('boom 500'), { code: 'JOB_EXECUTION_FAILED' }));
    const { result, refresh } = setup();
    await act(() => result.current.trigger('j1', {}));
    expect(toast.error).toHaveBeenCalledWith('boom 500');
    expect(refresh).toHaveBeenCalled();
    expect(result.current.triggering.size).toBe(0);
  });

  it('drops a repeat trigger for a job whose request is still pending', async () => {
    let finish;
    triggerCosJob.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const { result } = setup();
    let first;
    act(() => { first = result.current.trigger('j1', {}); });
    await act(() => result.current.trigger('j1', {}));
    expect(triggerCosJob).toHaveBeenCalledTimes(1);
    expect(result.current.triggering.has('j1')).toBe(true);
    await act(async () => { finish({ started: true }); await first; });
    expect(result.current.triggering.has('j1')).toBe(false);
  });

  it('delete removes the row and counts it out', async () => {
    deleteCosJob.mockResolvedValue({ success: true });
    const { result, setJobs, onStats } = setup();
    await act(() => result.current.remove('j1'));
    expect(toast.success).toHaveBeenCalledWith('Job deleted');
    expect(setJobs).toHaveBeenCalled();
    expect(onStats).toHaveBeenCalledWith({ total: -1, enabled: -1 });
  });
});
