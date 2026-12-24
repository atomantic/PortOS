import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCK_PROFILES } from './pythonLockProfiles.js';
import { PY_TEST_TIMEOUT_MS, resolveTestPython } from './testHelper.js';

const mock = vi.hoisted(() => ({ spawn: vi.fn(), execFileAsync: vi.fn(), ensureUv: vi.fn(), ambientUv: vi.fn(() => '/ambient/bin/uv') }));
vi.mock('./childProcess.js', async (original) => ({
  ...await original(), spawn: mock.spawn,
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: (...args) => mock.execFileAsync(...args) }),
}));
vi.mock('./processEnv.js', async (original) => ({ ...await original(), whichFirstSync: mock.ambientUv }));
vi.mock('./privateUv.js', async (original) => ({ ...await original(), ensurePrivateUv: mock.ensureUv }));
const { createVenv, installLockedRuntime, installPackages, probePythonHealth } = await import('./pythonSetup.js');

const forced = [];
const spawned = () => mock.spawn.mock.calls.map(([bin, args]) => [bin, ...args].join(' '));

beforeEach(() => {
  mock.ambientUv.mockClear();
  mock.ensureUv.mockReset().mockResolvedValue({ ok: true, uv: '/private/tools/uv' });
  mock.execFileAsync.mockReset().mockResolvedValue({ stdout: 'False' });
  forced.length = 0;
  mock.spawn.mockReset().mockImplementation((_bin, args) => {
    // The one-entry requirements file is removed once the install ends; capture it live.
    if (args.includes('--force-reinstall')) forced.push(readFileSync(args.at(-1), 'utf8'));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn(() => child.emit('close', null));
    queueMicrotask(() => child.emit('close', 0));
    return child;
  });
});

describe('installLockedRuntime', () => {
  it('installs the profile closure with --require-hashes --no-deps through the private uv, never a PATH uv', async () => {
    const onLog = vi.fn();
    await expect(installLockedRuntime('/guard/python', 'guard-runtime', onLog, { preferUv: true, platform: 'linux', arch: 'x64' }).promise)
      .resolves.toEqual({ ok: true, code: 0 });
    expect(spawned()).toEqual([`/private/tools/uv pip install --python /guard/python --require-hashes --no-deps --only-binary :all: -r ${LOCK_PROFILES['guard-runtime'].lockFile}`]);
    expect(mock.ambientUv).not.toHaveBeenCalled();
    expect(onLog).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'complete' }));
  });

  it('falls back to hash-checked pip, still without resolution, when no patched private uv can be had', async () => {
    mock.ensureUv.mockResolvedValue({ ok: false, reason: 'No Python found to bootstrap uv 0.13.7.' });
    const onLog = vi.fn();
    await installLockedRuntime('/guard/python', 'guard-runtime', onLog, { preferUv: true, platform: 'darwin', arch: 'arm64' }).promise;
    expect(spawned()).toEqual([`/guard/python -m pip install --require-hashes --no-deps --only-binary :all: -r ${LOCK_PROFILES['guard-runtime'].lockFile}`]);
    expect(onLog).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Using pip instead') }));
  });

  it('installs the lock, then a runtime\'s commit-pinned source with no dependency resolution, in the caller\'s environment', async () => {
    const source = ['install', '--no-deps', '--no-build-isolation', '-e', '/example/auk'];
    const env = { PATH: '/usr/bin' };
    await expect(installLockedRuntime('/auk/python', 'auk-mlx', vi.fn(), { preferUv: true, sourceInstalls: [source], env, platform: 'darwin', arch: 'arm64' }).promise)
      .resolves.toEqual({ ok: true, code: 0 });
    expect(spawned()).toEqual([
      `/private/tools/uv pip install --python /auk/python --require-hashes --no-deps --only-binary :all: -r ${LOCK_PROFILES['auk-mlx'].lockFile}`,
      `/private/tools/uv pip install --python /auk/python ${source.slice(1).join(' ')}`,
    ]);
    expect(mock.spawn.mock.calls.every(([, , options]) => options.env.PATH === '/usr/bin' && !('HOME' in options.env))).toBe(true);
  });

  it('does not build the runtime source when the hash-pinned lock install failed', async () => {
    mock.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => child.emit('close', 1));
      return child;
    });
    await expect(installLockedRuntime('/laya/python', 'laya-mlx', vi.fn(), { sourceInstalls: [['install', '--no-deps', '--no-build-isolation', 'https://example.com/laya.zip']], platform: 'darwin', arch: 'arm64' }).promise)
      .resolves.toEqual({ ok: false, code: 1 });
    expect(mock.spawn).toHaveBeenCalledTimes(1);
  });

  it.each(['auk-mlx', 'laya-mlx'])('refuses %s on a host its Apple Silicon lock does not cover before running anything', async (profile) => {
    const result = await installLockedRuntime('/x/python', profile, vi.fn(), { preferUv: true, platform: 'linux', arch: 'x64' }).promise;
    expect(result).toMatchObject({ ok: false, unsupported: true });
    expect(mock.spawn).not.toHaveBeenCalled();
  });

  it('reports an unsupported host before running anything', async () => {
    const onLog = vi.fn();
    const result = await installLockedRuntime('/guard/python', 'guard-runtime', onLog, { preferUv: true, platform: 'darwin', arch: 'x64' }).promise;
    expect(result).toMatchObject({ ok: false, unsupported: true });
    expect(onLog).toHaveBeenCalledWith({ type: 'error', message: expect.stringMatching(/no hash-pinned lock for darwin\/x64.*does not resolve unlocked packages/) });
    expect(mock.spawn).not.toHaveBeenCalled();
    expect(mock.ensureUv).not.toHaveBeenCalled();
  });

  it('surfaces an installer failure code and stops on kill', async () => {
    mock.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => child.emit('close', 2));
      return child;
    });
    const onLog = vi.fn();
    await expect(installLockedRuntime('/guard/python', 'guard-runtime', onLog, { platform: 'linux', arch: 'arm64' }).promise).resolves.toEqual({ ok: false, code: 2 });
    expect(onLog).toHaveBeenLastCalledWith({ type: 'error', message: 'pip exited with code 2' });
  });
});

