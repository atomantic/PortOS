import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDaemonLogFiles, createDaemonWatcher, createOnDemandDaemon, createPm2ExitTail, waitForDaemonReady, reapIdleDaemons, _resetIdleDaemonsForTests } from './managedDaemon.js';

const makeWatcher = (overrides = {}) => {
  let config = overrides.config ?? null;
  const getAppStatus = vi.fn(async () => Object.hasOwn(overrides, 'pm2Status')
    ? overrides.pm2Status
    : { status: 'online', pid: 42, args: ['--port', '9001'] });
  const execPm2 = vi.fn(async () => ({ stdout: 'pm2 output', stderr: '' }));
  const clearStatusCache = vi.fn();
  const setLastExitError = vi.fn();
  const isPortInUse = vi.fn(async () => false);
  const probe = vi.fn(async () => overrides.reachable ?? false);
  const watcher = createDaemonWatcher({
    appName: 'example-daemon',
    defaultPort: 9000,
    endpointFor: (value) => `http://127.0.0.1:${value?.port ?? 9000}/v1`,
    parseConfigFromArgs: (args) => ({ port: Number(args[args.indexOf('--port') + 1]) }),
    probe,
    isPortInUse,
    sleep: vi.fn(async () => {}),
    getConfig: () => config,
    setConfig: (value) => { config = value; },
    getLastExitError: () => null,
    setLastExitError,
    getAppStatus,
    clearStatusCache,
    getSavedProcessNames: vi.fn(async () => ['example-daemon']),
    execPm2,
    getPortReleaseTimeoutMs: () => 5_000,
    ...overrides.options,
  });
  return { watcher, getAppStatus, clearStatusCache, setLastExitError, execPm2, isPortInUse, probe, getConfig: () => config };
};

describe('createDaemonWatcher', () => {
  it('re-adopts a live PM2 launch line and builds the shared status fields', async () => {
    const { watcher, execPm2, probe, getConfig } = makeWatcher();

    const status = await watcher.getStatusBase({ installed: true });

    expect(getConfig()).toEqual({ port: 9001 });
    expect(status).toMatchObject({
      installed: true,
      running: true,
      managed: true,
      pid: 42,
      port: 9001,
      endpoint: 'http://127.0.0.1:9001/v1',
      config: { port: 9001 },
      runAtStartup: true,
      recentLogs: ['pm2 output'],
      lastExitError: null,
    });
    expect(probe).toHaveBeenCalledWith('http://127.0.0.1:9001/v1');
    expect(execPm2).toHaveBeenCalledWith(['logs', 'example-daemon', '--nostream', '--lines', '100']);
  });

  it('keeps an unreadable PM2 distinct from a confirmed missing process', async () => {
    const { watcher } = makeWatcher({
      config: { port: 9002 },
      pm2Status: null,
      options: { preserveConfigOnReadFailure: true },
    });

    await expect(watcher.getStatusBase({ installed: true })).resolves.toMatchObject({
      managed: null,
      config: { port: 9002 },
      lastExitError: 'Failed to read PM2 status',
    });
  });

  it('waits until a stopped daemon releases its port', async () => {
    const { watcher, isPortInUse } = makeWatcher();
    isPortInUse.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await watcher.waitForPortRelease(9001);

    expect(isPortInUse).toHaveBeenCalledTimes(2);
    expect(isPortInUse).toHaveBeenCalledWith(9001);
  });
});

