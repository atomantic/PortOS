import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// The update contract: refusals happen before anything is downloaded, nvm gets
// its arguments positionally, and PortOS is pinned to the new Node only for a
// restart that actually launches.

const TMP = mkdtempSync(join(tmpdir(), 'node-runtime-'));
const NVM_DIR = join(TMP, 'nvm');
const ENV_PATH = join(TMP, '.env');
mkdirSync(NVM_DIR, { recursive: true });
writeFileSync(join(NVM_DIR, 'nvm.sh'), '# fixture\n');

const mocks = vi.hoisted(() => ({
  activity: { idle: true, blockers: [] },
  runStreamingCommand: vi.fn(),
  startPortosSelfUpdate: vi.fn(),
  checkPortosUpdatePreflight: vi.fn(),
}));

vi.mock('../lib/streamingSpawn.js', () => ({ runStreamingCommand: mocks.runStreamingCommand }));
vi.mock('./activeProcessing.js', () => ({ getSystemActivity: async () => ({ activity: mocks.activity }) }));
vi.mock('./updatePreflight.js', () => ({ checkPortosUpdatePreflight: mocks.checkPortosUpdatePreflight }));
vi.mock('./portosSelfUpdate.js', () => ({ startPortosSelfUpdate: mocks.startPortosSelfUpdate }));
vi.mock('./pm2.js', () => ({ getDaemonIdentity: async () => ({ pm2Version: '7.0.4', nodeVersion: '26.0.0' }) }));
vi.mock('../lib/portosEnv.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readPortosEnvValue: (key) => actual.readPortosEnvValue(key, ENV_PATH),
    upsertPortosEnvLine: (key, value) => actual.upsertPortosEnvLine(key, value, ENV_PATH),
  };
});

const { __testing, getNodeRuntimeJobs, startNodeUpdate } = await import('./nodeRuntime.js');
const { resolvePinnedNodeInterpreter } = await import('../lib/nodeInterpreterPin.js');

const running = process.version;
const [major, minor, patch] = running.slice(1).split('.').map(Number);
const NEXT = `v${major}.${minor}.${patch + 1}`;
const nodeBinary = join(NVM_DIR, 'versions', 'node', NEXT, 'bin', 'node');
const io = recordingOperatorIo();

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
});
