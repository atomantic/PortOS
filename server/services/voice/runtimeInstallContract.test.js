// One lifecycle contract over the five voice runtime installers: each runs its install through
// createRuntimeInstallJob and maps the shared status to the payload its client already reads.
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ServerError } from '../../lib/errorHandler.js';
import { markHostShuttingDown, resetHostShutdownFlagForTests } from '../../lib/hostShutdown.js';
import { cancelAllRuntimeInstalls, runInstallStep } from '../../lib/runtimeInstallJob.js';
import { pinArch, pinPlatform } from '../../lib/testHelper.js';
import { isProcessAlive } from '../../test/processAlive.js';

const { emitToOperators, installAvatar } = vi.hoisted(() => ({ emitToOperators: vi.fn(), installAvatar: vi.fn() }));

vi.mock('../socketIo.js', () => ({ emitToOperators }));
vi.mock('node:os', async importOriginal => ({ ...await importOriginal(), release: () => '25.0.0' }));
vi.mock('./qwen3TtsRuntime.js', () => ({
  getQwen3RuntimeStatus: async () => ({ ok: false }),
  QWEN3_TTS_LOCK_MARKER: '.portos-lock',
  QWEN3_TTS_REPO_DIR: '/example/qwen3',
  QWEN3_TTS_VENV: '/example/qwen3/venv',
  qwen3InstallUnsupportedReason: () => null,
  qwen3ManagedDigest: () => null,
}));
vi.mock('./avatarInstall.js', () => ({
  avatarBundle: async () => 'a'.repeat(24),
  avatarFilesPresent: async () => false,
  avatarMarker: '/example/avatar/installed',
  avatarPython: () => '/example/avatar/python',
  avatarRoot: '/example/avatar',
  installAvatar,
}));
vi.mock('./avatarWorker.js', () => ({
  DEFAULT_PORTRAIT_KEY: 'default',
  avatarError: (message, status = 409) => new ServerError(message, { status, code: 'VOICE_AVATAR' }),
  openAvatarWorker: vi.fn(),
}));
vi.mock('./config.js', () => ({ getVoiceConfig: async () => ({}), updateVoiceConfig: async () => ({}) }));

const POSIX = process.platform !== 'win32';
const restores = [];
let modules;

beforeAll(async () => {
  // AvatarForcing and AuK read the host once; pin Apple Silicon before they load.
  restores.push(pinPlatform('darwin'), pinArch('arm64'));
  modules = {
    qwen3: await import('./qwen3TtsInstall.js'),
    realtime: await import('./realtimeInstall.js'),
    avatar: await import('./avatarRuntime.js'),
    auk: await import('./aukRuntime.js'),
    gemma: await import('./conversationalGemmaSetup.js'),
  };
});
afterAll(() => { for (const restore of restores.splice(0)) restore(); });

const sophon = { size: '4B', home: join(tmpdir(), `sophon-contract-${randomUUID()}`) };
const sophonHost = { apple: true, darwin: 25, memory: 64 * (1024 ** 3) };
const gemmaDeps = {
  supported: true,
  resolveLlamaServerBinary: () => null,
  readGgufStat: async () => null,
  getHfToken: async () => null,
};
const aukNotify = vi.fn();

// Each adapter starts its installer with the contract's steps and reads back the client payload,
// normalized to { outcome, detail } with outcome in running | succeeded | failed | cancelled.
const INSTALLERS = [
  {
    name: 'Qwen3-TTS',
    joinsRunning: true,
    announced: () => emitToOperators.mock.calls.some(([event]) => event === 'voice:qwen3:install-changed'),
    start: perform => modules.qwen3.startQwen3Install({ perform }),
    cancel: () => modules.qwen3.cancelQwen3Install(),
    view: async () => {
      const { install } = await modules.qwen3.getQwen3InstallStatus();
      return { outcome: { installing: 'running', canceled: 'cancelled' }[install.phase] || install.phase, detail: install.detail };
    },
    failureDetail: 'The pinned step failed.',
  },
  {
    name: 'Sophon',
    joinsRunning: true,
    announced: () => emitToOperators.mock.calls.some(([event]) => event === 'voice:realtime:install-changed'),
    start: perform => modules.realtime.startRealtimeInstall(sophon, { host: sophonHost, perform: (_install, job) => perform(job) }),
    cancel: () => modules.realtime.cancelRealtimeInstall(),
    view: async () => {
      const install = modules.realtime.realtimeInstallStatus(sophon);
      return { outcome: { installing: 'running', canceled: 'cancelled' }[install.phase] || install.phase, detail: install.detail };
    },
    failureDetail: 'The pinned step failed.',
  },
  {
    name: 'AvatarForcing',
    announced: () => emitToOperators.mock.calls.some(([event]) => event === 'voice:avatar:changed'),
    start: perform => {
      installAvatar.mockImplementation(({ signal, progress }) => perform({ signal, report: progress }));
      return modules.avatar.manageAvatar('install');
    },
    cancel: () => modules.avatar.manageAvatar('cancel').catch(() => {}),
    view: async () => {
      const { phase, detail } = await modules.avatar.getAvatarStatus();
      const outcome = phase === 'installing' ? 'running' : phase === 'stopped' ? (detail === 'Installation canceled.' ? 'cancelled' : 'succeeded') : phase;
      return { outcome, detail };
    },
    // Only plain Errors carry operator-facing text; other failures are summarized.
    failureDetail: 'Installation failed. Check disk space and network access.',
  },
  {
    name: 'AuK',
    announced: () => aukNotify.mock.calls.length > 0,
    start: perform => modules.auk.startAukSetup(aukNotify, { perform }),
    cancel: () => modules.auk.cancelAukSetup(),
    view: async () => {
      const { state, stage, error } = await modules.auk.getAukStatus();
      return { outcome: { complete: 'succeeded', canceled: 'cancelled' }[state] || state, detail: error || stage };
    },
    failureDetail: 'The pinned step failed.',
  },
  {
    name: 'Conversational Gemma',
    announced: () => emitToOperators.mock.calls.some(([event]) => event === 'voice:conversationalGemma:changed'),
    start: perform => modules.gemma.startConversationalGemmaSetup({ ...gemmaDeps, perform }),
    cancel: () => modules.gemma.cancelConversationalGemmaSetup(gemmaDeps),
    view: async () => {
      const { phase, running, detail } = await modules.gemma.getConversationalGemmaSetupStatus(gemmaDeps);
      const outcome = running ? 'running' : phase === 'idle' && detail === 'Setup cancelled.' ? 'cancelled' : phase;
      return { outcome, detail };
    },
    failureDetail: 'The pinned step failed.',
  },
];

