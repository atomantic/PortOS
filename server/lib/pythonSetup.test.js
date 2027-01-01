import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { posixPath } from './testHelper.js';

// Mutable state read by the hoisted vi.mock factories below. Each test mutates
// it and then `vi.resetModules() + dynamic import` re-evaluates pythonSetup.js
// with the new platform/arch — `HOST_ARCH`, `IS_DARWIN`, and `PYTHON_CANDIDATES`
// are all computed at module-load time, so the only way to exercise both
// arm64 and x86_64 host paths is a fresh module per scenario.
const mockState = {
  arch: 'arm64',
  platform: 'darwin',
  homedir: '/Users/test',
  presentPaths: new Set(),
  archByPath: new Map(),
  execShouldFail: false,
  pathPython: null,
  // Directory names under uv python root, as readdirSync would return them.
  uvPythonDirs: null,
  // Controls the `from diffusers import Flux2KleinPipeline` probe independently
  // of execShouldFail (which also drives the unrelated arch probe).
  fluxImportShouldFail: false,
  fluxImportCalls: 0,
  missingPipeline: null,
  installedMuscriptor: null,
  // `sys.version_info` answers per interpreter path, for the MIN_VENV_PYTHON
  // gate. Unlisted paths answer with `defaultVersion`.
  versionByPath: new Map(),
  defaultVersion: '3.12.4',
  // Exit codes for the pip/venv children installFlux2Venv spawns, keyed by a
  // substring of the joined argv ('pip install --upgrade pip' etc). Anything
  // unmatched exits 0.
  spawnExitByArgs: new Map(),
  // Every [bin, ...args] installFlux2Venv spawned, in order.
  spawnCalls: [],
  // Every [bin, '-m', 'venv', …] createVenv ran, in order.
  venvCalls: [],
  // Optional error to reject `python -m venv` with, or flag to skip creating
  // the resulting interpreter file so createVenv's post-check triggers.
  venvExecError: null,
  venvSkipInterpreter: false,
  // x64 Node on Apple Silicon hardware (Rosetta). Intel tests leave this false
  // so they do not call the real sysctl probe.
  appleSiliconHardware: false,
  // INSTALL_* env of every setup-script run, and the exit code / stdout lines
  // the next one produces (Linux/Windows FLUX.2 installs delegate to the script).
  scriptRuns: [],
  scriptExit: 0,
  scriptOutput: [],
};

// pythonSetup composes paths with path.join, which is backslashed on a Windows
// runner while every fixture below is written POSIX-style. One normalizer,
// shared by the fs and childProcess mocks.
const toPosix = (p) => String(p).split('\\').join('/');

vi.mock('node:os', async () => {
  const actual = await vi.importActual('node:os');
  return {
    ...actual,
    arch: () => mockState.arch,
    platform: () => mockState.platform,
    homedir: () => mockState.homedir,
  };
});

vi.mock('node:fs', async () => {
  const actual = await vi.importActual('node:fs');
  // pythonSetup composes its candidate paths with path.join, so on a
  // Windows host they arrive backslash-separated while presentPaths is seeded
  // with the POSIX spellings the tests read. Normalize the probe, not the
  // fixtures — the module's own platform is pinned via mockState.platform.
  return {
    ...actual,
    existsSync: (p) => mockState.presentPaths.has(toPosix(p)),
    // uv's install root is enumerated rather than listed, so the candidate
    // builder readdirs it. `null` means "uv not installed" — the common case —
    // and must throw the way the real readdirSync does so the builder swallows
    // it instead of crashing module load.
    readdirSync: () => {
      if (!mockState.uvPythonDirs) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return mockState.uvPythonDirs;
    },
  };
});

vi.mock('./childProcess.js', async () => {
  const actual = await vi.importActual('./childProcess.js');
  const util = await vi.importActual('node:util');
  // `promisify(execFile)` uses execFile's util.promisify.custom symbol so the
  // resolved value is `{ stdout, stderr }` (not a bare string). Honor that on
  // the mock or `probePythonArch`'s `.stdout` read returns undefined.
  const fakeExecFile = () => {};
  fakeExecFile[util.promisify.custom] = (bin, args) => new Promise((resolve, reject) => {
    if (mockState.execShouldFail) {
      reject(new Error('spawn failed'));
      return;
    }
    const probeArg = args?.[1] || '';
    if (args?.[0] === '-m' && probeArg === 'venv') {
      mockState.venvCalls.push([bin, ...args]);
      if (mockState.venvExecError) {
        reject(mockState.venvExecError);
        return;
      }
      // Mimic `python -m venv`: make the resulting interpreter exist unless the
      // test exercises the missing-interpreter post-condition check.
      if (!mockState.venvSkipInterpreter) {
        mockState.presentPaths.add(toPosix(`${args[args.length - 1]}/bin/python3`));
      }
      resolve({ stdout: '', stderr: '' });
    } else if (probeArg.includes('sys.version_info')) {
      const key = toPosix(bin);
      const version = mockState.versionByPath.has(key)
        ? mockState.versionByPath.get(key)
        : mockState.defaultVersion;
      if (!version) reject(new Error('not an interpreter'));
      else resolve({ stdout: `${version}\n`, stderr: '' });
    } else if (probeArg.includes('platform.machine')) {
      const a = mockState.archByPath.get(bin) ?? mockState.arch;
      resolve({ stdout: `${a}\n`, stderr: '' });
    } else if (probeArg.includes('muscriptor')) {
      // The probe exits non-zero unless the installed version equals argv[1].
      if (args[2] === mockState.installedMuscriptor) resolve({ stdout: '', stderr: '' });
      else reject(new Error('exit 1'));
    } else if (probeArg.includes('Flux2KleinPipeline')) {
      mockState.fluxImportCalls += 1;
      if (mockState.fluxImportShouldFail || (mockState.missingPipeline && args[2] === mockState.missingPipeline)) reject(new Error('ModuleNotFoundError'));
      else resolve({ stdout: '', stderr: '' });
    } else {
      resolve({ stdout: '', stderr: '' });
    }
  });
  const { EventEmitter } = await vi.importActual('node:events');
  // streamSpawn only needs stdout/stderr emitters plus a 'close' event.
  const fakeSpawn = (bin, args) => {
    mockState.spawnCalls.push([bin, ...args]);
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => { proc.killed = true; };
    const joined = args.join(' ');
    const hit = [...mockState.spawnExitByArgs.entries()].find(([needle]) => joined.includes(needle));
    setImmediate(() => proc.emit('close', hit ? hit[1] : 0));
    return proc;
  };
  return { ...actual, execFile: fakeExecFile, spawn: fakeSpawn };
});

