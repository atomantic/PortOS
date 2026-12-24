import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';

// The manager reaches settings through a dynamic `import('./settings.js')` for
// both the saved launch line and the idle window. Backing it with an in-memory
// store keeps the launch-line round-trip (start → persist → status) assertable
// without the suite reading or writing an install's real settings file.
const settingsStore = vi.hoisted(() => ({ current: {} }));
vi.mock('./settings.js', () => ({
  getSettings: async () => settingsStore.current,
  updateSettingsWith: async (mutate) => {
    settingsStore.current = await mutate(settingsStore.current);
    return settingsStore.current;
  },
}));

import {
  getSlotstreamServerStatus,
  startSlotstreamServer,
  stopSlotstreamServer,
  installSlotstream,
  uninstallSlotstream,
  _resetSlotstreamServerStateForTests,
  ensureSlotstreamRunning,
  isSlotstreamProvider,
  slotstreamCachedModelIds,
  SLOTSTREAM_APP,
  SLOTSTREAM_RELEASE_REPO,
  SLOTSTREAM_RELEASE_TAG,
  SLOTSTREAM_RELEASE_TARGETS,
} from './slotstreamServerManager.js';
import { removeSlotstreamModel } from './slotstreamModelManager.js';
import * as processEnv from '../lib/processEnv.js';
import * as platform from '../lib/platform.js';
import * as openAiModelsProbe from '../lib/openAiModelsProbe.js';
import * as slotstreamModels from '../lib/slotstreamModels.js';
import * as pm2Module from './pm2.js';
import * as commandExistsModule from '../lib/commandExists.js';
import * as downloadPreflight from '../lib/downloadPreflight.js';
import * as streamingSpawn from '../lib/streamingSpawn.js';
import { PORTS } from '../lib/ports.js';

const BINARY = '/opt/homebrew/bin/slotstream';
const cachedModel = (id) => ({ id, path: `/tmp/${id}` });
const FAST_TIMING = {
  startupWait: 50,
  startupPoll: 0,
  relaunchReadyTimeout: 30,
  relaunchPoll: 0,
};
const resetForTest = (overrides = {}) => {
  _resetSlotstreamServerStateForTests({ ...FAST_TIMING, ...overrides });
};

