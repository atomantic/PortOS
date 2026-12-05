import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { MODEL_ABUSE_GUARD_PYTHON_PACKAGES } from '../lib/modelAbuseGuard.js';

const mock = vi.hoisted(() => ({
  spawn: vi.fn(), execFile: vi.fn(), createVenv: vi.fn(), installLockedRuntime: vi.fn(),
  downloadHfRepo: vi.fn(), verdict: null, cached: true, token: 'example-read-token',
}));
vi.mock('../lib/childProcess.js', () => ({ spawn: mock.spawn, execFile: mock.execFile }));
vi.mock('node:fs', async (original) => ({ ...await original(), existsSync: () => true }));
vi.mock('../lib/fileUtils.js', async (original) => ({ ...await original(), ensureDir: vi.fn() }));
vi.mock('../lib/pythonSetup.js', () => ({
  detectVenvBasePythonSync: () => '/example/python3', createVenv: mock.createVenv, installLockedRuntime: mock.installLockedRuntime,
}));
vi.mock('../lib/hfCache.js', () => ({
  findCachedRepoFiles: async () => mock.cached ? ['/example/model/config.json'] : null, getHfCacheRoot: () => '/example/cache',
}));
vi.mock('./hfToken.js', () => ({ getHfToken: async () => mock.token }));
vi.mock('./hfDownload.js', () => ({ downloadHfRepo: mock.downloadHfRepo }));
vi.mock('./localLlm.js', () => ({ listModels: vi.fn() }));
vi.mock('./ollamaManager.js', () => ({ getModelCapabilities: vi.fn() }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mock.cached = true;
  mock.token = 'example-read-token';
  mock.verdict = { schemaVersion: 1, complete: true, tokenCount: 700, chunks: [{ index: 0, label: 'BENIGN', score: 0.99, tokenStart: 0, tokenEnd: 510 }, { index: 1, label: 'BENIGN', score: 0.99, tokenStart: 446, tokenEnd: 700 }] };
  mock.execFile.mockImplementation((...args) => args.at(-1)(null, { stdout: args[1][1].startsWith('import sys;') ? 'supported' : '{"ready":true}', stderr: '' }));
  mock.createVenv.mockResolvedValue('/example/venv/bin/python3');
  mock.installLockedRuntime.mockReturnValue({ promise: Promise.resolve({ ok: true }), kill: vi.fn() });
  mock.downloadHfRepo.mockReturnValue({ promise: Promise.resolve({ ok: true }), kill: vi.fn() });
  mock.spawn.mockImplementation(() => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
    child.kill = vi.fn();
    child.stdin.end = () => queueMicrotask(() => {
      child.stdout.emit('data', JSON.stringify(mock.verdict));
      child.emit('close', 0);
    });
    return child;
  });
});