// The PATH fallbacks shell out for real; stub them so a test box's own Python
// can't decide the result. safeChildProcessEnv stays real (probePythonArch uses it).
vi.mock('./processEnv.js', async (importOriginal) => ({
  ...(await importOriginal()),
  whichFirst: async () => mockState.pathPython,
  whichFirstSync: () => mockState.pathPython,
}));

vi.mock('./fileUtils.js', async () => {
  const { join } = await vi.importActual('node:path');
  return { PATHS: { data: '/data', root: join(import.meta.dirname, '../..') } };
});

// The real runner spawns bash against the repo script. Fake child: emits the
// scripted stdout, then closes with scriptExit.
vi.mock('./setupScript/setupScriptRunner.js', async () => {
  const { EventEmitter } = await vi.importActual('node:events');
  return {
    spawnSetupScript: (env) => {
      mockState.scriptRuns.push(env);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => {
        for (const line of mockState.scriptOutput) child.stdout.emit('data', Buffer.from(`${line}\n`));
        child.emit('close', mockState.scriptExit);
      });
      return child;
    },
    stopSetupScript: vi.fn(),
  };
});

// The real probe reads hw.optional.arm64. On this Apple Silicon Mac that bit
// is 1, so an arch:'x64' Intel case would be classified as Apple Silicon.
vi.mock('./platform.js', async () => {
  const actual = await vi.importActual('./platform.js');
  return {
    ...actual,
    isAppleSilicon: ({ platform: plat = mockState.platform, arch: a = mockState.arch } = {}) => {
      if (plat !== 'darwin') return false;
      if (a === 'arm64') return true;
      return mockState.appleSiliconHardware === true;
    },
  };
});

const loadModule = async () => {
  vi.resetModules();
  return await import('./pythonSetup.js');
};

const resetState = () => {
  mockState.arch = 'arm64';
  mockState.platform = 'darwin';
  mockState.homedir = '/Users/test';
  mockState.presentPaths = new Set();
  mockState.archByPath = new Map();
  mockState.execShouldFail = false;
  mockState.pathPython = null;
  mockState.uvPythonDirs = null;
  mockState.fluxImportShouldFail = false;
  mockState.fluxImportCalls = 0;
  mockState.missingPipeline = null;
  mockState.versionByPath = new Map();
  mockState.defaultVersion = '3.12.4';
  mockState.spawnExitByArgs = new Map();
  mockState.spawnCalls = [];
  mockState.venvCalls = [];
  mockState.venvExecError = null;
  mockState.venvSkipInterpreter = false;
  mockState.appleSiliconHardware = false;
  mockState.scriptRuns = [];
  mockState.scriptExit = 0;
  mockState.scriptOutput = [];
};

describe('REQUIRED_PACKAGES', () => {
  beforeEach(resetState);

  it('includes the diffusers CUDA stack on Linux', async () => {
    mockState.platform = 'linux';
    const { REQUIRED_PACKAGES } = await loadModule();
    expect(REQUIRED_PACKAGES).toEqual(expect.arrayContaining(['torch', 'diffusers']));
  });
});

describe('HOST_ARCH', () => {
  beforeEach(resetState);

  it('reports arm64 on Apple Silicon Node', async () => {
    mockState.arch = 'arm64';
    const { HOST_ARCH } = await loadModule();
    expect(HOST_ARCH).toBe('arm64');
  });

  it('normalizes os.arch x64 → x86_64 so the Python convention matches', async () => {
    mockState.arch = 'x64';
    const { HOST_ARCH } = await loadModule();
    expect(HOST_ARCH).toBe('x86_64');
  });
});

