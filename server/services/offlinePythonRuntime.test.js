import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  existsSync: vi.fn(() => true),
  execFile: vi.fn(),
  ensureDir: vi.fn(async () => {}),
  findCachedRepoFiles: vi.fn(),
  detectVenvBasePythonSync: vi.fn(() => '/example/python3'),
  isBasePythonSupported: vi.fn(async () => true),
  createVenv: vi.fn(async () => '/example/venv/bin/python3'),
  installLockedRuntime: vi.fn(),
  downloadHfRepo: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => ({ ...(await importOriginal()), existsSync: mock.existsSync }));
vi.mock('../lib/childProcess.js', () => ({ execFile: mock.execFile }));
vi.mock('../lib/fileUtils.js', async (importOriginal) => ({ ...(await importOriginal()), ensureDir: mock.ensureDir }));
vi.mock('../lib/hfCache.js', () => ({ findCachedRepoFiles: mock.findCachedRepoFiles }));
vi.mock('../lib/pythonSetup.js', () => ({
  detectVenvBasePythonSync: mock.detectVenvBasePythonSync,
  isBasePythonSupported: mock.isBasePythonSupported,
  createVenv: mock.createVenv,
  installLockedRuntime: mock.installLockedRuntime,
}));
vi.mock('./hfDownload.js', () => ({ downloadHfRepo: mock.downloadHfRepo }));

const baseConfig = (overrides = {}) => ({
  venvName: 'venv-test',
  timeoutMs: 30_000,
  imports: ['torch', 'transformers'],
  packages: ['torch==2.14.1', 'transformers==5.22.2'],
  subject: 'scorer',
  repairLabel: 'test runtime',
  timeoutAction: 'Let local workloads finish, then refresh status.',
  model: {
    repository: 'example/model',
    revision: 'a'.repeat(40),
    requiredFiles: ['config.json'],
  },
  codes: {
    pythonUnavailable: 'test-python-unavailable',
    runtimeInstallFailed: 'test-runtime-install-failed',
    modelDownloadFailed: 'test-model-download-failed',
    installIncomplete: 'test-install-incomplete',
    installFailed: 'test-install-failed',
  },
  messages: {
    venvStage: 'Preparing venv…',
    packagesStart: 'Installing packages…',
    packagesReady: 'Packages ready.',
    packagesError: 'Packages failed.',
    packagesProgress: 'Installing…',
    modelStart: 'Downloading model…',
    modelError: 'Download failed.',
    modelProgressFallback: 'Downloading…',
    modelComplete: 'Model downloaded.',
    installComplete: 'Runtime ready.',
  },
  ...overrides,
});