describe('createDaemonWatcher lifecycle', () => {
  const label = 'Example';
  const codePrefix = 'EXAMPLE';
  const port = 9001;
  const host = '127.0.0.1';
  const endpoint = `http://${host}:${port}/v1`;
  const config = { port };

  const launchOptions = (reset = true) => ({
    binaryPath: 'example',
    args: ['--port', String(port)],
    endpoint,
    waitMs: 60_000,
    pollMs: 5,
    logs: {
      reset: vi.fn(async () => reset),
      files: () => ({ stdout: 'out.log', stderr: 'error.log' }),
    },
    label,
    codePrefix,
  });

  it('refuses a managed online process before probing the port', async () => {
    const { watcher, probe, isPortInUse } = makeWatcher();

    await expect(watcher.assertPortFree({ host, port, label, codePrefix })).rejects.toMatchObject({
      status: 409,
      message: 'Example is already running with PID 42',
    });
    expect(probe).not.toHaveBeenCalled();
    expect(isPortInUse).not.toHaveBeenCalled();
  });

  it('refuses an active external server before checking the raw port', async () => {
    const { watcher, isPortInUse } = makeWatcher({ pm2Status: { status: 'not_found' }, reachable: true });

    await expect(watcher.assertPortFree({ host, port, label, codePrefix })).rejects.toMatchObject({
      status: 409,
      message: `Port ${port} is already in use by an active server at ${endpoint}`,
    });
    expect(isPortInUse).not.toHaveBeenCalled();
  });

  it('uses custom code and advice for a bound port without a responding server', async () => {
    const { watcher, isPortInUse } = makeWatcher({ pm2Status: null });
    isPortInUse.mockResolvedValueOnce(true);
    const options = { host, port, label, codePrefix, portAdvice: 'Choose a different port.' };

    await expect(watcher.assertPortFree(options)).rejects.toMatchObject({
      status: 409,
      code: 'EXAMPLE_PORT_IN_USE',
      message: `Port ${port} is already in use on ${host}. Choose a different port.`,
    });
    await expect(watcher.assertPortFree(options)).resolves.toBe(endpoint);
  });

  it('deletes the stale entry and truncates the logs before starting, then returns the live result', async () => {
    const { watcher, execPm2, probe } = makeWatcher({ config, reachable: true });
    const options = launchOptions();

    await expect(watcher.launch(options)).resolves.toEqual({
      success: true, running: true, managed: true, pid: 42, endpoint, online: true, config,
    });
    expect(execPm2.mock.calls).toEqual([
      [['delete', 'example-daemon']],
      [['start', 'example', '--name', 'example-daemon', '--interpreter', 'none',
        '--no-autorestart', '--output', 'out.log', '--error', 'error.log', '--', '--port', '9001']],
    ]);
    expect(execPm2.mock.invocationCallOrder[0]).toBeLessThan(options.logs.reset.mock.invocationCallOrder[0]);
    expect(options.logs.reset.mock.invocationCallOrder[0]).toBeLessThan(execPm2.mock.invocationCallOrder[1]);
    expect(probe).toHaveBeenCalledWith(endpoint);
  });

  it('includes the last four launch lines and clears the config after an early exit', async () => {
    const { watcher, execPm2, probe, setLastExitError, getConfig } = makeWatcher({
      config,
      pm2Status: { status: 'errored' },
    });
    execPm2.mockResolvedValue({ stderr: 'one\ntwo\nthree\nfour\nfive\n' });

    await expect(watcher.launch(launchOptions())).rejects.toMatchObject({
      status: 500,
      code: 'EXAMPLE_EXITED',
      message: 'Example exited immediately (PM2 status: errored). Last output: two | three | four | five',
    });
    expect(execPm2).toHaveBeenNthCalledWith(3, ['logs', 'example-daemon', '--nostream', '--lines', '15']);
    expect(execPm2).toHaveBeenNthCalledWith(4, ['delete', 'example-daemon']);
    expect(setLastExitError).toHaveBeenCalledWith('PM2 status: errored');
    expect(probe).not.toHaveBeenCalled();
    expect(getConfig()).toBeNull();
  });

  it('uses only the current launch buffer when log truncation fails', async () => {
    const { watcher, execPm2 } = makeWatcher({ config, pm2Status: { status: 'errored' } });
    execPm2.mockResolvedValue({ stderr: 'stale output' });
    watcher.appendLog('current launch');

    await expect(watcher.launch(launchOptions(false))).rejects.toMatchObject({
      code: 'EXAMPLE_EXITED',
      message: expect.stringMatching(/^Example exited immediately \(PM2 status: errored\)\. Last output: \[.+\] current launch$/),
    });
    expect(execPm2).not.toHaveBeenCalledWith(['logs', 'example-daemon', '--nostream', '--lines', '15']);
  });

  it('refuses to stop an external listener', async () => {
    const { watcher, execPm2 } = makeWatcher({ config, pm2Status: { status: 'not_found' }, reachable: true });

    await expect(watcher.stop({ label })).resolves.toEqual({
      success: false,
      code: 'EXTERNAL_PROCESS_RUNNING',
      message: `An external process is listening on ${endpoint}. It was not started by PortOS and cannot be stopped here.`,
    });
    expect(execPm2).not.toHaveBeenCalled();
  });

  it('deletes a managed process and clears its config and PM2 status cache', async () => {
    const { watcher, execPm2, clearStatusCache, getConfig } = makeWatcher({ config });
    const onStopped = vi.fn();

    await expect(watcher.stop({ label, onStopped })).resolves.toEqual({ success: true, message: 'Example stopped' });
    expect(execPm2).toHaveBeenCalledWith(['delete', 'example-daemon']);
    expect(clearStatusCache).toHaveBeenCalledOnce();
    expect(getConfig()).toBeNull();
    expect(onStopped).toHaveBeenCalledOnce();
  });
});

