import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SCHEDULED_HANDLER_MODULES,
  runScheduledHandler,
} from './index.js';

afterEach(() => vi.restoreAllMocks());

// This boundary owns failures from both lazy module initialization and handler
// execution; callers rely on a result to continue draining the remaining work.
describe('runScheduledHandler', () => {
  const taskType = 'universe-bible-describe';

  it.each(['module load', 'synchronous execution', 'asynchronous execution'])('contains failure during %s', async (phase) => {
    const error = new Error('unavailable');
    const loader = vi.spyOn(SCHEDULED_HANDLER_MODULES, taskType);
    if (phase === 'module load') loader.mockRejectedValue(error);
    else loader.mockResolvedValue({
      run: phase === 'synchronous execution'
        ? () => { throw error; }
        : () => Promise.reject(error),
    });

    await expect(runScheduledHandler({ taskType })).resolves.toEqual({ dispatched: false, reason: 'handler failed: unavailable' });
  });

  it('preserves the handler result and invocation options', async () => {
    const result = { dispatched: true, summary: 'Started' };
    const handler = vi.fn().mockResolvedValue(result);
    vi.spyOn(SCHEDULED_HANDLER_MODULES, taskType).mockResolvedValue({ run: handler });
    const options = { params: { maxEntries: 2 }, job: { model: 'example-model' }, force: true };

    await expect(runScheduledHandler({ taskType, ...options })).resolves.toBe(result);
    expect(handler).toHaveBeenCalledWith(options);
  });

  it('declines inherited registry keys without loading a handler', async () => {
    const loader = vi.spyOn(SCHEDULED_HANDLER_MODULES, taskType);
    await expect(runScheduledHandler({ taskType: 'constructor' }))
      .resolves.toEqual({ dispatched: false, reason: 'unknown scheduled handler: constructor' });
    expect(loader).not.toHaveBeenCalled();
  });
});