describe('isAllowedPython (#9015 — a caller-supplied path must not reach any file merely named python*)', () => {
  beforeEach(resetState);

  it('accepts a bare basename and a plausible absolute interpreter path', async () => {
    const { isAllowedPython } = await loadModule();
    expect(isAllowedPython('python3')).toBe(true);
    expect(isAllowedPython('python')).toBe(true);
    expect(isAllowedPython('/usr/bin/python3')).toBe(true);
    expect(isAllowedPython('/Users/test/.venv/bin/python3.12')).toBe(true);
  });

  it('rejects a UNC path even though its basename looks like an interpreter', async () => {
    const { isAllowedPython } = await loadModule();
    // Windows-style UNC share.
    expect(isAllowedPython('\\\\host\\share\\python.exe')).toBe(false);
    // The POSIX-typed twin of a UNC share.
    expect(isAllowedPython('//host/share/python3')).toBe(false);
  });

  it('rejects a relative path with directory components', async () => {
    const { isAllowedPython } = await loadModule();
    expect(isAllowedPython('./venv/bin/python3')).toBe(false);
    expect(isAllowedPython('subdir/python3')).toBe(false);
    expect(isAllowedPython('../../tmp/python3')).toBe(false);
  });

  it('still rejects a path whose basename is not a python interpreter', async () => {
    const { isAllowedPython } = await loadModule();
    expect(isAllowedPython('/usr/bin/bash')).toBe(false);
    expect(isAllowedPython('')).toBe(false);
    expect(isAllowedPython(null)).toBe(false);
  });

  it('accepts a Windows absolute interpreter path and still rejects UNC on win32', async () => {
    mockState.platform = 'win32';
    const { isAllowedPython } = await loadModule();
    expect(isAllowedPython('C:\\Users\\test\\venv\\Scripts\\python.exe')).toBe(true);
    expect(isAllowedPython('\\\\host\\share\\python.exe')).toBe(false);
  });
});

describe('probePythonArch', () => {
  beforeEach(resetState);

  it('returns the trimmed platform.machine() output', async () => {
    mockState.archByPath.set('/x/python3', 'arm64');
    const { probePythonArch } = await loadModule();
    await expect(probePythonArch('/x/python3')).resolves.toBe('arm64');
  });

  it('returns null when the subprocess errors', async () => {
    mockState.execShouldFail = true;
    const { probePythonArch } = await loadModule();
    await expect(probePythonArch('/missing/python3')).resolves.toBeNull();
  });
});

describe('detectPython on darwin/arm64', () => {
  beforeEach(resetState);

  it('prefers an arm64 candidate over an earlier-listed x86_64 candidate', async () => {
    // /opt/anaconda3 (index 4 in PYTHON_CANDIDATES) is listed before
    // /opt/homebrew (index 9). The arm64-preference branch must override
    // first-present-wins so mlx wheels load correctly.
    mockState.presentPaths.add('/opt/anaconda3/bin/python3');
    mockState.presentPaths.add('/opt/homebrew/bin/python3');
    mockState.archByPath.set('/opt/anaconda3/bin/python3', 'x86_64');
    mockState.archByPath.set('/opt/homebrew/bin/python3', 'arm64');
    const { detectPython } = await loadModule();
    await expect(detectPython()).resolves.toBe('/opt/homebrew/bin/python3');
  });

  it('returns the sole present candidate without paying the arch-probe cost', async () => {
    // The `present.length > 1` guard skips the parallel probe when there is
    // nothing to choose between.
    mockState.presentPaths.add('/opt/anaconda3/bin/python3');
    mockState.archByPath.set('/opt/anaconda3/bin/python3', 'x86_64');
    const { detectPython } = await loadModule();
    await expect(detectPython()).resolves.toBe('/opt/anaconda3/bin/python3');
  });

  it('falls back to the first present candidate when no candidate is arm64', async () => {
    mockState.presentPaths.add('/opt/anaconda3/bin/python3');
    mockState.presentPaths.add('/usr/local/bin/python3');
    mockState.archByPath.set('/opt/anaconda3/bin/python3', 'x86_64');
    mockState.archByPath.set('/usr/local/bin/python3', 'x86_64');
    const { detectPython } = await loadModule();
    await expect(detectPython()).resolves.toBe('/opt/anaconda3/bin/python3');
  });

  it('still prefers Homebrew arm64 when Node reports x64 on Apple Silicon', async () => {
    mockState.arch = 'x64';
    mockState.appleSiliconHardware = true;
    mockState.presentPaths.add('/opt/anaconda3/bin/python3');
    mockState.presentPaths.add('/opt/homebrew/bin/python3');
    mockState.archByPath.set('/opt/anaconda3/bin/python3', 'x86_64');
    mockState.archByPath.set('/opt/homebrew/bin/python3', 'arm64');
    const { detectPython, hostIsAppleSilicon, HOST_ARCH } = await loadModule();
    expect(HOST_ARCH).toBe('x86_64');
    expect(hostIsAppleSilicon()).toBe(true);
    await expect(detectPython()).resolves.toBe('/opt/homebrew/bin/python3');
  });

  it('keeps first-present order on an Intel Mac', async () => {
    mockState.arch = 'x64';
    mockState.presentPaths.add('/opt/anaconda3/bin/python3');
    mockState.presentPaths.add('/opt/homebrew/bin/python3');
    mockState.archByPath.set('/opt/anaconda3/bin/python3', 'x86_64');
    mockState.archByPath.set('/opt/homebrew/bin/python3', 'arm64');
    const { detectPython, hostIsAppleSilicon } = await loadModule();
    expect(hostIsAppleSilicon()).toBe(false);
    await expect(detectPython()).resolves.toBe('/opt/anaconda3/bin/python3');
  });
});

describe('detectPythonSync', () => {
  beforeEach(resetState);

  it('returns the first present candidate without probing arch', async () => {
    mockState.presentPaths.add('/opt/anaconda3/bin/python3');
    mockState.presentPaths.add('/opt/homebrew/bin/python3');
    const { detectPythonSync } = await loadModule();
    expect(detectPythonSync()).toBe('/opt/anaconda3/bin/python3');
  });

  it('falls back to PATH when no candidate path exists — a scoop / chocolatey / custom-dir install still counts', async () => {
    mockState.platform = 'win32';
    mockState.pathPython = 'C:/tools/python311/python.exe';
    const { detectPythonSync } = await loadModule();
    expect(detectPythonSync()).toBe('C:/tools/python311/python.exe');
  });

  it('rejects the WindowsApps alias — it opens the Microsoft Store instead of building a venv', async () => {
    mockState.platform = 'win32';
    mockState.pathPython = 'C:\\Users\\example\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe';
    const { detectPythonSync } = await loadModule();
    expect(detectPythonSync()).toBeNull();
  });

  it('returns null when there is no Python anywhere', async () => {
    const { detectPythonSync } = await loadModule();
    expect(detectPythonSync()).toBeNull();
  });
});

