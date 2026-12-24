import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from '../../lib/childProcess.js';
import { spawnSetupScript, stopSetupScript } from '../../lib/setupScript/setupScriptRunner.js';
import { getVideoRuntimeStatus, streamVideoRuntimeInstall } from './runtimeInstaller.js';
import { BYOV_RUNTIME_INFO, checkByovRuntimeReadiness, invalidateByovReadyCache, isByovRuntimeCurrent, isByovRuntimeInstalled, isByovRuntimeReady } from './runtimes.js';

const runtimeHome = await vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return mkdtemp(join(tmpdir(), 'portos-byov-status-'));
});
afterAll(() => rm(runtimeHome, { recursive: true, force: true }));

vi.mock('node:os', async (original) => {
  const os = await original();
  return { ...os, homedir: () => runtimeHome };
});

vi.mock('node:fs/promises', async (original) => ({ ...(await original()), access: async () => {} }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, existsSync: vi.fn(fs.existsSync) };
});

vi.mock('../../lib/childProcess.js', async (importOriginal) => ({
  ...await importOriginal(),
  spawn: vi.fn(),
}));

vi.mock('../../lib/setupScript/setupScriptRunner.js', async () => {
  const { fileURLToPath } = await import('node:url');
  return {
    SETUP_IMAGE_VIDEO_SCRIPT: fileURLToPath(new URL('../../../scripts/setup-image-video.sh', import.meta.url)),
    spawnSetupScript: vi.fn(),
    stopSetupScript: vi.fn(),
  };
});

vi.mock('../../lib/installLogger.js', () => ({
  createInstallLogger: () => ({ start: vi.fn(), onEvent: vi.fn(), cancel: vi.fn() }),
}));

vi.mock('./runtimes.js', async (importOriginal) => ({
  BYOV_RUNTIME_INFO: {
    ...(await importOriginal()).BYOV_RUNTIME_INFO,
    example: {
      id: 'example',
      label: 'Example',
      installEnvVar: 'INSTALL_EXAMPLE',
      venvPython: '/example/venv/python',
    },
  },
  invalidateByovLoraCapabilityCache: vi.fn(),
  invalidateByovReadyCache: vi.fn(),
  invalidateRuntimeFingerprintCache: vi.fn(),
  checkByovRuntimeReadiness: vi.fn(),
  isByovRuntimeInstalled: vi.fn(),
  isByovRuntimeCurrent: vi.fn(),
  isByovRuntimeReady: vi.fn(),
}));

function stream({ onSend, runtime = 'example' } = {}) {
  const close = Promise.withResolvers();
  const connection = new EventEmitter();
  let ended = false;
  const send = vi.fn(onSend ? (event) => onSend(event, connection) : undefined);
  const safeEnd = vi.fn(() => {
    ended = true;
    close.resolve();
    connection.emit('close');
  });
  const started = streamVideoRuntimeInstall({
    runtime,
    send,
    safeEnd,
    onDisconnect: (handler) => connection.on('close', handler),
    isResponseEnded: () => ended,
  });
  return { started, send, safeEnd, closed: close.promise, disconnect: () => connection.emit('close') };
}

function mockChildProcess() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  spawnSetupScript.mockReturnValueOnce(child);
  return child;
}

