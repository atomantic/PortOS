/**
 * The GitHub CLI Software row and its install run on each platform. PATH lookups and every spawn are
 * mocked: nothing is installed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pinPlatform } from '../lib/testHelper.js';

const mocks = vi.hoisted(() => ({ commands: new Set(), bufferedSpawn: vi.fn(), runStreamingCommand: vi.fn(), emit: vi.fn() }));
vi.mock('../lib/processEnv.js', () => ({
  softwareInstallerEnv: () => ({ PATH: '/example/bin' }),
  findCommandOnPath: (name) => (mocks.commands.has(name) ? `/example/bin/${name}` : null),
}));
vi.mock('../lib/bufferedSpawn.js', () => ({ bufferedSpawn: mocks.bufferedSpawn }));
vi.mock('../lib/streamingSpawn.js', () => ({ runStreamingCommand: mocks.runStreamingCommand }));
vi.mock('./softwareHistory.js', () => ({ recordSoftwareMaintenance: vi.fn() }));
vi.mock('./socketIo.js', () => ({ emitToOperatorsOn: mocks.emit }));

const { getGhCliStatus, getLastGhCliInstallProbe, ghCliInstallPlan, installGhCli, startGhCliInstall, ghCliJobs } = await import('./ghCliInstall.js');

let restorePlatform = () => {};
const onPlatform = (value) => { restorePlatform(); restorePlatform = pinPlatform(value); };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.commands.clear();
  mocks.bufferedSpawn.mockResolvedValue({ success: true, stdout: 'gh version 2.83.0 (2026-11-01)\n' });
  mocks.runStreamingCommand.mockResolvedValue({ success: true });
  onPlatform('darwin');
});
afterEach(() => restorePlatform());

describe('getGhCliStatus', () => {
  it('reports an installed gh with its version', async () => {
    mocks.commands.add('gh');
    expect(await getGhCliStatus()).toEqual({ installed: true, version: '2.83.0', canInstall: false, blockedReason: null });
  });

  it('offers the install on macOS with Homebrew and blocks without it', async () => {
    mocks.commands.add('brew');
    expect(await getGhCliStatus()).toMatchObject({ installed: false, canInstall: true });
    mocks.commands.clear();
    expect(await getGhCliStatus()).toMatchObject({ canInstall: false, blockedReason: expect.stringContaining('Homebrew') });
  });
});

describe('ghCliInstallPlan', () => {
  it('uses winget on Windows', async () => {
    mocks.commands.add('winget');
    const { commands } = await ghCliInstallPlan({ platform: 'win32' });
    expect(commands[0]).toEqual(expect.arrayContaining(['winget', 'install', '--id', 'GitHub.cli', '--disable-interactivity']));
  });

  it('runs the distribution package as root, through passwordless sudo otherwise', async () => {
    mocks.commands.add('dnf');
    expect(await ghCliInstallPlan({ platform: 'linux', isRoot: true })).toEqual({ commands: [['dnf', 'install', '-y', 'gh']] });
    mocks.commands.add('sudo');
    expect(await ghCliInstallPlan({ platform: 'linux', isRoot: false })).toEqual({ commands: [['sudo', '-n', 'dnf', 'install', '-y', 'gh']] });
    expect(mocks.bufferedSpawn).toHaveBeenCalledWith('sudo', ['-n', 'true'], expect.any(Object));
  });

  it('blocks when sudo needs a password', async () => {
    mocks.commands.add('apt-get').add('sudo');
    mocks.bufferedSpawn.mockResolvedValue({ success: false });
    expect(await ghCliInstallPlan({ platform: 'linux', isRoot: false })).toEqual({ blockedReason: expect.stringContaining('sudo password') });
  });
});

describe('installGhCli', () => {
  it('runs brew and succeeds once gh is found', async () => {
    mocks.commands.add('brew');
    mocks.runStreamingCommand.mockImplementation(async () => { mocks.commands.add('gh'); return { success: true }; });
    expect(await installGhCli()).toEqual({ success: true, version: '2.83.0' });
    expect(mocks.runStreamingCommand).toHaveBeenCalledWith('brew', ['install', 'gh'], expect.any(Function), expect.objectContaining({ inheritEnv: false }));
  });

  it('fails when gh is still missing after the run', async () => {
    mocks.commands.add('brew');
    expect(await installGhCli()).toMatchObject({ success: false, error: expect.stringContaining('still missing') });
  });

  it('reports the package manager failure', async () => {
    mocks.commands.add('brew');
    mocks.runStreamingCommand.mockResolvedValue({ success: false, error: 'exit 1' });
    expect(await installGhCli()).toEqual({ success: false, error: 'brew could not install the GitHub CLI: exit 1' });
  });

  it('asks for a restart on Windows when the new PATH is not visible yet', async () => {
    onPlatform('win32');
    mocks.commands.add('winget');
    expect(await installGhCli()).toMatchObject({ success: true, note: expect.stringContaining('Restart PortOS') });
  });
});

describe('startGhCliInstall', () => {
  it('streams the outcome on software:gh', async () => {
    mocks.commands.add('brew');
    mocks.runStreamingCommand.mockImplementation(async () => { mocks.commands.add('gh'); return { success: true }; });
    const job = startGhCliInstall({ io: {} });
    expect(job.started).toBe(true);
    await vi.waitFor(() => expect(ghCliJobs.status()?.running ?? false).toBe(false));
    await vi.waitFor(() => expect(mocks.emit).toHaveBeenCalledWith({}, 'software:gh', expect.objectContaining({ event: 'complete' })));
    await vi.waitFor(() => expect(getLastGhCliInstallProbe()?.status).toMatchObject({ installed: true, version: '2.83.0' }));
  });
});