describe('detectArm64Python', () => {
  beforeEach(resetState);

  it('returns null on non-darwin', async () => {
    mockState.platform = 'linux';
    mockState.presentPaths.add('/usr/bin/python3');
    mockState.archByPath.set('/usr/bin/python3', 'arm64');
    const { detectArm64Python } = await loadModule();
    await expect(detectArm64Python()).resolves.toBeNull();
  });

  it('returns null on Intel macs', async () => {
    mockState.arch = 'x64';
    mockState.presentPaths.add('/usr/local/bin/python3');
    mockState.archByPath.set('/usr/local/bin/python3', 'x86_64');
    const { detectArm64Python } = await loadModule();
    await expect(detectArm64Python()).resolves.toBeNull();
  });

  it('finds Homebrew arm64 when Node reports x64 on Apple Silicon', async () => {
    mockState.arch = 'x64';
    mockState.appleSiliconHardware = true;
    mockState.presentPaths.add('/opt/anaconda3/bin/python3');
    mockState.presentPaths.add('/opt/homebrew/bin/python3');
    mockState.archByPath.set('/opt/anaconda3/bin/python3', 'x86_64');
    mockState.archByPath.set('/opt/homebrew/bin/python3', 'arm64');
    const { detectArm64Python } = await loadModule();
    await expect(detectArm64Python()).resolves.toBe('/opt/homebrew/bin/python3');
  });

  it('returns null when no present candidate reports arm64', async () => {
    mockState.presentPaths.add('/opt/anaconda3/bin/python3');
    mockState.archByPath.set('/opt/anaconda3/bin/python3', 'x86_64');
    const { detectArm64Python } = await loadModule();
    await expect(detectArm64Python()).resolves.toBeNull();
  });

  it('returns the first arm64 candidate by PYTHON_CANDIDATES order', async () => {
    mockState.presentPaths.add('/opt/anaconda3/bin/python3');
    mockState.presentPaths.add('/opt/homebrew/bin/python3');
    mockState.presentPaths.add('/usr/local/bin/python3');
    mockState.archByPath.set('/opt/anaconda3/bin/python3', 'x86_64');
    mockState.archByPath.set('/opt/homebrew/bin/python3', 'arm64');
    mockState.archByPath.set('/usr/local/bin/python3', 'arm64');
    const { detectArm64Python } = await loadModule();
    await expect(detectArm64Python()).resolves.toBe('/opt/homebrew/bin/python3');
  });
});