describe('slotstreamServerManager', () => {
  async function fixtureInstall() {
    const bin = join(testLogDir, '.slotstream', 'bin');
    const binary = join(bin, 'slotstream');
    const checkpoint = join(testLogDir, '.slotstream', 'models', 'checkpoint');
    vi.spyOn(slotstreamModels, 'slotstreamBinDir').mockReturnValue(bin);
    await mkdir(bin, { recursive: true });
    await mkdir(dirname(checkpoint), { recursive: true });
    await writeFile(binary, 'runtime', { mode: 0o755 });
    await writeFile(checkpoint, 'weights');
    return { bin, binary, checkpoint };
  }

  it('removes only the release binary and keeps weights and launch settings', async () => {
    const { binary, checkpoint } = await fixtureInstall();
    settingsStore.current = { localLlm: { slotstream: { port: 12980, model: 'checkpoint' } } };
    const saved = structuredClone(settingsStore.current);
    await expect(getSlotstreamServerStatus()).resolves.toMatchObject({ canUninstall: true });
    await expect(uninstallSlotstream()).resolves.toMatchObject({ success: true });
    await expect(lstat(binary)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(checkpoint, 'utf8')).toBe('weights');
    expect(settingsStore.current).toEqual(saved);
    expect(execPm2Calls).toEqual([]);
  });

  it('refuses to remove the binary when a launch or an external listener is active', async () => {
    const { binary } = await fixtureInstall();
    pm2Module.getAppStatusStrict.mockResolvedValueOnce({ status: 'launching' });
    await expect(uninstallSlotstream()).rejects.toMatchObject({ code: 'SLOTSTREAM_IN_USE' });
    platform.isPortInUse.mockResolvedValue(true);
    await expect(uninstallSlotstream()).rejects.toMatchObject({ code: 'SLOTSTREAM_IN_USE' });
    expect(await readFile(binary, 'utf8')).toBe('runtime');
    expect(execPm2Calls).toEqual([]);
  });

  it('refuses external installs and symlinked install directories', async () => {
    const { bin, binary, checkpoint } = await fixtureInstall();
    const outside = join(testLogDir, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'slotstream'), 'external');
    await rm(bin, { recursive: true });
    await expect(uninstallSlotstream()).rejects.toMatchObject({ code: 'SLOTSTREAM_NOT_MANAGED' });
    await symlink(outside, bin, 'dir');
    await expect(uninstallSlotstream()).rejects.toMatchObject({ code: 'SLOTSTREAM_NOT_MANAGED' });
    expect(await readFile(binary, 'utf8')).toBe('external');
    expect(await readFile(checkpoint, 'utf8')).toBe('weights');
  });

  let pm2State = null;
  let execPm2Calls = [];
  let testLogDir = null;

  beforeEach(async () => {
    testLogDir = await mkdtemp(join(tmpdir(), 'portos-slotstream-test-'));
    resetForTest({
      logFiles: {
        stdout: join(testLogDir, 'portos-slotstream-out.log'),
        stderr: join(testLogDir, 'portos-slotstream-error.log'),
      },
    });
    vi.restoreAllMocks();
    pm2State = null;
    execPm2Calls = [];
    settingsStore.current = {};

    vi.spyOn(platform, 'isPortInUse').mockResolvedValue(false);
    vi.spyOn(openAiModelsProbe, 'probeOpenAiModels')
      .mockImplementation(async () => ({ reachable: pm2State?.status === 'online' }));
    vi.spyOn(platform, 'isAppleSilicon').mockReturnValue(true);
    vi.spyOn(pm2Module, 'getSavedProcessNames').mockResolvedValue([]);
    vi.spyOn(slotstreamModels, 'listSlotstreamCachedModels').mockResolvedValue({
      models: [cachedModel('qwen-moe')],
      error: null,
    });

    vi.spyOn(pm2Module, 'execPm2').mockImplementation(async (args) => {
      execPm2Calls.push(args);
      if (args[0] === 'start') {
        const nameIdx = args.indexOf('--name');
        const dashIdx = args.indexOf('--');
        pm2State = {
          name: nameIdx !== -1 ? args[nameIdx + 1] : args[1],
          status: 'online',
          pid: 4242,
          args: dashIdx !== -1 ? args.slice(dashIdx + 1) : [],
        };
      }
      if (args[0] === 'delete') pm2State = null;
      return { stdout: '', stderr: '' };
    });
    vi.spyOn(pm2Module, 'getAppStatusStrict').mockImplementation(async (name) => (
      pm2State && pm2State.name === name ? pm2State : { name, status: 'not_found', pm2_env: null }
    ));
    vi.spyOn(pm2Module, 'clearJlistCache').mockImplementation(() => {});
  });

  afterEach(async () => {
    _resetSlotstreamServerStateForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(testLogDir, { recursive: true, force: true });
    testLogDir = null;
  });

  it('reports checkpoint sizes and link metadata without exposing cache or target paths', async () => {
    slotstreamModels.listSlotstreamCachedModels.mockRestore();
    const cacheDir = join(testLogDir, 'models');
    const external = join(testLogDir, 'external');
    const native = join(cacheDir, 'native');
    const incomplete = join(cacheDir, 'incomplete');
    vi.stubEnv('SLOTSTREAM_MODEL_DIR', cacheDir);
    settingsStore.current = { localLlm: { slotstream: { launch: { model: external } } } };
    for (const dir of [native, external, incomplete]) await mkdir(dir, { recursive: true });
    await writeFile(join(native, 'config.json'), '{}');
    await writeFile(join(native, 'model.safetensors'), 'weights');
    await writeFile(join(external, 'config.json'), '{}');
    await symlink(join(native, 'model.safetensors'), join(external, 'model.safetensors'), 'file');
    await writeFile(join(incomplete, slotstreamModels.SLOTSTREAM_INCOMPLETE_MARKER), 'partial');
    await symlink(external, join(cacheDir, 'linked'), 'dir');

    const status = await getSlotstreamServerStatus({ includeLogs: false });
    expect(status.cacheDir).toBe('~/.slotstream/models');
    expect(status.cachedModels).toEqual(expect.arrayContaining(['native', 'linked']));
    expect(status.cachedModels).not.toContain('incomplete');
    expect(status.cachedModelRows).toEqual(expect.arrayContaining([
      { id: 'native', sizeBytes: 9, linked: false },
      { id: 'linked', sizeBytes: 9, linked: true },
      { id: 'incomplete', sizeBytes: 7, linked: false },
    ]));
    expect(JSON.stringify(status)).not.toContain(testLogDir);
  });

  it('keeps active weights and unlinks an unused external checkpoint without deleting it', async () => {
    const cacheDir = join(testLogDir, 'models');
    const external = join(testLogDir, 'external');
    const native = join(cacheDir, 'native');
    const active = join(cacheDir, 'active');
    for (const dir of [external, native, active]) await mkdir(dir, { recursive: true });
    await writeFile(join(external, 'model.safetensors'), 'external weights');
    await writeFile(join(active, 'model.safetensors'), 'active weights');
    const linked = join(cacheDir, 'linked');
    await symlink(external, linked, 'dir');
    pm2State = { name: SLOTSTREAM_APP, status: 'online', args: ['serve', '--model', 'active'] };

    await expect(removeSlotstreamModel('active', { cacheDir })).rejects.toMatchObject({ status: 409 });
    await expect(readFile(join(active, 'model.safetensors'), 'utf8')).resolves.toBe('active weights');
    await expect(removeSlotstreamModel('native', { cacheDir })).resolves.toEqual({ success: true, model: 'native' });
    await expect(lstat(native)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(removeSlotstreamModel('linked', { cacheDir })).resolves.toEqual({ success: true, model: 'linked' });
    await expect(lstat(linked)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(external, 'model.safetensors'), 'utf8')).resolves.toBe('external weights');
  });

  it('preserves a directory used through a managed link and refuses removal while an external port is in use', async () => {
    const cacheDir = join(testLogDir, 'models');
    const native = join(cacheDir, 'native');
    await mkdir(native, { recursive: true });
    await symlink(native, join(cacheDir, 'linked'), 'dir');
    pm2State = { name: SLOTSTREAM_APP, status: 'online', args: ['serve', '--model', 'linked'] };

    await expect(removeSlotstreamModel('native', { cacheDir })).rejects.toMatchObject({ status: 409 });
    pm2State = null;
    platform.isPortInUse.mockImplementation(async (port) => port === PORTS.SLOTSTREAM);
    await expect(removeSlotstreamModel('native', { cacheDir })).rejects.toMatchObject({ status: 409 });
    expect((await lstat(native)).isDirectory()).toBe(true);
  });

  describe('getSlotstreamServerStatus', () => {
    it('reports not installed when the binary is not on PATH', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(null);
      const status = await getSlotstreamServerStatus();
      expect(status.installed).toBe(false);
      expect(status.running).toBe(false);
      expect(status.cacheError).toBeNull();
      expect(status.memoryPlan).toEqual(expect.objectContaining({
        targetGb: expect.any(Number),
        expectedPeakGb: expect.any(Number),
        expectedWarmDecodeToks: expect.any(Number),
      }));
    });

    it('surfaces the cached checkpoints an installed Slotstream can be started on', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      const status = await getSlotstreamServerStatus();
      expect(status.installed).toBe(true);
      expect(status.cachedModels).toEqual(['qwen-moe']);
      expect(status.endpoint).toBe(`http://127.0.0.1:${PORTS.SLOTSTREAM}/v1`);
    });

    it('reports the platform gate only when nothing is installed here', async () => {
      vi.spyOn(platform, 'isAppleSilicon').mockReturnValue(false);
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(null);
      expect((await getSlotstreamServerStatus()).supported).toBe(false);

      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      const installed = await getSlotstreamServerStatus();
      expect(installed.supported).toBe(true);
      expect(installed.unsupportedReason).toBeNull();
    });

    it('flags the process as boot-persisted only when the PM2 dump names it', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      expect((await getSlotstreamServerStatus()).runAtStartup).toBe(false);
      vi.spyOn(pm2Module, 'getSavedProcessNames').mockResolvedValue([SLOTSTREAM_APP]);
      expect((await getSlotstreamServerStatus()).runAtStartup).toBe(true);
    });
  });

  describe('startSlotstreamServer', () => {
    beforeEach(() => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
    });

    it('starts `slotstream serve` under PM2 on a cached checkpoint with an explicit port', async () => {
      const result = await startSlotstreamServer();
      expect(result.success).toBe(true);
      expect(result.managed).toBe(true);
      expect(result.endpoint).toBe(`http://127.0.0.1:${PORTS.SLOTSTREAM}/v1`);

      const start = execPm2Calls.find((args) => args[0] === 'start');
      expect(start[start.indexOf('--name') + 1]).toBe(SLOTSTREAM_APP);
      const launch = start.slice(start.indexOf('--') + 1);
      expect(launch[0]).toBe('serve');
      expect(launch[launch.indexOf('--port') + 1]).toBe(String(PORTS.SLOTSTREAM));
      expect(launch).toContain('--memory-gb');
      expect(launch).toContain('--model');
      expect(launch[launch.indexOf('--model') + 1]).toBe('qwen-moe');
    });

    it('persists an explicit memory-cap override on the launch line', async () => {
      const result = await startSlotstreamServer({ memoryGb: 22 });
      const launch = execPm2Calls.find((a) => a[0] === 'start');
      expect(launch[launch.indexOf('--memory-gb') + 1]).toBe('22');
      expect(result.config.memoryGb).toBe(22);
      expect(result.memoryPlan.auto).toBe(false);
    });

    it('saves the cap an explicit start used, so the on-demand restart replays it', async () => {
      // Started from the card WITHOUT pressing "Save configuration": before the
      // launch line was persisted here, the idle reaper's restart re-sized from
      // host RAM and silently discarded the cap the user chose.
      await startSlotstreamServer({ memoryGb: 22 });
      expect(settingsStore.current.localLlm.slotstream.launch.memoryGb).toBe(22);

      await stopSlotstreamServer();
      execPm2Calls = [];
      await ensureSlotstreamRunning();
      const relaunch = execPm2Calls.find((a) => a[0] === 'start');
      expect(relaunch[relaunch.indexOf('--memory-gb') + 1]).toBe('22');
    });

    it('records an auto-sized start as auto, not as a cap the user chose', async () => {
      // `--memory-gb` is on the launch line either way, so the saved override is
      // the only thing that can tell them apart — reading the arg back would
      // report every auto start as an explicit cap.
      await startSlotstreamServer();
      expect(settingsStore.current.localLlm.slotstream.launch.memoryGb).toBeNull();
      expect((await getSlotstreamServerStatus()).memoryPlan.auto).toBe(true);
    });

    it('refuses Ollama\'s default port instead of colliding with a managed Ollama', async () => {
      const err = await startSlotstreamServer({ port: 11434 }).catch((e) => e);
      expect(err.message).toMatch(/11434/);
      expect(err.message).toMatch(/Ollama/);
      expect(execPm2Calls.some((args) => args[0] === 'start')).toBe(false);
    });

    it('refuses with an in-app fix when the cache was read and is empty', async () => {
      vi.spyOn(slotstreamModels, 'listSlotstreamCachedModels').mockResolvedValue({ models: [], error: null });
      const err = await startSlotstreamServer().catch((e) => e);
      expect(err.message).toMatch(/Configure.*Download checkpoint/i);
      expect(execPm2Calls.some((args) => args[0] === 'start')).toBe(false);
    });

    it('refuses incomplete checkpoints using the real cache inventory', async () => {
      const cacheDir = join(testLogDir, 'cache');
      const modelDir = join(cacheDir, 'incomplete');
      await mkdir(modelDir, { recursive: true });
      await writeFile(join(modelDir, 'config.json'), '{}');
      slotstreamModels.listSlotstreamCachedModels.mockRestore();
      const readCache = slotstreamModels.listSlotstreamCachedModels;
      vi.spyOn(slotstreamModels, 'listSlotstreamCachedModels').mockImplementation(() => readCache({ cacheDir }));
      await expect(startSlotstreamServer({ model: 'incomplete' })).rejects.toThrow(/no cached checkpoint/i);
      await writeFile(join(modelDir, 'model.safetensors'), 'weights');
      await writeFile(join(modelDir, slotstreamModels.SLOTSTREAM_INCOMPLETE_MARKER), 'interrupted');
      await expect(startSlotstreamServer({ model: 'incomplete' })).rejects.toThrow(/no cached checkpoint/i);
      expect(execPm2Calls.some((args) => args[0] === 'start')).toBe(false);
    });

    it('refuses an explicit checkpoint that is not cached, rather than letting the runtime fetch it', async () => {
      const err = await startSlotstreamServer({ model: 'not-on-disk' }).catch((e) => e);
      expect(err.message).toMatch(/never downloads weights/i);
      expect(err.message).toMatch(/qwen-moe/);
      expect(execPm2Calls.some((args) => args[0] === 'start')).toBe(false);
    });

    it('refuses to start on a host the runtime does not support', async () => {
      vi.spyOn(platform, 'isAppleSilicon').mockReturnValue(false);
      await expect(startSlotstreamServer()).rejects.toThrow(/Apple Silicon/);
      expect(execPm2Calls.some((args) => args[0] === 'start')).toBe(false);
    });

    it('refuses rather than launching onto a bound port', async () => {
      vi.spyOn(platform, 'isPortInUse').mockResolvedValue(true);
      await expect(startSlotstreamServer()).rejects.toThrow(/already in use/);
    });

    it('refuses when the binary is not installed', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(null);
      await expect(startSlotstreamServer()).rejects.toThrow(/not found/);
    });
  });

  describe('installSlotstream', () => {
    const archiveBytes = Buffer.from('verified-slotstream-archive');
    let binDir;
    let download;
    let fetchArchive;
    const workDir = () => dirname(download.mock.calls[0][0].destPath);
    let capturedExtractDir;
    let extractSetup;

    beforeEach(() => {
      binDir = join(testLogDir, 'slotstream-bin');
      download = vi.spyOn(downloadPreflight, 'streamResumableDownload');
      fetchArchive = vi.fn(async () => new Response(archiveBytes));
      vi.stubGlobal('fetch', fetchArchive);
      capturedExtractDir = null;
      extractSetup = async (extractDir) => {
        await writeFile(join(extractDir, 'slotstream'), '#!/bin/sh\necho slotstream\n', { mode: 0o644 });
        await writeFile(join(extractDir, 'mlx.metallib'), 'metallib');
        await writeFile(join(extractDir, 'build-identity.json'), '{}');
      };

      const realFindCommandOnPath = processEnv.findCommandOnPath;
      vi.spyOn(processEnv, 'findCommandOnPath').mockImplementation(
        (name, opts) => (name === join(binDir, 'slotstream') ? realFindCommandOnPath(name, opts) : null),
      );
      vi.spyOn(slotstreamModels, 'slotstreamBinDir').mockReturnValue(binDir);
      vi.spyOn(commandExistsModule, 'commandExists').mockResolvedValue(false);
      vi.spyOn(streamingSpawn, 'runStreamingCommand').mockImplementation(async (cmd, args) => {
        if (cmd === 'tar') {
          capturedExtractDir = args[args.indexOf('-C') + 1];
          await extractSetup(capturedExtractDir);
          return { success: true };
        }
        return { success: false, error: `unexpected command: ${cmd}` };
      });
    });

    const withPatchedArchiveDigest = async (digest, fn) => {
      const target = SLOTSTREAM_RELEASE_TARGETS['darwin-arm64'];
      const original = target.sha256;
      Object.defineProperty(target, 'sha256', { value: digest, configurable: true });
      try {
        return await fn();
      } finally {
        Object.defineProperty(target, 'sha256', { value: original, configurable: true });
      }
    };

    it('pins an explicit release tag and SHA-256 digest and keeps remote install scripts out of the module', async () => {
      expect(SLOTSTREAM_RELEASE_TAG).toMatch(/^v\d+\.\d+\.\d+/);
      expect(SLOTSTREAM_RELEASE_TARGETS['darwin-arm64']).toEqual({
        archive: 'slotstream-arm64.tar.gz',
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      const source = await readFile(new URL('./slotstreamServerManager.js', import.meta.url), 'utf8');
      expect(source).not.toMatch(/install\.sh|curl\s+-/);
    });

    it('downloads the pinned tag into an isolated temp dir, verifies SHA-256, installs only the regular binary with 0o755, and cleans up', async () => {
      const digest = createHash('sha256').update(archiveBytes).digest('hex');
      const result = await withPatchedArchiveDigest(digest, () => installSlotstream());
      expect(result.success).toBe(true);

      expect(fetchArchive).toHaveBeenCalledExactlyOnceWith(
        `https://github.com/${SLOTSTREAM_RELEASE_REPO}/releases/download/${SLOTSTREAM_RELEASE_TAG}/slotstream-arm64.tar.gz`,
        expect.objectContaining({ headers: { 'Accept-Encoding': 'identity' }, redirect: 'follow' }),
      );
      expect(commandExistsModule.commandExists).not.toHaveBeenCalled();
      expect(workDir()).toMatch(/^.*portos-slotstream-install-/);
      expect(workDir()).not.toBe(binDir);
      expect(capturedExtractDir).toBe(join(workDir(), 'extract'));
      expect(streamingSpawn.runStreamingCommand).toHaveBeenCalledExactlyOnceWith(
        'tar', ['-xzf', join(workDir(), 'slotstream-arm64.tar.gz'), '-C', capturedExtractDir],
        expect.any(Function), { timeoutMs: 60_000 },
      );

      expect(await readdir(binDir)).toEqual(['slotstream']);
      const installedPath = join(binDir, 'slotstream');
      const installedStat = await lstat(installedPath);
      expect(installedStat.isSymbolicLink()).toBe(false);
      expect(installedStat.isFile()).toBe(true);
      expect(installedStat.mode & 0o777).toBe(0o755);
      expect(await readFile(installedPath, 'utf8')).toBe('#!/bin/sh\necho slotstream\n');

      await expect(stat(workDir())).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('refuses a SHA-256 mismatch without extracting or writing to binDir and cleans up the temp dir', async () => {
      await expect(installSlotstream()).rejects.toMatchObject({ code: 'SLOTSTREAM_DIGEST_MISMATCH' });

      expect(streamingSpawn.runStreamingCommand).not.toHaveBeenCalled();
      await expect(stat(binDir)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(workDir())).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects a symlinked slotstream entry in the archive without writing to binDir and cleans up the temp dir', async () => {
      const digest = createHash('sha256').update(archiveBytes).digest('hex');
      const decoyTarget = join(testLogDir, 'outside-binary');
      await writeFile(decoyTarget, 'decoy');
      extractSetup = async (extractDir) => {
        await symlink(decoyTarget, join(extractDir, 'slotstream'));
      };

      await expect(withPatchedArchiveDigest(digest, () => installSlotstream()))
        .rejects.toMatchObject({ code: 'SLOTSTREAM_INVALID_ARCHIVE' });

      await expect(stat(binDir)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(workDir())).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('cleans up the temp dir after an HTTP failure without extracting', async () => {
      fetchArchive.mockResolvedValueOnce(new Response(null, { status: 404 }));

      await expect(installSlotstream()).rejects.toMatchObject({ code: 'DOWNLOAD_FAILED' });
      expect(streamingSpawn.runStreamingCommand).not.toHaveBeenCalled();
      await expect(stat(binDir)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(workDir())).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('refuses on an isolated install without touching the shared binary', async () => {
      vi.stubEnv('PORTOS_SHARED_SIDECARS', '0');
      await expect(installSlotstream()).rejects.toMatchObject({ status: 503, code: 'SIDECAR_UNAVAILABLE' });
      expect(download).not.toHaveBeenCalled();
      await expect(stat(binDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('surfaces an idle stall as 502 DOWNLOAD_FAILED even when the pipeline throws a generic AbortError', async () => {
      download.mockImplementationOnce(async ({ onIdleStall }) => {
        onIdleStall();
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
      });
      await expect(installSlotstream()).rejects.toMatchObject({ status: 502, code: 'DOWNLOAD_FAILED' });
      await expect(stat(binDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('refuses on a host that cannot run it', async () => {
      vi.spyOn(platform, 'isAppleSilicon').mockReturnValue(false);
      await expect(installSlotstream()).rejects.toThrow(/macOS with Apple Silicon/);
      expect(streamingSpawn.runStreamingCommand).not.toHaveBeenCalled();
    });
  });

  describe('stopSlotstreamServer', () => {
    it('deletes the PM2 process it manages', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      await startSlotstreamServer();
      const result = await stopSlotstreamServer();
      expect(result.success).toBe(true);
      expect(pm2State).toBeNull();
    });

    it('will not claim to stop a server PortOS did not start', async () => {
      vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockResolvedValue({ reachable: true });
      const result = await stopSlotstreamServer();
      expect(result.success).toBe(false);
      expect(result.message).toMatch(/external process/i);
    });
  });

  describe('ensureSlotstreamRunning', () => {
    it('is a no-op when the daemon is already online', async () => {
      pm2State = { name: SLOTSTREAM_APP, status: 'online', pid: 777, args: ['serve', '--port', String(PORTS.SLOTSTREAM)] };
      const result = await ensureSlotstreamRunning();
      expect(result).toEqual({ ready: true, reason: null });
      expect(execPm2Calls.filter((c) => c[0] === 'start')).toHaveLength(0);
    });

    it('reports the reason rather than throwing when the start fails', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(null);
      const result = await ensureSlotstreamRunning();
      expect(result.ready).toBe(false);
      expect(result.reason).toMatch(/not found/);
    });

    // Regression for #8105: the death-detecting readiness loop used to be a
    // hand-rolled copy that reported only a bare `PM2 status: errored` — MTPLX's
    // copy of the same loop already tailed the PM2 log, and the two have drifted
    // back together onto `onDemand.waitForReady`'s shared `exitTail`.
    it('reports the PM2 log tail when it dies after startup but before it answers', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      // Skip `startSlotstreamServer`'s own startup-window poll (deadline
      // immediately in the past) so the ONLY readiness loop exercised is the
      // shared one `ensureSlotstreamRunning` waits on afterward.
      resetForTest({ startupWait: 0 });
      vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockResolvedValue({ reachable: false });
      // Errored throughout — including the initial guards — so this cannot start
      // a REAL managed process the assertions below have to unwind.
      vi.spyOn(pm2Module, 'getAppStatusStrict').mockImplementation(async (name) => (
        name === SLOTSTREAM_APP ? { name, status: 'errored', pid: null } : { name, status: 'not_found', pm2_env: null }
      ));
      vi.spyOn(pm2Module, 'execPm2').mockImplementation(async (args) => {
        execPm2Calls.push(args);
        if (args[0] === 'logs') return { stdout: '', stderr: 'metal buffer allocation failed' };
        return { stdout: '', stderr: '' };
      });

      const result = await ensureSlotstreamRunning();

      expect(result.ready).toBe(false);
      expect(result.reason).toMatch(/errored/);
      expect(result.reason).toMatch(/metal buffer allocation failed/);
    });
  });

  // #12723: a direct start shares the wake's exclusive start slot, so it cannot
  // `pm2 delete` a wake that is still loading.
  describe('serializing starts against an on-demand wake (#12723)', () => {
    it('runs a direct start only after an in-flight wake settles, deleting nothing meanwhile', async () => {
      const findBinary = vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      const record = pm2Module.execPm2.getMockImplementation();
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      let reached = false;
      pm2Module.execPm2.mockImplementation(async (args) => {
        if (args[0] === 'start' && !reached) {
          reached = true;
          await held;
        }
        return record(args);
      });
      const count = (verb) => execPm2Calls.filter((c) => c[0] === verb).length;

      const wake = ensureSlotstreamRunning();
      await vi.waitFor(() => expect(reached).toBe(true));
      const deletesBeforeStart = count('delete');

      // An unqueued start resolves the binary synchronously, before its first await.
      const binaryLookups = findBinary.mock.calls.length;
      const direct = startSlotstreamServer().catch((err) => err);
      expect(findBinary.mock.calls.length).toBe(binaryLookups);

      release();
      expect(await wake).toEqual({ ready: true, reason: null });
      expect((await direct).message).toMatch(/already running/);
      expect(count('delete')).toBe(deletesBeforeStart);
      expect(count('start')).toBe(1);
    });

    it('queues a stop behind an in-flight start and then stops the launched daemon (#23827)', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      const record = pm2Module.execPm2.getMockImplementation();
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      let reached = false;
      pm2Module.execPm2.mockImplementation(async (args) => {
        if (args[0] === 'start' && !reached) {
          reached = true;
          await held;
        }
        return record(args);
      });
      const count = (verb) => execPm2Calls.filter((c) => c[0] === verb).length;

      const start = startSlotstreamServer();
      await vi.waitFor(() => expect(reached).toBe(true));
      const deletesBeforeStop = count('delete');

      const stop = stopSlotstreamServer();
      await new Promise((resolve) => setImmediate(resolve));
      expect(count('delete')).toBe(deletesBeforeStop);

      release();
      await start;
      await stop;
      expect(count('delete')).toBe(deletesBeforeStop + 1);
    });
  });

  describe('isSlotstreamProvider', () => {
    it.each(['api', 'cli', 'tui'])('matches a local %s Slotstream provider', (type) => {
      expect(isSlotstreamProvider({ type, endpoint: `http://127.0.0.1:${PORTS.SLOTSTREAM}/v1`, id: 'slotstream' })).toBe(true);
    });

    it('matches an OpenCode provider whose loopback endpoint is only in its config', () => {
      expect(isSlotstreamProvider({
        type: 'cli',
        command: 'opencode',
        id: 'slotstream',
        envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { slotstream: { options: { baseURL: `http://127.0.0.1:${PORTS.SLOTSTREAM}/v1` } } } }) },
      })).toBe(true);
    });

    it('does not match a Slotstream on another machine', () => {
      expect(isSlotstreamProvider({
        type: 'api',
        endpoint: `http://192.0.2.10:${PORTS.SLOTSTREAM}/v1`,
        id: 'slotstream',
      })).toBe(false);
    });
  });

  /**
   * The catalog a Slotstream provider's "Refresh Models" merges in. The daemon
   * serves ONE checkpoint and answers only under that id, while the shipped
   * record lists three — so before this, a refresh pruned the other two shipped
   * ids (and the `defaultModel` pin whenever it was not the loaded one) down to
   * whatever happened to be loaded.
   */
  describe('slotstreamCachedModelIds', () => {
    const local = { type: 'api', id: 'slotstream', endpoint: `http://127.0.0.1:${PORTS.SLOTSTREAM}/v1` };

    it('lists every cached checkpoint, not just the loaded one', async () => {
      vi.spyOn(slotstreamModels, 'listSlotstreamCachedModels').mockResolvedValue({
        models: [cachedModel('qwen-moe'), cachedModel('gpt-oss-120b-mxfp4')],
        error: null,
      });
      expect(await slotstreamCachedModelIds(local)).toEqual(['qwen-moe', 'gpt-oss-120b-mxfp4']);
    });

    it('answers null for a provider that is not this daemon’s', async () => {
      expect(await slotstreamCachedModelIds({ ...local, endpoint: `http://192.0.2.10:${PORTS.SLOTSTREAM}/v1` })).toBeNull();
    });

    // `null`, never `[]`: a cache PortOS could not read must not read as "this
    // machine has no checkpoints" and blank a provider's model list.
    it('answers null when the cache could not be read', async () => {
      vi.spyOn(slotstreamModels, 'listSlotstreamCachedModels').mockResolvedValue({ models: null, error: 'EACCES' });
      expect(await slotstreamCachedModelIds(local)).toBeNull();
    });
  });

  // Every test routes real log writes through testLogDir (cleaned above), but
  // a `_resetSlotstreamServerStateForTests()` call with no `logFiles` falls
  // back to the module's fixed DEFAULT `tmpdir()` path (not an mkdtemp root)
  // — including a reset that races an idle-reaper/watchdog callback still in
  // flight when a test's assertions finish. Remove the DEFAULT path once here
  // so that race never leaves the fixed-name files behind (#9032), mirroring
  // mtplxServerManager.test.js.
  afterAll(async () => {
    const { rm: rmDefaults } = await import('node:fs/promises');
    const { tmpdir: realTmpdir } = await import('node:os');
    const { join: joinPath } = await import('node:path');
    await rmDefaults(joinPath(realTmpdir(), 'portos-slotstream-out.log'), { force: true });
    await rmDefaults(joinPath(realTmpdir(), 'portos-slotstream-error.log'), { force: true });
  });
});