describe('Prompt Guard runtime lifecycle', () => {
  it('checks status without inference, installation, or network downloads', async () => {
    const { getModelAbuseGuardStatus } = await import('./modelAbuseGuard.js');
    await expect(getModelAbuseGuardStatus()).resolves.toMatchObject({ ready: true, setupState: 'ready', classifierMode: 'required' });
    expect(mock.execFile).toHaveBeenCalledTimes(2);
    expect(mock.spawn).not.toHaveBeenCalled();
    expect(mock.installLockedRuntime).not.toHaveBeenCalled();
    expect(mock.downloadHfRepo).not.toHaveBeenCalled();
  });

  it('installs the dedicated versioned packages and verifies the full runner only on request', async () => {
    mock.cached = false;
    mock.downloadHfRepo.mockImplementation(() => {
      mock.cached = true;
      return { promise: Promise.resolve({ ok: true }), kill: vi.fn() };
    });
    const { installModelAbuseGuard } = await import('./modelAbuseGuard.js');
    await expect(installModelAbuseGuard()).resolves.toMatchObject({ ok: true, ready: true });
    expect(mock.installLockedRuntime).toHaveBeenCalledWith('/example/venv/bin/python3', 'guard-runtime', expect.any(Function), { preferUv: true });
    expect(mock.downloadHfRepo).toHaveBeenCalledWith(expect.objectContaining({ revision: expect.stringMatching(/^[a-f0-9]{40}$/), only: expect.not.arrayContaining(['modeling.py']) }));
    expect(mock.spawn).toHaveBeenCalledOnce();
  });

  it('repairs cached installations without Hugging Face credentials or model downloads', async () => {
    mock.token = null;
    const { installModelAbuseGuard } = await import('./modelAbuseGuard.js');
    await expect(installModelAbuseGuard()).resolves.toMatchObject({ ok: true, ready: true });
    expect(mock.downloadHfRepo).not.toHaveBeenCalled();
    expect(mock.installLockedRuntime).toHaveBeenCalledOnce();
  });

  it('refuses a fresh install without model access before changing the runtime', async () => {
    mock.cached = false;
    mock.token = null;
    const { installModelAbuseGuard } = await import('./modelAbuseGuard.js');
    await expect(installModelAbuseGuard()).resolves.toMatchObject({ ok: false, code: 'security-guard-huggingface-token-required' });
    expect(mock.createVenv).not.toHaveBeenCalled();
  });

  it('exposes a scan process failure as unhealthy and recovers after a verified repair', async () => {
    const healthySpawn = mock.spawn.getMockImplementation();
    mock.spawn.mockImplementationOnce(() => {
      const child = healthySpawn();
      child.stdin.end = () => queueMicrotask(() => child.emit('close', 1));
      return child;
    });
    const { runModelAbuseScan, getModelAbuseGuardStatus, installModelAbuseGuard } = await import('./modelAbuseGuard.js');
    await expect(runModelAbuseScan({ content: 'Update the dialog.' })).resolves.toMatchObject({ ok: false, code: 'security-guard-process-failed' });
    await expect(getModelAbuseGuardStatus()).resolves.toMatchObject({ ready: false, selfTestFailed: true });
    await expect(installModelAbuseGuard()).resolves.toMatchObject({ ok: true, ready: true });
    await expect(runModelAbuseScan({ content: 'Update the dialog.' })).resolves.toMatchObject({ ok: true, safe: true });
  });

  it('rejects a canary that only verifies one window', async () => {
    mock.verdict = { schemaVersion: 1, complete: true, tokenCount: 4, chunks: [{ index: 0, label: 'BENIGN', score: 0.99, tokenStart: 0, tokenEnd: 4 }] };
    const { installModelAbuseGuard } = await import('./modelAbuseGuard.js');
    await expect(installModelAbuseGuard()).resolves.toMatchObject({ ok: false, code: 'security-guard-self-test-failed' });
  });

  it('rejects a successful subprocess that omitted part of the classified input', async () => {
    mock.verdict.chunks.pop();
    mock.verdict.chunks[0].tokenEnd = 510;
    const { runModelAbuseScan, buildModelAbuseGuardEnv } = await import('./modelAbuseGuard.js');
    await expect(runModelAbuseScan({ content: 'Fix the empty import dialog.' })).resolves.toMatchObject({ ok: false, passed: false, code: 'security-guard-verdict-invalid' });
    expect(buildModelAbuseGuardEnv({ PATH: '/example/bin', GH_TOKEN: 'secret', API_KEY: 'secret', PYTHONPATH: '/untrusted' })).toMatchObject({ PATH: '/example/bin', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' });
    expect(buildModelAbuseGuardEnv({ GH_TOKEN: 'secret', API_KEY: 'secret', PYTHONPATH: '/untrusted' })).not.toHaveProperty('GH_TOKEN');
    expect(mock.spawn.mock.calls[0][2].cwd).toMatch(/venv-prompt-guard[/\\](?:bin|Scripts)$/);
  });

  it('keeps a failed install self-test blocked during later status and optional scans', async () => {
    mock.verdict.complete = false;
    const { installModelAbuseGuard, getModelAbuseGuardStatus, runModelAbuseScan } = await import('./modelAbuseGuard.js');
    await expect(installModelAbuseGuard()).resolves.toMatchObject({ ok: false, code: 'security-guard-self-test-failed' });
    await expect(getModelAbuseGuardStatus()).resolves.toMatchObject({ ready: false, selfTestFailed: true, setupState: 'incomplete' });
    await expect(runModelAbuseScan({ content: 'A routine issue.', classifierMode: 'optional' })).resolves.toMatchObject({ ok: false, code: 'security-guard-not-ready' });
    expect(mock.spawn).toHaveBeenCalledOnce();
  });
});

describe('Prompt Guard setup diagnostics', () => {
  it('reports an import failure on status without exposing subprocess secrets or starting a repair', async () => {
    mock.execFile.mockImplementation((...args) => {
      if (args[1][1].startsWith('import sys;')) return args.at(-1)(null, { stdout: 'supported' });
      const error = Object.assign(new Error('private runtime path'), { stderr: "ModuleNotFoundError: No module named 'torch' hf_private_token" });
      args.at(-1)(error);
    });
    const { getModelAbuseGuardStatus } = await import('./modelAbuseGuard.js');
    const status = await getModelAbuseGuardStatus();
    expect(status).toMatchObject({ ready: false, runtimeIssue: { code: 'package-missing', action: expect.stringContaining('Repair') }, expectedPackages: MODEL_ABUSE_GUARD_PYTHON_PACKAGES });
    expect(JSON.stringify(status)).not.toMatch(/private runtime path|hf_private_token/);
    expect(mock.installLockedRuntime).not.toHaveBeenCalled();
  });

  it('retries a failed package probe on every status read unless the caller reuses the recent verdict', async () => {
    const probes = () => mock.execFile.mock.calls.filter(([, args]) => !args[1].startsWith('import sys;')).length;
    mock.execFile.mockImplementation((...args) => {
      if (args[1][1].startsWith('import sys;')) return args.at(-1)(null, { stdout: 'supported' });
      args.at(-1)(null, { stdout: '{"ready":false}' });
    });
    const { getModelAbuseGuardStatus } = await import('./modelAbuseGuard.js');
    const first = await getModelAbuseGuardStatus();
    expect(first).toMatchObject({ ready: false, setupState: 'incomplete', runtimeIssue: { code: 'package-version-mismatch' } });
    await getModelAbuseGuardStatus();
    expect(probes()).toBe(2);
    await expect(getModelAbuseGuardStatus({ reuseProbe: true })).resolves.toMatchObject({ ready: false, runtimeIssue: first.runtimeIssue });
    expect(probes()).toBe(2);
  });

  it('retains the first package failure cause and exit code across status refreshes, then clears it on repair', async () => {
    mock.installLockedRuntime.mockImplementationOnce((_python, _packages, onLog) => {
      onLog({ type: 'log', message: 'ReadTimeout https://user:password@private.example hf_private_token' });
      onLog({ type: 'error', message: 'No matching distribution found' });
      return { promise: Promise.resolve({ ok: false, code: 1 }), kill: vi.fn() };
    });
    const { installModelAbuseGuard, getModelAbuseGuardStatus } = await import('./modelAbuseGuard.js');
    const onEvent = vi.fn();
    const result = await installModelAbuseGuard({ onEvent });
    expect(result).toMatchObject({ ok: false, diagnostic: { stage: 'packages', code: 'network-failed', exitCode: 1 } });
    expect(JSON.stringify([result, onEvent.mock.calls])).not.toMatch(/password|private.example|hf_private_token/);
    expect((await getModelAbuseGuardStatus()).lastInstallFailure).toEqual(result.diagnostic);
    expect(mock.downloadHfRepo).not.toHaveBeenCalled();
    await expect(installModelAbuseGuard()).resolves.toMatchObject({ ok: true });
    expect((await getModelAbuseGuardStatus()).lastInstallFailure).toBeNull();
  });
});
