import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { markHostShuttingDown, resetHostShutdownFlagForTests } from './hostShutdown.js';
import {
  awaitKillableStep, cancelAllRuntimeInstalls, createRuntimeInstallJob, ensureInstallDirectory, lstatOptional, runInstallStep, scrubbedInstallEnv,
} from './runtimeInstallJob.js';
import { isProcessAlive } from '../test/processAlive.js';

const NODE = process.execPath;
const POSIX = process.platform !== 'win32';

afterEach(() => {
  resetHostShutdownFlagForTests();
  delete process.env.PORTOS_RUNTIME_INSTALL_TEST_SECRET;
});

// A step that prints its pid and then waits until it is stopped.
const longStep = (signal, onPid) => runInstallStep(NODE, ['-e', 'console.log(process.pid); setInterval(() => {}, 1000)'], {
  signal, cwd: process.cwd(), timeoutMs: 20_000, onLine: line => onPid(Number(line)),
});

describe('createRuntimeInstallJob', () => {
  it('reports progress, refuses a second start while running, and settles succeeded', async () => {
    const onProgress = vi.fn();
    const gate = Promise.withResolvers();
    const steps = vi.fn(async ({ report }) => {
      report('Downloading…', 40);
      await gate.promise;
    });
    const job = createRuntimeInstallJob({ name: 'Example', steps, onProgress });
    expect(job.status()).toMatchObject({ state: 'idle', busy: false });

    expect(job.start({ detail: 'Preparing…', context: { size: 'small' } })).toBe(true);
    expect(job.status()).toMatchObject({ state: 'running', busy: true, detail: 'Preparing…', context: { size: 'small' } });
    await vi.waitFor(() => expect(job.status()).toMatchObject({ detail: 'Downloading…', percent: 40 }));
    expect(job.start()).toBe(false);

    gate.resolve();
    await job.settled();
    expect(steps).toHaveBeenCalledOnce();
    expect(job.status()).toMatchObject({ state: 'succeeded', busy: false, percent: null, error: null, context: { size: 'small' } });
    expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'succeeded', busy: false }));
  });

  it('keeps the failure for the installer to map', async () => {
    const failure = new Error('step failed');
    const job = createRuntimeInstallJob({ name: 'Example', steps: async () => { throw failure; } });
    job.start();
    await job.settled();
    expect(job.status()).toMatchObject({ state: 'failed', error: failure, busy: false });
  });

  it.each([
    ['throws', () => { throw new Error('private'); }],
    ['rejects', async () => { throw new Error('private'); }],
  ])('logs once, and survives, a status hook that %s', async (_name, onProgress) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const job = createRuntimeInstallJob({ name: 'Example', steps: async ({ report }) => report('Step…'), onProgress });
    job.start();
    await job.settled();
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    expect(job.status().state).toBe('succeeded');
    expect(log.mock.calls).toEqual([['❌ runtime install: Example setup status notification failed.']]);
    log.mockRestore();
  });

  it.skipIf(!POSIX)('cancel kills the running child step and runs no later step', async () => {
    let pid;
    const later = vi.fn();
    const job = createRuntimeInstallJob({
      name: 'Example',
      steps: async ({ signal }) => {
        await longStep(signal, value => { pid = value; });
        later();
      },
    });
    job.start();
    await vi.waitFor(() => expect(pid).toBeGreaterThan(0), { timeout: 10_000 });
    await job.cancel();
    expect(job.status()).toMatchObject({ state: 'cancelled', busy: false, error: null });
    expect(isProcessAlive(pid)).toBe(false);
    expect(later).not.toHaveBeenCalled();
  }, 20_000);

  it.skipIf(!POSIX)('host shutdown cancels every running install and refuses new ones', async () => {
    const pids = [];
    const jobs = ['First', 'Second'].map(name => createRuntimeInstallJob({
      name, steps: ({ signal }) => longStep(signal, pid => pids.push(pid)),
    }));
    for (const job of jobs) job.start();
    await vi.waitFor(() => expect(pids).toHaveLength(2), { timeout: 10_000 });

    markHostShuttingDown();
    await cancelAllRuntimeInstalls();
    for (const job of jobs) expect(job.status().state).toBe('cancelled');
    for (const pid of pids) expect(isProcessAlive(pid)).toBe(false);
    expect(() => jobs[0].start()).toThrow(expect.objectContaining({ status: 503, message: 'PortOS is shutting down.' }));
  }, 20_000);

  it('a hook that cancels on the first status waits for the real settlement and runs no steps', async () => {
    const steps = vi.fn();
    let cancelled;
    const job = createRuntimeInstallJob({
      name: 'Example', steps, onProgress: (status) => { if (status.state === 'running' && !cancelled) cancelled = job.cancel(); },
    });
    job.start();
    await cancelled;
    expect(job.status()).toMatchObject({ state: 'cancelled', busy: false });
    expect(steps).not.toHaveBeenCalled();
  });

  it('settles cancelled whenever a cancel lands while the job is still busy, at any point after its steps return', async () => {
    for (let depth = 0; depth < 8; depth += 1) {
      const job = createRuntimeInstallJob({ name: 'Example', steps: async () => {} });
      job.start();
      let hop = Promise.resolve();
      for (let i = 0; i < depth; i += 1) hop = hop.then(() => {});
      await hop;
      const busyAtCancel = job.status().busy;
      await job.cancel();
      expect(job.status().state).toBe(busyAtCancel ? 'cancelled' : 'succeeded');
    }
  });

  it('logs a later run’s hook failure even after an earlier run’s hook rejected late', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const late = Promise.withResolvers();
    let calls = 0;
    const job = createRuntimeInstallJob({
      name: 'Example', steps: async () => {},
      onProgress: () => (++calls === 1 ? late.promise : Promise.reject(new Error('private'))),
    });
    job.start();
    await job.settled();
    job.start();
    late.reject(new Error('private'));
    await job.settled();
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2));
    log.mockRestore();
  });

  it('stops at the next progress report once the host starts shutting down', async () => {
    const job = createRuntimeInstallJob({
      name: 'Example',
      steps: async ({ signal, report }) => {
        markHostShuttingDown();
        report('Next step…');
        signal.throwIfAborted();
      },
    });
    job.start();
    await job.settled();
    expect(job.status()).toMatchObject({ state: 'cancelled', detail: '' });
  });
});

