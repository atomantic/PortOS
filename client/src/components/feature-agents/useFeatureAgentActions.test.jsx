import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

vi.mock('../../services/apiAgents.js', () => ({
  startFeatureAgent: vi.fn(),
  pauseFeatureAgent: vi.fn(),
  resumeFeatureAgent: vi.fn(),
  stopFeatureAgent: vi.fn(),
  triggerFeatureAgent: vi.fn(),
}));
vi.mock('../ui/Toast');

import useFeatureAgentActions, { SHORT_TOASTS } from './useFeatureAgentActions';
import { pauseFeatureAgent, startFeatureAgent, triggerFeatureAgent } from '../../services/apiAgents.js';
import toast from '../ui/Toast';

beforeEach(() => vi.clearAllMocks());

describe('useFeatureAgentActions', () => {
  it('applies the returned agent and uses the page toast wording', async () => {
    startFeatureAgent.mockResolvedValue({ id: 'a1', status: 'active' });
    const applyAgent = vi.fn();
    const { result } = renderHook(() => useFeatureAgentActions(applyAgent, SHORT_TOASTS));
    await act(async () => { await result.current.onStart('a1'); });
    expect(toast.success).toHaveBeenCalledWith('Activated');
    expect(applyAgent).toHaveBeenCalledWith('a1', { id: 'a1', status: 'active' });
  });

  it('reports a refused trigger without applying anything', async () => {
    triggerFeatureAgent.mockResolvedValue({ triggered: false, reason: 'Already running' });
    const applyAgent = vi.fn();
    const { result } = renderHook(() => useFeatureAgentActions(applyAgent));
    await act(async () => { await result.current.onTrigger('a1'); });
    expect(toast.error).toHaveBeenCalledWith('Already running');
    expect(applyAgent).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('locks repeated actions per agent before render and releases the lock after rejection', async () => {
    let rejectTrigger;
    triggerFeatureAgent.mockReturnValueOnce(new Promise((_, reject) => { rejectTrigger = reject; }));
    triggerFeatureAgent.mockResolvedValue({ triggered: true });
    pauseFeatureAgent.mockResolvedValue({ id: 'a1', status: 'paused' });
    const { result } = renderHook(() => useFeatureAgentActions(vi.fn()));

    await act(async () => {
      result.current.onTrigger('a1');
      result.current.onTrigger('a1');
      await Promise.all([result.current.onTrigger('a2'), result.current.onPause('a1')]);
    });
    expect(triggerFeatureAgent.mock.calls.map(([id]) => id)).toEqual(['a1', 'a2']);
    expect(pauseFeatureAgent).toHaveBeenCalledExactlyOnceWith('a1', { silent: true });
    expect(result.current.isPending('trigger', 'a1')).toBe(true);
    expect(result.current.isPending('trigger', 'a2')).toBe(false);
    expect(result.current.isPending('pause', 'a1')).toBe(false);

    await act(async () => { rejectTrigger(new Error('Try again')); });
    expect(toast.error).toHaveBeenCalledWith('Try again');
    expect(result.current.isPending('trigger', 'a1')).toBe(false);
    await act(async () => { await result.current.onTrigger('a1'); });
    expect(triggerFeatureAgent.mock.calls.map(([id]) => id)).toEqual(['a1', 'a2', 'a1']);
  });

  it('surfaces a failed start', async () => {
    startFeatureAgent.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useFeatureAgentActions(vi.fn()));
    await act(async () => { await result.current.onStart('a1'); });
    expect(toast.error).toHaveBeenCalledWith('boom');
  });
});