describe('detectVenvBasePythonSync', () => {
  beforeEach(resetState);

  const WIN_UV = 'C:/Users/example/AppData/Roaming/uv/python';

  it('prefers a uv standalone build over conda — a conda-based venv cannot import torch', async () => {
    // Regression: on a box whose only listed Python was miniconda, every torch
    // venv the installer built died at `import torch` with
    // "WinError 1114 ... c10.dll initialization routine failed".
    mockState.platform = 'win32';
    mockState.homedir = 'C:/Users/example';
    mockState.uvPythonDirs = ['cpython-3.10-windows-x86_64-none'];
    mockState.presentPaths.add(`${WIN_UV}/cpython-3.10-windows-x86_64-none/python.exe`);
    mockState.presentPaths.add('C:/Users/example/miniconda3/python.exe');
    const { detectVenvBasePythonSync, detectPythonSync } = await loadModule();
    expect(posixPath(detectVenvBasePythonSync())).toBe(`${WIN_UV}/cpython-3.10-windows-x86_64-none/python.exe`);
    // ...and the pip-target picker is deliberately unchanged: uv Pythons are
    // PEP 668 externally-managed, so installPackages must not be sent there.
    expect(posixPath(detectPythonSync())).toBe('C:/Users/example/miniconda3/python.exe');
  });

  it('prefers the newest uv version, and 3.9 does not beat 3.10', async () => {
    mockState.platform = 'win32';
    mockState.homedir = 'C:/Users/example';
    mockState.uvPythonDirs = [
      'cpython-3.9.21-windows-x86_64-none',
      'cpython-3.13.12-windows-x86_64-none',
      'cpython-3.10.19-windows-x86_64-none',
    ];
    for (const d of mockState.uvPythonDirs) mockState.presentPaths.add(`${WIN_UV}/${d}/python.exe`);
    const { detectVenvBasePythonSync } = await loadModule();
    expect(posixPath(detectVenvBasePythonSync())).toContain('cpython-3.13.12');
  });

  it('never bases a venv on a uv pre-release build, whose final-ABI wheels crash at import', async () => {
    mockState.platform = 'win32';
    mockState.homedir = 'C:/Users/example';
    mockState.uvPythonDirs = [
      'cpython-3.13.2-windows-x86_64-none',
      'cpython-3.14.0a5-windows-x86_64-none',
      'cpython-3.14.0b2-windows-x86_64-none',
      'cpython-3.14.0rc1-windows-x86_64-none',
    ];
    for (const d of mockState.uvPythonDirs) mockState.presentPaths.add(`${WIN_UV}/${d}/python.exe`);
    const { detectVenvBasePythonSync, venvBaseCandidatesSync } = await loadModule();
    expect(posixPath(detectVenvBasePythonSync())).toContain('cpython-3.13.2');
    expect(venvBaseCandidatesSync().map(posixPath).filter((p) => p.includes('cpython-3.14'))).toEqual([]);
  });

  it('still prefers a stable release of the newest minor version over an older one', async () => {
    mockState.platform = 'win32';
    mockState.homedir = 'C:/Users/example';
    mockState.uvPythonDirs = [
      'cpython-3.13.2-windows-x86_64-none',
      'cpython-3.14.1-windows-x86_64-none',
      'cpython-3.14.0a5-windows-x86_64-none',
    ];
    for (const d of mockState.uvPythonDirs) mockState.presentPaths.add(`${WIN_UV}/${d}/python.exe`);
    const { detectVenvBasePythonSync } = await loadModule();
    expect(posixPath(detectVenvBasePythonSync())).toContain('cpython-3.14.1');
  });

  it('ignores non-cpython entries under the uv root and falls through to python.org', async () => {
    mockState.platform = 'win32';
    mockState.homedir = 'C:/Users/example';
    mockState.uvPythonDirs = ['.temp', 'pypy-3.10-windows-x86_64-none'];
    mockState.presentPaths.add('C:/Users/example/AppData/Local/Programs/Python/Python312/python.exe');
    mockState.presentPaths.add('C:/Users/example/miniconda3/python.exe');
    const { detectVenvBasePythonSync } = await loadModule();
    expect(posixPath(detectVenvBasePythonSync()))
      .toBe('C:/Users/example/AppData/Local/Programs/Python/Python312/python.exe');
  });

  it('falls back to the pip-target answer when no standalone build exists — a conda venv beats no venv', async () => {
    mockState.platform = 'win32';
    mockState.homedir = 'C:/Users/example';
    mockState.uvPythonDirs = null; // uv not installed: readdir throws
    mockState.presentPaths.add('C:/Users/example/miniconda3/python.exe');
    const { detectVenvBasePythonSync } = await loadModule();
    expect(posixPath(detectVenvBasePythonSync())).toBe('C:/Users/example/miniconda3/python.exe');
  });

  it('finds uv under its Linux install root too', async () => {
    mockState.platform = 'linux';
    mockState.homedir = '/home/example';
    mockState.uvPythonDirs = ['cpython-3.12.8-linux-x86_64-gnu'];
    mockState.presentPaths.add('/home/example/.local/share/uv/python/cpython-3.12.8-linux-x86_64-gnu/bin/python3');
    mockState.presentPaths.add('/opt/miniconda3/bin/python3');
    const { detectVenvBasePythonSync } = await loadModule();
    expect(posixPath(detectVenvBasePythonSync()))
      .toBe('/home/example/.local/share/uv/python/cpython-3.12.8-linux-x86_64-gnu/bin/python3');
  });

  it('returns null when there is no Python at all', async () => {
    const { detectVenvBasePythonSync } = await loadModule();
    expect(detectVenvBasePythonSync()).toBeNull();
  });

  it('never picks PortOS\'s own image-gen venv as a venv-creation base when a system Python is also present (#5980)', async () => {
    // Regression: PYTHON_CANDIDATES ranks `data/python/venv` first because it's
    // the best PIP TARGET (non-externally-managed) — but building a *second*
    // venv from an already-provisioned venv is what broke on some Homebrew
    // point-release upgrades. An app-managed venv present alongside a system
    // Python must not win.
    mockState.presentPaths.add('/data/python/venv/bin/python3');
    mockState.presentPaths.add('/opt/homebrew/bin/python3');
    const { detectVenvBasePythonSync, detectPythonSync } = await loadModule();
    expect(posixPath(detectVenvBasePythonSync())).toBe('/opt/homebrew/bin/python3');
    // detectPythonSync (the pip-target picker) is unchanged: it still prefers
    // the app-managed venv for installing packages.
    expect(posixPath(detectPythonSync())).toBe('/data/python/venv/bin/python3');
  });

  it('excludes all three app-managed venvs, not just the image-gen one', async () => {
    mockState.presentPaths.add('/Users/test/.portos/venv/bin/python3');
    mockState.presentPaths.add('/Users/test/.pixie-forge/venv/bin/python3');
    mockState.presentPaths.add('/usr/bin/python3');
    const { detectVenvBasePythonSync } = await loadModule();
    expect(posixPath(detectVenvBasePythonSync())).toBe('/usr/bin/python3');
  });

  it('falls back to an app-managed venv only when nothing non-app-managed exists anywhere', async () => {
    mockState.presentPaths.add('/data/python/venv/bin/python3');
    const { detectVenvBasePythonSync } = await loadModule();
    expect(posixPath(detectVenvBasePythonSync())).toBe('/data/python/venv/bin/python3');
  });
});

describe('venvBaseCandidatesSync', () => {
  beforeEach(resetState);

  it('orders standalone builds first, excludes app-managed venvs, and lists every present fallback for retry', async () => {
    mockState.presentPaths.add('/data/python/venv/bin/python3');
    mockState.presentPaths.add('/opt/miniconda3/bin/python3');
    mockState.presentPaths.add('/opt/homebrew/bin/python3');
    const { venvBaseCandidatesSync } = await loadModule();
    expect(venvBaseCandidatesSync()).toEqual(['/opt/miniconda3/bin/python3', '/opt/homebrew/bin/python3']);
  });

  it('returns an empty list when only app-managed venvs exist', async () => {
    mockState.presentPaths.add('/data/python/venv/bin/python3');
    mockState.presentPaths.add('/Users/test/.portos/venv/bin/python3');
    const { venvBaseCandidatesSync } = await loadModule();
    expect(venvBaseCandidatesSync()).toEqual([]);
  });
});

