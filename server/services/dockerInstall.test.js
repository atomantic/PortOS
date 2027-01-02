/**
 * Installing and removing PortOS's own Docker. PATH lookups and every spawn are mocked: nothing is installed.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pinPlatform } from '../lib/testHelper.js';

const mocks = vi.hoisted(() => ({ commands: new Set(), bufferedSpawn: vi.fn(), stream: vi.fn(), resolveEngine: vi.fn(), home: '/example/home', packages: new Set() }));
vi.mock('node:os', async (importOriginal) => ({ ...await importOriginal(), homedir: () => mocks.home }));
vi.mock('../lib/processEnv.js', async (importOriginal) => ({
  ...await importOriginal(),
  softwareInstallerEnv: () => ({ PATH: '/example/bin' }),
  findCommandOnPath: (name) => (mocks.commands.has(name) ? `/example/bin/${name}` : null),
}));
// Homebrew's real folders are outside the mocked PATH; a Mac running this suite has commands there.
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, existsSync: (path) => !/^\/(opt\/homebrew|usr\/local)\/bin\//.test(path) && fs.existsSync(path) };
});
vi.mock('../lib/bufferedSpawn.js', () => ({ bufferedSpawn: mocks.bufferedSpawn }));
vi.mock('../lib/streamingSpawn.js', () => ({ runStreamingCommand: mocks.stream }));
vi.mock('./softwareHistory.js', () => ({ recordSoftwareMaintenance: vi.fn() }));
vi.mock('./socketIo.js', () => ({ emitToOperators: vi.fn() }));
vi.mock('./dockerEngine.js', () => ({ resolveDockerEngine: mocks.resolveEngine }));

const { dockerInstallActivity, dockerInstallJobs, ensureDockerInstalled, getDockerInstallStatus, installDocker, reconcileDockerInstall, uninstallDocker } = await import('./dockerInstall.js');
const { dockerInstallRecordFile, readDockerInstallRecord } = await import('../lib/dockerInstallRecord.js');

const READY = { state: 'ready', ready: true, message: 'Ready.', engine: { serverVersion: '29.1.0' } };
const MISSING = { state: 'docker-missing', ready: false, message: 'Docker is not installed.' };
const COMMANDS = { colima: 'colima', docker: 'docker', lima: 'limactl' };
const streamed = () => mocks.stream.mock.calls.map(([cmd, args]) => [cmd.split('/').at(-1), ...args]);

/** What the engine holds when a removal looks: one list per docker command, and the Colima profiles. */
let engine;
let restorePlatform = () => {};
const onPlatform = (value) => { restorePlatform(); restorePlatform = pinPlatform(value); };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.home = mkdtempSync(join(tmpdir(), 'docker-install-'));
  mocks.commands.clear();
  mocks.commands.add('brew');
  mocks.packages.clear();
  mocks.resolveEngine.mockReset().mockResolvedValue(READY).mockResolvedValueOnce(MISSING);
  engine = { ps: '', volume: 'portos-contained-work-1\n', image: 'node:<none>\n', profiles: [] };
  mocks.stream.mockImplementation(async (cmd, args) => {
    if (args[0] === 'install' && cmd.endsWith('brew')) for (const name of args.slice(1)) { mocks.commands.add(COMMANDS[name]); mocks.packages.add(name); }
    if (args.includes('apt-get') && args.includes('install')) mocks.packages.add('docker.io');
    if (args[0] === 'start' && !engine.profiles.includes('portos')) engine.profiles.push('portos');
    return { success: true };
  });
  mocks.bufferedSpawn.mockImplementation(async (cmd, args) => {
    if (args.includes('--versions')) return { success: mocks.packages.has(args.at(-1)), code: mocks.packages.has(args.at(-1)) ? 0 : 1, stdout: '' };
    if (cmd === 'dpkg-query') return { success: true, code: 0, stdout: mocks.packages.has(args.at(-1)) ? 'install ok installed' : 'unknown ok not-installed' };
    if (args[0] === 'list') return { success: true, stdout: engine.profiles.map((name) => JSON.stringify({ name })).join('\n') };
    const kind = args.find((arg) => ['ps', 'volume', 'image'].includes(arg));
    return kind && engine[kind] === null ? { success: false } : { success: true, stdout: engine[kind] ?? '' };
  });
  onPlatform('darwin');
});
afterEach(() => {
  restorePlatform();
  rmSync(mocks.home, { recursive: true, force: true });
});

