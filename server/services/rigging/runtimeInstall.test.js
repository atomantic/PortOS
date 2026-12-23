import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  readiness: [],
  runs: [],
  runResult: { success: true },
  busy: false,
  onRun: null,
}));

vi.mock('./readiness.js', () => ({
  getRiggingReadiness: vi.fn(async () => mock.readiness.shift() ?? { ready: false, installable: true, reason: 'runtime-not-installed' }),
}));
vi.mock('../../lib/streamingSpawn.js', () => ({
  runStreamingCommand: vi.fn(async (cmd, args, onLine, options) => {
    mock.runs.push({ cmd, args, options });
    mock.onRun?.(cmd, args);
    onLine('step output');
    return mock.runResult;
  }),
}));
vi.mock('./inFlight.js', () => ({ hasRiggingInFlight: () => mock.busy }));
vi.mock('../softwareHistory.js', () => ({ recordSoftwareMaintenance: vi.fn(async () => {}) }));

const { installRiggingRuntime, reconcileRiggingRuntime, riggingInstallPlan, uninstallRiggingRuntime } = await import('./runtimeInstall.js');
const { riggingOwnedPrefix } = await import('./runtime.js');

const roots = [];
const tempDir = (prefix) => {
  const root = mkdtempSync(prefix);
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A fake conda root whose `bin/conda` and `bin/python` exist, found via CONDA_EXE. */
function fakeConda() {
  const root = tempDir(join(tmpdir(), 'portos-conda-'));
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin', 'conda'), '');
  writeFileSync(join(root, 'bin', 'python'), '');
  return { root, conda: join(root, 'bin', 'conda') };
}

beforeEach(() => {
  mock.readiness = [];
  mock.runs = [];
  mock.runResult = { success: true };
  mock.busy = false;
  mock.onRun = null;
});

describe('riggingInstallPlan', () => {
  it('installs directly when conda is present', () => {
    expect(riggingInstallPlan({ platform: 'linux', conda: '/c/bin/conda', brew: null }))
      .toEqual({ canInstall: true, blockedReason: null, needsConda: false });
  });

  it('installs conda with Homebrew first on a Mac without it', () => {
    expect(riggingInstallPlan({ platform: 'darwin', arch: 'arm64', conda: null, brew: '/opt/homebrew/bin/brew' }))
      .toMatchObject({ canInstall: true, needsConda: true });
  });

  it('names what blocks an install it cannot finish unattended', () => {
    expect(riggingInstallPlan({ platform: 'darwin', arch: 'arm64', conda: null, brew: null }).blockedReason).toMatch(/Homebrew/);
    expect(riggingInstallPlan({ platform: 'linux', conda: null, brew: null }).blockedReason).toMatch(/Miniforge/);
    expect(riggingInstallPlan({ platform: 'win32', arch: 'x64', conda: '/c/conda' }).canInstall).toBe(false);
  });
});

describe('installRiggingRuntime', () => {
  it('runs the reviewed setup script with conda base python and conda on PATH, then succeeds on a ready probe', async () => {
    const { root, conda } = fakeConda();
    const home = tempDir(join(tmpdir(), 'portos-home-'));
    mock.readiness = [{ ready: false, installable: true }, { ready: true, moduleVersion: '5.2.3' }];
    const result = await installRiggingRuntime({ home, env: { CONDA_EXE: conda, PATH: '/usr/bin' } });
    expect(result).toEqual({ success: true, version: '5.2.3' });
    expect(mock.runs).toHaveLength(1);
    expect(mock.runs[0].cmd).toBe(join(root, 'bin', 'python'));
    expect(mock.runs[0].args).toEqual(['scripts/ml/setup-rigging.py']);
    expect(mock.runs[0].options.env.PATH.startsWith(join(root, 'bin'))).toBe(true);
  });

  it('clears an interrupted PortOS-owned prefix before reinstalling', async () => {
    const { conda } = fakeConda();
    const home = tempDir(join(tmpdir(), 'portos-home-'));
    mkdirSync(riggingOwnedPrefix(home), { recursive: true });
    mock.onRun = () => expect(existsSync(riggingOwnedPrefix(home))).toBe(false);
    mock.readiness = [{ ready: false, installable: true }, { ready: true }];
    const progress = [];
    await installRiggingRuntime({ home, env: { CONDA_EXE: conda }, onProgress: (f) => progress.push(f.message) });
    expect(progress).toContain('Removed an incomplete rigging runtime');
  });

  it('fails with the probe detail when setup exits but bpy still does not import', async () => {
    const { conda } = fakeConda();
    mock.readiness = [{ ready: false, installable: true }, { ready: false, detail: 'importing bpy failed' }];
    const result = await installRiggingRuntime({ home: tempDir(join(tmpdir(), 'h-')), env: { CONDA_EXE: conda } });
    expect(result).toEqual({ success: false, error: 'importing bpy failed' });
  });

  it('does nothing when the runtime is already installed', async () => {
    mock.readiness = [{ ready: true }];
    expect(await installRiggingRuntime()).toEqual({ success: true, note: 'is already installed' });
    expect(mock.runs).toHaveLength(0);
  });
});

describe('uninstallRiggingRuntime', () => {
  it('removes only the PortOS-owned prefix', async () => {
    const home = tempDir(join(tmpdir(), 'portos-home-'));
    mkdirSync(join(riggingOwnedPrefix(home), 'bin'), { recursive: true });
    mock.readiness = [{ ready: false }];
    expect(await uninstallRiggingRuntime({ home })).toEqual({ success: true, note: 'removed' });
    expect(existsSync(riggingOwnedPrefix(home))).toBe(false);
  });

  it('keeps a conda env PortOS did not create, and says so', async () => {
    mock.readiness = [{ ready: true, interpreter: '/opt/conda/envs/rigging/bin/python' }];
    const result = await uninstallRiggingRuntime({ home: tempDir(join(tmpdir(), 'h-')) });
    expect(result.note).toMatch(/was not installed by PortOS/);
  });

  it('refuses while a rigging run is using the runtime', async () => {
    mock.busy = true;
    const home = tempDir(join(tmpdir(), 'portos-home-'));
    mkdirSync(riggingOwnedPrefix(home), { recursive: true });
    expect((await uninstallRiggingRuntime({ home })).success).toBe(false);
    expect(existsSync(riggingOwnedPrefix(home))).toBe(true);
  });
});

describe('reconcileRiggingRuntime', () => {
  it('starts no install when the runtime is ready or cannot be installed here', async () => {
    mock.readiness = [{ ready: true, installable: false }];
    expect(await reconcileRiggingRuntime({ io: null, enabled: true })).toBeNull();
  });
});