describe('isFlux2VenvHealthy', () => {
  beforeEach(resetState);
  afterEach(() => vi.useRealTimers());

  it('re-probes after a short TTL instead of caching a failure forever', async () => {
    mockState.presentPaths.add('/Users/test/.portos/venv-flux2/bin/python3');
    mockState.fluxImportShouldFail = true;
    vi.useFakeTimers();
    const { isFlux2VenvHealthy } = await loadModule();

    await expect(isFlux2VenvHealthy()).resolves.toBe(false);
    expect(mockState.fluxImportCalls).toBe(1);

    // The package now imports fine (e.g. the user finished installing it by
    // hand), but the cached negative result must not re-probe immediately.
    mockState.fluxImportShouldFail = false;
    await expect(isFlux2VenvHealthy()).resolves.toBe(false);
    expect(mockState.fluxImportCalls).toBe(1);

    // Once the negative-result TTL elapses, the next call re-probes and picks
    // up the fixed state without requiring a server restart.
    await vi.advanceTimersByTimeAsync(60_001);
    await expect(isFlux2VenvHealthy()).resolves.toBe(true);
    expect(mockState.fluxImportCalls).toBe(2);
  });

  it('keeps selected-pipeline readiness separate and refreshes it after runtime repair', async () => {
    mockState.presentPaths.add('/Users/test/.portos/venv-flux2/bin/python3');
    mockState.missingPipeline = 'QwenImage21Pipeline';
    const { isFlux2VenvHealthy, invalidateFlux2Health } = await loadModule();
    await expect(isFlux2VenvHealthy()).resolves.toBe(true);
    await expect(isFlux2VenvHealthy('QwenImage21Pipeline')).resolves.toBe(false);
    await expect(isFlux2VenvHealthy()).resolves.toBe(true);
    mockState.missingPipeline = null;
    invalidateFlux2Health();
    await expect(isFlux2VenvHealthy('QwenImage21Pipeline')).resolves.toBe(true);
  });

  it('reports the install as unsatisfied when a verified pipeline class is missing', async () => {
    // The bug this pins: the installer's readiness GATE probed only the base
    // FLUX.2 pipeline, so a venv whose diffusers predates QwenImage21Pipeline
    // answered the Install button with "already installed — nothing to do"
    // while the per-model banner said the runtime was unavailable.
    mockState.presentPaths.add('/Users/test/.portos/venv-flux2/bin/python3');
    mockState.missingPipeline = 'QwenImage21Pipeline';
    const { isFlux2InstallSatisfied, isFlux2VenvHealthy } = await loadModule();
    await expect(isFlux2VenvHealthy()).resolves.toBe(true);
    await expect(isFlux2InstallSatisfied()).resolves.toBe(false);
  });

  it('reports the install as unsatisfied without the reference-editing pipeline, though single images work', async () => {
    mockState.presentPaths.add('/Users/test/.portos/venv-flux2/bin/python3');
    mockState.missingPipeline = 'Flux2KleinKVPipeline';
    const { isFlux2InstallSatisfied, isFlux2VenvHealthy } = await loadModule();
    await expect(isFlux2VenvHealthy()).resolves.toBe(true);
    await expect(isFlux2InstallSatisfied()).resolves.toBe(false);
  });

  it('also requires the selected model pipeline class the verify stage does not cover', async () => {
    mockState.presentPaths.add('/Users/test/.portos/venv-flux2/bin/python3');
    mockState.missingPipeline = 'ErnieImagePipeline';
    const { isFlux2InstallSatisfied } = await loadModule();
    await expect(isFlux2InstallSatisfied()).resolves.toBe(true);
    await expect(isFlux2InstallSatisfied('ErnieImagePipeline')).resolves.toBe(false);
  });

  it('caches a healthy result indefinitely', async () => {
    mockState.presentPaths.add('/Users/test/.portos/venv-flux2/bin/python3');
    vi.useFakeTimers();
    const { isFlux2VenvHealthy } = await loadModule();

    await expect(isFlux2VenvHealthy()).resolves.toBe(true);
    mockState.fluxImportShouldFail = true; // must not matter — already cached true
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await expect(isFlux2VenvHealthy()).resolves.toBe(true);
    expect(mockState.fluxImportCalls).toBe(1);
  });
});

describe('classifyVenvBases', () => {
  beforeEach(resetState);

  it('splits candidates on the MIN_VENV_PYTHON floor, keeping the ranked order', async () => {
    mockState.presentPaths.add('/opt/anaconda3/bin/python3');
    mockState.presentPaths.add('/opt/homebrew/bin/python3');
    mockState.presentPaths.add('/usr/bin/python3');
    mockState.versionByPath.set('/opt/anaconda3/bin/python3', '3.8.5');
    mockState.versionByPath.set('/opt/homebrew/bin/python3', '3.12.7');
    mockState.versionByPath.set('/usr/bin/python3', '3.9.6');

    const { classifyVenvBases } = await loadModule();
    const { supported, rejected } = await classifyVenvBases();

    expect(supported.map(posixPath)).toEqual(['/opt/homebrew/bin/python3']);
    expect(rejected.map(({ path, version }) => `${posixPath(path)} ${version}`))
      .toEqual(['/opt/anaconda3/bin/python3 3.8.5', '/usr/bin/python3 3.9.6']);
  });

  it('rejects an interpreter whose version probe fails — "can\'t tell" is not "new enough"', async () => {
    mockState.presentPaths.add('/opt/homebrew/bin/python3');
    mockState.versionByPath.set('/opt/homebrew/bin/python3', null);

    const { classifyVenvBases } = await loadModule();
    const { supported, rejected } = await classifyVenvBases();

    expect(supported).toEqual([]);
    expect(rejected).toEqual([{ path: '/opt/homebrew/bin/python3', version: 'unknown' }]);
  });
});

