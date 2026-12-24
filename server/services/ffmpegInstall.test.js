/**
 * The four states of the FFmpeg Software row and its install run. FFmpeg
 * discovery, PATH lookups and every spawn are mocked: nothing is installed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pinPlatform } from '../lib/testHelper.js';

const mocks = vi.hoisted(() => ({
  findFfmpeg: vi.fn(), resetFfmpegCache: vi.fn(), commands: new Set(),
  bufferedSpawn: vi.fn(), runStreamingCommand: vi.fn(), record: vi.fn(),
}));
vi.mock('../lib/ffmpeg.js', () => ({ findFfmpeg: mocks.findFfmpeg, resetFfmpegCache: mocks.resetFfmpegCache }));
vi.mock('../../scripts/ensure-ffmpeg.js', async (importOriginal) => ({
  ...await importOriginal(), commandExists: (name) => mocks.commands.has(name),
}));
vi.mock('../lib/bufferedSpawn.js', () => ({ bufferedSpawn: mocks.bufferedSpawn }));
vi.mock('../lib/streamingSpawn.js', () => ({ runStreamingCommand: mocks.runStreamingCommand }));
vi.mock('./softwareHistory.js', () => ({ recordSoftwareMaintenance: mocks.record }));
vi.mock('./socketIo.js', () => ({ emitToOperatorsOn: vi.fn() }));

const { getFfmpegStatus, installFfmpeg, startFfmpegInstall, ffmpegJobs, getLastFfmpegInstallProbe } = await import('./ffmpegInstall.js');

const getuid = process.getuid;
let restorePlatform = () => {};
const onPlatform = (value) => {
  restorePlatform();
  restorePlatform = pinPlatform(value);
  process.getuid = () => 501;
};
const version = { success: true, stdout: 'ffmpeg version 8.0.1 Copyright (c) the FFmpeg developers\n' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.commands.clear();
  mocks.findFfmpeg.mockResolvedValue(null);
  mocks.bufferedSpawn.mockResolvedValue(version);
  mocks.runStreamingCommand.mockResolvedValue({ success: true });
  onPlatform('darwin');
});
afterEach(() => {
  restorePlatform();
  process.getuid = getuid;
});

describe('getFfmpegStatus', () => {
  it('reports an installed FFmpeg with its version', async () => {
    mocks.findFfmpeg.mockResolvedValue('/example/bin/ffmpeg');
    expect(await getFfmpegStatus()).toEqual({ installed: true, version: '8.0.1', canInstall: false, blockedReason: null });
  });

  it('offers the install on macOS with Homebrew', async () => {
    mocks.commands.add('brew');
    expect(await getFfmpegStatus()).toMatchObject({ installed: false, canInstall: true, blockedReason: null });
  });

  it('offers the install on Windows with winget', async () => {
    onPlatform('win32');
    mocks.commands.add('winget');
    expect(await getFfmpegStatus()).toMatchObject({ installed: false, canInstall: true, blockedReason: null });
  });

  it.each([
    ['darwin', [], /Homebrew, which is not installed/],
    ['win32', [], /winget, which is not installed/],
    ['linux', ['sudo', 'apt-get'], /sudo needs a password/],
    ['linux', ['apt-get'], /without root or sudo/],
  ])('says why it cannot install on %s with %j', async (os, commands, reason) => {
    onPlatform(os);
    commands.forEach((name) => mocks.commands.add(name));
    mocks.bufferedSpawn.mockResolvedValue({ success: false });
    const status = await getFfmpegStatus();
    expect(status).toMatchObject({ installed: false, canInstall: false });
    expect(status.blockedReason).toMatch(reason);
  });

  it('offers the install on Linux with passwordless sudo', async () => {
    onPlatform('linux');
    mocks.commands.add('sudo').add('apt-get');
    mocks.bufferedSpawn.mockResolvedValue({ success: true });
    expect(await getFfmpegStatus()).toMatchObject({ canInstall: true });
  });
});

describe('installFfmpeg', () => {
  beforeEach(() => mocks.commands.add('brew'));

  it('runs the installer script unattended and succeeds only once FFmpeg is found', async () => {
    mocks.findFfmpeg.mockResolvedValueOnce(null).mockResolvedValue('/example/bin/ffmpeg');
    expect(await installFfmpeg()).toEqual({ success: true, version: '8.0.1' });
    const [, args] = mocks.runStreamingCommand.mock.calls[0];
    expect(args).toEqual([expect.stringMatching(/ensure-ffmpeg\.js$/), '--non-interactive']);
    expect(mocks.resetFfmpegCache).toHaveBeenCalledTimes(2);
    expect(getLastFfmpegInstallProbe().status.installed).toBe(true);
  });

  it('fails when the script exits cleanly but FFmpeg is still missing', async () => {
    const result = await installFfmpeg();
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('still missing') });
  });

  it('does not run the script where it cannot work', async () => {
    mocks.commands.clear();
    expect(await installFfmpeg()).toMatchObject({ success: false });
    expect(mocks.runStreamingCommand).not.toHaveBeenCalled();
  });

  it('records a failed job in the software history', async () => {
    startFfmpegInstall({ io: {} });
    await vi.waitFor(() => expect(ffmpegJobs.status().lastJob).not.toBeNull());
    expect(ffmpegJobs.status().lastJob.lines.at(-1)).toMatchObject({ event: 'error' });
    expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({
      component: 'ffmpeg', kind: 'ffmpeg-install', error: expect.stringContaining('still missing'),
    }));
  });
});