describe('runInstallStep', () => {
  it('runs in the scrubbed environment without server secrets', async () => {
    process.env.PORTOS_RUNTIME_INSTALL_TEST_SECRET = 'secret-value';
    const lines = [];
    await runInstallStep(NODE, ['-e', 'console.log(JSON.stringify(process.env))'], {
      signal: new AbortController().signal, cwd: process.cwd(), env: scrubbedInstallEnv({ UV_CACHE_DIR: '/example/cache' }),
      onLine: line => lines.push(line),
    });
    const env = JSON.parse(lines.join(''));
    expect(env).toMatchObject({ PYTHONNOUSERSITE: '1', UV_CACHE_DIR: '/example/cache', PWD: process.cwd() });
    expect(env).not.toHaveProperty('PORTOS_RUNTIME_INSTALL_TEST_SECRET');
  });

  it('throws the caller failure with the exit code, and starts nothing once cancelled', async () => {
    const fail = vi.fn((message, result) => Object.assign(new Error(message), { code: result.code }));
    await expect(runInstallStep(NODE, ['-e', 'process.exit(3)'], {
      signal: new AbortController().signal, cwd: process.cwd(), message: 'Step failed.', fail,
    })).rejects.toMatchObject({ message: 'Step failed.', code: 3 });

    const controller = new AbortController();
    controller.abort();
    await expect(runInstallStep(NODE, ['-e', ''], { signal: controller.signal, cwd: process.cwd(), fail })).rejects.toThrow();
    expect(fail).toHaveBeenCalledOnce();
  });
});

describe('awaitKillableStep', () => {
  it('kills the step on cancel, including a cancel that came first, and returns its result', async () => {
    const controller = new AbortController();
    const done = Promise.withResolvers();
    const kill = vi.fn(() => done.resolve({ ok: false, code: -1 }));
    const waiting = awaitKillableStep({ promise: done.promise, kill }, controller.signal);
    controller.abort();
    await expect(waiting).resolves.toEqual({ ok: false, code: -1 });
    expect(kill).toHaveBeenCalledOnce();

    const late = vi.fn();
    await awaitKillableStep({ promise: Promise.resolve({ ok: true }), kill: late }, controller.signal);
    expect(late).toHaveBeenCalledOnce();
  });
});

describe('install directories', () => {
  it.skipIf(!POSIX)('creates a private directory, refuses a symlink in its place, and reads a missing path as null', async () => {
    const root = await mkdtemp(join(tmpdir(), 'portos-install-dir-'));
    try {
      await ensureInstallDirectory(join(root, 'a', 'b'), () => new Error('refused'));
      expect((await lstatOptional(join(root, 'a', 'b'))).isDirectory()).toBe(true);
      expect(await lstatOptional(join(root, 'missing'))).toBeNull();
      await symlink(join(root, 'a'), join(root, 'link'));
      await expect(ensureInstallDirectory(join(root, 'link'), () => new Error('refused'))).rejects.toThrow('refused');
      await writeFile(join(root, 'file'), '');
      await expect(ensureInstallDirectory(join(root, 'file'), () => new Error('refused'))).rejects.toThrow('refused');
      await expect(ensureInstallDirectory(join(root, 'file', 'child'), () => new Error('refused'))).rejects.toThrow('refused');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