describe('probePythonHealth', () => {
  const python = process.platform === 'win32' ? null : resolveTestPython();
  it.skipIf(!python)('lists mflux as missing when the folder its command loads from is gone, and as installed when it is there', async () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-mflux-probe-'));
    mkdirSync(join(root, 'mflux'));
    writeFileSync(join(root, 'mflux', '__init__.py'), '');
    // -S keeps the packages of the machine running this test out of the result.
    mock.execFileAsync.mockImplementation(async (_bin, args, options) => ({
      stdout: execFileSync(python, ['-S', ...args], { ...options, env: { ...options.env, PYTHONPATH: root }, encoding: 'utf8' }),
    }));
    try {
      expect((await probePythonHealth('/image/python')).missing).toContain('mflux');
      mkdirSync(join(root, 'mflux', 'models', 'flux', 'cli'), { recursive: true });
      expect((await probePythonHealth('/image/python')).installed).toContain('mflux');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, PY_TEST_TIMEOUT_MS);
});

describe('installPackages generic repair', () => {
  it('on Apple Silicon repairs mflux-owned packages from the hash-pinned lock, never by bare name', async () => {
    await installPackages('/image/python', ['transformers', 'huggingface_hub'], vi.fn(), { appleSilicon: true }).promise;
    const calls = spawned();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(new RegExp(`^/image/python -m pip install (--user )?--require-hashes --no-deps --only-binary :all: -r .*requirements-mflux-mlx\\.lock\\.txt$`));
    expect(calls[0]).not.toContain('--upgrade');
  });

  // An incomplete mflux is still recorded at the locked version, so the lock install alone would skip it.
  it('reinstalls the pinned mflux into the configured Python before the rest of the lock', async () => {
    await installPackages('/image/python', ['mflux'], vi.fn(), { appleSilicon: true }).promise;
    const calls = spawned();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatch(/^\/image\/python -m pip install (--user )?--force-reinstall --require-hashes --no-deps --only-binary :all: -r /);
    expect(forced).toHaveLength(1);
    expect(forced[0]).toMatch(/^mflux==[\d.]+ ;/);
    expect(forced[0]).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    expect(calls[1]).toMatch(/requirements-mflux-mlx\.lock\.txt$/);
  });

  it('on Apple Silicon dispatches cv2 repair to the mflux-video lock that owns opencv-python-headless', async () => {
    await installPackages('/image/python', ['cv2'], vi.fn(), { appleSilicon: true }).promise;
    const calls = spawned();
    expect(calls.at(-1)).toMatch(/--require-hashes --no-deps --only-binary :all: -r .*requirements-mflux-video-mlx\.lock\.txt$/);
  });

  it('dispatches mlx_vlm / mlx_video repair to the video lock, restoring the real package after removing the wrong namesake', async () => {
    await installPackages('/image/python', ['mlx-video-with-audio>=0.1.35', 'mlx_vlm'], vi.fn(), { appleSilicon: true }).promise;
    const calls = spawned();
    expect(calls[0]).toBe('/image/python -m pip uninstall --yes mlx_video');
    // Uninstalling the namesake can delete files the real package shares; only that entry is force-reinstalled.
    expect(calls[1]).toMatch(/^\/image\/python -m pip install (--user )?--force-reinstall --require-hashes --no-deps --only-binary :all: -r .*requirements\.txt$/);
    expect(forced).toHaveLength(1);
    expect(forced[0]).toMatch(/^mlx-video-with-audio==[\d.]+ ;/);
    expect(forced[0]).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    expect(forced[0].match(/^[A-Za-z0-9][\w.-]*==/gm)).toHaveLength(1);
    expect(calls[2]).toMatch(/--require-hashes --no-deps --only-binary :all: -r .*requirements-mflux-video-mlx\.lock\.txt$/);
    expect(calls).toHaveLength(3);
  });

  it('does not start any package subprocess when cancelled while the private uv is still bootstrapping', async () => {
    let finishUv;
    mock.ensureUv.mockReturnValue(new Promise((resolve) => { finishUv = resolve; }));
    const install = installPackages('/image/python', ['mflux'], vi.fn(), { appleSilicon: true, preferUv: true });
    install.kill();
    finishUv({ ok: true, uv: '/private/tools/uv' });
    await expect(install.promise).resolves.toEqual({ ok: false, code: -1 });
    expect(mock.spawn).not.toHaveBeenCalled();
  });

  it('uses the private uv for preferUv repairs', async () => {
    await installPackages('/image/python', ['transformers'], vi.fn(), { appleSilicon: true, preferUv: true }).promise;
    expect(spawned()).toEqual([`/private/tools/uv pip install --python /image/python --require-hashes --no-deps --only-binary :all: -r ${LOCK_PROFILES.mflux.lockFile}`]);
    expect(mock.ambientUv).not.toHaveBeenCalled();
  });

  it('does not uninstall or install packages after cancellation during the interpreter probe', async () => {
    let finishProbe;
    mock.execFileAsync.mockReturnValueOnce(new Promise((resolve) => { finishProbe = resolve; }));
    const install = installPackages('/image/python', ['mlx-video-with-audio>=0.1.35', 'mlx_vlm', 'mflux'], vi.fn(), { appleSilicon: true });
    expect(mock.execFileAsync).toHaveBeenCalledWith('/image/python', ['-c', 'import sys; print(sys.prefix != sys.base_prefix)'], expect.any(Object));
    install.kill();
    finishProbe({ stdout: 'False' });
    await expect(install.promise).resolves.toEqual({ ok: false, code: -1 });
    expect(mock.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['an unlocked package next to locked ones on Apple Silicon', ['mflux', 'diffusers'], true, /diffusers/],
    ['any package on a host without a repair lock', ['numpy', 'torch'], false, /numpy.*torch/],
  ])('rejects unconstrained fallback resolution for %s before running anything', async (_label, names, appleSilicon, detail) => {
    const onLog = vi.fn();
    const result = await installPackages('/image/python', names, onLog, { appleSilicon, preferUv: true }).promise;
    expect(result).toMatchObject({ ok: false, unresolved: expect.any(Array) });
    expect(onLog).toHaveBeenCalledWith({ type: 'error', message: expect.stringMatching(new RegExp(`^Unsupported repair profile: .*${detail.source}`)) });
    expect(mock.spawn).not.toHaveBeenCalled();
    expect(mock.ensureUv).not.toHaveBeenCalled();
  });

  it('strips server secrets from default child envs in installPackages, createVenv, and probePythonHealth', async () => {
    vi.stubEnv('PATH', '/usr/bin');
    vi.stubEnv('PRIVACY_VAULT_KEY', 'vault-secret');
    vi.stubEnv('PGPASSWORD', 'pg-secret');
    vi.stubEnv('PORTOS_API_TOKEN', 'portos-secret');
    vi.stubEnv('OPENAI_API_KEY', 'openai-secret');
    vi.stubEnv('ANTHROPIC_API_KEY', 'anthropic-secret');
    vi.stubEnv('FAL_KEY', 'fal-secret');
    try {
      await installPackages('/image/python', ['mflux'], vi.fn(), { appleSilicon: true }).promise;
      const probeEnv = mock.execFileAsync.mock.calls[0][2].env;
      const spawnEnv = mock.spawn.mock.calls[0][2].env;
      for (const env of [probeEnv, spawnEnv]) {
        expect(env.PATH).toBe('/usr/bin');
        for (const key of ['PRIVACY_VAULT_KEY', 'PGPASSWORD', 'PORTOS_API_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'FAL_KEY']) {
          expect(env[key]).toBeUndefined();
        }
      }

      mock.execFileAsync.mockReset().mockResolvedValueOnce({ stdout: '' });
      await createVenv('/base/python', '/tmp/nonexistent-venv-dir', { clear: true }).catch(() => {});
      const venvEnv = mock.execFileAsync.mock.calls[0][2].env;
      expect(venvEnv.PATH).toBe('/usr/bin');
      expect(venvEnv.PRIVACY_VAULT_KEY).toBeUndefined();
      expect(venvEnv.PGPASSWORD).toBeUndefined();
      expect(venvEnv.PORTOS_API_TOKEN).toBeUndefined();
      expect(venvEnv.OPENAI_API_KEY).toBeUndefined();

      mock.execFileAsync.mockReset().mockResolvedValueOnce({
        stdout: JSON.stringify({ prefix: '/v', basePrefix: '/b', stdlib: '/s', arch: 'arm64', pythonVersion: '3.12.0', imports: {} }),
      });
      await probePythonHealth('/image/python');
      const healthEnv = mock.execFileAsync.mock.calls[0][2].env;
      expect(healthEnv.PATH).toBe('/usr/bin');
      expect(healthEnv.PRIVACY_VAULT_KEY).toBeUndefined();
      expect(healthEnv.PGPASSWORD).toBeUndefined();
      expect(healthEnv.PORTOS_API_TOKEN).toBeUndefined();
      expect(healthEnv.ANTHROPIC_API_KEY).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