// No platform resolves packages at install time: the in-app FLUX.2 install
// runs the hash-pinned lock through the setup script, not pip.
describe.each(['darwin', 'linux', 'win32'])('installFlux2Venv on %s installs from the hash-pinned lock', (platform) => {
  beforeEach(() => {
    resetState();
    mockState.platform = platform;
  });

  const run = async () => {
    const events = [];
    const mod = await loadModule();
    const { promise } = mod.installFlux2Venv((ev) => events.push(ev));
    return { result: await promise, events };
  };

  it('runs INSTALL_FLUX2=1 setup-image-video.sh and spawns no pip or venv step itself', async () => {
    mockState.scriptOutput = ['Syncing the hash-pinned FLUX.2 runtime'];
    const venvPython = platform === 'win32'
      ? '/Users/test/.portos/venv-flux2/Scripts/python.exe'
      : '/Users/test/.portos/venv-flux2/bin/python3';
    mockState.presentPaths.add(venvPython);

    const { result, events } = await run();

    expect(result.ok).toBe(true);
    expect(posixPath(result.pythonPath)).toBe(venvPython);
    expect(mockState.scriptRuns).toEqual([{ INSTALL_FLUX2: '1' }]);
    expect(mockState.spawnCalls).toEqual([]);
    expect(mockState.venvCalls).toEqual([]);
    expect(events).toContainEqual({ type: 'log', message: 'Syncing the hash-pinned FLUX.2 runtime' });
    expect(events.at(-1).type).toBe('complete');
  });

  it('reports a failed installer as a terminal error frame instead of complete', async () => {
    mockState.scriptExit = 42;

    const { result, events } = await run();

    expect(result).toEqual({ ok: false, stage: 'install' });
    expect(events.find((ev) => ev.type === 'error').message).toContain('code 42');
    expect(events.some((ev) => ev.type === 'complete')).toBe(false);
  });
});

describe('isMuscriptorRuntimeReady', () => {
  beforeEach(resetState);

  // A venv left on an older pin imports fine; readiness must still fail so the
  // in-app installer is offered.
  it('is ready only when the installed version matches the pin', async () => {
    mockState.presentPaths.add('/Users/test/.portos/venv-muscriptor/bin/python3');
    const { isMuscriptorRuntimeReady } = await loadModule();
    mockState.installedMuscriptor = '0.2.1';
    expect(await isMuscriptorRuntimeReady()).toBe(false);
    mockState.installedMuscriptor = '0.4.0';
    expect(await isMuscriptorRuntimeReady()).toBe(true);
  });
});

describe('createVenv', () => {
  beforeEach(resetState);

  it.each(['ENOENT', 'EACCES'])('maps %s to 400 INVALID_BASE_PYTHON', async (code) => {
    const { createVenv } = await loadModule();
    mockState.venvExecError = Object.assign(new Error(`spawn /missing/python3 ${code}`), { code });

    await expect(createVenv('/missing/python3', '/data/python/venv')).rejects.toMatchObject({
      name: 'ServerError',
      status: 400,
      code: 'INVALID_BASE_PYTHON',
      message: 'Base Python interpreter was not found or is not executable.',
    });
  });

  it.each([
    ['killed: true', { killed: true, signal: null }],
    ['signal: SIGTERM', { killed: false, signal: 'SIGTERM' }],
    ['code: ETIMEDOUT', { code: 'ETIMEDOUT' }],
  ])('maps timeout (%s) to 504 VENV_CREATE_TIMEOUT', async (_label, fields) => {
    const { createVenv } = await loadModule();
    mockState.venvExecError = Object.assign(new Error('Command timed out'), fields);

    await expect(createVenv('/usr/bin/python3', '/data/python/venv')).rejects.toMatchObject({
      name: 'ServerError',
      status: 504,
      code: 'VENV_CREATE_TIMEOUT',
      message: 'Creating the Python virtual environment timed out.',
    });
  });

  it('maps non-zero exit codes to 502 VENV_CREATE_FAILED with a string code and bounded single-line stderr hint', async () => {
    const { createVenv } = await loadModule();
    const longNoise = 'x'.repeat(350);
    mockState.venvExecError = Object.assign(new Error('Command failed'), {
      code: 1,
      stderr: `  Error: ensurepip is not\n  available\n  ${longNoise}  `,
    });

    const err = await createVenv('/usr/bin/python3', '/data/python/venv').catch((e) => e);
    expect(err).toMatchObject({
      name: 'ServerError',
      status: 502,
      code: 'VENV_CREATE_FAILED',
    });
    expect(typeof err.code).toBe('string');
    expect(err.message).toMatch(/^Creating the Python virtual environment failed: Error: ensurepip is not available/);
    expect(err.message).not.toContain('\n');
    expect(err.message.length).toBeLessThanOrEqual('Creating the Python virtual environment failed: '.length + 300);
  });

  it('maps missing post-creation interpreter to 502 VENV_CREATE_FAILED', async () => {
    const { createVenv } = await loadModule();
    mockState.venvSkipInterpreter = true;

    await expect(createVenv('/usr/bin/python3', '/data/python/venv')).rejects.toMatchObject({
      name: 'ServerError',
      status: 502,
      code: 'VENV_CREATE_FAILED',
      message: expect.stringContaining('interpreter missing'),
    });
  });
});

