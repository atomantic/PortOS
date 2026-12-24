import { lstatSync, renameSync, mkdirSync, mkdtempSync, existsSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  readiness: [],
  runs: [],
  runResult: { success: true },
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
vi.mock('../softwareHistory.js', () => ({ recordSoftwareMaintenance: vi.fn(async () => {}) }));

vi.mock('../socketIo.js', () => ({ emitToOperatorsOn: vi.fn() }));

const {
  __resetRiggingDesiredState, installRiggingRuntime, reconcileRiggingRuntime, riggingInstallPlan,
  riggingPrefixOwnership, riggingRuntimeJobs, uninstallRiggingRuntime,
} = await import('./runtimeInstall.js');
const { riggingOwnedPrefix, riggingOwnershipMarker } = await import('./runtime.js');
const { acquireRigLane, releaseRigLane } = await import('./inFlight.js');

const roots = [];
const tempDir = (prefix) => {
  // macOS's temp dir is a symlink; production code resolves the conda launcher.
  const root = realpathSync(mkdtempSync(prefix));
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
  mock.onRun = null;
  __resetRiggingDesiredState();
});

/** What setup-rigging.py records: the reserved directory's device and inode. */
function writeMarkerFor(home) {
  const stat = lstatSync(riggingOwnedPrefix(home), { bigint: true });
  writeFileSync(riggingOwnershipMarker(home), JSON.stringify({ dev: String(stat.dev), ino: String(stat.ino) }));
}