describe('installDocker', () => {
  it('installs what is missing with Homebrew and starts its own virtual machine with the folders a run mounts', async () => {
    mocks.commands.add('docker');
    expect(await installDocker()).toEqual({ success: true, version: '29.1.0' });
    const [install, start] = streamed();
    expect(install).toEqual(['brew', 'install', 'colima', 'lima']);
    expect(start.slice(0, 3)).toEqual(['colima', 'start', 'portos']);
    expect(start).toEqual(expect.arrayContaining([`${mocks.home}:w`]));
    // The docker command was here already, so a removal leaves it.
    expect(readDockerInstallRecord()).toEqual({ manager: 'brew', packages: ['colima', 'lima'], vm: true });
  });

  it('records what a failed install still added', async () => {
    mocks.stream.mockImplementation(async () => { mocks.packages.add('colima'); return { success: false, error: 'no space' }; });
    expect(await installDocker()).toEqual({ success: false, error: 'Docker could not be installed: no space' });
    expect(readDockerInstallRecord().packages).toEqual(['colima']);
  });

  it('uses the distribution package on Linux, and says what blocks it', async () => {
    onPlatform('linux');
    mocks.commands.clear();
    expect(await installDocker()).toMatchObject({ success: false, error: expect.stringContaining('package manager') });
    mocks.commands.add('apt-get');
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    expect(await getDockerInstallStatus()).toMatchObject({ canInstall: false, blockedReason: expect.stringContaining('sudo password') });
    mocks.commands.add('sudo');
    mocks.resolveEngine.mockReset().mockResolvedValue({ state: 'docker-stopped', ready: false, message: 'permission denied' }).mockResolvedValueOnce(MISSING);
    expect(await installDocker()).toMatchObject({ success: false, error: expect.stringContaining('Restart this computer') });
    expect(streamed().map((call) => call.slice(0, 4).join(' '))).toEqual(['sudo -n apt-get update', 'sudo -n apt-get install', 'sudo -n systemctl enable', 'sudo -n usermod -aG']);
    expect(readDockerInstallRecord().packages).toEqual(['docker.io']);
    process.getuid.mockRestore();
  });

  it.each([
    [{ success: false, timedOut: true, code: null }],
    [{ success: false, code: 2, stderr: 'Package database unavailable' }],
  ])('claims neither a virtual machine its start did not create nor a package the manager answered %j about', async (noAnswer) => {
    const answer = mocks.bufferedSpawn.getMockImplementation();
    const asked = new Set();
    mocks.bufferedSpawn.mockImplementation(async (cmd, args) => {
      if (args.at(-1) === 'docker' && args.includes('--versions') && !asked.has('docker')) { asked.add('docker'); return noAnswer; }
      return answer(cmd, args);
    });
    const stream = mocks.stream.getMockImplementation();
    mocks.stream.mockImplementation(async (cmd, args) => (args[0] === 'start' ? { success: false, error: 'no network' } : stream(cmd, args)));
    expect(await installDocker()).toMatchObject({ success: false, error: expect.stringContaining('no network') });
    expect(readDockerInstallRecord()).toEqual({ manager: 'brew', packages: ['colima', 'lima'], vm: false });
    // Someone then creates their own under that name.
    engine.profiles = ['portos'];
    mocks.stream.mockClear();
    expect((await uninstallDocker()).note).toMatch(/^was kept: /);
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('claims nothing that was here before', async () => {
    // Every command present, and someone else's virtual machine under the same name.
    for (const command of Object.values(COMMANDS)) mocks.commands.add(command);
    engine.profiles = ['portos'];
    expect(await installDocker()).toMatchObject({ success: false, error: expect.stringContaining('did not create') });
    // An install pressed again once Docker runs, and a package whose command was merely unlinked.
    expect(await installDocker()).toEqual({ success: true, note: 'is already installed' });
    mocks.commands.delete('docker');
    mocks.packages.add('docker');
    mocks.resolveEngine.mockResolvedValueOnce(MISSING);
    await installDocker();
    expect(readDockerInstallRecord()).toBe(null);
    await uninstallDocker();
    expect(streamed()).toEqual([['brew', 'install', 'docker']]);
  });
});

describe('uninstallDocker', () => {
  it('removes its virtual machine and only the packages it added', async () => {
    mocks.commands.add('docker');
    await installDocker();
    mocks.stream.mockClear();
    expect(await uninstallDocker()).toEqual({ success: true, note: 'was removed' });
    expect(streamed()).toEqual([['colima', 'delete', 'portos', '--force', '--data'], ['brew', 'uninstall', '--formula', 'colima', 'lima']]);
    expect(existsSync(dockerInstallRecordFile())).toBe(false);
  });

  it('removes the packages when the virtual machine was never created', async () => {
    await installDocker();
    mocks.stream.mockClear();
    engine.profiles = [];
    expect(await uninstallDocker()).toEqual({ success: true, note: 'was removed' });
    expect(streamed()).toEqual([['brew', 'uninstall', '--formula', 'colima', 'docker', 'lima']]);
  });

  it.each([
    ['a container', { ps: 'abc123\n' }],
    ['another volume', { volume: 'portos-contained-work-1\nexample-data\n' }],
    ['another image', { image: 'node:<none>\nnode:24\n' }],
    ['another virtual machine', { profiles: ['default', 'portos'] }],
    ['an engine it cannot read', { ps: null }],
  ])('keeps Docker when it finds %s', async (_name, state) => {
    await installDocker();
    mocks.stream.mockClear();
    Object.assign(engine, state);
    expect(await uninstallDocker()).toMatchObject({ success: true, note: expect.stringMatching(/^was kept: /) });
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(readDockerInstallRecord()).not.toBe(null);
  });

  it('never touches a Docker it did not install', async () => {
    mocks.commands.add('docker');
    await reconcileDockerInstall({ enabled: false });
    expect(await uninstallDocker()).toEqual({ success: true, note: 'was not installed by PortOS' });
    expect(mocks.stream).not.toHaveBeenCalled();
  });
});

describe('ensureDockerInstalled', () => {
  it('shares one install between callers and reports it while it runs', async () => {
    let finish;
    const started = new Promise((resolve) => {
      mocks.stream.mockImplementationOnce(() => { resolve(); return new Promise((done) => { finish = done; }); });
    });
    const waiting = [ensureDockerInstalled(), ensureDockerInstalled()];
    await started;
    expect(dockerInstallActivity()).toMatch(/installing Docker/);
    mocks.commands.add('colima');
    for (const name of ['colima', 'docker', 'lima']) mocks.packages.add(name);
    finish({ success: true });
    expect(await Promise.all(waiting)).toEqual([{ success: true, version: '29.1.0' }, { success: true, version: '29.1.0' }]);
    expect(streamed().filter(([cmd]) => cmd === 'brew')).toHaveLength(1);
    expect(dockerInstallActivity()).toBe(null);
  });

  it('starts nothing where PortOS cannot install', async () => {
    mocks.commands.clear();
    expect(await ensureDockerInstalled()).toMatchObject({ success: false, error: expect.stringContaining('Homebrew') });
    expect(dockerInstallJobs.status().job).toBe(null);
  });

  it('follows the feature: on installs a missing Docker, off removes it', async () => {
    mocks.resolveEngine.mockResolvedValueOnce(MISSING);
    await reconcileDockerInstall({ enabled: true });
    await vi.waitFor(() => expect(readDockerInstallRecord()).not.toBe(null));
    await vi.waitFor(() => expect(dockerInstallActivity()).toBe(null));
    await reconcileDockerInstall({ enabled: false });
    await vi.waitFor(() => expect(dockerInstallJobs.status().lastJob?.kind).toBe('docker-uninstall'));
    expect(readDockerInstallRecord()).toBe(null);
  });
});