describe('venv resolvers', () => {
  beforeEach(resetState);

  const VENV_RESOLVER_CASES = [
    ['venv-flux2', 'FLUX2_VENV_DEFAULT', 'resolveFlux2Python'],
    ['venv-musicgen', 'MUSICGEN_VENV_DEFAULT', 'resolveMusicgenPython'],
    ['venv-audioldm2', 'AUDIOLDM2_VENV_DEFAULT', 'resolveAudioldm2Python'],
    ['venv-acestep', 'ACESTEP_VENV_DEFAULT', 'resolveAcestepPython'],
    ['venv-acestep15', 'ACESTEP15_VENV_DEFAULT', 'resolveAcestep15Python'],
    ['venv-minimax-music3', 'MINIMAX_MUSIC3_VENV_DEFAULT', 'resolveMinimaxMusic3Python'],
    ['venv-minimax-music3-mlx', 'MINIMAX_MUSIC3_MLX_VENV_DEFAULT', 'resolveMinimaxMusic3MlxPython'],
    ['venv-muscriptor', 'MUSCRIPTOR_VENV_DEFAULT', 'resolveMuscriptorPython'],
  ];

  it.each(VENV_RESOLVER_CASES)(
    'prefers ~/.portos/%s over PATHS.data/python/%s and falls back when absent',
    async (venvName, defaultExport, resolverExport) => {
      const homeBin = `/Users/test/.portos/${venvName}/bin/python3`;
      const dataBin = `/data/python/${venvName}/bin/python3`;
      const mod = await loadModule();

      expect(posixPath(mod[defaultExport])).toBe(homeBin);
      expect(mod[resolverExport]()).toBeNull();

      mockState.presentPaths.add(dataBin);
      expect(posixPath(mod[resolverExport]())).toBe(dataBin);

      // Reload to verify fresh preference order when both candidates exist.
      mockState.presentPaths.add(homeBin);
      const freshMod = await loadModule();
      expect(posixPath(freshMod[resolverExport]())).toBe(homeBin);
    },
  );

  it('uses Windows Scripts/python.exe paths across all resolvers including MINIMAX_MUSIC3_MLX and MFLUX', async () => {
    mockState.platform = 'win32';
    mockState.homedir = 'C:/Users/example';

    const mod = await loadModule();
    for (const [venvName, defaultExport, resolverExport] of VENV_RESOLVER_CASES) {
      const homeBin = `C:/Users/example/.portos/${venvName}/Scripts/python.exe`;
      const dataBin = `/data/python/${venvName}/Scripts/python.exe`;

      expect(posixPath(mod[defaultExport])).toBe(homeBin);
      mockState.presentPaths.add(dataBin);
      expect(posixPath(mod[resolverExport]())).toBe(dataBin);
    }

    // MFLUX candidates are exposed through NUMPY_PYTHON_RESOLVERS right after resolveFlux2Python.
    const mfluxCandidates = mod.NUMPY_PYTHON_RESOLVERS.slice(1, 3).map((fn) => posixPath(fn()));
    expect(mfluxCandidates).toEqual([
      'C:/Users/example/.portos/venv-mflux/Scripts/python.exe',
      '/data/python/venv-mflux/Scripts/python.exe',
    ]);
  });

  it('re-validates cached hits and falls back to the next candidate or null when a binary disappears', async () => {
    const homeBin = '/Users/test/.portos/venv-musicgen/bin/python3';
    const dataBin = '/data/python/venv-musicgen/bin/python3';
    mockState.presentPaths.add(homeBin);
    mockState.presentPaths.add(dataBin);

    const { resolveMusicgenPython } = await loadModule();
    expect(posixPath(resolveMusicgenPython())).toBe(homeBin);

    // Deleting the cached ~/.portos binary falls through to PATHS.data/python.
    mockState.presentPaths.delete(homeBin);
    expect(posixPath(resolveMusicgenPython())).toBe(dataBin);

    // Deleting the fallback binary returns null.
    mockState.presentPaths.delete(dataBin);
    expect(resolveMusicgenPython()).toBeNull();
  });

  it('invalidates cached FLUX2 path via invalidateFlux2Health()', async () => {
    const homeBin = '/Users/test/.portos/venv-flux2/bin/python3';
    const dataBin = '/data/python/venv-flux2/bin/python3';
    mockState.presentPaths.add(dataBin);

    const { resolveFlux2Python, invalidateFlux2Health } = await loadModule();
    expect(posixPath(resolveFlux2Python())).toBe(dataBin);

    // Higher-priority ~/.portos binary appears, but the cached data/python hit stays until invalidated.
    mockState.presentPaths.add(homeBin);
    expect(posixPath(resolveFlux2Python())).toBe(dataBin);

    invalidateFlux2Health();
    expect(posixPath(resolveFlux2Python())).toBe(homeBin);
  });

  it('invalidates cached MUSCRIPTOR path via invalidateMuscriptorPython()', async () => {
    const homeBin = '/Users/test/.portos/venv-muscriptor/bin/python3';
    const dataBin = '/data/python/venv-muscriptor/bin/python3';
    mockState.presentPaths.add(dataBin);

    const { resolveMuscriptorPython, invalidateMuscriptorPython } = await loadModule();
    expect(posixPath(resolveMuscriptorPython())).toBe(dataBin);

    // Higher-priority ~/.portos binary appears, but the cached data/python hit stays until invalidated.
    mockState.presentPaths.add(homeBin);
    expect(posixPath(resolveMuscriptorPython())).toBe(dataBin);

    invalidateMuscriptorPython();
    expect(posixPath(resolveMuscriptorPython())).toBe(homeBin);
  });
});