describe('streamVideoRuntimeInstall', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    isByovRuntimeInstalled.mockReturnValue(true);
    isByovRuntimeCurrent.mockResolvedValue(true);
    isByovRuntimeReady.mockResolvedValue(true);
    checkByovRuntimeReadiness.mockImplementation(async (runtime, shouldProbe) => {
      const current = await isByovRuntimeCurrent(runtime);
      return { current, packagesReady: current && shouldProbe() && await isByovRuntimeReady(runtime) };
    });
  });

  it('rejects overlapping callers without letting their disconnect release the active preflight', async () => {
    const revision = Promise.withResolvers();
    const verifying = Promise.withResolvers();
    isByovRuntimeCurrent.mockImplementationOnce(() => {
      verifying.resolve();
      return revision.promise;
    });
    const first = stream();
    const second = stream({ onSend: (_event, connection) => connection.emit('close') });
    await second.started;
    const third = stream();
    await third.started;

    revision.resolve(true);
    await first.started;

    expect(second.send).toHaveBeenCalledWith({ type: 'error', message: expect.stringContaining('already running') });
    expect(third.send).toHaveBeenCalledWith({ type: 'error', message: expect.stringContaining('already running') });
    expect(second.safeEnd).toHaveBeenCalledOnce();
    expect(third.safeEnd).toHaveBeenCalledOnce();
    expect(first.send).toHaveBeenLastCalledWith({ type: 'complete', message: expect.any(String) });
    expect(isByovRuntimeCurrent).toHaveBeenCalledOnce();
    expect(spawnSetupScript).not.toHaveBeenCalled();
  });

  it.each([
    ['revision', isByovRuntimeCurrent],
    ['readiness', isByovRuntimeReady],
  ])('closes the stream and permits a retry when the %s probe rejects', async (name, probe) => {
    probe.mockRejectedValueOnce(new Error(`${name} unavailable`));
    const failure = stream();
    await failure.started;

    expect(failure.send).toHaveBeenCalledExactlyOnceWith({
      type: 'error',
      message: `Example install preflight failed: ${name} unavailable`,
    });
    expect(failure.safeEnd).toHaveBeenCalledOnce();

    const retry = stream();
    await retry.started;
    expect(retry.send).toHaveBeenLastCalledWith({ type: 'complete', message: expect.any(String) });
    expect(spawnSetupScript).not.toHaveBeenCalled();
  });

  it('does not release a newer reservation when a disconnected preflight rejects', async () => {
    const oldRevision = Promise.withResolvers();
    const newRevision = Promise.withResolvers();
    isByovRuntimeCurrent.mockReturnValueOnce(oldRevision.promise).mockReturnValueOnce(newRevision.promise);
    const first = stream();
    first.disconnect();
    const retry = stream();

    oldRevision.reject(new Error('first probe failed after disconnect'));
    await first.started;
    const overlapping = stream();
    await overlapping.started;
    newRevision.resolve(true);
    await retry.started;

    expect(first.send).not.toHaveBeenCalled();
    expect(overlapping.send).toHaveBeenCalledExactlyOnceWith({
      type: 'error',
      message: expect.stringContaining('already running'),
    });
    expect(retry.send).toHaveBeenLastCalledWith({ type: 'complete', message: expect.any(String) });
  });

  it.each(['throws synchronously', 'emits an error'])('permits a retry when spawn %s', async (failure) => {
    isByovRuntimeInstalled.mockReturnValueOnce(false);
    const error = new Error('bash unavailable');
    const child = failure === 'emits an error' ? mockChildProcess() : null;
    if (!child) spawnSetupScript.mockImplementationOnce(() => { throw error; });

    const response = stream();
    await response.started;
    child?.emit('error', error);

    expect(response.send).toHaveBeenLastCalledWith({ type: 'error', message: 'Installer failed to spawn: bash unavailable' });
    expect(response.safeEnd).toHaveBeenCalledOnce();

    const retry = stream();
    await retry.started;
    child?.emit('close', -1);
    expect(response.safeEnd).toHaveBeenCalledOnce();
    expect(retry.send).toHaveBeenLastCalledWith({ type: 'complete', message: expect.any(String) });
  });

  it('holds the reservation until a cancelled child closes and skips all post-exit work', async () => {
    isByovRuntimeInstalled.mockReturnValueOnce(false);
    const child = mockChildProcess();
    const first = stream();
    await first.started;
    child.stdout.emit('data', 'buffered installer progress');
    first.send.mockClear();

    first.disconnect();
    const overlapping = stream();
    await overlapping.started;
    expect(stopSetupScript).toHaveBeenCalledExactlyOnceWith(child);
    expect(overlapping.send).toHaveBeenCalledExactlyOnceWith({
      type: 'error',
      message: expect.stringContaining('already running'),
    });

    child.emit('close', null);
    expect(isByovRuntimeInstalled).toHaveBeenCalledOnce();
    expect(isByovRuntimeCurrent).not.toHaveBeenCalled();
    expect(isByovRuntimeReady).not.toHaveBeenCalled();
    expect(first.send).not.toHaveBeenCalled();
    expect(first.safeEnd).not.toHaveBeenCalled();

    const retry = stream();
    await retry.started;
    expect(retry.send).toHaveBeenLastCalledWith({ type: 'complete', message: expect.any(String) });
    expect(spawnSetupScript).toHaveBeenCalledOnce();
  });

  it.each([
    { installed: true, current: true, ready: true, type: 'complete', message: 'Example ready:' },
    { installed: false, current: false, ready: false, type: 'error', message: 'runtime is still missing' },
    { installed: true, current: false, ready: false, type: 'error', message: 'still out of date' },
    { installed: true, current: true, ready: false, type: 'error', message: "can't import its core packages" },
  ])('checks the installed runtime after exit 0 and reports $message', async ({ installed, current, ready, type, message }) => {
    isByovRuntimeInstalled.mockReturnValueOnce(false).mockReturnValueOnce(installed);
    isByovRuntimeCurrent.mockResolvedValueOnce(current);
    isByovRuntimeReady.mockResolvedValueOnce(ready);
    const child = mockChildProcess();
    const response = stream();
    await response.started;

    child.emit('close', 0);
    await response.closed;

    expect(response.send).toHaveBeenLastCalledWith({ type, message: expect.stringContaining(message) });
    expect(isByovRuntimeInstalled).toHaveBeenCalledTimes(2);
    expect(isByovRuntimeCurrent).toHaveBeenCalledTimes(installed ? 1 : 0);
    expect(isByovRuntimeReady).toHaveBeenCalledTimes(current ? 1 : 0);
  });

  it('stops post-exit probes and events when the stream disconnects during verification', async () => {
    const revision = Promise.withResolvers();
    isByovRuntimeInstalled.mockReturnValueOnce(false);
    const verifying = Promise.withResolvers();
    isByovRuntimeCurrent.mockImplementationOnce(() => {
      verifying.resolve();
      return revision.promise;
    });
    const child = mockChildProcess();
    const response = stream();
    await response.started;
    response.send.mockClear();

    child.emit('close', 0);
    await verifying.promise;
    expect(isByovRuntimeCurrent).toHaveBeenCalledOnce();
    response.disconnect();
    revision.resolve(true);
    await revision.promise;

    expect(stopSetupScript).not.toHaveBeenCalled();
    expect(isByovRuntimeReady).not.toHaveBeenCalled();
    expect(response.send).not.toHaveBeenCalled();
    expect(response.safeEnd).not.toHaveBeenCalled();
  });
});

