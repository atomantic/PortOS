import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import * as api from '../../services/apiAgents.js';
import toast from '../ui/Toast';
import useCosDaemonActions from './useCosDaemonActions';

vi.mock('../../services/apiAgents.js', () => ({
  startCos: vi.fn(),
  stopCos: vi.fn(),
  pauseCos: vi.fn(),
  resumeCos: vi.fn(),
  forceCosEvaluate: vi.fn(),
  updateCosConfig: vi.fn(),
}));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

beforeEach(() => vi.resetAllMocks());

it.each([
  ['start', 'handleStart', 'startCos', 'stopCos', 'handleStop'],
  ['stop', 'handleStop', 'stopCos', 'startCos', 'handleStart'],
  ['pause', 'handlePause', 'pauseCos', 'stopCos', 'handleStop'],
  ['resume', 'handleResume', 'resumeCos', 'stopCos', 'handleStop'],
  ['evaluate', 'handleForceEvaluate', 'forceCosEvaluate', 'stopCos', 'handleStop'],
])('guards %s against repeat and overlapping actions until settlement', async (action, handle, request, otherRequest, otherHandle) => {
  const { promise, resolve, reject } = Promise.withResolvers();
  api[request].mockReturnValueOnce(promise);
  const { result } = renderHook(() => useCosDaemonActions({
    avatar: { setAgentState: vi.fn(), setStatusMessage: vi.fn(), setSpeakingFor: vi.fn() },
    applyStatus: vi.fn(),
    fetchData: vi.fn(),
  }));
  let pending;
  act(() => {
    pending = result.current[handle]();
    void result.current[handle]();
    void result.current[otherHandle]();
  });

  expect(result.current.pendingAction).toBe(action);
  expect(api[request]).toHaveBeenCalledTimes(1);
  expect(api[otherRequest]).not.toHaveBeenCalled();

  await act(async () => {
    if (action === 'evaluate') reject(new Error('Evaluation failed'));
    else resolve({ success: true });
    await pending;
  });
  expect(result.current.pendingAction).toBeNull();
  expect(action === 'evaluate' ? toast.error : toast.success).toHaveBeenCalledTimes(1);
});