// Steps that report progress, then wait in a child process until it is stopped.
function childSteps() {
  const child = Promise.withResolvers();
  const perform = vi.fn(async ({ signal, report }) => {
    report('Step one…', 25);
    await runInstallStep(process.execPath, ['-e', 'console.log(process.pid); setInterval(() => {}, 1000)'], {
      signal, cwd: tmpdir(), timeoutMs: 20_000, onLine: line => child.resolve(Number(line)),
    });
  });
  return { perform, pid: child.promise };
}

const settle = async (installer, outcome) => {
  await vi.waitFor(async () => expect((await installer.view()).outcome).toBe(outcome), { timeout: 10_000 });
};
// Conversational Gemma's cancel answers before the run stops (llama.cpp's own install cannot be aborted).
const stopped = pid => vi.waitFor(() => expect(isProcessAlive(pid)).toBe(false), { timeout: 10_000 });

describe.each(INSTALLERS)('$name runtime install contract', (installer) => {
  afterEach(async () => {
    await installer.cancel();
    await cancelAllRuntimeInstalls();
    resetHostShutdownFlagForTests();
    emitToOperators.mockClear();
    aukNotify.mockClear();
  });

  it('reports progress while running and announces each change', async () => {
    const steps = childSteps();
    await installer.start(steps.perform);
    await steps.pid;
    expect(await installer.view()).toEqual({ outcome: 'running', detail: 'Step one…' });
    expect(installer.announced()).toBe(true);
  }, 20_000);

  it('runs one install at a time', async () => {
    const steps = childSteps();
    await installer.start(steps.perform);
    await steps.pid;
    const second = Promise.resolve().then(() => installer.start(steps.perform));
    // A repeat start either joins the running install or is refused; neither runs the steps again.
    if (installer.joinsRunning) await expect(second).resolves.toMatchObject({ busy: true });
    else await expect(second).rejects.toMatchObject({ status: 409 });
    expect(steps.perform).toHaveBeenCalledOnce();
  }, 20_000);

  it.skipIf(!POSIX)('cancel during a child step kills the child and settles cancelled', async () => {
    const steps = childSteps();
    await installer.start(steps.perform);
    const pid = await steps.pid;
    await installer.cancel();
    await settle(installer, 'cancelled');
    await stopped(pid);
  }, 20_000);

  it.skipIf(!POSIX)('host shutdown during a child step kills the child, settles cancelled and refuses a new start', async () => {
    const steps = childSteps();
    await installer.start(steps.perform);
    const pid = await steps.pid;
    markHostShuttingDown();
    await cancelAllRuntimeInstalls();
    await settle(installer, 'cancelled');
    await stopped(pid);
    await expect(Promise.resolve().then(() => installer.start(steps.perform))).rejects.toMatchObject({ status: 503 });
    expect(steps.perform).toHaveBeenCalledOnce();
  }, 20_000);

  it('refuses a start during shutdown before any other check, even while an install runs', async () => {
    const steps = childSteps();
    await installer.start(steps.perform);
    await steps.pid;
    markHostShuttingDown();
    await expect(Promise.resolve().then(() => installer.start(steps.perform))).rejects.toMatchObject({ status: 503 });
    expect(steps.perform).toHaveBeenCalledOnce();
  }, 20_000);

  it('a failed step settles failed with the installer’s operator message', async () => {
    await installer.start(async () => { throw new ServerError('The pinned step failed.', { status: 502 }); });
    await settle(installer, 'failed');
    expect((await installer.view()).detail).toBe(installer.failureDetail);
  });
});
