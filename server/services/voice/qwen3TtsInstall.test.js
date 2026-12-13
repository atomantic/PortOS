import { EventEmitter } from 'node:events';
import { mkdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal();
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(actual.tmpdir(), 'portos-qwen3-install-'));
  return { ...actual, homedir: () => home, release: () => '25.0.0' };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, rm: vi.fn(actual.rm) };
});
vi.mock('../../lib/platform.js', async (importOriginal) => ({
  ...await importOriginal(), isAppleSilicon: () => true,
}));
vi.mock('../../lib/childProcess.js', async (importOriginal) => ({ ...await importOriginal(), spawn: vi.fn() }));
vi.mock('../../lib/fileCore.js', async (importOriginal) => ({
  ...await importOriginal(), sha256File: async () => 'a'.repeat(64),
}));
vi.mock('../../lib/lockedPythonEnv.js', () => ({
  ensureLockedVenv: async ({ dir }) => {
    await mkdir(dir);
    return join(dir, 'python3');
  },
}));
vi.mock('../mkserveRuntimeInstall.js', () => ({ installPinnedAppleUv: async () => 'fixture-uv' }));
vi.mock('../socketIo.js', () => ({ emitToOperators: vi.fn() }));

import { spawn } from '../../lib/childProcess.js';
import { cancelQwen3Install, getQwen3InstallStatus, startQwen3Install } from './qwen3TtsInstall.js';

function startProbe() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  const spawned = Promise.withResolvers();
  spawn.mockImplementation((python) => {
    spawned.resolve(dirname(dirname(python)));
    return child;
  });
  startQwen3Install();
  return { child, stagePath: spawned.promise };
}

describe('Qwen3-TTS staged install', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await rm(homedir(), { recursive: true, force: true });
  });

  it('keeps the staged runtime until its cancelled probe closes', async () => {
    const { child, stagePath } = startProbe();
    const stage = await stagePath;
    const cancelled = cancelQwen3Install();

    expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
    expect((await getQwen3InstallStatus()).install.phase).toBe('installing');
    expect((await stat(stage)).isDirectory()).toBe(true);

    child.emit('close', null, 'SIGTERM');
    await expect(cancelled).resolves.toMatchObject({ phase: 'canceled' });
    await expect(stat(stage)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('logs staging cleanup failure while preserving the failed probe verdict', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { child, stagePath } = startProbe();
    const stage = await stagePath;
    rm.mockRejectedValueOnce(Object.assign(new Error('Cleanup failed'), { code: 'EACCES' }));
    child.stdout.emit('data', '{"ok":true,"device":"cpu"}');
    child.emit('close', 0);

    await vi.waitFor(async () => {
      expect((await getQwen3InstallStatus()).install).toMatchObject({
        phase: 'failed', detail: 'The installed Qwen3-TTS runtime did not pass its MLX probe.',
      });
    });
    expect(rm).toHaveBeenCalledWith(stage, { recursive: true, force: true });
    expect(warn).toHaveBeenCalledWith('⚠️ Qwen3-TTS staging cleanup failed: EACCES');
  });
});
