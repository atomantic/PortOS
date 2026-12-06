import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_WARMUP_SETTLE_MS, scheduleModuleWarmup, warmModuleLoads } from './moduleWarmup.js';
import { SMOKE_BOOT_ENV } from './runtimeEnv.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function stubProductionEnv() {
  vi.stubEnv(SMOKE_BOOT_ENV, undefined);
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('VITEST', undefined);
}

it.each([
  { smoke: '1', nodeEnv: 'production', vitest: undefined },
  { smoke: undefined, nodeEnv: 'production', vitest: 'true' },
  { smoke: undefined, nodeEnv: 'test', vitest: undefined },
])('skips warmup in smoke boots and test runners (%o)', ({ smoke, nodeEnv, vitest }) => {
  vi.stubEnv(SMOKE_BOOT_ENV, smoke);
  vi.stubEnv('NODE_ENV', nodeEnv);
  vi.stubEnv('VITEST', vitest);
  const server = new EventEmitter();
  const warm = vi.fn();

  scheduleModuleWarmup(server, warm);

  expect(server.listenerCount('listening')).toBe(0);
  expect(server.listenerCount('close')).toBe(0);
  expect(warm).not.toHaveBeenCalled();
});

it('delays warmup by the default unrefd settle timer and starts once on listening', async () => {
  stubProductionEnv();
  vi.useFakeTimers();
  const unref = vi.fn();
  const realSetTimeout = globalThis.setTimeout;
  const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, delay) => {
    const timer = realSetTimeout(fn, delay);
    timer.unref = unref;
    return timer;
  });

  const server = new EventEmitter();
  const warm = vi.fn().mockResolvedValue(undefined);

  scheduleModuleWarmup(server, warm);

  expect(warm).not.toHaveBeenCalled();
  server.emit('listening');
  server.emit('listening');
  expect(warm).not.toHaveBeenCalled();
  expect(setTimeoutSpy).toHaveBeenCalledOnce();
  expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), DEFAULT_WARMUP_SETTLE_MS);
  expect(DEFAULT_WARMUP_SETTLE_MS).toBe(5_000);
  expect(unref).toHaveBeenCalledOnce();

  await vi.advanceTimersByTimeAsync(DEFAULT_WARMUP_SETTLE_MS - 1);
  expect(warm).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);
  expect(warm).toHaveBeenCalledOnce();
  expect(server.listenerCount('close')).toBe(0);
});

it('honors configurable settleMs: 0 for immediate post-listen warmup', async () => {
  stubProductionEnv();
  vi.useFakeTimers();
  const server = new EventEmitter();
  const warm = vi.fn().mockResolvedValue(undefined);

  scheduleModuleWarmup(server, warm, { settleMs: 0 });
  server.emit('listening');
  expect(warm).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(0);
  expect(warm).toHaveBeenCalledOnce();
});

it('cancels a pending settle timer if the server closes before warmup begins', async () => {
  stubProductionEnv();
  vi.useFakeTimers();
  const server = new EventEmitter();
  const warm = vi.fn().mockResolvedValue(undefined);

  scheduleModuleWarmup(server, warm, { settleMs: 5_000 });
  server.emit('listening');
  server.emit('close');

  await vi.advanceTimersByTimeAsync(10_000);
  expect(warm).not.toHaveBeenCalled();
  expect(server.listenerCount('close')).toBe(0);
});

it('aborts in-flight warmup when the server closes mid-pass', async () => {
  stubProductionEnv();
  const server = new EventEmitter();
  const firstStarted = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const second = vi.fn();

  scheduleModuleWarmup(server, ({ signal }) => warmModuleLoads([
    ['First', async () => {
      firstStarted.resolve();
      await releaseFirst.promise;
    }],
    ['Second', second],
  ], { signal }), { settleMs: 0 });

  server.emit('listening');
  await firstStarted.promise;
  server.emit('close');
  releaseFirst.resolve();
  await new Promise(resolve => setTimeout(resolve, 20));

  expect(second).not.toHaveBeenCalled();
});

it('yields between module loads via unrefd setTimeout(0) instead of setImmediate', async () => {
  const unref = vi.fn();
  const delays = [];
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, delay) => {
    delays.push(delay);
    const timer = realSetTimeout(fn, delay);
    const origUnref = timer.unref?.bind(timer);
    timer.unref = () => {
      unref();
      return origUnref?.();
    };
    return timer;
  });

  const order = [];
  await warmModuleLoads([
    ['First', async () => {
      order.push('first');
      setImmediate(() => order.push('immediate'));
    }],
    ['Second', async () => {
      order.push('second');
    }],
  ]);

  expect(order).toEqual(['first', 'immediate', 'second']);
  expect(delays).toEqual([0, 0]);
  expect(unref).toHaveBeenCalledTimes(2);
});

it('skips disabled features, memoizes checks per featureId, supports featureIds, and fails open on check errors', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const core = vi.fn();
  const enabledA = vi.fn();
  const enabledB = vi.fn();
  const disabledA = vi.fn();
  const disabledB = vi.fn();
  const anyEnabled = vi.fn();
  const allDisabled = vi.fn();
  const errored = vi.fn();

  const isFeatureEnabled = vi.fn(async (featureId) => {
    if (featureId === 'broken') throw new Error('probe failed');
    return featureId === 'enabled-feature';
  });

  await warmModuleLoads([
    ['Core', core],
    ['Enabled A', enabledA, { featureId: 'enabled-feature' }],
    ['Enabled B', enabledB, { featureId: 'enabled-feature' }],
    ['Disabled A', disabledA, { featureId: 'disabled-feature' }],
    ['Disabled B', disabledB, { featureId: 'disabled-feature' }],
    ['Any Enabled', anyEnabled, { featureIds: ['disabled-feature', 'enabled-feature'] }],
    ['All Disabled', allDisabled, { featureIds: ['disabled-feature', 'other-disabled'] }],
    ['Broken', errored, { featureId: 'broken' }],
  ], { isFeatureEnabled });

  expect(core).toHaveBeenCalledOnce();
  expect(enabledA).toHaveBeenCalledOnce();
  expect(enabledB).toHaveBeenCalledOnce();
  expect(disabledA).not.toHaveBeenCalled();
  expect(disabledB).not.toHaveBeenCalled();
  expect(anyEnabled).toHaveBeenCalledOnce();
  expect(allDisabled).not.toHaveBeenCalled();
  // A transient check error fails open so warmup preserves revision safety.
  expect(errored).toHaveBeenCalledOnce();
  expect(isFeatureEnabled).toHaveBeenCalledTimes(4);
  expect(log).toHaveBeenCalledExactlyOnceWith('❌ Feature "broken" check warmup failed: probe failed');
});
