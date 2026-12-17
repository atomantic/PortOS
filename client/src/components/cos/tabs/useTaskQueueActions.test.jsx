import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const api = vi.hoisted(() => ({
  updateCosTask: vi.fn(),
  deleteCosTask: vi.fn(),
}));
vi.mock('../../../services/apiAgents.js', () => ({
  updateCosTask: api.updateCosTask,
  deleteCosTask: api.deleteCosTask,
}));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

const useTaskQueueActions = (await import('./useTaskQueueActions.js')).default;

const task = { id: 'sys-flight', description: 'Single flight task', status: 'pending', metadata: {} };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('useTaskQueueActions single-flight (#23809)', () => {
  it('sends one delete when Delete fires again while the first is in flight', async () => {
    api.deleteCosTask.mockReturnValue(new Promise(() => {}));
    const onTaskDeleted = vi.fn();
    const { result } = renderHook(() => useTaskQueueActions({ task, taskSource: 'internal', onRefresh: vi.fn(), onTaskDeleted }));

    await act(async () => {
      result.current.handleDelete();
      result.current.handleDelete();
    });

    expect(api.deleteCosTask).toHaveBeenCalledTimes(1);
  });

  it('sends one status change when the same status fires again while in flight', async () => {
    api.updateCosTask.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useTaskQueueActions({ task, taskSource: 'internal', onRefresh: vi.fn() }));

    await act(async () => {
      result.current.handleStatusChange('completed');
      result.current.handleStatusChange('completed');
    });

    expect(api.updateCosTask).toHaveBeenCalledTimes(1);
  });

  it('allows a new delete once the first has settled', async () => {
    api.deleteCosTask.mockResolvedValue({ ok: true });
    const onRefresh = vi.fn();
    const { result } = renderHook(() => useTaskQueueActions({ task, taskSource: 'internal', onRefresh }));

    await act(async () => { await result.current.handleDelete(); });
    await act(async () => { await result.current.handleDelete(); });

    expect(api.deleteCosTask).toHaveBeenCalledTimes(2);
  });
});