/** A home whose prefix was reserved by the setup script (marker beside it). */
function ownedHome({ withContent = true } = {}) {
  const home = tempDir(join(tmpdir(), 'portos-home-'));
  mkdirSync(join(riggingOwnedPrefix(home), withContent ? 'bin' : ''), { recursive: true });
  writeMarkerFor(home);
  return home;
}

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
    const home = ownedHome();
    mock.onRun = () => expect(existsSync(riggingOwnedPrefix(home))).toBe(false);
    mock.readiness = [{ ready: false, installable: true }, { ready: true }];
    const progress = [];
    await installRiggingRuntime({ home, env: { CONDA_EXE: conda }, onProgress: (f) => progress.push(f.message) });
    expect(progress).toContain('Removed an incomplete rigging runtime');
  });

  it('refuses to clear a folder at the reserved path that PortOS did not create', async () => {
    const { conda } = fakeConda();
    const home = tempDir(join(tmpdir(), 'portos-home-'));
    mkdirSync(join(riggingOwnedPrefix(home), 'mine'), { recursive: true });
    mock.readiness = [{ ready: false, installable: true }];
    const result = await installRiggingRuntime({ home, env: { CONDA_EXE: conda } });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/PortOS did not create it/);
    expect(existsSync(join(riggingOwnedPrefix(home), 'mine'))).toBe(true);
    expect(mock.runs).toHaveLength(0);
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

describe('riggingPrefixOwnership', () => {
  it('trusts the marker, an empty dir, or a verified legacy env, and nothing else', () => {
    expect(riggingPrefixOwnership({ home: ownedHome() })).toBe('portos');
    const empty = tempDir(join(tmpdir(), 'portos-home-'));
    mkdirSync(riggingOwnedPrefix(empty), { recursive: true });
    expect(riggingPrefixOwnership({ home: empty })).toBe('empty');
    const legacy = tempDir(join(tmpdir(), 'portos-home-'));
    mkdirSync(join(riggingOwnedPrefix(legacy), 'bin'), { recursive: true });
    const python = join(riggingOwnedPrefix(legacy), 'bin', 'python');
    expect(riggingPrefixOwnership({ home: legacy })).toBe('foreign');
    expect(riggingPrefixOwnership({ home: legacy, readiness: { ready: true, interpreter: python, moduleVersion: '5.2.3' } })).toBe('portos');
    expect(riggingPrefixOwnership({ home: legacy, readiness: { ready: true, interpreter: python, moduleVersion: '4.2.0' } })).toBe('foreign');
  });

  it('treats a redirected parent as foreign, so removal cannot follow it', () => {
    const target = tempDir(join(tmpdir(), 'portos-target-'));
    mkdirSync(join(target, 'envs', 'rigging', 'bin'), { recursive: true });
    writeFileSync(join(target, 'envs', '.rigging.portos-owned'), 'rigging\n');
    const home = tempDir(join(tmpdir(), 'portos-home-'));
    symlinkSync(target, join(home, '.portos'));
    expect(riggingPrefixOwnership({ home })).toBe('foreign');
    // Even with nothing at the leaf, a redirected parent is refused.
    rmSync(join(target, 'envs', 'rigging'), { recursive: true });
    expect(riggingPrefixOwnership({ home })).toBe('foreign');
  });

  it('does not trust a stale marker for a replaced folder, nor a malformed or symlinked marker', () => {
    const home = ownedHome();
    // The reviewed env moved away (kept, so the replacement cannot reuse its inode) and an
    // unrelated folder took its path.
    renameSync(riggingOwnedPrefix(home), `${riggingOwnedPrefix(home)}-moved`);
    mkdirSync(join(riggingOwnedPrefix(home), 'someone-elses'), { recursive: true });
    expect(riggingPrefixOwnership({ home })).toBe('foreign');

    writeFileSync(riggingOwnershipMarker(home), 'not json');
    expect(riggingPrefixOwnership({ home })).toBe('foreign');

    const elsewhere = tempDir(join(tmpdir(), 'portos-marker-'));
    writeFileSync(join(elsewhere, 'm'), '{}');
    rmSync(riggingOwnershipMarker(home));
    symlinkSync(join(elsewhere, 'm'), riggingOwnershipMarker(home));
    expect(riggingPrefixOwnership({ home })).toBe('foreign');
  });
});

describe('uninstallRiggingRuntime', () => {
  it('removes the PortOS-owned prefix and its marker', async () => {
    const home = ownedHome();
    mock.readiness = [{ ready: false }, { ready: false }];
    expect(await uninstallRiggingRuntime({ home })).toEqual({ success: true, note: 'removed' });
    expect(existsSync(riggingOwnedPrefix(home))).toBe(false);
    expect(existsSync(riggingOwnershipMarker(home))).toBe(false);
  });

  it('leaves a foreign folder and a redirected parent untouched', async () => {
    const home = tempDir(join(tmpdir(), 'portos-home-'));
    mkdirSync(join(riggingOwnedPrefix(home), 'mine'), { recursive: true });
    mock.readiness = [{ ready: false }];
    expect((await uninstallRiggingRuntime({ home })).success).toBe(false);
    expect(existsSync(join(riggingOwnedPrefix(home), 'mine'))).toBe(true);

    const target = tempDir(join(tmpdir(), 'portos-target-'));
    mkdirSync(join(target, 'envs', 'rigging', 'bin'), { recursive: true });
    writeFileSync(join(target, 'envs', '.rigging.portos-owned'), 'rigging\n');
    const redirected = tempDir(join(tmpdir(), 'portos-home-'));
    symlinkSync(target, join(redirected, '.portos'));
    mock.readiness = [{ ready: false }];
    expect((await uninstallRiggingRuntime({ home: redirected })).success).toBe(false);
    expect(existsSync(join(target, 'envs', 'rigging', 'bin'))).toBe(true);
  });

  it('keeps a conda env PortOS did not create, and says so', async () => {
    mock.readiness = [{ ready: true, interpreter: '/opt/conda/envs/rigging/bin/python' }, { ready: true, interpreter: '/opt/conda/envs/rigging/bin/python' }];
    const result = await uninstallRiggingRuntime({ home: tempDir(join(tmpdir(), 'h-')) });
    expect(result.note).toMatch(/was not installed by PortOS/);
  });

  it('waits for a held rig to finish and refuses new rigs during removal', async () => {
    const home = ownedHome();
    acquireRigLane('model-a', 'rig');
    mock.readiness = [{ ready: false }, { ready: false }];
    const pending = uninstallRiggingRuntime({ home });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(riggingOwnedPrefix(home))).toBe(true);
    expect(() => acquireRigLane('model-b', 'rig')).toThrow(/being installed or removed/);
    releaseRigLane('model-a', 'rig');
    expect((await pending).success).toBe(true);
    expect(existsSync(riggingOwnedPrefix(home))).toBe(false);
    // Released: separate model lanes admit again.
    expect(() => acquireRigLane('model-b', 'rig')).not.toThrow();
    releaseRigLane('model-b', 'rig');
  });

  it('refuses an install while a held rig keeps maintenance waiting', async () => {
    const home = ownedHome();
    acquireRigLane('model-a', 'retarget');
    mock.readiness = [{ ready: false }, { ready: false }];
    const removal = uninstallRiggingRuntime({ home });
    const { conda } = fakeConda();
    mock.readiness.push({ ready: false, installable: true });
    await expect(installRiggingRuntime({ home, env: { CONDA_EXE: conda } })).rejects.toThrow(/already being installed or removed/);
    releaseRigLane('model-a', 'retarget');
    await removal;
  });
});

