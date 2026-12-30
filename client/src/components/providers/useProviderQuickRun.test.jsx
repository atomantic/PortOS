import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map());
vi.mock('../../hooks/useSocketEvent', () => ({
  subscribeSocketEvent: (event, handler) => {
    handlers.set(event, handler);
    return () => handlers.delete(event);
  },
}));
vi.mock('../../services/apiApps.js', () => ({ getApps: vi.fn(async () => []) }));
vi.mock('../../services/apiRuns.js', () => ({ createRun: vi.fn(), stopRun: vi.fn() }));

const { createRun, stopRun } = await import('../../services/apiRuns.js');
const { default: useProviderQuickRun } = await import('./useProviderQuickRun.js');

const PROVIDERS = [{ id: 'example', name: 'Example', type: 'api' }];

async function startRun() {
  const { result } = renderHook(() => useProviderQuickRun(PROVIDERS, 'example'));
  act(() => { result.current.setRunPrompt('Say hello'); });
  await act(async () => { await result.current.onExecuteRun(); });
  await waitFor(() => expect(result.current.runStatus).toBe('running'));
  return result;
}
const complete = (metadata) => act(() => { handlers.get('run:run-1:complete')(metadata); });

describe('useProviderQuickRun status', () => {
  beforeEach(() => {
    handlers.clear();
    createRun.mockReset().mockResolvedValue({ runId: 'run-1' });
    stopRun.mockReset().mockResolvedValue({});
  });

  it.each([
    [{ success: true }, 'finished'],
    [{ success: false, error: 'Example failure' }, 'failed'],
  ])('reads the outcome from the completion event: %o', async (metadata, status) => {
    const result = await startRun();
    complete(metadata);
    expect(result.current).toMatchObject({ runStatus: status, activeRun: null });
  });

  it('reports a stopped run as stopped when its failed completion arrives before the stop response', async () => {
    let respond;
    stopRun.mockReturnValue(new Promise((resolve) => { respond = resolve; }));
    const result = await startRun();
    let stopping;
    act(() => { stopping = result.current.onStopRun(); });
    complete({ success: false, error: 'Stopped' });
    expect(result.current.runStatus).toBe('stopped');
    await act(async () => { respond({}); await stopping; });
    expect(result.current).toMatchObject({ runStatus: 'stopped', activeRun: null });
  });

  it('keeps following the run when the stop request fails', async () => {
    stopRun.mockRejectedValue(new Error('offline'));
    const result = await startRun();
    await act(async () => { await result.current.onStopRun(); });
    expect(result.current).toMatchObject({ runStatus: 'running', activeRun: 'run-1' });
    complete({ success: false });
    expect(result.current.runStatus).toBe('failed');
  });
});
