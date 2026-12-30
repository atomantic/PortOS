import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { pinPlatform } from '../lib/testHelper.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';

// The update contract: refusals happen before anything is downloaded, nvm gets
// its arguments positionally, and PortOS is pinned to the new Node only for a
// restart that actually launches.

const TMP = mkdtempSync(join(tmpdir(), 'node-runtime-'));
// `.nvm` so the LaunchAgent rewrite recognizes these as nvm paths.
const NVM_DIR = join(TMP, '.nvm');
const ENV_PATH = join(TMP, '.env');
mkdirSync(NVM_DIR, { recursive: true });
writeFileSync(join(NVM_DIR, 'nvm.sh'), '# fixture\n');

const mocks = vi.hoisted(() => ({
  home: null,
  failEnvWrite: false,
  activity: { idle: true, blockers: [] },
  runStreamingCommand: vi.fn(),
  startPortosSelfUpdate: vi.fn(),
  checkPortosUpdatePreflight: vi.fn(),
}));

// Keeps the LaunchAgent reads and writes away from the real home directory.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, homedir: () => mocks.home ?? actual.homedir() };
});
vi.mock('../lib/streamingSpawn.js', () => ({ runStreamingCommand: mocks.runStreamingCommand }));
vi.mock('./activeProcessing.js', () => ({ getSystemActivity: async () => ({ activity: mocks.activity }) }));
vi.mock('./updatePreflight.js', () => ({ checkPortosUpdatePreflight: mocks.checkPortosUpdatePreflight }));
vi.mock('./portosSelfUpdate.js', () => ({ startPortosSelfUpdate: mocks.startPortosSelfUpdate }));
vi.mock('./softwareHistory.js', () => ({ recordSoftwareMaintenance: async () => {} }));
vi.mock('./pm2.js', () => ({ getDaemonIdentity: async () => ({ pm2Version: '7.0.4', nodeVersion: '26.0.0' }) }));
vi.mock('../lib/portosEnv.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readPortosEnvValue: (key) => actual.readPortosEnvValue(key, ENV_PATH),
    upsertPortosEnvLine: async (key, value) => {
      if (mocks.failEnvWrite) throw new Error('disk full');
      return actual.upsertPortosEnvLine(key, value, ENV_PATH);
    },
  };
});

const { __testing, getNodeRuntimeJobs, startNodeUpdate } = await import('./nodeRuntime.js');
const { resolvePinnedNodeInterpreter } = await import('../lib/nodeInterpreterPin.js');

const running = process.version;
const [major, minor, patch] = running.slice(1).split('.').map(Number);
const NEXT = `v${major}.${minor}.${patch + 1}`;
const nodeBinary = join(NVM_DIR, 'versions', 'node', NEXT, 'bin', 'node');
const io = recordingOperatorIo();
mocks.home = TMP;

const readPin = () => readFileSync(ENV_PATH, 'utf8');

async function runNodeUpdate(options = {}) {
  const finished = Promise.withResolvers();
  const io = recordingOperatorIo(vi.fn((event, payload) => {
    if (event === 'portos:node-runtime:changed' && payload.reason === 'job-finished' && payload.kind === 'node-update') {
      finished.resolve();
    }
  }));
  const result = await startNodeUpdate({ version: NEXT, io, ...options });
  await finished.promise;
  return { result, emit: io.emit };
}

beforeEach(() => {
  mocks.failEnvWrite = false;
  process.env.NVM_DIR = NVM_DIR;
  __testing.resetNodeRuntimeCaches();
  writeFileSync(ENV_PATH, 'PGMODE=docker\n');
  mocks.activity = { idle: true, blockers: [] };
  mocks.checkPortosUpdatePreflight.mockResolvedValue({});
  mocks.startPortosSelfUpdate.mockResolvedValue({ started: true, tag: `v${major}.0.0` });
  mocks.runStreamingCommand.mockImplementation(async (cmd, args) => {
    if (cmd === 'bash' && args.includes('install')) {
      mkdirSync(dirname(nodeBinary), { recursive: true });
      writeFileSync(nodeBinary, '');
    }
    return { success: true };
  });
  vi.stubGlobal('fetch', vi.fn(async (url) => ({
    ok: true,
    json: async () => (String(url).includes('nodejs.org')
      ? [{ version: NEXT, lts: false, security: true, date: '2026-10-21' }, { version: running, lts: false, security: false }]
      : { version: '7.0.4' }),
  })));
});

