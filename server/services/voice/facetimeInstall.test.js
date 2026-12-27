import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  installFaceTimeHelper, ownedBlackHoleDrivers, reconcileFaceTimeSoftware, uninstallFaceTimeSoftware,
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
    expect(args.at(-1)).toMatch(/facetime-ax-v4\..+\.tmp$/);
  });

  it('creates a voice home that does not exist yet', async () => {
    const home = join(tempDir(), '.portos', 'voice');
    mock.onRun = compiles;
    expect(await installFaceTimeHelper({ home, platform: 'darwin' })).toMatchObject({ success: true });
    expect(existsSync(facetimeHelperFile(home))).toBe(true);
  });

  it('refuses a voice home that is a link', async () => {
    const root = tempDir();
    const target = join(root, 'elsewhere');
    mkdirSync(target);
    symlinkSync(target, join(root, 'voice'));
    expect(await installFaceTimeHelper({ home: join(root, 'voice'), platform: 'darwin' })).toMatchObject({ success: false, error: expect.stringContaining('is a link') });
    expect(mock.runs).toEqual([]);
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

const DRIVER_2CH = '/Library/Audio/Plug-Ins/HAL/BlackHole2ch.driver';
const DRIVER_16CH = '/Library/Audio/Plug-Ins/HAL/BlackHole16ch.driver';

/** A simulated system: `present` drivers exist; the admin dialog installs the packages it is given. */
function fakeMac(home, { present = [], installs = (pkgs) => pkgs, result = { success: true } } = {}) {
  const drivers = new Set(present);
  for (const cask of ['blackhole-2ch', 'blackhole-16ch']) {
    mock.cache[cask] = join(home, `${cask} with space.pkg`);
    writeFileSync(mock.cache[cask], 'pkg');
  }
  const admin = vi.fn(async (_script, pkgs) => {
    for (const pkg of installs(pkgs)) drivers.add(pkg.includes('16ch') ? DRIVER_16CH : DRIVER_2CH);
    return result;
  });
  return { admin, exists: (path) => drivers.has(path), drivers };
}

describe('call audio install', () => {
  it('downloads with Homebrew and installs both packages through one admin dialog, passing paths as argv', async () => {
    const home = tempDir();
    const mac = fakeMac(home);
    expect(await installCallAudio({ home, brew: '/example/brew', ...mac })).toMatchObject({ success: true });
    expect(mock.runs[0]).toMatchObject({ cmd: '/example/brew', args: ['fetch', '--cask', 'blackhole-2ch', 'blackhole-16ch'] });
    const [script, argv] = mac.admin.mock.calls[0];
    expect(argv).toEqual([mock.cache['blackhole-2ch'], mock.cache['blackhole-16ch']]);
    expect(script).toBe('"/usr/sbin/installer -pkg " & quoted form of item 1 of argv & " -target /" & " && " & "/usr/sbin/installer -pkg " & quoted form of item 2 of argv & " -target /"');
    expect(ownedBlackHoleDrivers(home)).toEqual([DRIVER_2CH, DRIVER_16CH]);
  });

  it('runs the admin dialog through osascript with the script as AppleScript and the paths as argv', async () => {
    const home = tempDir();
    const mac = fakeMac(home);
    await installCallAudio({ home, brew: '/example/brew', exists: mac.exists });
    const admin = mock.runs.find(({ cmd }) => cmd === '/usr/bin/osascript');
    expect(admin.args.slice(-2)).toEqual([mock.cache['blackhole-2ch'], mock.cache['blackhole-16ch']]);
    expect(admin.args.slice(0, -2).join(' ')).toContain('with administrator privileges');
    expect(admin.args.slice(0, -2).join(' ')).not.toContain('with space');
  });

  it('installs and claims only the missing device, leaving a pre-existing one alone', async () => {
    const home = tempDir();
    const mac = fakeMac(home, { present: [DRIVER_2CH] });
    expect(await installCallAudio({ home, brew: '/example/brew', ...mac })).toMatchObject({ success: true });
    expect(mock.runs[0].args).toEqual(['fetch', '--cask', 'blackhole-16ch']);
    expect(mac.admin.mock.calls[0][1]).toEqual([mock.cache['blackhole-16ch']]);
    expect(ownedBlackHoleDrivers(home)).toEqual([DRIVER_16CH]);

    const admin = vi.fn(async () => ({ success: true }));
    await uninstallFaceTimeSoftware({ home, admin });
    expect(admin.mock.calls[0][1]).toEqual([DRIVER_16CH]);
  });

  it('creates a missing voice home before the admin dialog, so a first-run install is recorded', async () => {
    const root = tempDir();
    const home = join(root, '.portos', 'voice');
    const mac = fakeMac(root);
    expect(await installCallAudio({ home, brew: '/example/brew', ...mac })).toMatchObject({ success: true });
    expect(ownedBlackHoleDrivers(home)).toEqual([DRIVER_2CH, DRIVER_16CH]);
  });

  it('refuses a linked voice home before downloading or asking for the password', async () => {
    const root = tempDir();
    mkdirSync(join(root, 'elsewhere'));
    symlinkSync(join(root, 'elsewhere'), join(root, 'voice'));
    const mac = fakeMac(root);
    expect(await installCallAudio({ home: join(root, 'voice'), brew: '/example/brew', ...mac })).toMatchObject({ success: false, error: expect.stringContaining('is a link') });
    expect(mock.runs).toEqual([]);
    expect(mac.admin).not.toHaveBeenCalled();
  });

  it('records the device a partial install added and reports the failure', async () => {
    const home = tempDir();
    const mac = fakeMac(home, { installs: (pkgs) => pkgs.slice(0, 1), result: { success: false, error: 'installer failed' } });
    expect(await installCallAudio({ home, brew: '/example/brew', ...mac })).toEqual({ success: false, error: 'installer failed' });
    expect(ownedBlackHoleDrivers(home)).toEqual([DRIVER_2CH]);
  });

  it('does nothing when both devices are already there', async () => {
    const home = tempDir();
    const mac = fakeMac(home, { present: [DRIVER_2CH, DRIVER_16CH] });
    expect(await installCallAudio({ home, brew: '/example/brew', ...mac })).toMatchObject({ success: true, note: 'is already installed' });
    expect(mock.runs).toEqual([]);
    expect(mac.admin).not.toHaveBeenCalled();
    expect(existsSync(blackHoleMarkerFile(home))).toBe(false);
  });

  it('names a cancelled password dialog and records no ownership', async () => {
    const home = tempDir();
    const mac = fakeMac(home);
    mock.runResult = (cmd) => (cmd === '/usr/bin/osascript' ? { success: false, error: 'execution error: User canceled. (-128)' } : { success: true });
    expect(await installCallAudio({ home, brew: '/example/brew', exists: mac.exists })).toEqual({ success: false, error: 'The macOS password dialog was cancelled.' });
    expect(existsSync(blackHoleMarkerFile(home))).toBe(false);
  });

  it('refuses without Homebrew and when the download left no package', async () => {
    const none = () => false;
    expect(await installCallAudio({ home: tempDir(), brew: null, exists: none })).toMatchObject({ success: false, error: expect.stringContaining('Homebrew') });
    expect(await installCallAudio({ home: tempDir(), brew: '/example/brew', exists: none })).toMatchObject({ success: false, error: expect.stringContaining('installer package') });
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

  it('removes superseded helpers, both when the new one is installed and when the feature is removed', async () => {
    const home = tempDir();
    const superseded = ['facetime-ax', 'facetime-ax-v2', 'facetime-ax-v3'].map((name) => join(home, name));
    const writeSuperseded = () => superseded.forEach((path) => writeFileSync(path, 'binary'));

    writeSuperseded();
    mock.onRun = compiles;
    await installFaceTimeHelper({ home, platform: 'darwin' });
    expect(superseded.filter(existsSync)).toEqual([]);

    rmSync(facetimeHelperFile(home));
    writeSuperseded();
    __resetFaceTimeInstallState({ home, platform: 'darwin' });
    expect(await reconcileFaceTimeSoftware({ io: null, enabled: false })).toMatchObject({ started: true });
    await settled();
    expect(superseded.filter(existsSync)).toEqual([]);
  });

  it('ignores a marker that names no known driver', async () => {
    const home = tempDir();
    writeFileSync(blackHoleMarkerFile(home), JSON.stringify({ drivers: ['/System/Library/Other.driver'] }));
    expect(ownedBlackHoleDrivers(home)).toEqual([]);
    writeFileSync(blackHoleMarkerFile(home), 'not json');
    const admin = vi.fn();
    await uninstallFaceTimeSoftware({ home, admin });
    expect(admin).not.toHaveBeenCalled();
  });

  it('removes the BlackHole devices PortOS installed through the admin dialog, and keeps the marker when that fails', async () => {
    const home = tempDir();
    writeFileSync(blackHoleMarkerFile(home), JSON.stringify({ drivers: [DRIVER_2CH, DRIVER_16CH] }));
    const refused = vi.fn(async () => ({ success: false, error: 'The macOS password dialog was cancelled.' }));
    expect(await uninstallFaceTimeSoftware({ home, admin: refused })).toMatchObject({ success: false, error: expect.stringContaining('BlackHole was kept') });
    expect(ownedBlackHoleDrivers(home)).toEqual([DRIVER_2CH, DRIVER_16CH]);
    const admin = vi.fn(async () => ({ success: true }));
    expect(await uninstallFaceTimeSoftware({ home, admin })).toMatchObject({ success: true, note: 'removed BlackHole' });
    expect(admin.mock.calls[0]).toEqual([
      '"/bin/rm -rf " & quoted form of item 1 of argv & " " & quoted form of item 2 of argv & " && /bin/launchctl kickstart -k system/com.apple.audio.coreaudiod"',
      [DRIVER_2CH, DRIVER_16CH], expect.any(Function),
    ]);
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
