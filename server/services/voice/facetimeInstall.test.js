import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ runs: [], spawns: [], runResult: { success: true }, onRun: null, cache: {}, clt: true }));

vi.mock('../../lib/streamingSpawn.js', () => ({
  runStreamingCommand: vi.fn(async (cmd, args, onLine, options) => {
    mock.runs.push({ cmd, args, options });
    mock.onRun?.(cmd, args);
    onLine('step output');
    return typeof mock.runResult === 'function' ? mock.runResult(cmd, args) : mock.runResult;
  }),
}));
vi.mock('../../lib/bufferedSpawn.js', () => ({
  bufferedSpawn: vi.fn(async (cmd, args) => {
    mock.spawns.push([cmd, ...args]);
    if (cmd === '/usr/bin/xcode-select') return { success: args[0] === '-p' ? mock.clt : true };
    if (args[0] === '--cache') return { success: true, stdout: `${mock.cache[args[2]] ?? ''}\n` };
    return { success: false };
  }),
}));
vi.mock('../softwareHistory.js', () => ({ recordSoftwareMaintenance: vi.fn(async () => {}) }));
vi.mock('../socketIo.js', () => ({ emitToOperatorsOn: vi.fn() }));

const {
  __resetFaceTimeInstallState, blackHoleMarkerFile, facetimeHelperFile, facetimeSoftwareJobs, installCallAudio,
  installFaceTimeHelper, reconcileFaceTimeSoftware, uninstallFaceTimeSoftware,
} = await import('./facetimeInstall.js');

const roots = [];
const tempDir = () => {
  const root = mkdtempSync(join(tmpdir(), 'portos-facetime-'));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  Object.assign(mock, { runs: [], spawns: [], runResult: { success: true }, onRun: null, cache: {}, clt: true });
  __resetFaceTimeInstallState();
});

// swiftc "compiles" by writing the -o target.
const compiles = (cmd, args) => {
  if (cmd === '/usr/bin/swiftc') writeFileSync(args[args.indexOf('-o') + 1], 'binary');
};

const settled = () => vi.waitFor(() => expect(facetimeSoftwareJobs.status().job).toBeNull());

describe('FaceTime helper install', () => {
  it('compiles beside the target and renames it into place', async () => {
    const home = tempDir();
    mock.onRun = compiles;
    const result = await installFaceTimeHelper({ home, platform: 'darwin' });
    expect(result).toMatchObject({ success: true });
    expect(existsSync(facetimeHelperFile(home))).toBe(true);
    const [{ args }] = mock.runs;
    expect(args.at(-1)).toMatch(/facetime-ax-v2\..+\.tmp$/);
  });

  it('leaves no helper behind when the compile fails', async () => {
    const home = tempDir();
    mock.onRun = compiles;
    mock.runResult = { success: false, error: 'exit 1' };
    expect(await installFaceTimeHelper({ home, platform: 'darwin' })).toMatchObject({ success: false, error: expect.stringContaining('did not compile') });
    expect(existsSync(facetimeHelperFile(home))).toBe(false);
    expect(mock.runs).toHaveLength(1);
  });

  it("opens Apple's Command Line Tools installer when swiftc is only the stub", async () => {
    mock.clt = false;
    const result = await installFaceTimeHelper({ home: tempDir(), platform: 'darwin' });
    expect(result).toMatchObject({ success: false, code: 'COMMAND_LINE_TOOLS_INSTALLING' });
    expect(mock.spawns).toContainEqual(['/usr/bin/xcode-select', '--install']);
    expect(mock.runs).toEqual([]);
  });

  it('refuses off macOS without running anything', async () => {
    expect(await installFaceTimeHelper({ home: tempDir(), platform: 'linux' })).toMatchObject({ success: false });
    expect(mock.runs).toEqual([]);
  });
});

