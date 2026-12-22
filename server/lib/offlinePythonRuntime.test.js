import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_INSTALL_EVENT_CHARS,
  buildOfflinePythonEnv,
  buildRuntimeProbeScript,
  emitInstallEvent,
  offlineVenvPaths,
  venvPythonPath,
} from './offlinePythonRuntime.js';

describe('buildOfflinePythonEnv', () => {
  it('retains only allowlisted keys, strips secrets and PYTHONPATH, and sets offline flags', () => {
    const env = buildOfflinePythonEnv({
      PATH: '/usr/bin',
      HOME: '/home/example',
      TMPDIR: '/tmp',
      LANG: 'en_US.UTF-8',
      HF_TOKEN: 'hf_secret',
      GH_TOKEN: 'ghp_secret',
      OPENAI_API_KEY: 'sk-secret',
      PYTHONPATH: '/untrusted/site-packages',
      EMPTY_KEY: null,
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/example',
      TMPDIR: '/tmp',
      LANG: 'en_US.UTF-8',
      PYTHONNOUSERSITE: '1',
      HF_HUB_OFFLINE: '1',
      TRANSFORMERS_OFFLINE: '1',
      HF_HUB_DISABLE_TELEMETRY: '1',
      TOKENIZERS_PARALLELISM: 'false',
      PYTHONWARNINGS: 'ignore',
    });
  });

  it('handles an empty or missing source environment', () => {
    const env = buildOfflinePythonEnv({});
    expect(env.HF_HUB_OFFLINE).toBe('1');
    expect(env.TRANSFORMERS_OFFLINE).toBe('1');
    expect(env.PYTHONNOUSERSITE).toBe('1');
  });
});

describe('buildRuntimeProbeScript', () => {
  it('imports all required modules and verifies exact pinned package versions', () => {
    const script = buildRuntimeProbeScript(
      ['torch', 'transformers'],
      ['torch==2.14.1', 'transformers==5.22.2'],
    );
    expect(script).toContain('import torch; import transformers;');
    expect(script).toContain('import importlib.metadata as metadata;');
    expect(script).toContain('{"torch":"2.14.1","transformers":"5.22.2"}');
    expect(script).toContain('{"ready":true}');
    expect(script).toContain('{"ready":false}');
  });
});

describe('emitInstallEvent', () => {
  it('emits bounded events with optional stage and ignores non-function listeners', () => {
    expect(() => emitInstallEvent(null, 'stage', 'hello', 'venv')).not.toThrow();

    const onEvent = vi.fn();
    emitInstallEvent(onEvent, 'stage', 'x'.repeat(MAX_INSTALL_EVENT_CHARS + 50), 'packages');
    emitInstallEvent(onEvent, 'complete', 'done');

    expect(onEvent).toHaveBeenNthCalledWith(1, {
      event: 'stage',
      message: 'x'.repeat(MAX_INSTALL_EVENT_CHARS),
      stage: 'packages',
    });
    expect(onEvent).toHaveBeenNthCalledWith(2, {
      event: 'complete',
      message: 'done',
    });
  });
});

describe('venv path helpers', () => {
  it('resolves POSIX and Windows interpreter paths', () => {
    expect(venvPythonPath('/data/python/venv-jev', { win32: false })).toBe(join('/data/python/venv-jev', 'bin', 'python3'));
    expect(venvPythonPath('/data/python/venv-jev', { win32: true })).toBe(join('/data/python/venv-jev', 'Scripts', 'python.exe'));
  });

  it('resolves primary and fallback virtualenv paths for a named runtime', () => {
    const paths = offlineVenvPaths('venv-jev', { dataDir: '/data', homeDir: '/home/example', win32: false });
    expect(paths).toEqual({
      venvDir: join('/data', 'python', 'venv-jev'),
      pythonPath: join('/data', 'python', 'venv-jev', 'bin', 'python3'),
      fallbackVenvDir: join('/home/example', '.portos', 'venv-jev'),
      fallbackPythonPath: join('/home/example', '.portos', 'venv-jev', 'bin', 'python3'),
    });
  });
});
