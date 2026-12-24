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

const setup = () => {
  const applyMutation = vi.fn();
  const refresh = vi.fn();
  const hook = renderHook(() => useJobActions({ applyMutation, refresh }));
  return { ...hook, applyMutation, refresh };
};

describe('useJobActions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('passes the saved job to the list after a toggle', async () => {
    toggleCosJob.mockResolvedValue({ job: { id: 'j1', enabled: false } });
    const { result, applyMutation } = setup();
    await act(() => result.current.toggle('j1'));
    expect(toast.success).toHaveBeenCalledWith('Job disabled');
    expect(applyMutation).toHaveBeenCalledWith('j1', { id: 'j1', enabled: false });
  });

  it.each([
    ['failed', 'JOB_EXECUTION_FAILED'],
    ['refused, but still queued', 'JOB_SPAWN_REFUSED'],
  ])('a trigger that %s reports the HTTP error once, re-reads the list and clears the pending id', async (_outcome, code) => {
    triggerCosJob.mockRejectedValue(Object.assign(new Error('boom 500'), { code }));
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

  it('passes the deleted job ID to the list', async () => {
    deleteCosJob.mockResolvedValue({ success: true });
    const { result, applyMutation } = setup();
    await act(() => result.current.remove('j1'));
    expect(toast.success).toHaveBeenCalledWith('Job deleted');
    expect(applyMutation).toHaveBeenCalledWith('j1', null);
  });
});
