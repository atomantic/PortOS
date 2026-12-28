import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { updateCosTask } from '../../services/apiAgents.js';
import toast from '../ui/Toast';
import useInsightActions from './useInsightActions';

vi.mock('../../services/apiAgents.js', () => ({
  approveCosTask: vi.fn(),
  triggerCosOnDemandTask: vi.fn(),
  updateCosTask: vi.fn(),
}));
vi.mock('../../services/apiSystem.js', () => ({ recoverSpace: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

it('guards each Unblock independently and releases it after success or failure', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  updateCosTask.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const onTaskUnblocked = vi.fn();
  const { result } = renderHook(() => useInsightActions({ onTaskUnblocked }));
  let firstRun;
  let secondRun;
  act(() => {
    firstRun = result.current.unblockTask('first', 'user');
    void result.current.unblockTask('first', 'user');
    secondRun = result.current.unblockTask('second', 'internal');
  });

  expect(updateCosTask).toHaveBeenCalledTimes(2);
  expect(result.current.isUnblocking('first')).toBe(true);
  expect(result.current.isUnblocking('second')).toBe(true);

  await act(async () => {
    second.resolve({ id: 'second' });
    await secondRun;
  });
  expect(onTaskUnblocked).toHaveBeenCalledExactlyOnceWith('second');
  expect(toast.success).toHaveBeenCalledTimes(1);
  expect(result.current.isUnblocking('first')).toBe(true);
  expect(result.current.isUnblocking('second')).toBe(false);

  await act(async () => {
    first.reject(new Error('Unblock failed'));
    await firstRun;
  });
  expect(toast.error).toHaveBeenCalledExactlyOnceWith('Unblock failed');
  expect(result.current.isUnblocking('first')).toBe(false);
});