describe('createPm2ExitTail', () => {
  it('folds the PM2 log tail into the manager log buffer and the returned status string', async () => {
    const appended = [];
    const execPm2 = vi.fn(async () => ({ stdout: '', stderr: 'line one\nline two\n' }));
    const exitTail = createPm2ExitTail({ appName: 'example-daemon', execPm2, appendLog: (l) => appended.push(l) });

    const result = await exitTail('errored');

    expect(execPm2).toHaveBeenCalledWith(['logs', 'example-daemon', '--nostream', '--lines', '15']);
    expect(appended).toEqual(['line one', 'line two']);
    expect(result).toBe('PM2 status: errored — line one | line two');
  });

  it('reports a bare status word when PM2 has nothing to say', async () => {
    const exitTail = createPm2ExitTail({
      appName: 'example-daemon',
      execPm2: vi.fn(async () => ({ stdout: '', stderr: '' })),
      appendLog: () => {},
    });

    expect(await exitTail('stopped')).toBe('PM2 status: stopped');
  });
});

describe('createDaemonWatcher port-release default', () => {
  it('waits for port release without a caller-supplied timeout', async () => {
    const { watcher, isPortInUse } = makeWatcher({ options: { getPortReleaseTimeoutMs: undefined } });
    isPortInUse.mockResolvedValueOnce(true).mockResolvedValue(false);

    await expect(watcher.waitForPortRelease(9000)).resolves.toBeUndefined();
    expect(isPortInUse).toHaveBeenCalledTimes(2);
  });
});

describe('waitForDaemonReady', () => {
  const base = (over = {}) => ({
    endpoint: 'http://127.0.0.1:9000/v1',
    label: 'Example',
    probe: vi.fn(async () => false),
    getStatusStrict: vi.fn(async () => ({ status: 'online' })),
    sleep: vi.fn(async () => {}),
    timeoutMs: 50,
    pollMs: 1,
    ...over,
  });

  it('resolves ready as soon as the endpoint answers', async () => {
    const probe = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    expect(await waitForDaemonReady(base({ probe }))).toEqual({ ready: true, reason: null });
  });

  it.each(['errored', 'stopped', 'not_found'])('fails fast with the PM2 tail when the process is %s', async (status) => {
    const exitTail = vi.fn(async (st) => `PM2 status: ${st} — oom`);
    const opts = base({ getStatusStrict: vi.fn(async () => ({ status })), exitTail, timeoutMs: 60_000 });
    const result = await waitForDaemonReady(opts);
    expect(result).toEqual({ ready: false, reason: `Example exited while loading (PM2 status: ${status} — oom)` });
    expect(opts.sleep).not.toHaveBeenCalled();
  });

  it('gives up with a never-answered reason once the budget elapses', async () => {
    const result = await waitForDaemonReady(base({ sleep: () => new Promise((r) => setTimeout(r, 5)) }));
    expect(result.ready).toBe(false);
    expect(result.reason).toMatch(/never answered/);
  });

  it('stops when aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await waitForDaemonReady(base({ signal: controller.signal }))).toMatchObject({ ready: false, aborted: true });
  });
});