let createOfflinePythonRuntime;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  mock.existsSync.mockReturnValue(true);
  mock.findCachedRepoFiles.mockResolvedValue(['/example/model/config.json']);
  mock.isBasePythonSupported.mockResolvedValue(true);
  mock.createVenv.mockResolvedValue('/example/venv/bin/python3');
  mock.execFile.mockImplementation((...args) => args.at(-1)(null, { stdout: '{"ready":true}', stderr: '' }));
  mock.installLockedRuntime.mockReturnValue({ promise: Promise.resolve({ ok: true }), kill: vi.fn() });
  mock.downloadHfRepo.mockReturnValue({ promise: Promise.resolve({ ok: true }), kill: vi.fn() });
  ({ createOfflinePythonRuntime } = await import('./offlinePythonRuntime.js'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createOfflinePythonRuntime', () => {
  it('isolates probe caches and runtime issues between distinct controllers', async () => {
    const first = createOfflinePythonRuntime(baseConfig({ venvName: 'venv-a', subject: 'scorer' }));
    const second = createOfflinePythonRuntime(baseConfig({ venvName: 'venv-b', subject: 'classifier' }));

    mock.execFile.mockImplementationOnce((...args) => args.at(-1)(
      Object.assign(new Error('private path'), { killed: true, signal: 'SIGTERM' }),
    ));
    expect(await first.isRuntimeReady('/a/python3')).toBe(false);
    expect(first.getRuntimeIssue()).toMatchObject({ code: 'runtime-probe-timeout' });
    expect(second.getRuntimeIssue()).toBeNull();

    expect(await second.isRuntimeReady('/b/python3')).toBe(true);
    expect(second.getRuntimeIssue()).toBeNull();
    expect(first.getRuntimeIssue()).toMatchObject({ code: 'runtime-probe-timeout' });
  });

  it('caches probe results for 60s and retries failures unless reuseFailure is set', async () => {
    vi.useFakeTimers();
    const runtime = createOfflinePythonRuntime(baseConfig({ timeoutMs: 45_000 }));

    mock.execFile.mockImplementation((...args) => args.at(-1)(null, { stdout: '{"ready":false}', stderr: '' }));
    expect(await runtime.isRuntimeReady('/a/python3')).toBe(false);
    expect(runtime.getRuntimeIssue()).toMatchObject({ code: 'package-version-mismatch' });
    expect(mock.execFile).toHaveBeenCalledTimes(1);
    expect(mock.execFile.mock.calls[0][2]).toMatchObject({ timeout: 45_000 });

    expect(await runtime.isRuntimeReady('/a/python3', { reuseFailure: true })).toBe(false);
    expect(mock.execFile).toHaveBeenCalledTimes(1);

    expect(await runtime.isRuntimeReady('/a/python3')).toBe(false);
    expect(mock.execFile).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(60_001);
    expect(await runtime.isRuntimeReady('/a/python3', { reuseFailure: true })).toBe(false);
    expect(mock.execFile).toHaveBeenCalledTimes(3);
  });

  it('supports beforeInstall precheck hooks and initialStage attribution', async () => {
    const onFinally = vi.fn();
    mock.findCachedRepoFiles.mockResolvedValue(null);
    const runtime = createOfflinePythonRuntime(baseConfig({
      initialStage: 'huggingface-token',
      makeFailure: (code, extra = {}) => ({ ok: false, passed: false, safe: false, code, ...extra }),
      beforeInstall: async ({ cachedFiles, failInstall }) => (
        cachedFiles ? null : failInstall('token-required')
      ),
      onInstallFinally: onFinally,
    }));

    const result = await runtime.install();
    expect(result).toMatchObject({
      ok: false,
      passed: false,
      safe: false,
      code: 'token-required',
      diagnostic: { stage: 'huggingface-token' },
    });
    expect(mock.createVenv).not.toHaveBeenCalled();
    expect(onFinally).toHaveBeenCalledOnce();
  });

  it('maps gated_repo download failures through mapDownloadErrorCode', async () => {
    mock.findCachedRepoFiles.mockResolvedValue(null);
    mock.downloadHfRepo.mockReturnValue({
      promise: Promise.resolve({ ok: false, errorKind: 'gated_repo', errorMessage: '403 forbidden' }),
      kill: vi.fn(),
    });
    const runtime = createOfflinePythonRuntime(baseConfig({
      mapDownloadErrorCode: (result) => (result?.errorKind === 'gated_repo' ? 'gated-access-required' : 'download-failed'),
    }));

    const result = await runtime.install();
    expect(result).toMatchObject({
      ok: false,
      code: 'gated-access-required',
      diagnostic: { stage: 'model' },
    });
  });

  it('runs verifyInstall canary hooks and invalidates cache on failure', async () => {
    let canaryOk = false;
    const runtime = createOfflinePythonRuntime(baseConfig({
      verifyInstall: async ({ failInstall, invalidateCache }) => {
        if (!canaryOk) {
          invalidateCache();
          return failInstall('canary-failed');
        }
        return { ok: true, ready: true };
      },
    }));

    expect(await runtime.isRuntimeReady('/example/venv/bin/python3')).toBe(true);
    expect(await runtime.install()).toMatchObject({
      ok: false,
      code: 'canary-failed',
      diagnostic: { stage: 'verification' },
    });

    canaryOk = true;
    const onEvent = vi.fn();
    expect(await runtime.install({ onEvent })).toEqual({ ok: true, ready: true });
    expect(onEvent).toHaveBeenCalledWith({ event: 'complete', message: 'Runtime ready.' });
  });

  it('serializes concurrent installs and cancels the active subprocess', async () => {
    let resolvePackages;
    const kill = vi.fn(() => resolvePackages({ ok: false, code: 143 }));
    mock.installLockedRuntime.mockImplementation(() => ({
      promise: new Promise((resolve) => { resolvePackages = resolve; }),
      kill,
    }));
    const runtime = createOfflinePythonRuntime(baseConfig());

    const first = runtime.install();
    const second = runtime.install();
    expect(second).toBe(first);
    await vi.waitFor(() => expect(mock.installLockedRuntime).toHaveBeenCalledOnce());
    expect(runtime.isInstallInFlight()).toBe(true);

    runtime.cancelInstall();
    expect(kill).toHaveBeenCalledOnce();
    await expect(first).resolves.toMatchObject({
      ok: false,
      code: 'test-runtime-install-failed',
      diagnostic: { stage: 'packages', exitCode: 143 },
    });
    expect(runtime.isInstallInFlight()).toBe(false);
  });
});