afterEach(() => {
  delete process.env.PORTOS_NODE_INTERPRETER;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

afterAll(() => rmSync(TMP, { recursive: true, force: true }));

// nvm does not exist on Windows; there the update is refused up front.
it.runIf(process.platform === 'win32')('refuses to update Node on Windows', async () => {
  await expect(startNodeUpdate({ version: NEXT, io })).rejects.toMatchObject({ code: 'NODE_UPDATE_UNAVAILABLE' });
  expect(mocks.runStreamingCommand).not.toHaveBeenCalled();
});

describe.skipIf(process.platform === 'win32')('startNodeUpdate', () => {
  it('installs with nvm, pins PortOS to the new binary and launches the restart', async () => {
    const { result, emit } = await runNodeUpdate();

    expect(result).toEqual({ started: true, restart: true, jobId: expect.any(String) });
    expect(emit).not.toHaveBeenCalledWith('portos:update:error', expect.anything());

    const install = mocks.runStreamingCommand.mock.calls.find(([, args]) => args.includes('install'));
    // The script body is constant; the version only ever arrives as "$@".
    expect(install[1][1]).not.toContain(NEXT);
    expect(install[1].slice(-2)).toEqual(['install', NEXT]);
    expect(readPin()).toContain(`PORTOS_NODE_INTERPRETER=${nodeBinary}`);
    expect(mocks.startPortosSelfUpdate).toHaveBeenCalledWith(expect.objectContaining({ mode: 'refresh', preflightAlreadyRun: true }));
  });

  // pm2 exports the pin into a pinned server's env, and an exported pin beats
  // .env, so every update after the first used to restart on the old Node.
  it('launches the restart on the new pin when the server already has an older one exported', async () => {
    const oldBinary = join(NVM_DIR, 'versions', 'node', running, 'bin', 'node');
    mkdirSync(dirname(oldBinary), { recursive: true });
    writeFileSync(oldBinary, '');
    process.env.PORTOS_NODE_INTERPRETER = oldBinary;
    let pinAtLaunch = null;
    mocks.startPortosSelfUpdate.mockImplementation(async () => {
      pinAtLaunch = resolvePinnedNodeInterpreter({ envPath: ENV_PATH });
      return { started: true };
    });

    const { emit } = await runNodeUpdate();

    expect(emit).not.toHaveBeenCalledWith('portos:update:error', expect.anything());
    expect(pinAtLaunch).toBe(nodeBinary);
  });

  it('refuses a version that is not on offer before running anything', async () => {
    await expect(startNodeUpdate({ version: 'v99.0.0', io })).rejects.toMatchObject({ code: 'NODE_VERSION_NOT_OFFERED' });
    expect(mocks.runStreamingCommand).not.toHaveBeenCalled();
  });

  it('refuses while PortOS is busy, naming what it waits for', async () => {
    mocks.activity = { idle: false, blockers: [{ label: '1 video render' }] };
    await expect(startNodeUpdate({ version: NEXT, io })).rejects.toMatchObject({ code: 'SYSTEM_BUSY', message: expect.stringContaining('1 video render') });
    expect(mocks.runStreamingCommand).not.toHaveBeenCalled();
  });

  it('proceeds while busy when the owner acknowledges it, through the post-install restart check too', async () => {
    mocks.activity = { idle: false, blockers: [{ label: '1 video render' }] };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { result, emit } = await runNodeUpdate({ acknowledgeBusy: true });

    expect(result).toEqual({ started: true, restart: true, jobId: expect.any(String) });
    expect(emit).not.toHaveBeenCalledWith('portos:update:error', expect.anything());
    expect(readPin()).toContain(`PORTOS_NODE_INTERPRETER=${nodeBinary}`);
  });

  it('restores the previous pin when the restart is refused after the install', async () => {
    mocks.startPortosSelfUpdate.mockRejectedValue(Object.assign(new Error('Update already in progress'), { code: 'UPDATE_IN_PROGRESS' }));
    const { emit, result } = await runNodeUpdate();

    expect(readPin()).not.toContain(nodeBinary);
    const { lastJob } = getNodeRuntimeJobs();
    const terminal = { event: 'error', jobId: result.jobId, message: 'Update already in progress' };
    expect(lastJob.lines.at(-1)).toMatchObject(terminal);
    expect(emit).toHaveBeenCalledWith('portos:update:step', expect.objectContaining(terminal));
    expect(emit).toHaveBeenCalledWith('portos:update:error', expect.objectContaining({ message: 'Update already in progress' }));
  });

  it('puts the exported pin back when the restart is refused', async () => {
    const oldBinary = join(NVM_DIR, 'versions', 'node', running, 'bin', 'node');
    process.env.PORTOS_NODE_INTERPRETER = oldBinary;
    mocks.startPortosSelfUpdate.mockRejectedValue(new Error('Update already in progress'));
    const { emit } = await runNodeUpdate();

    expect(emit).toHaveBeenCalledWith('portos:update:error', expect.anything());

    expect(process.env.PORTOS_NODE_INTERPRETER).toBe(oldBinary);
  });

  it('leaves the pin unexported after a refused restart when none was exported before', async () => {
    mocks.startPortosSelfUpdate.mockRejectedValue(new Error('Update already in progress'));
    const { emit } = await runNodeUpdate();

    expect(emit).toHaveBeenCalledWith('portos:update:error', expect.anything());

    expect(process.env.PORTOS_NODE_INTERPRETER).toBeUndefined();
  });

  it('forwards the busy acknowledgement to the restart preflight and the launch', async () => {
    await runNodeUpdate({ acknowledgeBusy: true });

    expect(mocks.checkPortosUpdatePreflight).toHaveBeenCalledTimes(2);
    expect(mocks.checkPortosUpdatePreflight).toHaveBeenLastCalledWith({ acknowledgeFork: true, acknowledgeInterruption: true });
    expect(mocks.startPortosSelfUpdate).toHaveBeenCalledWith(expect.objectContaining({ acknowledgeInterruption: true }));
  });

  it('does not acknowledge an interruption the owner did not', async () => {
    await runNodeUpdate();

    expect(mocks.checkPortosUpdatePreflight).toHaveBeenLastCalledWith({ acknowledgeFork: true, acknowledgeInterruption: false });
    expect(mocks.startPortosSelfUpdate.mock.calls[0][0]).not.toHaveProperty('acknowledgeInterruption');
  });

  describe('after the launch', () => {
    const oldBinary = join(NVM_DIR, 'versions', 'node', running, 'bin', 'node');
    const agentPath = join(TMP, 'Library', 'LaunchAgents', `pm2.${userInfo().username}.plist`);
    const oldAgent = `<string>${dirname(oldBinary)}:/usr/bin</string>`;
    let completion;
    let restorePlatform;

    beforeEach(() => {
      restorePlatform = pinPlatform('darwin');
      mkdirSync(dirname(agentPath), { recursive: true });
      writeFileSync(agentPath, oldAgent);
      writeFileSync(ENV_PATH, `PORTOS_NODE_INTERPRETER=${oldBinary}\n`);
      process.env.PORTOS_NODE_INTERPRETER = oldBinary;
      completion = Promise.withResolvers();
      mocks.startPortosSelfUpdate.mockResolvedValue({ started: true, completion: completion.promise });
      vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      restorePlatform();
      rmSync(agentPath, { force: true });
      vi.restoreAllMocks();
    });

    const expectRestored = () => vi.waitFor(() => {
      expect(readPin()).toContain(`PORTOS_NODE_INTERPRETER=${oldBinary}`);
      expect(process.env.PORTOS_NODE_INTERPRETER).toBe(oldBinary);
      expect(readFileSync(agentPath, 'utf8')).toBe(oldAgent);
    });
    const settled = () => new Promise((resolve) => setImmediate(resolve));
    const expectKept = () => {
      expect(readPin()).toContain(`PORTOS_NODE_INTERPRETER=${nodeBinary}`);
      expect(process.env.PORTOS_NODE_INTERPRETER).toBe(nodeBinary);
      expect(readFileSync(agentPath, 'utf8')).toContain(dirname(nodeBinary));
    };

    it('restores the pin and the LaunchAgent when the update fails', async () => {
      await runNodeUpdate();
      expectKept();
      // The update script restores the same things once this server is stopped.
      expect(mocks.startPortosSelfUpdate).toHaveBeenCalledWith(expect.objectContaining({ nodePinRestore: {
        pinned: nodeBinary, saved: oldBinary, exported: oldBinary,
        launchAgent: { file: agentPath, contents: oldAgent },
      } }));

      completion.resolve({ success: false, failedStep: 'starting' });
      await expectRestored();
    });

    it('restores them when the update cannot be observed to the end', async () => {
      await runNodeUpdate();
      completion.reject(new Error('supervisor lost'));
      await expectRestored();
    });

    const takenOverBy = (outcome) => ({ success: false, superseded: true, replacement: Promise.resolve(outcome) });

    it('restores them when the update that took over fails, also after a second takeover', async () => {
      await runNodeUpdate();
      const takeover = Promise.withResolvers();
      completion.resolve({ success: false, superseded: true, replacement: takeover.promise });
      await settled();
      expectKept();

      takeover.resolve(takenOverBy({ success: false, failedStep: 'git-pull' }));
      await expectRestored();
    });

    it('restores them when the update that took over cannot start', async () => {
      await runNodeUpdate();
      completion.resolve({ success: false, superseded: true, replacement: Promise.reject(new Error('spawn EACCES')) });
      await expectRestored();
    });

    // The waiting update moved the pin and LaunchAgent from `original` to `oldBinary` before this one took it over.
    describe('that took over another Node.js update', () => {
      const original = join(NVM_DIR, 'versions', 'node', 'v1.0.0', 'bin', 'node');
      const originalAgent = { file: agentPath, contents: `<string>${dirname(original)}:/usr/bin</string>` };
      const expectOriginal = () => vi.waitFor(() => {
        expect(readPin()).toContain(`PORTOS_NODE_INTERPRETER=${original}`);
        expect(process.env.PORTOS_NODE_INTERPRETER).toBeUndefined();
        expect(readFileSync(agentPath, 'utf8')).toBe(originalAgent.contents);
      });
      const takeOver = ({ onNodePinInherited }) => onNodePinInherited({ pinned: nodeBinary, saved: original, exported: null, launchAgent: originalAgent });

      it('restores the runtime from before the first of them', async () => {
        mocks.startPortosSelfUpdate.mockImplementation(async (options) => {
          takeOver(options);
          return { started: true, completion: completion.promise };
        });
        await runNodeUpdate();
        expectKept();

        completion.resolve({ success: false });
        await expectOriginal();
      });

      it('restores it when this update then fails to start', async () => {
        mocks.startPortosSelfUpdate.mockImplementation(async (options) => {
          takeOver(options);
          throw new Error('spawn EACCES');
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await runNodeUpdate();
        await expectOriginal();
      });
    });

    it.each([
      ['succeeded', { success: true }],
      ['was taken over by one that succeeded', takenOverBy({ success: true })],
      ['was taken over by one with an unknown outcome', takenOverBy({ success: false, uncertain: true })],
      ['has an unknown outcome', { success: false, uncertain: true }],
    ])('keeps the pin when the update %s', async (_name, outcome) => {
      await runNodeUpdate();
      completion.resolve(outcome);
      await settled();
      expectKept();
    });

    // As after a takeover from the Command Runner, which restores the files but not this server's environment.
    it('restores its own environment when the files are already restored', async () => {
      await runNodeUpdate();
      writeFileSync(ENV_PATH, `PORTOS_NODE_INTERPRETER=${oldBinary}\n`);
      writeFileSync(agentPath, oldAgent);

      completion.resolve({ success: false });
      await expectRestored();
    });

    it('leaves a newer pin and its LaunchAgent alone', async () => {
      await runNodeUpdate();
      const newer = join(NVM_DIR, 'versions', 'node', 'v99.0.0', 'bin', 'node');
      writeFileSync(ENV_PATH, `PORTOS_NODE_INTERPRETER=${newer}\n`);
      process.env.PORTOS_NODE_INTERPRETER = newer;
      writeFileSync(agentPath, dirname(newer));

      completion.resolve({ success: false });
      await settled();

      expect(readPin()).toContain(newer);
      expect(process.env.PORTOS_NODE_INTERPRETER).toBe(newer);
      expect(readFileSync(agentPath, 'utf8')).toBe(dirname(newer));
    });

    it('still restores the rest when one rollback step fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await runNodeUpdate();
      mocks.failEnvWrite = true;

      completion.resolve({ success: false });

      await vi.waitFor(() => expect(readFileSync(agentPath, 'utf8')).toBe(oldAgent));
      expect(process.env.PORTOS_NODE_INTERPRETER).toBe(oldBinary);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    });
  });
});