describe('createDaemonLogFiles', () => {
  it('truncates both per-launch logs and reports success', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'daemon-logs-'));
    try {
      const logs = createDaemonLogFiles('example-daemon');
      expect(logs.files().stdout).toMatch(/example-daemon-out\.log$/);
      logs.setForTests({ stdout: join(dir, 'o.log'), stderr: join(dir, 'e.log') });
      await writeFile(join(dir, 'o.log'), 'stale');
      await writeFile(join(dir, 'e.log'), 'stale');
      expect(await logs.reset()).toBe(true);
      expect(await readFile(join(dir, 'o.log'), 'utf8')).toBe('');
      expect(await readFile(join(dir, 'e.log'), 'utf8')).toBe('');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports false when a log cannot be reset', async () => {
    const logs = createDaemonLogFiles('example-daemon');
    logs.setForTests({ stdout: join(tmpdir(), 'no-such-dir-xyz', 'o.log'), stderr: join(tmpdir(), 'no-such-dir-xyz', 'e.log') });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await logs.reset()).toBe(false);
  });
});

describe('createOnDemandDaemon', () => {
  beforeEach(() => {
    _resetIdleDaemonsForTests();
  });

  const makeOnDemand = (overrides = {}) => {
    let config = overrides.config ?? null;
    let section = overrides.section ?? {};
    let status = overrides.status ?? { status: 'not_found' };
    const probe = vi.fn(async () => overrides.reachable ?? false);
    const start = overrides.start ?? vi.fn(async () => ({ online: true, endpoint: 'http://127.0.0.1:9100/v1', config: { port: 9100 } }));
    const stop = vi.fn(async () => {});
    const onDemand = createOnDemandDaemon({
      appName: 'example-on-demand',
      label: 'Example',
      emoji: '🧪',
      readSection: async () => section,
      endpointFor: (c) => `http://127.0.0.1:${c?.port ?? 9000}/v1`,
      probe,
      start,
      stop,
      getStatusStrict: async () => status,
      exitTail: overrides.exitTail ?? (async (s) => `PM2 status: ${s}`),
      resolveLaunch: overrides.resolveLaunch ?? ((current, saved) => ({
        port: current?.port ?? saved.port ?? 9000,
        model: current?.model ?? saved.model ?? null,
      })),
      getConfig: () => config,
      sleep: vi.fn(async () => {}),
      getRelaunchReadyTimeoutMs: () => overrides.relaunchReadyTimeoutMs ?? 50,
      getRelaunchPollMs: () => 0,
    });
    return {
      onDemand,
      probe,
      start,
      stop,
      setStatus: (v) => { status = v; },
      setSection: (v) => { section = v; },
      setConfig: (v) => { config = v; },
    };
  };

  it('resolves the numeric port-match arm, fixing the string/number mismatch that made it permanently dead', () => {
    const { onDemand } = makeOnDemand();
    // `localEndpointPort` returns a STRING; comparing it with `===` against a
    // numeric `managedPort` is what made `isMtplxProvider`'s port arm dead
    // since it was added (#8105) — `servesPort` compares numerically instead.
    expect(onDemand.servesPort({ endpoint: 'http://127.0.0.1:8010/v1' }, 8010)).toBe(true);
    expect(onDemand.servesPort({ endpoint: 'http://127.0.0.1:8011/v1' }, 8010)).toBe(false);
    expect(onDemand.servesPort({ endpoint: 'http://127.0.0.1:8010/v1' }, null)).toBe(false);
  });

  it('resolves the launch line via resolveLaunch(current, saved) before probing, live config wins', async () => {
    const { onDemand, probe, setConfig, setSection } = makeOnDemand({ reachable: true });
    setConfig({ port: 9100, model: 'live' });
    setSection({ launch: { port: 9200, model: 'saved' } });

    const result = await onDemand.ensureRunning();

    expect(result).toEqual({ ready: true, reason: null });
    expect(probe).toHaveBeenCalledWith('http://127.0.0.1:9100/v1');
  });

  it('falls back to the saved launch when nothing is live', async () => {
    const { onDemand, probe, setSection } = makeOnDemand({ reachable: true });
    setSection({ launch: { port: 9200, model: 'saved' } });

    await onDemand.ensureRunning();

    expect(probe).toHaveBeenCalledWith('http://127.0.0.1:9200/v1');
  });

  // A second concurrent wake used to call `start` too; its `pm2 delete` killed
  // the first launch and both callers failed with "exited while loading".
  it('shares one start between concurrent wakes and starts again after the wake settles', async () => {
    let finish;
    const start = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const { onDemand } = makeOnDemand({ start });

    const first = onDemand.ensureRunning();
    const second = onDemand.ensureRunning();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    finish({ online: false, error: new Error('port bind failed') });

    expect(await first).toEqual({ ready: false, reason: 'port bind failed' });
    expect(await second).toEqual({ ready: false, reason: 'port bind failed' });
    expect(start).toHaveBeenCalledTimes(1);

    const third = onDemand.ensureRunning();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
    finish({ online: true });
    expect(await third).toEqual({ ready: true, reason: null });
  });

  // #12723: a user-clicked Start used to `pm2 delete` a wake's still-loading
  // process. It must queue, not join: its launch config can differ.
  it('runs an explicit start only after an in-flight wake settles', async () => {
    let loading = false;
    let finishWake;
    const start = vi.fn(() => {
      loading = true;
      return new Promise((resolve) => { finishWake = (value) => { loading = false; resolve(value); }; });
    });
    const { onDemand, stop } = makeOnDemand({ start });

    const wake = onDemand.ensureRunning();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    const stoppedWhileLoading = [];
    const queued = onDemand.runStart(async () => {
      stoppedWhileLoading.push(loading);
      await stop();
      return 'restarted';
    });

    finishWake({ online: true });
    expect(await wake).toEqual({ ready: true, reason: null });
    expect(await queued).toBe('restarted');
    expect(stoppedWhileLoading).toEqual([false]);
  });

  it('makes a wake issued during an explicit relaunch wait for it, then find the daemon online', async () => {
    const { onDemand, start, setStatus } = makeOnDemand();
    const order = [];
    let finishRelaunch;
    const relaunch = onDemand.runStart(() => new Promise((resolve) => {
      finishRelaunch = () => { order.push('relaunch'); resolve('relaunched'); };
    }));
    const wake = onDemand.ensureRunning().then((result) => { order.push('wake'); return result; });

    setStatus({ status: 'online' });
    finishRelaunch();
    expect(await relaunch).toBe('relaunched');
    expect(await wake).toEqual({ ready: true, reason: null });
    expect(order).toEqual(['relaunch', 'wake']);
    expect(start).not.toHaveBeenCalled();
  });

  it('waitForReady reports the shared exit-tail diagnosis when the process dies before answering', async () => {
    const { onDemand, setStatus } = makeOnDemand({
      start: vi.fn(async () => ({ online: false, endpoint: 'http://127.0.0.1:9000/v1' })),
      exitTail: async (status) => `PM2 status: ${status} — metal buffer allocation failed`,
    });
    setStatus({ status: 'errored' });

    const result = await onDemand.ensureRunning();

    expect(result).toEqual({
      ready: false,
      reason: 'Example exited while loading (PM2 status: errored — metal buffer allocation failed)',
    });
  });

  it('registerIdle honors a legacy `pinned` setting the same as `keepLoaded`', async () => {
    _resetIdleDaemonsForTests();
    const { onDemand, stop } = makeOnDemand({
      section: { idleMinutes: 1, pinned: true }, // legacy key, no `keepLoaded`
      status: { status: 'online' },
    });
    onDemand.registerIdle();

    const stopped = await reapIdleDaemons(Date.now() + 10 * 60_000);

    expect(stopped).not.toContain('example-on-demand');
    expect(stop).not.toHaveBeenCalled();
  });

  it('registerIdle stops the daemon once its configured idle window elapses and it is not pinned', async () => {
    _resetIdleDaemonsForTests();
    const { onDemand, stop } = makeOnDemand({
      section: { idleMinutes: 1, keepLoaded: false },
      status: { status: 'online' },
    });
    onDemand.registerIdle();

    const stopped = await reapIdleDaemons(Date.now() + 10 * 60_000);

    expect(stopped).toContain('example-on-demand');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('the idle-minutes/keep-loaded test overrides win over the section read', async () => {
    _resetIdleDaemonsForTests();
    const { onDemand, stop } = makeOnDemand({
      // The section says "pinned, no window" — the overrides below must win.
      section: { idleMinutes: 0, keepLoaded: true },
      status: { status: 'online' },
    });
    onDemand.setIdleMinutesOverrideForTests(1);
    onDemand.setKeepLoadedOverrideForTests(false);
    onDemand.registerIdle();

    const stopped = await reapIdleDaemons(Date.now() + 10 * 60_000);

    expect(stopped).toContain('example-on-demand');
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
