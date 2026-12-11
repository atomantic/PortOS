import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

vi.mock('../../services/apiAgents.js', () => ({
  startFeatureAgent: vi.fn(),
  pauseFeatureAgent: vi.fn(),
  resumeFeatureAgent: vi.fn(),
  stopFeatureAgent: vi.fn(),
  triggerFeatureAgent: vi.fn(),
}));
vi.mock('../ui/Toast');

import useFeatureAgentActions, { SHORT_TOASTS } from './useFeatureAgentActions';
import { startFeatureAgent, triggerFeatureAgent } from '../../services/apiAgents.js';
import toast from '../ui/Toast';

beforeEach(() => vi.clearAllMocks());

describe('useFeatureAgentActions', () => {
  it('applies the returned agent and uses the page toast wording', async () => {
    startFeatureAgent.mockResolvedValue({ id: 'a1', status: 'active' });
    const applyAgent = vi.fn();
    const { result } = renderHook(() => useFeatureAgentActions(applyAgent, SHORT_TOASTS));
    result.current.onStart('a1');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Activated'));
    expect(applyAgent).toHaveBeenCalledWith('a1', { id: 'a1', status: 'active' });
  });

  it('reports a refused trigger without applying anything', async () => {
    triggerFeatureAgent.mockResolvedValue({ triggered: false, reason: 'Already running' });
    const applyAgent = vi.fn();
    const { result } = renderHook(() => useFeatureAgentActions(applyAgent));
    result.current.onTrigger('a1');
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Already running'));
    expect(applyAgent).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('surfaces a failed start', async () => {
    startFeatureAgent.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useFeatureAgentActions(vi.fn()));
    result.current.onStart('a1');
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('boom'));
  });
});