describe('call audio install', () => {
  it('downloads with Homebrew and installs both packages through the macOS admin dialog, passing paths as argv', async () => {
    const home = tempDir();
    for (const cask of ['blackhole-2ch', 'blackhole-16ch']) {
      mock.cache[cask] = join(home, `${cask} with space.pkg`);
      writeFileSync(mock.cache[cask], 'pkg');
    }
    const result = await installCallAudio({ home, brew: '/example/brew' });
    expect(result).toMatchObject({ success: true });
    expect(mock.runs[0]).toMatchObject({ cmd: '/example/brew', args: ['fetch', '--cask', 'blackhole-2ch', 'blackhole-16ch'] });
    const admin = mock.runs[1];
    expect(admin.cmd).toBe('/usr/bin/osascript');
    expect(admin.args.slice(-2)).toEqual([mock.cache['blackhole-2ch'], mock.cache['blackhole-16ch']]);
    expect(admin.args.join(' ')).toContain('with administrator privileges');
    expect(admin.args.slice(0, -2).join(' ')).not.toContain('with space');
    expect(existsSync(blackHoleMarkerFile(home))).toBe(true);
  });

  it('names a cancelled password dialog and records no ownership', async () => {
    const home = tempDir();
    for (const cask of ['blackhole-2ch', 'blackhole-16ch']) {
      mock.cache[cask] = join(home, `${cask}.pkg`);
      writeFileSync(mock.cache[cask], 'pkg');
    }
    mock.runResult = (cmd) => (cmd === '/usr/bin/osascript' ? { success: false, error: 'execution error: User canceled. (-128)' } : { success: true });
    expect(await installCallAudio({ home, brew: '/example/brew' })).toEqual({ success: false, error: 'The macOS password dialog was cancelled.' });
    expect(existsSync(blackHoleMarkerFile(home))).toBe(false);
  });

  it('refuses without Homebrew and when the download left no package', async () => {
    expect(await installCallAudio({ home: tempDir(), brew: null })).toMatchObject({ success: false, error: expect.stringContaining('Homebrew') });
    expect(await installCallAudio({ home: tempDir(), brew: '/example/brew' })).toMatchObject({ success: false, error: expect.stringContaining('installer package') });
    expect(mock.runs.some(({ cmd }) => cmd === '/usr/bin/osascript')).toBe(false);
  });
});

describe('FaceTime software removal', () => {
  it('removes the helper and leaves BlackHole alone when PortOS did not install it', async () => {
    const home = tempDir();
    writeFileSync(facetimeHelperFile(home), 'binary');
    const admin = vi.fn();
    expect(await uninstallFaceTimeSoftware({ home, admin })).toMatchObject({ success: true, note: 'removed the FaceTime helper' });
    expect(existsSync(facetimeHelperFile(home))).toBe(false);
    expect(admin).not.toHaveBeenCalled();
  });

  it('removes BlackHole PortOS installed through the admin dialog, and keeps the marker when that fails', async () => {
    const home = tempDir();
    writeFileSync(blackHoleMarkerFile(home), '{}');
    const refused = vi.fn(async () => ({ success: false, error: 'The macOS password dialog was cancelled.' }));
    expect(await uninstallFaceTimeSoftware({ home, admin: refused })).toMatchObject({ success: false, error: expect.stringContaining('BlackHole was kept') });
    expect(existsSync(blackHoleMarkerFile(home))).toBe(true);
    const admin = vi.fn(async () => ({ success: true }));
    expect(await uninstallFaceTimeSoftware({ home, admin })).toMatchObject({ success: true, note: 'removed BlackHole' });
    expect(admin.mock.calls[0][1]).toEqual(['/Library/Audio/Plug-Ins/HAL/BlackHole2ch.driver', '/Library/Audio/Plug-Ins/HAL/BlackHole16ch.driver']);
    expect(existsSync(blackHoleMarkerFile(home))).toBe(false);
  });
});

describe('FaceTime feature toggle', () => {
  it('compiles the helper when turned on and removes it when turned off', async () => {
    const home = tempDir();
    __resetFaceTimeInstallState({ home, platform: 'darwin' });
    mock.onRun = compiles;
    expect(await reconcileFaceTimeSoftware({ io: null, enabled: true })).toMatchObject({ started: true });
    await settled();
    expect(existsSync(facetimeHelperFile(home))).toBe(true);
    expect(await reconcileFaceTimeSoftware({ io: null, enabled: true })).toBeNull();
    expect(await reconcileFaceTimeSoftware({ io: null, enabled: false })).toMatchObject({ started: true });
    await settled();
    expect(existsSync(facetimeHelperFile(home))).toBe(false);
  });

  it('lets the latest toggle win over a job still running', async () => {
    const home = tempDir();
    __resetFaceTimeInstallState({ home, platform: 'darwin' });
    const release = Promise.withResolvers();
    mock.runResult = async (cmd, args) => {
      await release.promise;
      compiles(cmd, args);
      return { success: true };
    };
    await reconcileFaceTimeSoftware({ io: null, enabled: true });
    await vi.waitFor(() => expect(mock.runs).toHaveLength(1));
    expect(await reconcileFaceTimeSoftware({ io: null, enabled: false })).toBeNull();
    release.resolve();
    await vi.waitFor(() => expect(facetimeSoftwareJobs.status().lastJob?.kind).toBe('facetime-uninstall'));
    await settled();
    expect(existsSync(facetimeHelperFile(home))).toBe(false);
  });

  it('starts nothing off macOS', async () => {
    __resetFaceTimeInstallState({ home: tempDir(), platform: 'linux' });
    expect(await reconcileFaceTimeSoftware({ io: null, enabled: true })).toBeNull();
  });
});
