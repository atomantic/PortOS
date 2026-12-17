import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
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

  const onDone = vi.fn();
  scheduleModuleWarmup(server, warm, { settleMs: 5_000, onDone });
  server.emit('listening');
  server.emit('close');

  await vi.advanceTimersByTimeAsync(10_000);
  expect(warm).not.toHaveBeenCalled();
  expect(onDone).toHaveBeenCalledOnce();
  expect(server.listenerCount('close')).toBe(0);
});

it('pins native handler imports and their deferred descendants before a checkout changes', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'portos-warmup-')));
  try {
    await mkdir(join(dir, 'server/scripts'), { recursive: true });
    const handler = [
      "import './dependency.mjs';",
      "export const render = async () => (await import('./late.mjs')).render();",
      "export const broken = () => import('./broken.mjs');",
      "export const brokenAgain = () => import('./broken.mjs');",
      "export const script = () => import('./scripts/no.mjs');",
      "export const test = () => import('./no.test.mjs');",
      "export const outside = () => import('../outside.mjs');",
      "// import('./no.mjs');",
      `export const text = "import('./no.mjs')";`,
    ].join('\n');
    const files = {
      'server/handler.mjs': handler,
      'server/dependency.mjs': 'export const version = "boot";',
      'server/late.mjs': "export { render } from './service.mjs';",
      'server/service.mjs': "export const render = async () => (await import('./leaf.mjs')).default;",
      'server/leaf.mjs': "import { version } from './dependency.mjs'; export default version;",
      'server/broken.mjs': 'throw new Error("broken deferred module");',
      'server/managed.mjs': "export const disabled = () => import('./no.mjs');",
      ...Object.fromEntries(['server/scripts/no.mjs', 'server/no.test.mjs', 'server/no.mjs', 'outside.mjs']
        .map(file => [file, 'throw new Error("out of scope");'])),
    };
    await Promise.all(Object.entries(files).map(([file, source]) => writeFile(join(dir, file), source)));
    const script = `
      import assert from 'node:assert/strict';
      import { once } from 'node:events';
      import { writeFile } from 'node:fs/promises';
      import { pathToFileURL } from 'node:url';
      import { trackDeferredModules } from ${JSON.stringify(new URL('./moduleWarmup.js', import.meta.url).href)};
      import { asyncHandler, errorMiddleware } from ${JSON.stringify(new URL('./errorHandler.js', import.meta.url).href)};
      import http from ${JSON.stringify(new URL('./http/index.js', import.meta.url).href)};

      const root = pathToFileURL(process.argv[1] + '/server/');
      const url = name => new URL(name, root);
      const managed = url('managed.mjs').href;
      const tracker = trackDeferredModules(root, { managedImporters: [managed] });
      const { render } = await import(url('handler.mjs'));
      await import(managed);
      const app = http();
      app.get('/render', asyncHandler(async (_req, res) => res.json({ version: await render() })));
      app.get('/async-link', asyncHandler(() => import(url('link.mjs'))));
      app.get('/middleware-link', () => import(url('link.mjs')));
      app.get('/second-link', () => import(url('second-link.mjs')));
      app.use(errorMiddleware);
      const server = app.listen(0, '127.0.0.1');
      try {
        await once(server, 'listening');
        await tracker.warm();
        tracker.stop();
        await writeFile(url('dependency.mjs'), 'export const version = "pulled"; export const added = true;');
        const newImport = "import { added } from './dependency.mjs'; export const render = () => added;";
        await Promise.all(['late.mjs', 'link.mjs', 'second-link.mjs'].map(name => writeFile(url(name), newImport)));
        await writeFile(url('leaf.mjs'), 'export default "pulled leaf";');
        const request = path => fetch('http://127.0.0.1:' + server.address().port + path);
        const rendered = await request('/render');
        assert.equal(rendered.status, 200);
        assert.deepEqual(await rendered.json(), { version: 'boot' });
        for (const path of ['/async-link', '/middleware-link', '/async-link', '/second-link']) {
          const failed = await request(path);
          assert.equal(failed.status, 503);
          const { code, error } = await failed.json();
          assert.equal(code, 'SERVER_RESTART_REQUIRED');
          assert.match(error, /source changed after this server started.*Restart PortOS/);
        }
      } finally {
        server.close();
      }
    `;
    // Run native ESM so Vitest's transform does not replace the loader/cache being tested.
    const { stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, dir], { timeout: 5000 });
    expect(stderr.trim().split('\n')).toEqual([
      '❌ module: Deferred module broken.mjs warmup failed: broken deferred module',
      expect.stringMatching(/^❌ .*Restart PortOS.*does not provide an export named 'added'$/),
      expect.stringMatching(/^❌ .*Restart PortOS.*does not provide an export named 'added'$/),
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
  expect(log).toHaveBeenCalledExactlyOnceWith('❌ module: Feature "broken" check warmup failed: probe failed');
});
