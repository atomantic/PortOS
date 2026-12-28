import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { request as httpRequest } from 'node:http';
import { pinPlatform, request, startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import setupRoutes from './imageGenSetup.js';

vi.mock('../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-imagegen-') }));
afterAll(cleanupTempDataRoots);

const disconnectLifecycle = vi.hoisted(() => ({ onDisconnect: vi.fn() }));
vi.mock('../lib/sseDownload.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    onClientDisconnect: (req, res, handler) => actual.onClientDisconnect(req, res, () => {
      disconnectLifecycle.onDisconnect();
      handler();
    }),
  };
});


vi.mock('../services/imageGen/flux3Runtime.js', async original => ({ ...await original(),
  installFlux3Runtime: vi.fn(emit => { emit({ type: 'complete', message: 'Fixture runtime ready' }); return { promise: Promise.resolve(), kill: vi.fn() }; }),
}));

vi.mock('../services/settings.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn(async () => ({ imageGen: { mode: 'external', sdapiUrl: 'https://example.test' } })),
}));

// Route tests assert the historical local default (`dev`) and python setup
// errors, not host admission. Use a stable capable host so those assertions
// behave the same on macOS, Linux, and Windows runners.
vi.mock('../lib/systemCapabilities.js', async () => {
  const actual = await vi.importActual('../lib/systemCapabilities.js');
  return {
    ...actual,
    captureSystemCapabilities: vi.fn(() => ({
      version: actual.SYSTEM_CAPABILITIES_VERSION,
      platform: 'darwin',
      arch: 'arm64',
      appleSilicon: true,
      cpuCount: 8,
      totalMemoryGb: 128,
      cuda: {
        status: 'absent',
        gpus: [],
        maxVramGb: null,
        primaryComputeCap: null,
        error: null,
      },
    })),
  };
});

// HOST_ARCH is read at request time inside `buildSetupCheck`, so backing it
// with a hoisted mutable holder + getter lets tests flip between arm64 and
// x86_64 hosts without re-mocking. Default arm64 keeps every existing test
// behaving as before.
const hostArchHolder = vi.hoisted(() => ({ value: 'arm64', appleSilicon: undefined }));

vi.mock('../lib/pythonSetup.js', () => ({
  REQUIRED_PACKAGES: ['mflux', 'mlx'],
  get HOST_ARCH() { return hostArchHolder.value; },
  // Undefined follows HOST_ARCH so existing arm64/Intel cases stay put.
  // Rosetta sets appleSilicon while HOST_ARCH stays x86_64.
  hostIsAppleSilicon: () => hostArchHolder.appleSilicon ?? hostArchHolder.value === 'arm64',
  isAllowedPython: vi.fn(() => true),
  probePythonHealth: vi.fn(async () => ({
    installed: ['mflux', 'mlx'], missing: [], missingPip: [],
    externallyManaged: false, interpreterArch: 'arm64',
  })),
  detectPython: vi.fn(async () => '/usr/bin/python3'),
  detectArm64Python: vi.fn(async () => null),
  installPackages: vi.fn(() => ({ promise: Promise.resolve(), kill: vi.fn() })),
  createVenv: vi.fn(async () => '/fake/venv/python'),
  pipNameFor: (n) => n,
  resolveFlux2Python: vi.fn(() => null),
  FLUX2_VENV_DEFAULT: '/fake/flux2-venv',
  installFlux2Venv: vi.fn(),
  isFlux2VenvHealthy: vi.fn(async () => true),
  isFlux2InstallSatisfied: vi.fn(async () => true),
}));

// Stat the python binary to key the cache. Override per-test for mtime
// changes; default to a stable mtime so the cache HIT path works.
const mockStat = vi.fn(async () => ({ mtimeMs: 1_700_000_000_000, isFile: () => false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, stat: (path) => mockStat(path) };
});


