import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as os from 'node:os';
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal()), release: vi.fn(() => '23.0.0') }));
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { getMtplxServerStatus, startMtplxServer, stopMtplxServer, relaunchMtplxServerWithTuning, runOnMtplxCheckpoint, installMtplx, uninstallMtplx, _resetMtplxServerStateForTests, ensureMtplxRunning, ensureMtplxProviderReady, isMtplxProvider, MTPLX_APP } from './mtplxServerManager.js';
import { mtplxCachedModelIds } from './localCachedModels.js';
import * as processEnv from '../lib/processEnv.js';
import * as platform from '../lib/platform.js';
import * as openAiModelsProbe from '../lib/openAiModelsProbe.js';
import * as mtplxModels from '../lib/mtplxModels.js';
import * as pm2Module from './pm2.js';
import * as pythonSetup from '../lib/pythonSetup.js';
import * as mtplxRuntime from '../lib/mtplxRuntime.js';
import { PATHS } from '../lib/paths.js';
import { LOCK_PROFILES } from '../lib/pythonLockProfiles.js';
import * as streamingSpawn from '../lib/streamingSpawn.js';
import { promisify } from 'node:util';
import { execFile } from '../lib/childProcess.js';
import { localServerKeyForUrl, readLocalServerKey } from '../lib/localServerKeys.js';

const originalTools = PATHS.tools;
const originalData = PATHS.data;
// On no machine: the launch asks an installed one for its options.
const BINARY = '/nonexistent/bin/mtplx';
const cachedModel = (repoId, extra = {}) => ({ repo_id: repoId, validation: { ok: true }, ...extra });
const createManagedEntry = async () => {
  const binary = mtplxRuntime.mtplxManagedBinary();
  await mkdir(join(mtplxRuntime.mtplxVenvDir(), 'bin'), { recursive: true });
  await writeFile(binary, '#!/bin/sh\necho mtplx\n');
  await chmod(binary, 0o755);
};
const successfulInstallStep = async (_cmd, args, emit) => {
  emit(`Completed ${args[0]}`);
  if (args[0] === 'pip') await createManagedEntry();
  return { success: true };
};


/**
 * A Homebrew `mtplx` shim on disk: the few-line wrapper that lazily bootstraps a
 * version-keyed Python venv. `describeMtplxRuntime` reads its `VENV=` line and
 * tests the venv for executability rather than running it, so writing a real one
 * is how a suite exercises the un-bootstrapped runtime without a download.
 */
const writeMtplxWrapper = async (dir, venv) => {
  const path = join(dir, 'mtplx');
  await writeFile(path, [
    '#!/bin/bash',
    `VENV="\${MTPLX_BREW_VENV:-${venv}}"`,
    'if [ ! -x "$VENV/bin/mtplx" ]; then echo "MTPLX runtime is not installed. Bootstrapping with pip..."; fi',
    'exec "$VENV/bin/mtplx" "$@"',
    '',
  ].join('\n'));
  await chmod(path, 0o755);
  return path;
};
const FAST_TIMING = {
  startupWait: 50,
  startupPoll: 0,
  portRelease: 20,
  relaunchReadyTimeout: 30,
  relaunchPoll: 0,
};
const resetForTest = (overrides = {}) => {
  _resetMtplxServerStateForTests({ ...FAST_TIMING, ...overrides });
};