describe('locked runtime upgrades', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each(['minimax_h3', 'fastvideo'])('offers Upgrade for %s lock drift and skips setup after sync', async (runtime) => {
    const actual = await vi.importActual('./runtimes.js');
    const info = BYOV_RUNTIME_INFO[runtime];
    existsSync.mockReturnValue(true);
    isByovRuntimeInstalled.mockImplementation(actual.isByovRuntimeInstalled);
    checkByovRuntimeReadiness.mockImplementation(actual.checkByovRuntimeReadiness);
    invalidateByovReadyCache.mockImplementation(actual.invalidateByovReadyCache);
    actual.invalidateByovReadyCache(runtime);

    const git = join(info.repoDir, '.git');
    const ref = join(git, 'refs', 'heads', 'main');
    const source = info.sourcePath && join(info.repoDir, info.sourcePath, 'pipeline.py');
    await mkdir(dirname(info.venvPython), { recursive: true });
    await mkdir(dirname(ref), { recursive: true });
    await writeFile(info.venvPython, '');
    await writeFile(join(git, 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(ref, info.expectedRevision);
    if (source) {
      await mkdir(dirname(source), { recursive: true });
      await writeFile(source, 'original');
    }
    let locked = false;
    let revision = info.expectedRevision;
    let dirty = false;
    const importProbe = vi.fn(() => 0);
    spawn.mockImplementation((file, args) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      queueMicrotask(() => {
        if (file === 'git') {
          const stdout = info.sourcePath
            ? `# branch.oid ${revision}\n${dirty ? `? ${info.sourcePath}/pipeline.py\n` : ''}`
            : `${revision}\n`;
          child.stdout.emit('data', stdout);
          child.emit('close', 0);
          return;
        }
        const isLockProbe = args === info.currencyProbeArgs;
        const lockExit = locked ? 0 : 78;
        child.emit('close', isLockProbe ? lockExit : importProbe());
      });
      return child;
    });

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(getVideoRuntimeStatus(runtime)).resolves.toMatchObject({
        binaryPresent: true, current: false, installed: false, upgradeAvailable: true,
      });

      const child = mockChildProcess();
      const upgrade = stream({ runtime });
      await upgrade.started;
      expect(importProbe).not.toHaveBeenCalled();
      expect(spawnSetupScript).toHaveBeenCalledExactlyOnceWith({
        [info.installEnvVar]: '1',
        [info.pinEnvVar]: info.expectedRevision,
      });

      locked = true;
      spawn.mockClear();
      child.emit('close', 0);
      await upgrade.closed;
      expect(spawn.mock.calls.map(([file]) => file)).toEqual(['git', info.venvPython, info.venvPython]);
      expect(importProbe).toHaveBeenCalledOnce();
      expect(upgrade.send).toHaveBeenLastCalledWith({ type: 'complete', message: expect.stringContaining('ready') });
      await expect(getVideoRuntimeStatus(runtime)).resolves.toMatchObject({
        binaryPresent: true, current: true, installed: true, upgradeAvailable: false,
      });

      const current = stream({ runtime });
      await current.started;
      expect(current.send).toHaveBeenLastCalledWith({ type: 'complete', message: expect.stringContaining('Already installed') });
      expect(spawnSetupScript).toHaveBeenCalledOnce();
      expect(spawn).toHaveBeenCalledTimes(3);

      spawn.mockClear();
      await writeFile(join(git, 'index'), 'updated index');
      await expect(getVideoRuntimeStatus(runtime)).resolves.toMatchObject({ current: true, installed: true });
      await expect(getVideoRuntimeStatus(runtime)).resolves.toMatchObject({ current: true, installed: true });
      expect(spawn.mock.calls.map(([file]) => file)).toEqual(['git', info.venvPython, info.venvPython]);

      spawn.mockClear();
      if (source) {
        await writeFile(source, 'edited source');
        dirty = true;
      } else {
        revision = '0'.repeat(40);
        await writeFile(ref, revision);
      }
      await expect(getVideoRuntimeStatus(runtime)).resolves.toMatchObject({ current: false, installed: false });
      expect(spawn.mock.calls.map(([file]) => file)).toEqual(['git']);
    } finally { log.mockRestore(); }
  });
});