describe('reconcileRiggingRuntime', () => {
  it('starts no install when the runtime is ready or cannot be installed here', async () => {
    mock.readiness = [{ ready: true, installable: false }];
    expect(await reconcileRiggingRuntime({ io: null, enabled: true })).toBeNull();
  });

  // Stub each job's work so it settles at once; what is under test is which job runs next.
  function recordJobs() {
    const kinds = [];
    const original = riggingRuntimeJobs.start;
    const spy = vi.spyOn(riggingRuntimeJobs, 'start').mockImplementation((options) => {
      kinds.push(options.kind);
      return original({ ...options, work: async () => ({ success: true, note: 'stubbed' }) });
    });
    return { kinds, restore: () => spy.mockRestore() };
  }

  it('lets the latest toggle win: off during an install removes the runtime once it settles', async () => {
    const home = ownedHome();
    __resetRiggingDesiredState(home);
    const env = process.env.CONDA_EXE;
    process.env.CONDA_EXE = fakeConda().conda;
    const jobs = recordJobs();
    try {
      mock.readiness = [{ ready: false, installable: true }];
      await reconcileRiggingRuntime({ io: null, enabled: true });
      expect(await reconcileRiggingRuntime({ io: null, enabled: false })).toBeNull();
      await vi.waitFor(() => expect(jobs.kinds).toEqual(['rigging-install', 'rigging-uninstall']));
    } finally {
      jobs.restore();
      if (env === undefined) delete process.env.CONDA_EXE;
      else process.env.CONDA_EXE = env;
    }
  });

  it('removes a verified legacy install (no marker) through the real off toggle', async () => {
    const home = tempDir(join(tmpdir(), 'portos-home-'));
    mkdirSync(join(riggingOwnedPrefix(home), 'bin'), { recursive: true });
    const legacy = { ready: true, interpreter: join(riggingOwnedPrefix(home), 'bin', 'python'), moduleVersion: '5.2.3' };
    __resetRiggingDesiredState(home);
    mock.readiness = [legacy, { ready: false }];
    const job = await reconcileRiggingRuntime({ io: null, enabled: false });
    expect(job?.started).toBe(true);
    await vi.waitFor(() => expect(existsSync(riggingOwnedPrefix(home))).toBe(false));
  });

  it('adopts a verified legacy install when the feature is turned on', async () => {
    const home = tempDir(join(tmpdir(), 'portos-home-'));
    mkdirSync(join(riggingOwnedPrefix(home), 'bin'), { recursive: true });
    __resetRiggingDesiredState(home);
    mock.readiness = [{ ready: true, installable: false, interpreter: join(riggingOwnedPrefix(home), 'bin', 'python'), moduleVersion: '5.2.3' }];
    expect(await reconcileRiggingRuntime({ io: null, enabled: true })).toBeNull();
    expect(riggingPrefixOwnership({ home })).toBe('portos');
  });

  it('lets the latest toggle win: on during a removal reinstalls once it settles', async () => {
    const home = ownedHome();
    __resetRiggingDesiredState(home);
    const env = process.env.CONDA_EXE;
    process.env.CONDA_EXE = fakeConda().conda;
    const jobs = recordJobs();
    try {
      await reconcileRiggingRuntime({ io: null, enabled: false });
      mock.readiness = [{ ready: false, installable: true }];
      expect(await reconcileRiggingRuntime({ io: null, enabled: true })).toBeNull();
      await vi.waitFor(() => expect(jobs.kinds).toEqual(['rigging-uninstall', 'rigging-install']));
    } finally {
      jobs.restore();
      if (env === undefined) delete process.env.CONDA_EXE;
      else process.env.CONDA_EXE = env;
    }
  });
});