describe('mtplxServerManager', () => {
  it('uninstalls its private venv without removing another MTPLX installation', async () => {
    await createManagedEntry();
    const external = join(testLogDir, 'external-mtplx');
    await writeFile(external, 'external');
    const realLookup = processEnv.findCommandOnPath;
    vi.spyOn(processEnv, 'findCommandOnPath').mockImplementation((cmd) => cmd === 'mtplx' ? external : realLookup(cmd));
    await expect(getMtplxServerStatus()).resolves.toMatchObject({ canUninstall: true });
    platform.isPortInUse.mockResolvedValueOnce(true);
    await expect(uninstallMtplx()).rejects.toMatchObject({ code: 'MTPLX_IN_USE' });
    await expect(uninstallMtplx()).resolves.toMatchObject({ success: true });
    await expect(readFile(mtplxRuntime.mtplxManagedBinary())).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(external, 'utf8')).toBe('external');
    await expect(getMtplxServerStatus()).resolves.toMatchObject({ installed: true, canUninstall: false });
    await expect(uninstallMtplx()).rejects.toMatchObject({ code: 'MTPLX_NOT_MANAGED' });
    expect(execPm2Calls).toEqual([]);
  });

  let pm2State = null;
  let execPm2Calls = [];
  let testLogDir = null;
  let settingsStore = {};

  beforeEach(async () => {
    testLogDir = await mkdtemp(join(tmpdir(), 'portos-mtplx-test-'));
    resetForTest({
      logFiles: {
        stdout: join(testLogDir, 'portos-mtplx-out.log'),
        stderr: join(testLogDir, 'portos-mtplx-error.log'),
      },
    });
    vi.restoreAllMocks();
    vi.spyOn(pythonSetup, 'resolvePatchedUv').mockResolvedValue({ ok: true, uv: '/private/uv' });
    PATHS.tools = join(testLogDir, 'tools');
    PATHS.data = join(testLogDir, 'data with space'); // Never a real install's key files.
    pm2State = null;
    execPm2Calls = [];
    settingsStore = {};

    // Successful starts persist their launch line. Keep that collaborator
    // in-memory so ordinary lifecycle cases never reach install settings.
    const settings = await import('./settings.js');
    vi.spyOn(settings, 'getSettings').mockImplementation(async () => settingsStore);
    vi.spyOn(settings, 'updateSettingsWith').mockImplementation(async (mutate) => {
      settingsStore = await mutate(settingsStore);
      return settingsStore;
    });

    // The host may genuinely be running MTPLX (or anything else) on :8000 — pin
    // both probes so a developer machine's real listeners can't decide these.
    vi.spyOn(platform, 'isPortInUse').mockResolvedValue(false);
    vi.spyOn(openAiModelsProbe, 'probeOpenAiModels')
      .mockImplementation(async () => ({ reachable: pm2State?.status === 'online' }));
    vi.spyOn(platform, 'isAppleSilicon').mockReturnValue(true);
    os.release.mockReturnValue('23.0.0');
    // The dump is a real file on the developer's machine; pin it so the
    // startsAtBoot assertions are about this code, not their PM2 state.
    vi.spyOn(pm2Module, 'getSavedProcessNames').mockResolvedValue([]);
    vi.spyOn(mtplxModels, 'listMtplxCachedModels').mockResolvedValue({ models: [cachedModel('Example/Qwen-MTP')], error: null });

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
    _resetMtplxServerStateForTests();
    PATHS.tools = originalTools;
    PATHS.data = originalData;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(testLogDir, { recursive: true, force: true });
    testLogDir = null;
  });

  describe.skipIf(process.platform === 'win32')('server key', () => {
    // Behaves as MTPLX 2.13.0 does: it prints a sign-in URL holding the key, and startup errors, to stdout.
    const installFake = async (help) => {
      const binary = join(testLogDir, 'mtplx');
      await writeFile(binary, [
        '#!/bin/sh',
        `if [ "$2" = "--help" ]; then echo "${help}"; exit 0; fi`,
        'while [ "$1" != "--api-key-file" ]; do shift; done',
        'echo "Chat UI: http://127.0.0.1:8010/mtplx/auth?mtplx_api_key=$(cat "$2")&next=%2F"',
        'echo "error: example startup failure"',
        'echo "stderr $(cat "$2")" >&2',
        '',
      ].join('\n'));
      await chmod(binary, 0o755);
      vi.spyOn(processEnv, 'findCommandOnPath').mockImplementation((cmd) => (cmd === 'mtplx' ? binary : null));
      vi.stubEnv('MTPLX_API_KEY', '');
      vi.stubEnv('MTPLX_AUTH', '');
      return binary;
    };
    const launchedArgs = () => execPm2Calls.findLast(([verb]) => verb === 'start');

    it('launches with a key file, keys only the launched port, re-adopts it and forgets it on stop', async () => {
      const binary = await installFake('--api-key-file FILE');
      await startMtplxServer({ port: 8010, model: 'Example/Qwen-MTP' });
      const key = readLocalServerKey('mtplx');
      expect(key).toMatch(/^portos-local-[0-9a-f]{48}$/);
      expect(launchedArgs().join(' ')).not.toContain(key);
      expect(localServerKeyForUrl('http://127.0.0.1:8010/v1/models')).toBe(key);
      expect(localServerKeyForUrl('http://127.0.0.1:8000/v1/models')).toBe('');

      // A PortOS restart recovers the launch from PM2's args.
      resetForTest();
      expect((await getMtplxServerStatus({ includeLogs: true }))).toMatchObject({ port: 8010, config: { model: 'Example/Qwen-MTP' } });
      expect(pm2State.args).toEqual(expect.arrayContaining([binary, 'serve', '--api-key-file']));

      // macOS `sed -l`: run what PM2 was given and read what it would have written.
      if (process.platform === 'darwin') {
        const { stdout, stderr } = await promisify(execFile)('/bin/bash', pm2State.args);
        expect(stdout).toContain('mtplx_api_key=[REDACTED]');
        expect(stdout).toContain('error: example startup failure');
        expect(stderr).toContain('stderr [REDACTED]');
        expect(`${stdout}${stderr}`).not.toContain(key);
      }

      await stopMtplxServer();
      expect(readLocalServerKey('mtplx')).toBe('');
      expect(localServerKeyForUrl('http://127.0.0.1:8010/v1')).toBe('');
    });

    it('keeps the plain launch line for an mtplx without --api-key-file', async () => {
      const binary = await installFake('--api-key KEY');
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await startMtplxServer({ port: 8010, model: 'Example/Qwen-MTP' });
      const args = launchedArgs();
      expect(args[1]).toBe(binary);
      expect(args).not.toContain('--api-key-file');
      expect(readLocalServerKey('mtplx')).toBe('');
      expect(log.mock.calls.filter(([line]) => line.includes('without a PortOS key'))).toHaveLength(1);
    });
  });

  describe('getMtplxServerStatus', () => {
    it('reports not installed when the binary is not on PATH', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(null);
      const status = await getMtplxServerStatus();
      expect(status.installed).toBe(false);
      expect(status.running).toBe(false);
      expect(status.managed).toBe(false);
      // A missing binary means the cache was never queried, so `cachedModels`
      // must not read as "queried and empty" plus a phantom error.
      expect(status.cacheError).toBeNull();
    });

    it('surfaces the cached checkpoints an installed MTPLX can be started on', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      const status = await getMtplxServerStatus();
      expect(status.installed).toBe(true);
      expect(status.cachedModels).toEqual(['Example/Qwen-MTP']);
      expect(status.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    });

    it('offers an update when the private runtime is older than the shipped lock, and ignores external installs', async () => {
      const locked = mtplxRuntime.lockedMtplxVersion(await readFile(LOCK_PROFILES['mtplx-mlx'].lockFile, 'utf8'));
      await createManagedEntry();
      await mkdir(join(mtplxRuntime.mtplxVenvDir(), 'lib', 'python3.11', 'site-packages', 'mtplx-0.0.1.dist-info'), { recursive: true });
      vi.spyOn(processEnv, 'findCommandOnPath').mockImplementation((cmd) => (cmd === mtplxRuntime.mtplxManagedBinary() ? cmd : null));
      const stale = await getMtplxServerStatus();
      expect(stale).toMatchObject({ runtimeVersion: '0.0.1', lockedVersion: locked, runtimeOutdated: true });

      await rm(join(mtplxRuntime.mtplxVenvDir(), 'lib', 'python3.11', 'site-packages', 'mtplx-0.0.1.dist-info'), { recursive: true });
      await mkdir(join(mtplxRuntime.mtplxVenvDir(), 'lib', 'python3.11', 'site-packages', `mtplx-${locked}.dist-info`), { recursive: true });
      expect((await getMtplxServerStatus()).runtimeOutdated).toBe(false);

    });

    it('flags an older Homebrew mtplx from its venv dist-info without running it, and leaves a newer one alone', async () => {
      const locked = mtplxRuntime.lockedMtplxVersion(await readFile(LOCK_PROFILES['mtplx-mlx'].lockFile, 'utf8'));
      const venv = join(testLogDir, 'brew-venv');
      await mkdir(join(venv, 'bin'), { recursive: true });
      await writeFile(join(venv, 'bin', 'mtplx'), '#!/bin/sh\n');
      await chmod(join(venv, 'bin', 'mtplx'), 0o755);
      await mkdir(join(venv, 'lib', 'python3.13', 'site-packages', 'mtplx-0.0.1.dist-info'), { recursive: true });
      const wrapper = await writeMtplxWrapper(testLogDir, venv);
      vi.spyOn(processEnv, 'findCommandOnPath').mockImplementation((cmd) => (cmd === 'mtplx' ? wrapper : null));

      expect(await getMtplxServerStatus()).toMatchObject({ runtimeVersion: '0.0.1', lockedVersion: locked, runtimeManaged: false, runtimeOutdated: true });

      await rm(join(venv, 'lib', 'python3.13', 'site-packages', 'mtplx-0.0.1.dist-info'), { recursive: true });
      await mkdir(join(venv, 'lib', 'python3.13', 'site-packages', 'mtplx-999.0.0.dist-info'), { recursive: true });
      expect(await getMtplxServerStatus()).toMatchObject({ runtimeVersion: '999.0.0', runtimeOutdated: false });
    });

    it('reports the platform gate only when nothing is installed here', async () => {
      vi.spyOn(platform, 'isAppleSilicon').mockReturnValue(false);
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(null);
      expect((await getMtplxServerStatus()).supported).toBe(false);

      // A binary on PATH is proof this host runs it — "macOS only" would be a
      // false report about an install the user can see.
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      const installed = await getMtplxServerStatus();
      expect(installed.supported).toBe(true);
      expect(installed.unsupportedReason).toBeNull();
    });

    // The card renders these rather than re-deriving flags from the knob ids,
    // so the catalog that owns the transport stays the only thing that renders
    // a flag. A tuned daemon that reported no flags would look plain "running"
    // while every request through the mtplx provider ran under them.
    it('reports the tuning flags the running daemon was launched with', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      await startMtplxServer({ tuning: { depth: 5 } });
      expect((await getMtplxServerStatus()).tuningFlags).toEqual(['--depth', '5']);
    });

    it('reports no tuning flags for a server PortOS does not manage', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockResolvedValue({ reachable: true });
      const status = await getMtplxServerStatus();
      expect(status.running).toBe(true);
      // PortOS cannot read another process's launch line, so claiming it is
      // untuned would be a guess dressed as a fact.
      expect(status.tuningFlags).toEqual([]);
    });

    it('flags the process as boot-persisted only when the PM2 dump names it', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      expect((await getMtplxServerStatus()).runAtStartup).toBe(false);

      vi.spyOn(pm2Module, 'getSavedProcessNames').mockResolvedValue([MTPLX_APP]);
      expect((await getMtplxServerStatus()).runAtStartup).toBe(true);

      // An unreadable dump is NOT "no" — it has to stay distinguishable so the
      // UI can say "unknown" instead of "won't come back after a reboot".
      vi.spyOn(pm2Module, 'getSavedProcessNames').mockResolvedValue(null);
      expect((await getMtplxServerStatus()).runAtStartup).toBeNull();
    });

    it('returns the saved tuning in launch.tuning so saving the launch config keeps it', async () => {
      // The card's Save spreads `launch`, so a status that drops tuning here
      // makes the next model/port save erase the persisted knobs (#23112).
      settingsStore = { localLlm: { mtplx: { launch: { port: 8000, model: 'Example/Qwen-MTP', tuning: { depth: 5, kvQuant: 'q4' } } } } };
      const status = await getMtplxServerStatus();
      expect(status.launch).toEqual({ port: 8000, model: 'Example/Qwen-MTP', tuning: { depth: 5, kvQuant: 'q4' } });
    });
  });

  describe('startMtplxServer', () => {
    beforeEach(() => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
    });

    it('starts `mtplx serve` under PM2 on a cached checkpoint', async () => {
      const result = await startMtplxServer();
      expect(result.success).toBe(true);
      expect(result.managed).toBe(true);

      const start = execPm2Calls.find((args) => args[0] === 'start');
      expect(start).toContain('--name');
      expect(start[start.indexOf('--name') + 1]).toBe(MTPLX_APP);
      const launch = start.slice(start.indexOf('--') + 1);
      // `serve` (API-only), never `start` — which is interactive and prompts.
      expect(launch[0]).toBe('serve');
      expect(launch).toContain('--model');
      expect(launch[launch.indexOf('--model') + 1]).toBe('Example/Qwen-MTP');
    });

    it('binds the port the caller asked for, so the provider endpoint matches', async () => {
      const result = await startMtplxServer({ port: 8010 });
      expect(result.endpoint).toBe('http://127.0.0.1:8010/v1');
      const launch = execPm2Calls.find((a) => a[0] === 'start');
      expect(launch[launch.indexOf('--port') + 1]).toBe('8010');
    });

    it('refuses with the in-app download as the fix when the cache was read and is empty', async () => {
      vi.spyOn(mtplxModels, 'listMtplxCachedModels').mockResolvedValue({ models: [], error: null });
      // The fix a user is pointed at is a button in PortOS, never a terminal
      // command they have to leave the app to run (PRD NR-9).
      const err = await startMtplxServer().catch((e) => e);
      expect(err.message).toMatch(/Download default checkpoint/);
      expect(err.message).not.toMatch(/terminal/);
      expect(execPm2Calls.some((args) => args[0] === 'start')).toBe(false);
    });

    it('falls through to MTPLX\'s own default when the cache could not be READ', async () => {
      // `models: null` is "could not read", which must not block a start that
      // may well work — unlike `[]`, which means "read, and empty".
      vi.spyOn(mtplxModels, 'listMtplxCachedModels').mockResolvedValue({ models: null, error: 'mtplx models timed out' });
      const result = await startMtplxServer();
      expect(result.success).toBe(true);
      const launch = execPm2Calls.find((a) => a[0] === 'start');
      expect(launch).not.toContain('--model');
    });

    it('reports what a server that died on startup printed', async () => {
      // PM2 leaving `online` is the signal; its log tail is what turns "exited"
      // into something the user can act on.
      vi.spyOn(pm2Module, 'execPm2').mockImplementation(async (args) => {
        execPm2Calls.push(args);
        if (args[0] === 'start') {
          pm2State = { name: MTPLX_APP, status: 'errored', pid: null, args: [] };
        }
        if (args[0] === 'delete') pm2State = null;
        if (args[0] === 'logs') {
          return {
            stdout: '',
            stderr: [
              'runtime is not installed',
              'Bootstrapping with pip',
              'python3.13 -m ensurepip --upgrade --default-pip',
              'error: model is not available locally',
            ].join('\n'),
          };
        }
        return { stdout: '', stderr: '' };
      });
      await expect(startMtplxServer()).rejects.toThrow(/model is not available locally/);
      // The failed entry is cleaned up so the next start isn't a name collision.
      expect(pm2State).toBeNull();
    });

    it('explains how to recover when MTPLX cannot bootstrap its Python runtime', async () => {
      vi.spyOn(pm2Module, 'execPm2').mockImplementation(async (args) => {
        execPm2Calls.push(args);
        if (args[0] === 'start') {
          pm2State = { name: MTPLX_APP, status: 'errored', pid: null, args: [] };
        }
        if (args[0] === 'delete') pm2State = null;
        if (args[0] === 'logs') {
          return {
            stdout: '',
            stderr: [
              'runtime is not installed',
              'Bootstrapping with pip',
              'python3.13 -m ensurepip --upgrade --default-pip',
              "Command '['python3.13', '-m', 'ensurepip']' returned non-zero exit status 1",
            ].join('\n'),
          };
        }
        return { stdout: '', stderr: '' };
      });

      const err = await startMtplxServer().catch((error) => error);

      expect(err).toMatchObject({ code: 'MTPLX_EXITED' });
      expect(err.message).toContain('Homebrew\'s Python does not provide a working `ensurepip`');
      expect(err.message).toContain('brew reinstall python@3.13');
      expect(err.message).toContain('brew reinstall --build-from-source youssofal/mtplx/mtplx');
      const start = execPm2Calls.find((args) => args[0] === 'start');
      expect(start[start.indexOf('--output') + 1]).toMatch(/portos-mtplx-out\.log$/);
      expect(start[start.indexOf('--error') + 1]).toMatch(/portos-mtplx-error\.log$/);
      expect(err.message).toContain('returned non-zero exit status 1');
      expect(pm2State).toBeNull();
    });

    it('does not classify bootstrap text left by a previous launch', async () => {
      await startMtplxServer();
      const firstStart = execPm2Calls.find((args) => args[0] === 'start');
      const outputPath = firstStart[firstStart.indexOf('--output') + 1];
      const errorPath = firstStart[firstStart.indexOf('--error') + 1];
      await stopMtplxServer();

      const staleBootstrap = [
        'runtime is not installed',
        'Bootstrapping with pip',
        'python3.13 -m ensurepip --upgrade --default-pip',
        "Command '['python3.13', '-m', 'ensurepip']' returned non-zero exit status 1",
      ].join('\n');
      await writeFile(outputPath, staleBootstrap);
      await writeFile(errorPath, staleBootstrap);

      execPm2Calls = [];
      pm2Module.execPm2.mockImplementation(async (args) => {
        execPm2Calls.push(args);
        if (args[0] === 'start') {
          pm2State = { name: MTPLX_APP, status: 'errored', pid: null, args: [] };
        }
        if (args[0] === 'delete') pm2State = null;
        if (args[0] === 'logs') {
          return {
            stdout: await readFile(outputPath, 'utf8'),
            stderr: await readFile(errorPath, 'utf8'),
          };
        }
        return { stdout: '', stderr: '' };
      });

      const err = await startMtplxServer().catch((error) => error);

      expect(err).toMatchObject({ code: 'MTPLX_EXITED' });
      expect(err.message).toMatch(/MTPLX exited immediately/);
      expect(err.message).not.toMatch(/Homebrew/);
      expect(await readFile(outputPath, 'utf8')).toBe('');
      expect(await readFile(errorPath, 'utf8')).toBe('');
      expect(pm2State).toBeNull();
    });

    it('keeps the in-memory launch context when log reset is unavailable', async () => {
      resetForTest({
        logFiles: {
          stdout: join(testLogDir, 'missing', 'portos-mtplx-out.log'),
          stderr: join(testLogDir, 'missing', 'portos-mtplx-error.log'),
        },
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(pm2Module, 'execPm2').mockImplementation(async (args) => {
        execPm2Calls.push(args);
        if (args[0] === 'start') {
          pm2State = { name: MTPLX_APP, status: 'errored', pid: null, args: [] };
        }
        if (args[0] === 'delete') pm2State = null;
        return { stdout: '', stderr: '' };
      });

      const err = await startMtplxServer().catch((error) => error);

      expect(err).toMatchObject({ code: 'MTPLX_EXITED' });
      expect(err.message).toContain('Starting: mtplx serve');
      expect(err.message).not.toMatch(/Homebrew/);
      expect(pm2State).toBeNull();
    });

    it('reports the endpoint it actually bound, with no host it never passes', async () => {
      // MTPLX is a loopback daemon and no `--host` ever reaches its launch line,
      // so accepting a host would record an endpoint the server is not bound to.
      const result = await startMtplxServer({ port: 8010, host: '0.0.0.0' });
      expect(result.endpoint).toBe('http://127.0.0.1:8010/v1');
      expect(result.config).not.toHaveProperty('host');
      const launch = execPm2Calls.find((a) => a[0] === 'start');
      expect(launch).not.toContain('--host');
      expect((await getMtplxServerStatus()).host).toBe('127.0.0.1');
    });

    it('refuses when the binary is not installed', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(null);
      await expect(startMtplxServer()).rejects.toThrow(/not found on PATH/);
    });

    it('refuses rather than launching a second copy onto a bound port', async () => {
      vi.spyOn(platform, 'isPortInUse').mockResolvedValue(true);
      await expect(startMtplxServer()).rejects.toThrow(/already in use/);
    });

    it('puts the tuning knobs on the launch line as mtplx serve flags', async () => {
      const result = await startMtplxServer({ tuning: { depth: 5, kvQuant: 'q4' } });
      const launch = execPm2Calls.find((a) => a[0] === 'start');
      expect(launch[launch.indexOf('--depth') + 1]).toBe('5');
      expect(launch[launch.indexOf('--kv-quant') + 1]).toBe('q4');
      // Carried on the config so a later relaunch re-applies it rather than
      // silently dropping back to MTPLX's defaults.
      expect(result.config.tuning).toEqual({ depth: 5, kvQuant: 'q4' });
    });

    it('drops a knob the catalog does not declare instead of inventing a flag', async () => {
      // The retired `maxKvSize` knob was never an `mtplx serve` flag; passing
      // one through unchecked is exactly the exit-before-bind failure.
      await startMtplxServer({ tuning: { maxKvSize: 8192, depth: 2 } });
      const launch = execPm2Calls.find((a) => a[0] === 'start');
      expect(launch).not.toContain('--max-kv-size');
      expect(launch).toContain('--depth');
    });

    it('leaves the launch line untuned when nothing was asked for', async () => {
      const result = await startMtplxServer();
      const start = execPm2Calls.find((a) => a[0] === 'start');
      const launch = start.slice(start.indexOf('--') + 1);
      expect(launch).toEqual(['serve', '--port', expect.any(String), '--model', 'Example/Qwen-MTP']);
      expect(result.config.tuning).toEqual({});
    });
  });

  describe('runOnMtplxCheckpoint', () => {
    beforeEach(() => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      resetForTest({ logFiles: {
        stdout: join(testLogDir, 'portos-mtplx-out.log'),
        stderr: join(testLogDir, 'portos-mtplx-error.log'),
      } });
      vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockImplementation(async () => {
        if (pm2State?.status !== 'online') return { reachable: false, models: null };
        const args = pm2State.args || [];
        return { reachable: true, models: [`served-${args[args.indexOf('--model') + 1]}`] };
      });
    });
    const servedModel = () => { const launch = execPm2Calls.filter((a) => a[0] === 'start').pop(); return launch[launch.indexOf('--model') + 1]; };

    it('serves the asked-for pack while fn runs, then puts the previous pack back', async () => {
      vi.spyOn(mtplxModels, 'listMtplxCachedModels').mockResolvedValue({
        models: [{ repo_id: 'Example/Qwen-MTP' }, { repo_id: 'Example/Other-MTP' }], error: null,
      });
      await startMtplxServer({ port: 8010 });
      let during = null;
      const out = await runOnMtplxCheckpoint('Example/Other-MTP', async (served, endpoint) => {
        during = { served, endpoint, model: servedModel() };
        return 'done';
      }, { requireCached: true });
      expect(out).toBe('done');
      expect(during).toEqual({ served: 'served-Example/Other-MTP', endpoint: 'http://127.0.0.1:8010/v1', model: 'Example/Other-MTP' });
      expect(servedModel()).toBe('Example/Qwen-MTP');
      expect(pm2State?.status).toBe('online');
    });

    it('refuses incomplete and absent checkpoint IDs before changing the daemon', async () => {
      vi.spyOn(mtplxModels, 'listMtplxCachedModels').mockResolvedValue({
        models: [{ repo_id: 'Example/Partial-MTP', validation: { ok: false } }], error: null,
      });
      const run = vi.fn();
      for (const model of ['Example/Partial-MTP', 'Example/Not-Cached']) {
        await expect(runOnMtplxCheckpoint(model, run, { requireCached: true })).rejects.toMatchObject({
          status: 400, code: 'MTPLX_NO_CACHED_MODEL',
        });
      }
      expect(execPm2Calls.map(([verb]) => verb)).not.toContain('start');
      expect(run).not.toHaveBeenCalled();
    });

    it('does not relaunch when the pack is already serving', async () => {
      await startMtplxServer({ model: 'Example/Qwen-MTP' });
      const starts = execPm2Calls.filter((a) => a[0] === 'start').length;
      const served = await runOnMtplxCheckpoint('Example/Qwen-MTP', async (id) => id);
      expect(served).toBe('served-Example/Qwen-MTP');
      expect(execPm2Calls.filter((a) => a[0] === 'start')).toHaveLength(starts);
    });

    it('leaves a managed daemon serving its unnamed default checkpoint alone', async () => {
      vi.spyOn(mtplxModels, 'listMtplxCachedModels').mockResolvedValueOnce({ models: null, error: 'mtplx models timed out' });
      await startMtplxServer();
      expect(settingsStore.localLlm.mtplx.launch.model).toBeNull();
      execPm2Calls.length = 0;
      const run = vi.fn();

      await expect(runOnMtplxCheckpoint('Example/Other-MTP', run)).rejects.toMatchObject({
        status: 409,
        code: 'MTPLX_SWITCH_REFUSED',
        message: expect.stringContaining('own default checkpoint'),
      });
      expect(execPm2Calls.map(([verb]) => verb)).not.toContain('delete');
      expect(execPm2Calls.map(([verb]) => verb)).not.toContain('start');
      expect(run).not.toHaveBeenCalled();
    });

    it('preserves the readiness error when restoring the previous checkpoint throws', async () => {
      await startMtplxServer();
      execPm2Calls.length = 0;
      vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockImplementation(async () => ({
        reachable: pm2State?.status === 'online' && !pm2State.args.includes('Example/Other-MTP'),
      }));
      vi.spyOn(platform, 'isPortInUse').mockImplementation(async () => {
        if (!pm2State && execPm2Calls.some(([verb]) => verb === 'start')) throw new Error('restore port probe failed');
        return false;
      });
      const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const run = vi.fn();

      await expect(runOnMtplxCheckpoint('Example/Other-MTP', run)).rejects.toMatchObject({
        status: 503,
        code: 'MTPLX_SWITCH_FAILED',
        message: expect.stringContaining('MTPLX relaunched but never answered on its port'),
      });
      expect(logError).toHaveBeenCalledWith(expect.stringContaining('restore port probe failed'));
      expect(run).not.toHaveBeenCalled();
    });

    it('aborts a checkpoint that is still loading, stops it, and puts the previous pack back', async () => {
      await startMtplxServer({ port: 8010 });
      const controller = new AbortController();
      vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockImplementation(async () => {
        const args = pm2State?.args || [];
        const model = args[args.indexOf('--model') + 1];
        if (model === 'Example/Other-MTP') {
          controller.abort();
          return { reachable: false, models: null };
        }
        return { reachable: pm2State?.status === 'online', models: model ? [`served-${model}`] : null };
      });
      const run = vi.fn();
      await expect(runOnMtplxCheckpoint('Example/Other-MTP', run, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
      expect(run).not.toHaveBeenCalled();
      expect(servedModel()).toBe('Example/Qwen-MTP');
      expect(pm2State?.status).toBe('online');
    });

    it('aborts a checkpoint switch while MTPLX is still loading and keeps the saved launch line', async () => {
      const saved = { port: 8000, model: 'Example/Qwen-MTP', tuning: { depth: 2 } };
      settingsStore = { localLlm: { mtplx: { launch: saved } } };
      const controller = new AbortController();
      vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockImplementation(async () => {
        const args = pm2State?.args || [];
        if (args.includes('Example/Other-MTP')) {
          controller.abort();
          return { reachable: false, models: null };
        }
        return { reachable: false, models: null };
      });
      const run = vi.fn();
      await expect(runOnMtplxCheckpoint('Example/Other-MTP', run, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
      expect(run).not.toHaveBeenCalled();
      expect(pm2State?.status).not.toBe('online');
      expect(settingsStore.localLlm.mtplx.launch).toEqual(saved);
    });

    it('stops MTPLX again afterwards when it was not running before, even when fn throws, and keeps the saved launch line', async () => {
      const saved = { port: 8000, model: 'Example/Qwen-MTP', tuning: { depth: 2 } };
      settingsStore = { localLlm: { mtplx: { launch: saved } } };
      await expect(runOnMtplxCheckpoint('Example/Other-MTP', async () => {
        expect(settingsStore.localLlm.mtplx.launch).toEqual(saved);
        throw new Error('page failed');
      })).rejects.toThrow('page failed');
      expect(pm2State?.status).not.toBe('online');
      // The next on-demand start serves the operator's pack, not the bench one.
      expect(settingsStore.localLlm.mtplx.launch).toEqual(saved);
    });
  });

  describe('relaunchMtplxServerWithTuning', () => {
    beforeEach(() => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      resetForTest({ logFiles: {
        stdout: join(testLogDir, 'portos-mtplx-out.log'),
        stderr: join(testLogDir, 'portos-mtplx-error.log'),
      } });
    });

    // Readiness is what the caller's `applied: true` means, so most cases need
    // the endpoint to answer once the relaunched process is up.
    const answerOnceRunning = () => vi.spyOn(openAiModelsProbe, 'probeOpenAiModels')
      .mockImplementation(async () => ({ reachable: pm2State?.status === 'online' }));

    // Reachable UNLESS the running launch line carries `flag` — a tuning MTPLX
    // starts under but never serves under, with the previous configuration
    // coming back healthy. The restore now waits for readiness too, so a probe
    // pinned unreachable for everything would model both halves failing.
    const answerUnless = (flag) => vi.spyOn(openAiModelsProbe, 'probeOpenAiModels')
      .mockImplementation(async () => ({
        reachable: pm2State?.status === 'online' && !(pm2State.args || []).includes(flag),
      }));

    it('relaunches on the same checkpoint with the tuning flags added', async () => {
      await startMtplxServer({ port: 8010 });
      answerOnceRunning();
      const result = await relaunchMtplxServerWithTuning({ contextWindow: 32768 });

      expect(result.applied).toBe(true);
      expect(result.reason).toBeNull();
      const launch = execPm2Calls.filter((a) => a[0] === 'start').pop();
      expect(launch[launch.indexOf('--model') + 1]).toBe('Example/Qwen-MTP');
      expect(launch[launch.indexOf('--port') + 1]).toBe('8010');
      expect(launch[launch.indexOf('--context-window') + 1]).toBe('32768');
    });

    // The reading is labelled with the knob set the caller named, and nothing
    // else. Merging the previous run's flags in would launch a configuration
    // the record does not describe — and `compareTunings` would then rank two
    // readings against each other on labels neither one actually ran under.
    it('launches exactly the tuning it was given, not that plus the last one', async () => {
      await startMtplxServer({ tuning: { depth: 4 } });
      answerOnceRunning();
      const result = await relaunchMtplxServerWithTuning({ kvQuant: 'q8' });

      expect(result.config.tuning).toEqual({ kvQuant: 'q8' });
      const launch = execPm2Calls.filter((a) => a[0] === 'start').pop();
      expect(launch).not.toContain('--depth');
      expect(launch[launch.indexOf('--kv-quant') + 1]).toBe('q8');
    });

    // A sweep EXPECTS launch lines that do not work. Leaving the daemon down
    // would break the whole install's mtplx provider, not just the measurement.
    it('restores the previous configuration when MTPLX rejects the tuning', async () => {
      await startMtplxServer({ tuning: { depth: 2 } });
      answerOnceRunning();

      let rejectNext = true;
      const realExec = pm2Module.execPm2.getMockImplementation();
      vi.spyOn(pm2Module, 'execPm2').mockImplementation(async (args) => {
        const out = await realExec(args);
        if (args[0] === 'start' && args.includes('--context-window') && rejectNext) {
          rejectNext = false;
          pm2State = { name: MTPLX_APP, status: 'errored', pid: null, args: [] };
        }
        if (args[0] === 'logs') return { stdout: '', stderr: 'error: unrecognized arguments' };
        return out;
      });

      const result = await relaunchMtplxServerWithTuning({ contextWindow: 1048576 });
      expect(result.applied).toBe(false);
      expect(result.reason).toMatch(/MTPLX rejected that tuning/);
      // Back up on what it was serving before, not left down.
      expect(pm2State?.status).toBe('online');
      expect(result.config.tuning).toEqual({ depth: 2 });
      const restored = execPm2Calls.filter((a) => a[0] === 'start').pop();
      expect(restored).not.toContain('--context-window');
      expect(restored[restored.indexOf('--depth') + 1]).toBe('2');
    });

    // PM2 says `online` long before an MLX checkpoint is loaded, so a process
    // that never answers is a wedge — and measuring its timeouts would file
    // them as evidence for this tuning.
    it('restores the previous configuration when the relaunch never answers', async () => {
      await startMtplxServer({ tuning: { depth: 2 } });
      answerUnless('--context-window');
      const result = await relaunchMtplxServerWithTuning({ contextWindow: 65536 });
      expect(result.applied).toBe(false);
      expect(result.reason).toMatch(/never answered/);
      expect(result.config.tuning).toEqual({ depth: 2 });
      expect(pm2State?.status).toBe('online');
    });

    // The restore is only worth anything if the daemon is SERVING again when it
    // returns. `startMtplxServer` proves only that the process survived its
    // first seconds, and the caller measures immediately after — so returning
    // early would have it sample a checkpoint still loading, time every sample
    // out, and store a junk does-not-fit record that counts as "assessed".
    it('reports no config when the previous configuration could not be brought back', async () => {
      await startMtplxServer({ tuning: { depth: 2 } });
      // Nothing answers again — the tuned line, and the restore behind it.
      vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockResolvedValue({ reachable: false });
      const result = await relaunchMtplxServerWithTuning({ contextWindow: 65536 });
      expect(result.applied).toBe(false);
      expect(result.config).toBeNull();
    });

    // A launch line MTPLX ACCEPTS but the machine cannot hold dies partway
    // through loading the checkpoint — after the short startup window has
    // already returned. Waiting the full readiness budget out on a process PM2
    // has marked `errored` leaves the install's mtplx provider down for minutes
    // per bad launch line, and a sweep is expected to produce several.
    it('restores immediately when PM2 shows the relaunch died, not after the full budget', async () => {
      await startMtplxServer({ tuning: { depth: 2 } });
      answerUnless('--context-window');
      // Long enough that sitting it out would blow the per-test timeout, so the
      // assertion is about noticing the death rather than about the clock.
      resetForTest({
        startupWait: 20,
        startupPoll: 5,
        relaunchReadyTimeout: 60_000,
        relaunchPoll: 5,
      });

      const realExec = pm2Module.execPm2.getMockImplementation();
      vi.spyOn(pm2Module, 'execPm2').mockImplementation(async (args) => {
        const out = await realExec(args);
        // Comes up "online", then dies once the startup wait has already passed.
        if (args[0] === 'start' && args.includes('--context-window')) {
          setTimeout(() => { if (pm2State) pm2State.status = 'errored'; }, 30);
        }
        if (args[0] === 'logs') return { stdout: '', stderr: 'metal buffer allocation failed' };
        return out;
      });

      const result = await relaunchMtplxServerWithTuning({ contextWindow: 1048576 });
      expect(result.applied).toBe(false);
      // The two not-ready states are distinct: PM2 has a status and a log tail
      // for a process that DIED, and reporting that as "never answered on its
      // port" would discard the one fact that explains the failure.
      expect(result.reason).toMatch(/exited while loading/);
      expect(result.reason).toMatch(/metal buffer allocation failed/);
      expect(result.config.tuning).toEqual({ depth: 2 });

      // The restore relaunches, and `startMtplxServer` clears the log buffer and
      // lastExitError for the server it is about to start — so without putting
      // the failure back, the card would show a healthy daemon with empty logs
      // and the only record of WHY would be inside the assessment.
      const after = await getMtplxServerStatus();
      expect(after.lastExitError).toMatch(/exited while loading/);
      expect(after.recentLogs.join(' ')).toMatch(/restored the previous configuration/);
    });

    // "MTPLX rejected that tuning" is only true when `mtplx serve` actually ran.
    // `startMtplxServer` also throws from guards that fire BEFORE it launches
    // anything — most realistically the port still held by the daemon just
    // stopped — and blaming the tuning sends the user hunting a flag that was
    // never passed.
    it('does not blame the tuning for a failure that happened before MTPLX ran', async () => {
      await startMtplxServer({ tuning: { depth: 2 } });
      answerOnceRunning();
      // The stopped daemon is still holding the port when the next start tries.
      vi.spyOn(platform, 'isPortInUse').mockResolvedValue(true);

      const result = await relaunchMtplxServerWithTuning({ depth: 6 });
      expect(result.applied).toBe(false);
      expect(result.reason).toMatch(/could not start MTPLX/);
      expect(result.reason).not.toMatch(/rejected that tuning/);
    });

    it('refuses when PM2 cannot be read, without calling the daemon external', async () => {
      // `pm2 jlist` fails transiently while MTPLX is still answering: running,
      // but PortOS cannot prove it owns the process.
      vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockResolvedValue({ reachable: true });
      vi.spyOn(pm2Module, 'getAppStatusStrict').mockResolvedValue(null);
      const result = await relaunchMtplxServerWithTuning({ depth: 3 });
      expect(result.applied).toBe(false);
      expect(result.reason).toMatch(/could not read PM2/);
      // The misdiagnosis this replaced: telling a user their own managed daemon
      // was started outside PortOS points them at the wrong fix.
      expect(result.reason).not.toMatch(/outside PortOS/);
    });

    it('refuses when nothing is running, since there is no checkpoint to reuse', async () => {
      const result = await relaunchMtplxServerWithTuning({ depth: 3 });
      expect(result.applied).toBe(false);
      expect(result.reason).toMatch(/not running/);
      expect(execPm2Calls.some((a) => a[0] === 'start')).toBe(false);
    });

    // `model: null` means the running server is on MTPLX's OWN hard-coded
    // default. Restarting with null re-runs the cache resolution, which picks a
    // checkpoint — so the relaunch would serve a different model than the one
    // being measured, and file the reading under the wrong one.
    it('refuses when the launch line names no checkpoint it could reproduce', async () => {
      vi.spyOn(mtplxModels, 'listMtplxCachedModels').mockResolvedValue({ models: null, error: 'mtplx models timed out' });
      await startMtplxServer();
      answerOnceRunning();
      execPm2Calls.length = 0;

      const result = await relaunchMtplxServerWithTuning({ depth: 3 });
      expect(result.applied).toBe(false);
      expect(result.reason).toMatch(/own default checkpoint/);
      // Refused BEFORE stopping it — the server the user has is left alone.
      expect(execPm2Calls.map(([verb]) => verb)).not.toContain('delete');
      expect(execPm2Calls.map(([verb]) => verb)).not.toContain('start');
      expect(pm2State?.status).toBe('online');
    });

    it('will not stop a server PortOS did not start', async () => {
      vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockResolvedValue({ reachable: true });
      const result = await relaunchMtplxServerWithTuning({ depth: 3 });
      expect(result.applied).toBe(false);
      expect(result.reason).toMatch(/started outside PortOS/);
      expect(execPm2Calls.some((a) => a[0] === 'delete')).toBe(false);
    });

    // `applied: true` on an empty request would claim a configuration nobody
    // asked for — and a knob that normalized away leaves nothing to apply.
    it('makes no claim when there is no knob to apply', async () => {
      await startMtplxServer();
      execPm2Calls.length = 0;
      expect((await relaunchMtplxServerWithTuning({})).applied).toBe(false);
      expect((await relaunchMtplxServerWithTuning({ maxKvSize: 8192 })).applied).toBe(false);
      expect(execPm2Calls.some((a) => a[0] === 'start')).toBe(false);
    });

    // A PortOS restart re-adopts a live PM2 process by reading its argv back.
    // Losing the tuning there would make the next relaunch drop flags the
    // server is demonstrably running with.
    it('recovers the tuning from the launch line of a re-adopted process', async () => {
      pm2State = {
        name: MTPLX_APP,
        status: 'online',
        pid: 4242,
        args: ['serve', '--port', '8010', '--model', 'Example/Qwen-MTP', '--depth', '5', '--kv-quant', 'q8'],
      };
      const status = await getMtplxServerStatus();
      expect(status.config.tuning).toEqual({ depth: 5, kvQuant: 'q8' });
    });

    // Reading a running process is not user input: clamping a value into the
    // catalog's range would report `--depth 8` as `--depth 8`'s clamped cousin
    // and hand THAT to a restore, while the daemon demonstrably runs the
    // original. Installs upgrade independently, so a launch line predating a
    // tightened bound is exactly the case this hits.
    it('drops a re-adopted value outside the declared range instead of clamping it', async () => {
      pm2State = {
        name: MTPLX_APP,
        status: 'online',
        pid: 4242,
        args: ['serve', '--port', '8000', '--model', 'Example/Qwen-MTP', '--depth', '99', '--kv-quant', 'q8'],
      };
      const status = await getMtplxServerStatus();
      expect(status.config.tuning).toEqual({ kvQuant: 'q8' });
      expect(status.tuningFlags).toEqual(['--kv-quant', 'q8']);
    });
  });

  describe('installMtplx', () => {
    beforeEach(() => {
      vi.spyOn(streamingSpawn, 'runStreamingCommand').mockImplementation(successfulInstallStep);
    });

    it('installs the complete hash lock into a native private venv without brew or ambient pip', async () => {
      const emitted = [];
      const result = await installMtplx({ onProgress: ({ message }) => emitted.push(message) });
      expect(result.success).toBe(true);
      const calls = streamingSpawn.runStreamingCommand.mock.calls;
      expect(calls.map(([cmd]) => cmd)).toEqual(['/private/uv', '/private/uv']);
      expect(calls[0][1]).toEqual(['venv', '--python', 'cpython-3.11-macos-aarch64-none', '--managed-python', '--allow-existing', join(testLogDir, 'tools', 'mtplx')]);
      expect(calls[1][1]).toEqual(['pip', 'sync', '--python', join(testLogDir, 'tools', 'mtplx', 'bin', 'python3'), '--require-hashes', '--only-binary', ':all:', '--reinstall-package', 'mtplx', LOCK_PROFILES['mtplx-mlx'].lockFile]);
      expect(calls[1][3].timeoutMs).toBeGreaterThanOrEqual(20 * 60 * 1000);
      expect(emitted.join(' ')).toContain('hash-pinned');
      expect(calls.flatMap(([, args]) => args)).not.toContain('max');
    });

    it('discovers and starts the private installation without a global PATH entry', async () => {
      vi.stubEnv('PATH', '');
      await installMtplx();
      expect(await getMtplxServerStatus()).toMatchObject({ installed: true, runtimeReady: true });
      await startMtplxServer();
      const start = execPm2Calls.find((args) => args[0] === 'start');
      expect(start[1]).toBe(mtplxRuntime.mtplxManagedBinary());
    });

    it('hides a partially synced private executable from status, cache reads and starts', async () => {
      vi.stubEnv('PATH', '');
      let finishSync;
      let startSync;
      const gate = new Promise((resolve) => { finishSync = resolve; });
      const started = new Promise((resolve) => { startSync = resolve; });
      streamingSpawn.runStreamingCommand.mockImplementation(async (_cmd, args) => {
        if (args[0] === 'pip') {
          await createManagedEntry();
          startSync();
          await gate;
        }
        return { success: true };
      });
      const installed = installMtplx();
      await started;
      const status = await getMtplxServerStatus();
      expect(status).toMatchObject({ installed: false, runtimeReady: false });
      expect(mtplxModels.listMtplxCachedModels).not.toHaveBeenCalled();
      const startError = await startMtplxServer().catch((error) => error);
      finishSync();
      await installed;
      expect(startError).toMatchObject({ code: 'MTPLX_NOT_INSTALLED' });
      expect(execPm2Calls.some((args) => args[0] === 'start')).toBe(false);
      expect(await getMtplxServerStatus()).toMatchObject({ installed: true, runtimeReady: true });
    });

    it('does not report success when the installer leaves no executable', async () => {
      streamingSpawn.runStreamingCommand.mockResolvedValue({ success: true });
      await expect(installMtplx()).rejects.toMatchObject({ status: 502, code: 'MTPLX_INSTALL_FAILED', message: expect.stringContaining('executable') });
    });

    it('refuses before install when the private patched tool is unavailable', async () => {
      pythonSetup.resolvePatchedUv.mockResolvedValue({ ok: false, reason: 'Private uv bootstrap failed' });
      await expect(installMtplx()).rejects.toMatchObject({ code: 'MTPLX_INSTALLER_UNAVAILABLE' });
      expect(streamingSpawn.runStreamingCommand).not.toHaveBeenCalled();
    });

    it('shares overlapping installs instead of mutating the same virtualenv twice', async () => {
      const firstProgress = [];
      const secondProgress = [];
      const first = installMtplx({ onProgress: ({ message }) => firstProgress.push(message) });
      const second = installMtplx({ onProgress: ({ message }) => secondProgress.push(message) });
      await Promise.all([first, second]);
      expect(streamingSpawn.runStreamingCommand).toHaveBeenCalledTimes(2);
      expect(secondProgress).toEqual(firstProgress);
      expect(secondProgress.join(' ')).toContain('Completed pip');
      const count = firstProgress.length;
      await installMtplx();
      expect(firstProgress).toHaveLength(count);
      expect(secondProgress).toHaveLength(count);
    });

    it('refuses an older macOS before creating the runtime or installing packages', async () => {
      os.release.mockReturnValue('22.6.0');
      await expect(installMtplx()).rejects.toMatchObject({ code: 'MTPLX_UNSUPPORTED_PLATFORM', message: expect.stringContaining('macOS 14') });
      expect(pythonSetup.resolvePatchedUv).not.toHaveBeenCalled();
      expect(streamingSpawn.runStreamingCommand).not.toHaveBeenCalled();
    });

    it('refuses on a host that cannot run MLX at all', async () => {
      vi.spyOn(platform, 'isAppleSilicon').mockReturnValue(false);
      await expect(installMtplx()).rejects.toThrow(/macOS with Apple Silicon/);
      expect(streamingSpawn.runStreamingCommand).not.toHaveBeenCalled();
    });
  });

  /**
   * The Homebrew `mtplx` is a shell wrapper that downloads MTPLX itself — a
   * several-hundred-megabyte pip install — on its first invocation, and
   * `brew upgrade` re-arms it (the venv path carries the version). These pin
   * the status/start paths off that download, including when a private locked
   * install replaces the wrapper.
   *
   * Real files on disk rather than a mocked probe: what is being mirrored is
   * the wrapper's own `[ ! -x "$VENV/bin/mtplx" ]` guard, and only the
   * filesystem can prove the two agree.
   */
  describe('the lazily-bootstrapped Python runtime', () => {
    let runtimeDir = null;

    const wrapperOnPath = async (venv) => {
      const path = await writeMtplxWrapper(runtimeDir, venv);
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(path);
      return path;
    };
    const buildVenv = async (venv) => {
      await mkdir(join(venv, 'bin'), { recursive: true });
      await writeFile(join(venv, 'bin', 'mtplx'), '#!/bin/sh\n');
      await chmod(join(venv, 'bin', 'mtplx'), 0o755);
    };

    beforeEach(async () => {
      runtimeDir = await mkdtemp(join(tmpdir(), 'portos-mtplx-runtime-'));
      // The probe honours $MTPLX_BREW_VENV exactly as the wrapper does, so a
      // value in the developer's own environment would decide these tests.
      vi.stubEnv('MTPLX_BREW_VENV', '');
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      await rm(runtimeDir, { recursive: true, force: true });
    });

    it('does not spawn the cache read while the runtime is missing — that spawn IS the download', async () => {
      await wrapperOnPath(join(runtimeDir, 'venv-2.10.1'));

      const status = await getMtplxServerStatus();

      expect(status.installed).toBe(true);
      expect(status.runtimeReady).toBe(false);
      expect(mtplxModels.listMtplxCachedModels).not.toHaveBeenCalled();
      // "Not read" must not read as "read, and empty" — and a phantom error
      // here would say MTPLX's cache is broken rather than never fetched into.
      expect(status.cachedModels).toEqual([]);
      expect(status.cachedModelRows).toEqual([]);
      expect(status.cacheError).toBeNull();
    });

    it('reads the cache once the venv the wrapper names is actually there', async () => {
      const venv = join(runtimeDir, 'venv-2.10.1');
      await buildVenv(venv);
      await wrapperOnPath(venv);

      const status = await getMtplxServerStatus();

      expect(status.runtimeReady).toBe(true);
      expect(mtplxModels.listMtplxCachedModels).toHaveBeenCalled();
      expect(status.cachedModels).toEqual(['Example/Qwen-MTP']);
    });

    it('treats an mtplx that is not a Homebrew wrapper as ready — a pip install keeps working', async () => {
      const path = join(runtimeDir, 'mtplx');
      await writeFile(path, '#!/usr/bin/env python3\nfrom mtplx.cli import main\nmain()\n');
      await chmod(path, 0o755);
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(path);

      const status = await getMtplxServerStatus();

      expect(status.runtimeReady).toBe(true);
      expect(mtplxModels.listMtplxCachedModels).toHaveBeenCalled();
    });

    it('refuses a start rather than handing PM2 a process whose first act is a package download', async () => {
      await wrapperOnPath(join(runtimeDir, 'venv-2.10.1'));

      await expect(startMtplxServer()).rejects.toMatchObject({
        code: 'MTPLX_RUNTIME_NOT_BOOTSTRAPPED',
        status: 400,
      });
      // The eight-second startup window cannot survive the bootstrap, so this
      // start would have been reported to the user as a crashed daemon.
      expect(execPm2Calls.some((args) => args[0] === 'start')).toBe(false);
    });

    it('replaces an unbootstrapped wrapper through the locked installer without executing it', async () => {
      const binary = await wrapperOnPath(join(runtimeDir, 'venv-2.10.1'));
      const run = vi.spyOn(streamingSpawn, 'runStreamingCommand').mockImplementation(successfulInstallStep);
      await installMtplx();
      expect(run.mock.calls.map(([cmd]) => cmd)).toEqual(['/private/uv', '/private/uv']);
      expect(run.mock.calls.some(([cmd]) => cmd === binary)).toBe(false);
    });

    it('removes a partial entry point on sync failure and allows a caller-triggered retry', async () => {
      const entry = mtplxRuntime.mtplxManagedBinary();
      const run = vi.spyOn(streamingSpawn, 'runStreamingCommand').mockImplementation(async (_cmd, args) => {
        if (args[0] === 'venv') return { success: true };
        await mkdir(join(testLogDir, 'tools', 'mtplx', 'bin'), { recursive: true });
        await writeFile(entry, '#!/bin/sh');
        return { success: false, error: 'hash mismatch' };
      });
      await expect(installMtplx()).rejects.toMatchObject({ status: 502, code: 'MTPLX_INSTALL_FAILED' });
      await expect(readFile(entry)).rejects.toMatchObject({ code: 'ENOENT' });
      run.mockImplementation(successfulInstallStep);
      await expect(installMtplx()).resolves.toMatchObject({ success: true });
    });

  });

  describe('stopMtplxServer', () => {
    it('deletes the PM2 process it manages', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      await startMtplxServer();
      const result = await stopMtplxServer();
      expect(result.success).toBe(true);
      expect(pm2State).toBeNull();
    });

    it('will not claim to stop a server PortOS did not start', async () => {
      vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockResolvedValue({ reachable: true });
      const result = await stopMtplxServer();
      expect(result.success).toBe(false);
      expect(result.message).toMatch(/external process/i);
    });

    it('is a no-op when nothing is running', async () => {
      const result = await stopMtplxServer();
      expect(result.success).toBe(true);
      expect(result.message).toMatch(/not running/i);
    });
  });

  // ===========================================================================
  // LAZY START
  // ===========================================================================
  //
  // MTPLX cannot unload its checkpoint in place (its `--retrieval-idle-timeout`
  // covers retrieval models only), so the idle reaper stops the whole process
  // and the next PortOS request has to bring it back. There is no Start button
  // any more — this IS how MTPLX starts.
  describe('ensureMtplxRunning', () => {
    const startCalls = () => execPm2Calls.filter((c) => c[0] === 'start');

    beforeEach(() => {
      // A lazy start that never answers waits out the READINESS budget, not the
      // startup one — five real minutes by default. Shorten it here rather than
      // in the shared setup, which the give-up-path tests below depend on.
      resetForTest({ logFiles: {
        stdout: join(testLogDir, 'portos-mtplx-out.log'),
        stderr: join(testLogDir, 'portos-mtplx-error.log'),
      } });
    });

    it('is a no-op when the daemon is already online', async () => {
      pm2State = { name: MTPLX_APP, status: 'online', pid: 777, args: ['serve', '--port', '8000'] };

      const result = await ensureMtplxRunning();

      expect(result).toEqual({ ready: true, reason: null });
      expect(startCalls()).toHaveLength(0);
    });

    it('starts a stopped daemon and reports ready once it answers', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      // Not answering yet at the guard probe, answering by the readiness poll —
      // the ordinary cold-start shape for a multi-gigabyte MLX checkpoint.
      const probe = vi.spyOn(openAiModelsProbe, 'probeOpenAiModels');
      probe.mockResolvedValueOnce({ reachable: false })   // ensureMtplxRunning's "is someone else serving?" guard
        .mockResolvedValueOnce({ reachable: false })      // startMtplxServer's port-collision guard
        .mockResolvedValue({ reachable: true });          // startup poll

      const result = await ensureMtplxRunning();

      expect(result.ready).toBe(true);
      expect(startCalls()).toHaveLength(1);
    });

    // A server the user started outside PortOS answers on the port but has no
    // PM2 entry. Starting our own would collide, so back off and use it.
    it('does not start anything when something else already serves the port', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockResolvedValue({ reachable: true });

      const result = await ensureMtplxRunning();

      expect(result).toEqual({ ready: true, reason: null });
      expect(startCalls()).toHaveLength(0);
    });

    it('reports the reason rather than throwing when the start fails', async () => {
      // No binary on PATH — `startMtplxServer` throws a ServerError, and a
      // caller sitting in front of an inference request must get a reason back,
      // not an exception through its stack.
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(null);

      const result = await ensureMtplxRunning();

      expect(result.ready).toBe(false);
      expect(result.reason).toMatch(/not found on PATH/);
    });

    it('relaunches on the checkpoint and port the recovered config names', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      // Seed the recovered config the way a PortOS restart under a live daemon
      // would, then stop it — the relaunch must reuse that line, not guess.
      pm2State = { name: MTPLX_APP, status: 'online', pid: 5, args: ['serve', '--port', '8123', '--model', 'Example/Chosen-MTP'] };
      await getMtplxServerStatus();
      pm2State = null;

      await ensureMtplxRunning();

      const args = startCalls()[0].slice(startCalls()[0].indexOf('--') + 1);
      expect(args).toContain('8123');
      expect(args).toContain('Example/Chosen-MTP');
    });

    // The saved port is the ONLY record of where MTPLX belongs once PortOS has
    // restarted with it stopped — probing the default port instead would miss a
    // server already on the saved one and then collide with it on start.
    it.each([[8010, 8010], [null, 8000]])('probes the configured port %s with fallback %s', async (port, expectedPort) => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      const settings = await import('./settings.js');
      vi.spyOn(settings, 'getSettings').mockResolvedValue({ localLlm: { mtplx: { launch: { port } } } });
      const probe = vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockResolvedValue({ reachable: true });

      const result = await ensureMtplxRunning();

      expect(result.ready).toBe(true);
      expect(probe).toHaveBeenCalledWith(`http://127.0.0.1:${expectedPort}/v1`, expect.anything());
      expect(startCalls()).toHaveLength(0);
    });

    it('marks the daemon used, so a request resets the idle clock', async () => {
      pm2State = { name: MTPLX_APP, status: 'online', pid: 777, args: ['serve', '--port', '8000'] };
      const { reapIdleDaemons } = await import('../lib/managedDaemon.js');
      resetForTest({ idleMinutes: 1 });
      const before = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(before + 60_000);
      await ensureMtplxRunning();

      expect(await reapIdleDaemons(before + 60_000, { memoryStats: false })).not.toContain(MTPLX_APP);
      expect(await reapIdleDaemons(before + 120_000, { memoryStats: false })).toContain(MTPLX_APP);
    });
  });

  // #12723: every start of the daemon shares one exclusive slot, so a direct
  // start or a tuning relaunch cannot `pm2 delete` a wake that is still loading.
  describe('serializing starts against an on-demand wake (#12723)', () => {
    const count = (verb) => execPm2Calls.filter((c) => c[0] === verb).length;

    // Holds the next `pm2 start` until released, leaving that launch in flight.
    const holdNextPm2Start = () => {
      const record = pm2Module.execPm2.getMockImplementation();
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      const state = { reached: false, release: () => release() };
      pm2Module.execPm2.mockImplementation(async (args) => {
        if (args[0] === 'start' && !state.reached) {
          state.reached = true;
          await held;
        }
        return record(args);
      });
      return state;
    };

    let findBinary;
    beforeEach(() => {
      findBinary = vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
    });

    it('runs a direct start only after an in-flight wake settles, deleting nothing meanwhile', async () => {
      const hold = holdNextPm2Start();
      const wake = ensureMtplxRunning();
      await vi.waitFor(() => expect(hold.reached).toBe(true));
      const deletesBeforeStart = count('delete');

      // An unqueued start resolves the binary synchronously, before its first await.
      const binaryLookups = findBinary.mock.calls.length;
      const direct = startMtplxServer({ port: 8000 }).catch((err) => err);
      expect(findBinary.mock.calls.length).toBe(binaryLookups);

      hold.release();
      expect(await wake).toEqual({ ready: true, reason: null });
      // Queued behind the wake, the direct start finds it online and refuses
      // instead of replacing it.
      expect((await direct).message).toMatch(/already running/);
      expect(count('delete')).toBe(deletesBeforeStart);
      expect(count('start')).toBe(1);
      expect(pm2State.status).toBe('online');
    });

    it('queues a stop behind an in-flight start and then stops the launched daemon (#23827)', async () => {
      const hold = holdNextPm2Start();
      const start = startMtplxServer({ port: 8020 });
      await vi.waitFor(() => expect(hold.reached).toBe(true));
      const deletesBeforeStop = count('delete');

      const stop = stopMtplxServer();
      // Not yet run: the stop waits for the slot instead of deleting mid-launch.
      await new Promise((resolve) => setImmediate(resolve));
      expect(count('delete')).toBe(deletesBeforeStop);

      hold.release();
      await start;
      await stop;
      expect(pm2State).toBeNull();
      expect(count('delete')).toBe(deletesBeforeStop + 1);
    });

    it('resolves a wake issued during a tuning relaunch after it, with no second start', async () => {
      await startMtplxServer({ port: 8010 });
      execPm2Calls = [];
      const hold = holdNextPm2Start();
      const relaunch = relaunchMtplxServerWithTuning({ contextWindow: 32768 });
      // Held after the relaunch's stop: the daemon is down, which a wake
      // outside the slot reads synchronously as "start it".
      await vi.waitFor(() => expect(hold.reached).toBe(true));
      expect(pm2State).toBeNull();

      // The relaunched checkpoint takes a couple of probes to load, so a wake
      // outside the slot cannot settle by finding the port already answering.
      let loadingProbes = 2;
      vi.spyOn(openAiModelsProbe, 'probeOpenAiModels').mockImplementation(async () => {
        if (pm2State?.status !== 'online') return { reachable: false };
        if (loadingProbes > 0) {
          loadingProbes -= 1;
          return { reachable: false };
        }
        return { reachable: true };
      });

      const wake = ensureMtplxRunning();
      hold.release();

      expect((await relaunch).applied).toBe(true);
      expect(await wake).toEqual({ ready: true, reason: null });
      expect(count('start')).toBe(1);
      const launch = execPm2Calls.find((c) => c[0] === 'start');
      expect(launch[launch.indexOf('--context-window') + 1]).toBe('32768');
    });
  });

  describe('surviving an idle-reaper stop (#8105)', () => {
    // Bug #2 from the issue: `stopMtplxServer` clears `currentConfig`, and the
    // saved launch line used to hold only `model`/`port` — an assessment's
    // tuning relaunch was silently lost the moment the reaper stopped MTPLX.
    // Slotstream already persisted its own knob (`memoryGb`); MTPLX now does
    // the same for `tuning`, through the same shared `persistDaemonLaunchConfig`.
    it('relaunches with the same tuning it was started with after the idle reaper stops it', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      resetForTest({ idleMinutes: 1, keepLoaded: false });

      await startMtplxServer({ port: 8010, tuning: { depth: 5, kvQuant: 'q4' } });
      expect(settingsStore.localLlm.mtplx.launch).toEqual({
        port: 8010,
        model: 'Example/Qwen-MTP',
        tuning: { depth: 5, kvQuant: 'q4' },
      });
      execPm2Calls = [];

      const { reapIdleDaemons } = await import('../lib/managedDaemon.js');
      const stopped = await reapIdleDaemons(Date.now() + 10 * 60_000);
      expect(stopped).toContain(MTPLX_APP);
      expect(pm2State).toBeNull();

      await ensureMtplxRunning();

      const start = execPm2Calls.find((args) => args[0] === 'start');
      const relaunchArgs = start.slice(start.indexOf('--') + 1);
      expect(relaunchArgs[relaunchArgs.indexOf('--port') + 1]).toBe('8010');
      expect(relaunchArgs[relaunchArgs.indexOf('--model') + 1]).toBe('Example/Qwen-MTP');
      expect(relaunchArgs[relaunchArgs.indexOf('--depth') + 1]).toBe('5');
      expect(relaunchArgs[relaunchArgs.indexOf('--kv-quant') + 1]).toBe('q4');
    });
  });

  describe('isMtplxProvider', () => {
    it('matches a local MTPLX endpoint', () => {
      expect(isMtplxProvider({ type: 'api', endpoint: 'http://127.0.0.1:8000/v1', id: 'mtplx', mtplxBacked: true })).toBe(true);
    });

    // An MTPLX on a tailnet peer is someone else's process — PortOS must
    // neither start it nor count its traffic against this install's idle window.
    it('does not match an MTPLX on another machine', () => {
      expect(isMtplxProvider({ type: 'api', endpoint: 'http://100.64.0.5:8000/v1', id: 'mtplx', mtplxBacked: true })).toBe(false);
    });

    it.each(['api', 'cli', 'tui'])('matches a local %s provider', (type) => {
      expect(isMtplxProvider({ type, endpoint: 'http://127.0.0.1:8000/v1', id: 'mtplx', mtplxBacked: true })).toBe(true);
    });

    it('matches an OpenCode provider whose loopback endpoint is only in its config', () => {
      expect(isMtplxProvider({
        type: 'cli',
        command: 'opencode',
        mtplxBacked: true,
        envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { mtplx: { options: { baseURL: 'http://127.0.0.1:8000/v1' } } } }) },
      })).toBe(true);
    });

    // Regression for #8105: `localEndpointPort` returns a STRING, and the port
    // arm used to compare it with `===` against the numeric `currentConfig.port`
    // — always false, so an unnamed/unmarked provider pointed at wherever the
    // managed daemon is actually listening was never recognized.
    it('matches a bare endpoint pointed at the port the managed daemon is actually serving', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(BINARY);
      await startMtplxServer({ port: 8010 });

      expect(isMtplxProvider({ type: 'api', endpoint: 'http://127.0.0.1:8010/v1' })).toBe(true);
      expect(isMtplxProvider({ type: 'api', endpoint: 'http://127.0.0.1:8011/v1' })).toBe(false);
    });
  });

  /**
   * The catalog an MTPLX provider's "Refresh Models" merges in. MTPLX serves ONE
   * checkpoint per process and reports only that one, so without this a refresh
   * after pulling a second checkpoint answered with the same lone id.
   */
  it('keeps the cached-model export compatible with the discovery owner', async () => {
    const discovery = await import('./localCachedModels.js');
    expect(mtplxCachedModelIds).toBe(discovery.mtplxCachedModelIds);
  });

  describe('ensureMtplxProviderReady', () => {
    it('passes through a provider that is not MTPLX without touching PM2', async () => {
      const result = await ensureMtplxProviderReady({ type: 'api', endpoint: 'https://api.example.com/v1', id: 'remote' });

      expect(result).toEqual({ success: true });
      expect(execPm2Calls.filter((c) => c[0] === 'start')).toHaveLength(0);
    });

    it('surfaces a failed lazy start as an error the caller can report', async () => {
      vi.spyOn(processEnv, 'findCommandOnPath').mockReturnValue(null);

      const result = await ensureMtplxProviderReady({ type: 'api', endpoint: 'http://127.0.0.1:8000/v1', id: 'mtplx', mtplxBacked: true });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/not found on PATH/);
    });
  });

  // Every test routes real log writes through testLogDir (cleaned above), but
  // a `_resetMtplxServerStateForTests()` call with no `logFiles` falls back to
  // the module's DEFAULT_MTPLX_LOG_FILES (a fixed `tmpdir()` path, not an
  // mkdtemp root) — including the outer afterEach's own unconditional reset,
  // and an idle-reaper/watchdog callback that can still be in flight when a
  // test's assertions finish. Remove the DEFAULT path once here so a race
  // against that fallback never leaves the fixed-name files behind (#9032).
  afterAll(async () => {
    const { rm: rmDefaults } = await import('node:fs/promises');
    const { tmpdir: realTmpdir } = await import('node:os');
    const { join: joinPath } = await import('node:path');
    await rmDefaults(joinPath(realTmpdir(), 'portos-mtplx-out.log'), { force: true });
    await rmDefaults(joinPath(realTmpdir(), 'portos-mtplx-error.log'), { force: true });
  });
});