describe('Image Gen setup routes', () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    // These requests run over a real loopback socket (`lib/testHelper.js`'s
    // fetch-based harness), so on a real password-free install they'd carry
    // host control via `requestHasHostControl` — this stands in for the
    // `authGate` middleware server/index.js mounts ahead of every route,
    // without dragging its settings/instance-identity dependencies into this
    // suite. `imageGenSetup.js`'s `/setup/*` routes need it (#9015) to reach
    // an interpreter path outside the caller's own allowlisted categories.
    app.use((req, _res, next) => {
      req.portosAuthContext = { enabled: false, authenticated: false, method: null };
      next();
    });
    app.use('/api/image-gen/setup', setupRoutes);
    app.use(errorMiddleware);
    vi.clearAllMocks();
  });

  it('keeps Hugging Face token status and removes legacy write methods', async () => {
    const status = await request(app).get('/api/image-gen/setup/hf-token-status');
    expect(status.status).toBe(200);
    expect(status.body).toHaveProperty('hfTokenPresent');

    const post = await request(app).post('/api/image-gen/setup/hf-token').send({ token: 'hf_example' });
    const del = await request(app).delete('/api/image-gen/setup/hf-token');
    expect(post.status).toBe(404);
    expect(del.status).toBe(404);
  });

  describe('FLUX.2 installer contract', () => {
    it('GET /setup/flux2-install reports status without starting an install', async () => {
      const { installFlux2Venv, isFlux2InstallSatisfied } = await import('../lib/pythonSetup.js');
      isFlux2InstallSatisfied.mockResolvedValueOnce(false);
      const response = await request(app).get('/api/image-gen/setup/flux2-install');
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        venvInstalled: false,
        expectedVenvPath: '/fake/flux2-venv',
      });
      expect(installFlux2Venv).not.toHaveBeenCalled();
    });

    it('POST /setup/flux2-install keeps the existing SSE completion contract', async () => {
      const response = await request(app).post('/api/image-gen/setup/flux2-install');
      expect(response.status).toBe(200);
      expect(response.text).toContain('"type":"complete"');
      expect(response.text).toContain('Already installed');
    });

    // The Install button appeared BECAUSE the per-model verdict probed that
    // model's own pipeline class; the installer's gate has to ask the same
    // question or it answers a real gap with "nothing to do".
    it('POST /setup/flux2-install scopes the already-installed gate to the selected model pipeline', async () => {
      const { isFlux2InstallSatisfied } = await import('../lib/pythonSetup.js');
      await request(app).post('/api/image-gen/setup/flux2-install?modelId=qwen-image-2.1');
      expect(isFlux2InstallSatisfied).toHaveBeenCalledWith('QwenImage21Pipeline');
    });

    // The client renders a stream that closes with no terminal frame as
    // "Connection to installer lost. Restart PortOS or try again." — a phantom
    // transport error that hides the real failure. installFlux2Venv emits its
    // own error frame; this is the route's backstop for a path that doesn't.
    it('POST /setup/flux2-install reports a silent installer failure instead of closing the stream bare', async () => {
      const { installFlux2Venv, isFlux2InstallSatisfied } = await import('../lib/pythonSetup.js');
      isFlux2InstallSatisfied.mockResolvedValueOnce(false);
      installFlux2Venv.mockReturnValueOnce({
        promise: Promise.resolve({ ok: false, stage: 'install' }),
        kill: vi.fn(),
      });

      const response = await request(app).post('/api/image-gen/setup/flux2-install');

      expect(response.status).toBe(200);
      expect(response.text).toContain('"type":"error"');
      expect(response.text).toContain('failed at the install stage');
    });

    it('POST /setup/flux2-install stays silent when the client cancelled the install', async () => {
      const { installFlux2Venv, isFlux2InstallSatisfied } = await import('../lib/pythonSetup.js');
      isFlux2InstallSatisfied.mockResolvedValueOnce(false);
      installFlux2Venv.mockReturnValueOnce({
        promise: Promise.resolve({ ok: false, stage: 'install', cancelled: true }),
        kill: vi.fn(),
      });

      const response = await request(app).post('/api/image-gen/setup/flux2-install');

      expect(response.text).not.toContain('"type":"error"');
    });

    it('holds the install lock from the health probe through installer settlement', async () => {
      const { installFlux2Venv, isFlux2InstallSatisfied } = await import('../lib/pythonSetup.js');
      const probe = Promise.withResolvers();
      const install = Promise.withResolvers();
      isFlux2InstallSatisfied.mockReturnValueOnce(probe.promise);
      installFlux2Venv.mockImplementationOnce((emit) => ({
        promise: install.promise.then(() => {
          emit({ type: 'complete', message: 'Fixture install ready' });
          return { ok: true };
        }),
        kill: vi.fn(),
      }));

      const url = '/api/image-gen/setup/flux2-install';
      const first = request(app).post(url).then((response) => response);
      try {
        await vi.waitFor(() => expect(isFlux2InstallSatisfied).toHaveBeenCalledTimes(1));
        const duringProbe = await request(app).post(url);
        expect(duringProbe.text).toContain('Another FLUX.2 install is already running');
        expect(isFlux2InstallSatisfied).toHaveBeenCalledTimes(1);
        expect(installFlux2Venv).not.toHaveBeenCalled();

        probe.resolve(false);
        await vi.waitFor(() => expect(installFlux2Venv).toHaveBeenCalledTimes(1));
        const duringInstall = await request(app).post(url);
        expect(duringInstall.text).toContain('Another FLUX.2 install is already running');
        expect(installFlux2Venv).toHaveBeenCalledTimes(1);
      } finally {
        probe.resolve(false);
        install.resolve();
        await first;
      }
      expect((await first).text).toContain('Fixture install ready');
      expect((await request(app).post(url)).text).toContain('Already installed');
    });

    it('streams probe failures as SSE errors and allows the next request through', async () => {
      const { installFlux2Venv, isFlux2InstallSatisfied } = await import('../lib/pythonSetup.js');
      isFlux2InstallSatisfied.mockRejectedValueOnce(new Error('Fixture probe failed'));

      const url = '/api/image-gen/setup/flux2-install';
      const response = await request(app).post(url);
      expect(response.status).toBe(200);
      expect(response.text).toContain('data: {"type":"error","message":"Fixture probe failed"}\n\n');
      expect(installFlux2Venv).not.toHaveBeenCalled();
      expect((await request(app).post(url)).text).toContain('Already installed');
    });

    it('does not start an install after the client disconnects during the health probe', async () => {
      const { installFlux2Venv, isFlux2InstallSatisfied } = await import('../lib/pythonSetup.js');
      let finishProbe;
      isFlux2InstallSatisfied.mockReturnValueOnce(new Promise((resolve) => { finishProbe = resolve; }));
      const server = await startLoopbackServer(app);
      const { port } = server.address();
      const clientRequest = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/api/image-gen/setup/flux2-install',
        method: 'POST',
      });
      clientRequest.on('error', () => {});
      clientRequest.end();

      let serverClosed = false;
      try {
        await vi.waitFor(() => expect(isFlux2InstallSatisfied).toHaveBeenCalled());
        const closed = new Promise((resolve) => clientRequest.once('close', resolve));
        clientRequest.destroy();
        await closed;
        await vi.waitFor(() => expect(disconnectLifecycle.onDisconnect).toHaveBeenCalled());
        finishProbe(false);
        await closeLoopbackServer(server);
        serverClosed = true;
        expect(installFlux2Venv).not.toHaveBeenCalled();
        const retry = await request(app).post('/api/image-gen/setup/flux2-install');
        expect(retry.text).toContain('Already installed');
      } finally {
        finishProbe?.(false);
        if (!serverClosed) await closeLoopbackServer(server);
      }
    });
  });

  describe('GET /setup/check (cache behavior)', () => {
    // Each test uses a unique pythonPath so the module-scope cache from one
    // test doesn't bleed into the next (vi.clearAllMocks() resets call counts
    // but not the cache Map).
    let probePythonHealth, createVenv;
    beforeEach(async () => {
      const mod = await import('../lib/pythonSetup.js');
      probePythonHealth = mod.probePythonHealth;
      createVenv = mod.createVenv;
      mockStat.mockReset();
      mockStat.mockResolvedValue({ mtimeMs: 1_700_000_000_000 });
    });

    it('returns the same payload on a cache hit and only spawns python once', async () => {
      const p = '/usr/bin/python3-cache-hit-test';
      const r1 = await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(p)}`);
      const r2 = await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(p)}`);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r1.body).toEqual(r2.body);
      expect(probePythonHealth).toHaveBeenCalledTimes(1);
    });

    it('busts the cache when the python interpreter mtime changes', async () => {
      const p = '/usr/bin/python3-mtime-test';
      mockStat.mockResolvedValueOnce({ mtimeMs: 1_700_000_000_000 });
      await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(p)}`);
      mockStat.mockResolvedValueOnce({ mtimeMs: 1_700_000_000_001 });
      await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(p)}`);
      expect(probePythonHealth).toHaveBeenCalledTimes(2);
    });

    it('does not cache when stat fails (broken / missing path)', async () => {
      const p = '/usr/bin/python3-stat-fail-test';
      mockStat.mockRejectedValue(new Error('ENOENT'));
      await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(p)}`);
      await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(p)}`);
      expect(probePythonHealth).toHaveBeenCalledTimes(2);
    });

    it('cache for distinct pythonPaths are independent', async () => {
      const p1 = '/usr/bin/python3-distinct-a';
      const p2 = '/opt/homebrew/bin/python3-distinct-b';
      await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(p1)}`);
      await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(p2)}`);
      // Two distinct paths → two probe spawns; both then cached for repeats.
      expect(probePythonHealth).toHaveBeenCalledTimes(2);
      await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(p1)}`);
      expect(probePythonHealth).toHaveBeenCalledTimes(2);
    });

    it('POST /setup/create-venv invalidates the base AND new venv cache entries', async () => {
      const base = '/usr/bin/python3-venv-test';
      // Warm cache for the base python.
      await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(base)}`);
      expect(probePythonHealth).toHaveBeenCalledTimes(1);

      // Create venv (mocked to return /fake/venv/python).
      const created = await request(app).post('/api/image-gen/setup/create-venv').send({ basePython: base });
      expect(created.status).toBe(200);
      expect(createVenv).toHaveBeenCalled();

      // Next probe of the base python re-spawns (cache busted).
      await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(base)}`);
      expect(probePythonHealth).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['missing or non-executable basePython', 400, 'INVALID_BASE_PYTHON', 'Base Python interpreter was not found or is not executable.'],
      ['non-zero venv exit or missing interpreter', 502, 'VENV_CREATE_FAILED', 'Creating the Python virtual environment failed: ensurepip is not available'],
      ['venv creation timeout', 504, 'VENV_CREATE_TIMEOUT', 'Creating the Python virtual environment timed out.'],
    ])('POST /setup/create-venv forwards %s as HTTP %i %s', async (_label, status, code, message) => {
      createVenv.mockRejectedValueOnce(new ServerError(message, { status, code }));

      const res = await request(app)
        .post('/api/image-gen/setup/create-venv')
        .send({ basePython: '/usr/bin/python3-fail-test' });

      expect(res.status).toBe(status);
      expect(res.body).toMatchObject({
        code,
        error: message,
      });
      expect(typeof res.body.code).toBe('string');
      expect(res.body.timestamp).toEqual(expect.any(Number));
    });

    it('GET /setup/install reports setup status without starting pip', async () => {
      const { installPackages } = await import('../lib/pythonSetup.js');
      const p = '/usr/bin/python3-install-status-test';
      const status = await request(app).get(`/api/image-gen/setup/install?pythonPath=${encodeURIComponent(p)}&packages=mflux`);
      expect(status.status).toBe(200);
      expect(status.body).toMatchObject({ installed: ['mflux', 'mlx'], missing: [] });
      expect(installPackages).not.toHaveBeenCalled();
    });

    it('POST /setup/install completion invalidates the cache for that pythonPath', async () => {
      const p = '/usr/bin/python3-install-bust-test';
      // Warm cache.
      await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(p)}`);
      expect(probePythonHealth).toHaveBeenCalledTimes(1);

      // Run install (mocked installPackages resolves immediately).
      const installRes = await request(app).post(`/api/image-gen/setup/install?pythonPath=${encodeURIComponent(p)}&packages=mflux`);
      expect(installRes.status).toBe(200);

      // The next /setup/check must re-probe — the install just changed the
      // missing-packages list, and the SSE consumer re-runs /setup/check on
      // `complete` expecting fresh data.
      await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(p)}`);
      expect(probePythonHealth).toHaveBeenCalledTimes(2);
    });

    it('POST /setup/install rejects invalid packages with the standard error envelope', async () => {
      const p = '/usr/bin/python3-install-validation-test';
      const response = await request(app).post(`/api/image-gen/setup/install?pythonPath=${encodeURIComponent(p)}&packages=not-allowed`);
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        code: 'INSTALL_PACKAGE_NOT_ALLOWED',
        error: expect.stringContaining('not-allowed'),
      });
      expect(response.body.timestamp).toEqual(expect.any(Number));
    });

    it('single-flights package installs per interpreter without treating a completed POST body as a disconnect', async () => {
      const { installPackages } = await import('../lib/pythonSetup.js');
      let finishInstall;
      const pending = new Promise((resolve) => { finishInstall = resolve; });
      const kill = vi.fn();
      installPackages.mockReturnValueOnce({ promise: pending, kill });
      const p = '/usr/bin/python3-install-single-flight-test';
      const url = `/api/image-gen/setup/install?pythonPath=${encodeURIComponent(p)}&packages=mflux`;

      const first = request(app).post(url).then((response) => response);
      await vi.waitFor(() => expect(installPackages).toHaveBeenCalledTimes(1));
      expect(kill).not.toHaveBeenCalled();

      const second = await request(app).post(url);
      expect(second.text).toContain('Another package install is already running');
      expect(installPackages).toHaveBeenCalledTimes(1);

      finishInstall({ ok: true, code: 0 });
      expect((await first).status).toBe(200);
      expect(kill).not.toHaveBeenCalled();
    });

    it('write path sweeps expired entries so long-running processes do not accumulate', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const stale = '/usr/bin/python3-sweep-stale';
        const fresh = '/usr/bin/python3-sweep-fresh';
        // Warm the cache with one entry, then advance past the TTL.
        await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(stale)}`);
        vi.advanceTimersByTime(31_000);
        // A write for a different path triggers the sweep — stale entry drops.
        await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(fresh)}`);
        // A subsequent probe of the stale path re-spawns, confirming the entry
        // was actually removed (not merely TTL-bypassed).
        await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent(stale)}`);
        // 3 spawns total: initial stale, fresh, post-sweep stale.
        expect(probePythonHealth).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('GET /setup/check (arch fields)', () => {
    // The route's archMismatch logic gates on `process.platform === 'darwin'` —
    // override it so the assertions run identically on Linux CI and a dev Mac.
    let restorePlatform = () => {};
    let probePythonHealth, detectArm64Python;

    beforeEach(async () => {
      restorePlatform = pinPlatform('darwin');
      const mod = await import('../lib/pythonSetup.js');
      probePythonHealth = mod.probePythonHealth;
      detectArm64Python = mod.detectArm64Python;
      mockStat.mockReset();
      mockStat.mockResolvedValue({ mtimeMs: 1_700_000_000_000 });
    });

    afterEach(() => {
      restorePlatform();
      hostArchHolder.value = 'arm64';
      hostArchHolder.appleSilicon = undefined;
    });

    it('exposes hostArch + archMismatch + suggestedArm64Python on matched arch', async () => {
      const r = await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent('/arch-fields-match')}`);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({
        hostArch: 'arm64',
        archMismatch: false,
        suggestedArm64Python: null,
        interpreterArch: 'arm64',
      });
    });

    it('flips archMismatch true and includes the suggested arm64 python on an x86_64 interpreter', async () => {
      probePythonHealth.mockResolvedValueOnce({
        installed: [], missing: [], missingPip: [],
        externallyManaged: false, interpreterArch: 'x86_64',
      });
      detectArm64Python.mockResolvedValueOnce('/opt/homebrew/bin/python3');
      const r = await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent('/arch-fields-x86')}`);
      expect(r.status).toBe(200);
      expect(r.body.archMismatch).toBe(true);
      expect(r.body.suggestedArm64Python).toBe('/opt/homebrew/bin/python3');
    });

    it('returns suggestedArm64Python null when no arm64 interpreter is available to suggest', async () => {
      probePythonHealth.mockResolvedValueOnce({
        installed: [], missing: [], missingPip: [],
        externallyManaged: false, interpreterArch: 'x86_64',
      });
      detectArm64Python.mockResolvedValueOnce(null);
      const r = await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent('/arch-fields-no-arm64')}`);
      expect(r.status).toBe(200);
      expect(r.body.archMismatch).toBe(true);
      expect(r.body.suggestedArm64Python).toBeNull();
    });

    it('does not flag archMismatch on non-darwin even when interpreter arch differs', async () => {
      pinPlatform('linux'); // afterEach restores the pristine descriptor
      probePythonHealth.mockResolvedValueOnce({
        installed: [], missing: [], missingPip: [],
        externallyManaged: false, interpreterArch: 'x86_64',
      });
      const r = await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent('/arch-fields-linux')}`);
      expect(r.status).toBe(200);
      expect(r.body.archMismatch).toBe(false);
      expect(r.body.suggestedArm64Python).toBeNull();
    });

    it('does not flag archMismatch on darwin/x86_64 hosts (Intel macs) — only arm64 hosts care about mlx wheels', async () => {
      hostArchHolder.value = 'x86_64';
      probePythonHealth.mockResolvedValueOnce({
        installed: [], missing: [], missingPip: [],
        externallyManaged: false, interpreterArch: 'x86_64',
      });
      const r = await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent('/arch-fields-intel-mac')}`);
      expect(r.status).toBe(200);
      expect(r.body.hostArch).toBe('x86_64');
      expect(r.body.archMismatch).toBe(false);
      expect(r.body.suggestedArm64Python).toBeNull();
      expect(detectArm64Python).not.toHaveBeenCalled();
    });

    it('flags archMismatch when Node is x64 but the Mac is Apple Silicon', async () => {
      hostArchHolder.value = 'x86_64';
      hostArchHolder.appleSilicon = true;
      probePythonHealth.mockResolvedValueOnce({
        installed: [], missing: [], missingPip: [],
        externallyManaged: false, interpreterArch: 'x86_64',
      });
      detectArm64Python.mockResolvedValueOnce('/opt/homebrew/bin/python3');
      const r = await request(app).get(`/api/image-gen/setup/check?pythonPath=${encodeURIComponent('/arch-fields-rosetta')}`);
      expect(r.status).toBe(200);
      expect(r.body.hostArch).toBe('arm64');
      expect(r.body.archMismatch).toBe(true);
      expect(r.body.suggestedArm64Python).toBe('/opt/homebrew/bin/python3');
      expect(detectArm64Python).toHaveBeenCalled();
    });
  });

  // SynthID-defeat regen (issue #912).
  it('requires operator authority for runtime installation and accepts an authorized local install', async () => {
    const { installFlux3Runtime } = await import('../services/imageGen/flux3Runtime.js');
    const { hostControlRouteGate } = await import('../services/authGate.js');
    const denied = express();
    denied.use((req, _res, next) => { req.portosAuthContext = { enabled: true, authenticated: false }; next(); });
    denied.use(hostControlRouteGate);
    denied.use('/api/image-gen/setup', setupRoutes);
    denied.use(errorMiddleware);
    const rejected = await request(denied).post('/api/image-gen/setup/flux3-install?runtime=flux3');
    expect([rejected.status, rejected.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    expect(installFlux3Runtime).not.toHaveBeenCalled();
    const accepted = await request(app).post('/api/image-gen/setup/flux3-install?runtime=flux3');
    expect(accepted.status).toBe(200);
    expect(accepted.text).toContain('Fixture runtime ready');
    expect(installFlux3Runtime).toHaveBeenCalledOnce();
  });
});
