import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
vi.mock('../../lib/childProcess.js', async (importOriginal) => ({ ...await importOriginal(), spawn: vi.fn() }));
vi.mock('../../lib/processEnv.js', async (importOriginal) => ({
  ...await importOriginal(), whichFirst: vi.fn().mockResolvedValue('python3'),
}));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal();
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(actual.tmpdir(), 'portos-qwen3-runtime-'));
  return { ...actual, homedir: () => home };
});
vi.mock('../../lib/platform.js', async (importOriginal) => ({
  ...await importOriginal(), isAppleSilicon: vi.fn().mockReturnValue(false),
}));
import { isAppleSilicon } from '../../lib/platform.js';
import { spawn } from '../../lib/childProcess.js';
import { whichFirst } from '../../lib/processEnv.js';
import {
  SUPPORTED_QWEN3_MODELS,
  QWEN3_TTS_VENV,
  QWEN3_TTS_VENV_PYTHON,
  QWEN3_TTS_LOCK_MARKER,
  getQwen3RuntimeStatus,
  resolveQwen3Python,
} from './qwen3TtsRuntime.js';

afterAll(() => rmSync(homedir(), { recursive: true, force: true }));

describe('qwen3TtsRuntime', () => {
  it('enumerates supported models with sizes and default roles', () => {
    expect(SUPPORTED_QWEN3_MODELS.length).toBeGreaterThanOrEqual(3);
    const designModel = SUPPORTED_QWEN3_MODELS.find((m) => m.defaultFor === 'voiceDesign');
    const cloneModel = SUPPORTED_QWEN3_MODELS.find((m) => m.defaultFor === 'instantClone');
    const interactiveModel = SUPPORTED_QWEN3_MODELS.find((m) => m.defaultFor === 'interactive');

    expect(designModel).toBeDefined();
    expect(cloneModel).toBeDefined();
    expect(interactiveModel).toBeDefined();
    for (const model of SUPPORTED_QWEN3_MODELS) {
      expect(model.revision).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    isAppleSilicon.mockReturnValue(false);
  });

  afterEach(() => rmSync(QWEN3_TTS_VENV, { recursive: true, force: true }));

  describe('resolveQwen3Python system fallback', () => {
    afterEach(() => whichFirst.mockImplementation(async () => 'python3'));
    const only = (...found) => whichFirst.mockImplementation(async (name) => (found.includes(name) ? '/bin/' + name : null));
    it('falls back to python when python3 is absent', async () => {
      only('python');
      expect(await resolveQwen3Python()).toBe('/bin/python');
    });
    it('prefers python3 when both exist', async () => {
      only('python3', 'python');
      expect(await resolveQwen3Python()).toBe('/bin/python3');
    });
    it('returns null when neither exists', async () => {
      only();
      expect(await resolveQwen3Python()).toBeNull();
    });
  });

  it('does not spawn a PATH Python or modify an unmarked Apple Silicon venv', async () => {
    isAppleSilicon.mockReturnValue(true);
    expect(await getQwen3RuntimeStatus()).toMatchObject({ ok: false, installed: false, venvPresent: false });
    mkdirSync(dirname(QWEN3_TTS_VENV_PYTHON), { recursive: true });
    writeFileSync(QWEN3_TTS_VENV_PYTHON, 'manual environment');
    expect(await getQwen3RuntimeStatus()).toMatchObject({ ok: false, installed: false, venvPresent: true });
    expect(whichFirst).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(readFileSync(QWEN3_TTS_VENV_PYTHON, 'utf8')).toBe('manual environment');
  });

  it('probes the marked Apple Silicon venv in isolated mode', async () => {
    isAppleSilicon.mockReturnValue(true);
    mkdirSync(dirname(QWEN3_TTS_VENV_PYTHON), { recursive: true });
    writeFileSync(QWEN3_TTS_VENV_PYTHON, 'fixture');
    writeFileSync(join(QWEN3_TTS_VENV, QWEN3_TTS_LOCK_MARKER), 'a'.repeat(64));
    runnerResponse({ ok: true, device: 'mlx' });
    expect(await getQwen3RuntimeStatus()).toMatchObject({ ok: true, installed: true, hardware: { device: 'mlx' } });
    expect(spawn.mock.calls[0][0]).toBe(QWEN3_TTS_VENV_PYTHON);
    expect(spawn.mock.calls[0][1][0]).toBe('-I');
    expect(whichFirst).not.toHaveBeenCalled();
  });

  function runnerResponse(data, code = 0) {
    spawn.mockImplementation(() => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => {
        (code === 0 ? child.stdout : child.stderr).emit('data', JSON.stringify(data));
        child.emit('close', code);
      });
      return child;
    });
  }

  it('keeps inference unavailable even when a real snapshot is downloaded', async () => {
    const modelId = SUPPORTED_QWEN3_MODELS[0].id;
    runnerResponse({ ok: false, error: 'No inference adapter', models: { [modelId]: { downloaded: true } } });
    const status = await getQwen3RuntimeStatus();
    expect(status).toMatchObject({ ok: false, installed: false });
    expect(status.models[modelId].downloaded).toBe(true);
    expect(spawn.mock.calls[0][1]).toContain('--probe');
    expect(spawn.mock.calls[0][1]).not.toContain('--download');
    expect(status.trainingAdapter).toBeNull();
  });

  it('redacts home paths from python, model paths, and probe messages', async () => {
    const modelId = SUPPORTED_QWEN3_MODELS[0].id;
    const modelPath = join(homedir(), 'example-model');
    const executable = join(homedir(), 'example-runtime', 'python3');
    runnerResponse({ ok: false, error: `Missing ${modelPath}`, models: { [modelId]: { path: modelPath } } });

    const status = await getQwen3RuntimeStatus(executable);

    expect(status).toMatchObject({
      pythonPath: join('~', 'example-runtime', 'python3'),
      message: `Missing ${join('~', 'example-model')}`,
      models: { [modelId]: { path: join('~', 'example-model') } },
    });
    expect(spawn.mock.calls[0][0]).toBe(executable);
  });

  it('redacts home paths from probe failures', async () => {
    const executable = join(homedir(), 'example-runtime', 'python3');
    runnerResponse({ error: `Could not run ${executable}` }, 1);

    expect(await getQwen3RuntimeStatus(executable)).toMatchObject({
      ok: false,
      pythonPath: join('~', 'example-runtime', 'python3'),
      error: `Qwen3 runtime failed (code 1): Could not run ${join('~', 'example-runtime', 'python3')}`,
    });
  });

  it('returns an unavailable status without spawning for a cancelled probe with no error message', async () => {
    const controller = new AbortController();
    controller.abort(null);

    await expect(getQwen3RuntimeStatus('fixture-python', { signal: controller.signal })).resolves.toMatchObject({
      ok: false,
      error: 'Qwen3 runtime did not complete',
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('bounds a timed-out probe when a pipe prevents close even after SIGKILL', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, signalCode: null, kill: vi.fn(),
      });
      spawn.mockReturnValue(child);
      const probe = getQwen3RuntimeStatus('fixture-python');

      await vi.advanceTimersByTimeAsync(120000);
      expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
      await vi.advanceTimersByTimeAsync(1000);

      await expect(probe).resolves.toMatchObject({ ok: false, error: 'Qwen3 runtime timed out' });
      child.emit('close', null, 'SIGKILL');
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  });

  it('rejects immediately when spawn fails before a pid exists and close never fires', async () => {
    vi.useFakeTimers();
    const spawnError = Object.assign(new Error('python not found'), { code: 'ENOENT' });
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter(), pid: undefined,
    });
    spawn.mockReturnValue(child);
    try {
      const probe = getQwen3RuntimeStatus('missing-python');
      child.emit('error', spawnError);

      await expect(probe).resolves.toMatchObject({ ok: false, error: 'python not found' });
      expect(vi.getTimerCount()).toBe(0);
      child.emit('close', null);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps training unavailable when inference is ready but the runner names no adapter', async () => {
    runnerResponse({ ok: true, models: {}, training_adapter: null });
    expect(await getQwen3RuntimeStatus()).toMatchObject({ ok: true, trainingAdapter: null });
  });

});
