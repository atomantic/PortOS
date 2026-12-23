import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pinPlatform, waitForAbort } from '../lib/testHelper.js';
import { slotstreamBinDir } from '../lib/slotstreamModels.js';
import { getModelManifest, resetModelManifestCache } from './modelManifest.js';

const { tempRoot, makeProxy, cleanup } = await vi.hoisted(async () => {
  const { mockPathsDataRoot } = await import('../lib/mockPathsDataRoot.js');
  return mockPathsDataRoot({ prefix: 'portos-local-runtime-setup-' });
});
vi.mock('../lib/fileUtils.js', async (importOriginal) => makeProxy(await importOriginal()));
afterAll(cleanup);

const probe = vi.hoisted(() => ({ probeOpenAiModels: vi.fn() }));
vi.mock('../lib/openAiModelsProbe.js', () => probe);

const pathLookup = vi.hoisted(() => ({
  findCommandOnPath: vi.fn(() => null),
  safeChildProcessEnv: (extra = {}) => ({ ...extra }),
  safeChildProcessOptions: (opts = {}) => opts,
}));
vi.mock('../lib/processEnv.js', () => pathLookup);

const streaming = vi.hoisted(() => ({ runStreamingCommand: vi.fn(async () => ({ success: true })) }));
vi.mock('../lib/streamingSpawn.js', () => streaming);

const commands = vi.hoisted(() => ({ commandExists: vi.fn(async () => true) }));
vi.mock('../lib/commandExists.js', () => commands);

// The three managers this module delegates to for the runtimes PortOS already
// knew how to install. Mocked so the suite never touches Homebrew or a daemon.
const llama = vi.hoisted(() => ({ installLlamaServer: vi.fn(async () => ({ success: true })) }));
vi.mock('./llamaServerManager.js', () => llama);
const localLlm = vi.hoisted(() => ({
  installBackend: vi.fn(async () => ({ success: true })),
  controlOllamaServer: vi.fn(async () => ({ success: true })),
}));
vi.mock('./localLlm.js', () => localLlm);
const lmStudio = vi.hoisted(() => ({
  isAppInstalled: vi.fn(() => false),
  resolveLmsBinary: vi.fn(() => pathLookup.findCommandOnPath('lms')),
}));
vi.mock('./lmStudioManager.js', () => lmStudio);
// MTPLX's model cache — this module reads it directly (the checklist's refusals
// and its `pull-start` download button are phrased for THIS surface, so the
// reading happens here rather than inside the manager).
const mtplxCache = vi.hoisted(() => ({ listMtplxCachedModels: vi.fn() }));
// PARTIAL mock: only the subprocess call is faked. `describeMtplxCache` and
// `pickMtplxCachedModel` are pure classifiers of that output, and stubbing them
// would let a wrong reading of a real cache listing pass here.
vi.mock('../lib/mtplxModels.js', async (importOriginal) => ({ ...(await importOriginal()), ...mtplxCache }));
// The install and the launch itself are delegated to the PM2-backed manager
// (`portos-mtplx`) — its Homebrew/pip install and `mtplx serve` launch line are
// covered in `mtplxServerManager.test.js`. This suite asserts the delegation.
const mtplx = vi.hoisted(() => ({
  installMtplx: vi.fn(async () => ({ success: true })),
  startMtplxServer: vi.fn(async () => ({ success: true, endpoint: 'http://127.0.0.1:8000/v1' })),
  MTPLX_UNSUPPORTED_REASON: 'MTPLX runs only on macOS with Apple Silicon.',
}));
vi.mock('./mtplxServerManager.js', () => mtplx);
// The vLLM compose project's clone / build / prepare / start. Mocked so this
// suite asserts what the REGISTRY does — offers the action, refuses the wrong
// one, delegates — while the manager's own suite covers what it does on disk.
const vllmManager = vi.hoisted(() => ({
  VLLM_PROVISION_RETIRED: 'PortOS no longer builds or downloads the legacy HyperQwen stack.',
  readVllmQwenSetupState: vi.fn(async () => 'ready'),
  startVllmQwenProject: vi.fn(async () => ({ success: true })),
}));
vi.mock('./vllmQwenManager.js', () => vllmManager);
const slotstream = vi.hoisted(() => ({
  installSlotstream: vi.fn(async () => ({ success: true })),
  startSlotstreamServer: vi.fn(async () => ({ success: true })),
}));
vi.mock('./slotstreamServerManager.js', async (importOriginal) => ({ ...(await importOriginal()), ...slotstream }));
const splash = vi.hoisted(() => ({
  supportsManagedSplash: vi.fn(),
  readInstalledSplashVersion: vi.fn(),
  configuredSplashModel: vi.fn(async () => 'inkling2-mini'),
  SPLASH_UNSUPPORTED_REASON: 'Splash requires macOS 26.4 or later and an Apple M3 or newer.',
  installSplashRuntime: vi.fn(),
  startSplashServer: vi.fn(),
}));
vi.mock('./splashManagedRuntime.js', () => splash);
vi.mock('./splashServerManager.js', () => splash);
const mkserve = vi.hoisted(() => ({
  supportsMkserve: vi.fn(),
  readMkserveInstall: vi.fn(),
  MKSERVE_UNSUPPORTED_REASON: 'mkserve requires Apple M5 Max.',
  installMkserve: vi.fn(),
  startMkserveServer: vi.fn(),
}));
vi.mock('./mkserveRuntimeInstall.js', () => mkserve);
vi.mock('./mkserveRuntimeManager.js', () => mkserve);
const omlx = vi.hoisted(() => ({
  supportsOmlx: vi.fn(),
  readInstalledOmlxVersion: vi.fn(),
  OMLX_UNSUPPORTED_REASON: 'Managed oMLX requires Apple Silicon.',
  installOmlxRuntime: vi.fn(),
  startOmlxServer: vi.fn(),
}));
vi.mock('./omlxManagedRuntime.js', () => omlx);
vi.mock('./omlxServerManager.js', () => omlx);
const providerSync = vi.hoisted(() => ({ syncRuntimeProviderModels: vi.fn(async () => false) }));
vi.mock('./localRuntimeProviderSync.js', () => providerSync);
// The SGLang project on disk, and the CUDA probe its start row consults BEFORE
// docker — mocked so no assertion depends on the developer's actual GPU.
// PARTIAL: the env-var name and directory leaf the placement loop is keyed on
// are constants this row imports, and the two `.env` helpers must be stubbed so
// no assertion here can be answered by (or write into) the developer's install.
const sglangProject = vi.hoisted(() => ({
  inspectSglangQwenProject: vi.fn(),
  sglangStartBlockedReason: vi.fn(() => null),
  sglangProjectDirIsSettled: vi.fn(() => false),
  recordSglangProjectDir: vi.fn(async () => {}),
}));
vi.mock('../lib/sglangQwenProject.js', async (importOriginal) => ({ ...(await importOriginal()), ...sglangProject }));
// `wsl.exe`. Mocked because the real one answers on a developer's Windows box —
// the placement tests would then assert against THAT machine's distro.
const wsl = vi.hoisted(() => ({ detectWslProjectDir: vi.fn() }));
vi.mock('../lib/wslDistro.js', async (importOriginal) => ({ ...(await importOriginal()), ...wsl }));
const cuda = vi.hoisted(() => ({ getCudaCapability: vi.fn() }));
vi.mock('../lib/cudaCapability.js', () => cuda);

import { LOCAL_RUNTIMES } from '../lib/localProviderRuntime.js';
import {
  describeRuntimeSetup, readRuntimeWeights, runLocalRuntimeSetup, runtimeSetupBlockedReason, SETUP_ACTIONS,
} from './localRuntimeSetup.js';

const unreachable = { reachable: false, models: null, error: 'ECONNREFUSED' };
const reachable = (models = ['mtplx']) => ({ reachable: true, models, error: null });

const cachedModels = (models) => ({ models, error: null });

const preparedSglangProject = { dir: '/home/example/sglang-qwen38', hasProject: true, composeFile: 'docker-compose.yml', hasWeights: true, weightsRoot: '/home/example/sglang-qwen38/hf-cache/hub' };
/** What `wsl.exe` says on a Windows host with an ordinary distro. */
const SGLANG_WSL_DIR = '\\\\wsl.localhost\\Ubuntu\\home\\example\\sglang-qwen38';

beforeEach(() => {
  sglangProject.inspectSglangQwenProject.mockResolvedValue(preparedSglangProject);
  sglangProject.sglangStartBlockedReason.mockReturnValue(null);
  sglangProject.sglangProjectDirIsSettled.mockImplementation(() => Boolean(process.env.SGLANG_QWEN_PROJECT_DIR));
  wsl.detectWslProjectDir.mockResolvedValue({ dir: SGLANG_WSL_DIR, distro: 'Ubuntu', home: '\\\\wsl.localhost\\Ubuntu\\home\\example' });
  // Default to the verified Hopper cell; the hardware cases override it.
  cuda.getCudaCapability.mockResolvedValue({ status: 'available', gpus: [{ name: 'NVIDIA H200', computeCap: '9.0', vramGb: 141 }] });
  // Implementations AND return values (not just call records) survive
  // `clearAllMocks`, so a probe implementation left over from an earlier test
  // would drive this module's poll loop for its full timeout.
  probe.probeOpenAiModels.mockReset();
  vllmManager.readVllmQwenSetupState.mockResolvedValue('ready');
  vllmManager.startVllmQwenProject.mockResolvedValue({ success: true });
  mtplxCache.listMtplxCachedModels.mockResolvedValue(cachedModels([{ repo_id: 'Example/MTP-Model', validation: { ok: true } }]));
  mtplx.installMtplx.mockResolvedValue({ success: true });
  mtplx.startMtplxServer.mockResolvedValue({ success: true, endpoint: 'http://127.0.0.1:8000/v1' });
});

afterEach(async () => {
  vi.clearAllMocks();
  pathLookup.findCommandOnPath.mockReturnValue(null);
  lmStudio.isAppInstalled.mockReturnValue(false);
  commands.commandExists.mockResolvedValue(true);
  streaming.runStreamingCommand.mockResolvedValue({ success: true });
  // The placement loop writes this on a Windows host so the rest of the run
  // resolves the detected directory; it must not leak into the next test.
  delete process.env.SGLANG_QWEN_PROJECT_DIR;
  await rm(join(tempRoot, 'model-manifest.json'), { force: true });
  resetModelManifestCache();
});

describe('describeRuntimeSetup', () => {
  it('blocks a stopped Slotstream with an empty cache instead of offering a Start that cannot work', () => {
    const restore = pinPlatform('darwin');
    try {
      expect(describeRuntimeSetup('slotstream', { installed: true, running: false, weights: 'empty' }))
        .toMatchObject({ action: null, actionLabel: null, blockedReason: expect.stringContaining('add a checkpoint') });
      expect(describeRuntimeSetup('slotstream', { installed: true, running: false, weights: 'ready' }))
        .toMatchObject({ action: 'start', blockedReason: null });
    } finally { restore(); }
  });

  it.each(['linux', 'win32'])('blocks an uninstalled SGLang on %s since PortOS never installs it', (platform) => {
    const restore = pinPlatform(platform);
    try {
      expect(describeRuntimeSetup('sglang', { installed: false, running: false }))
        .toMatchObject({ action: null, actionLabel: null, blockedReason: expect.stringMatching(/does not install this stack/) });
    } finally { restore(); }
  });

  it('never installs or starts the operator-run Rapid-MLX server', () => {
    const restore = pinPlatform('darwin');
    try {
      expect(describeRuntimeSetup('rapidmlx', { installed: false, running: false }))
        .toMatchObject({ action: null, blockedReason: expect.stringMatching(/does not install Rapid-MLX/) });
      expect(describeRuntimeSetup('rapidmlx', { installed: true, running: false })).toBeNull();
    } finally { restore(); }
  });

  it('offers install AND start when nothing is there yet', () => {
    const restore = pinPlatform('darwin');
    expect(describeRuntimeSetup('mtplx', { installed: false, running: false })).toEqual({
      runtime: 'mtplx',
      label: 'MTPLX',
      action: 'install-start',
      actionLabel: 'Install & start MTPLX',
      provisions: false,
      blockedReason: null,
    });
    restore();
  });

  it('offers only a start once the runtime is installed', () => {
    const restore = pinPlatform('darwin');
    expect(describeRuntimeSetup('mtplx', { installed: true, running: false })).toMatchObject({
      action: 'start',
      actionLabel: 'Start MTPLX',
    });
    restore();
  });

  it('offers the DOWNLOAD, not a start, when the installed runtime has no weights', () => {
    // The catch-22 this exists to end: "installed ✓ / not responding — press
    // Start", where Start could only ever answer "no model weights are cached".
    const restore = pinPlatform('darwin');
    for (const weights of ['empty', 'partial']) {
      expect(describeRuntimeSetup('mtplx', { installed: true, running: false, weights })).toMatchObject({
        action: 'pull-start',
        actionLabel: 'Download the default model & start MTPLX',
      });
    }
    restore();
  });

  it('keeps a plain start when the cache is READY or unreadable', () => {
    const restore = pinPlatform('darwin');
    // Weights are already there — nothing to download.
    expect(describeRuntimeSetup('mtplx', { installed: true, running: false, weights: 'ready' })).toMatchObject({ action: 'start' });
    // Unreadable is not empty: a start that would have worked must not be
    // turned into a multi-gigabyte download.
    expect(describeRuntimeSetup('mtplx', { installed: true, running: false, weights: 'unknown' })).toMatchObject({ action: 'start' });
    restore();
  });

  it('never offers a download for a runtime with no pull step', () => {
    // Ollama's weights come from the Models → LLMs page, so an empty cache
    // there must not conjure a button this module cannot honour.
    expect(describeRuntimeSetup('ollama', { installed: true, running: false, weights: 'empty' }))
      .toMatchObject({ action: 'start' });
  });

  it('offers nothing once the daemon is installed and up — the model is the user\'s choice', () => {
    const restore = pinPlatform('darwin');
    // A running daemon serving the wrong alias is the remaining unmet check,
    // and PortOS will not pick (or download) a checkpoint for the user.
    expect(describeRuntimeSetup('mtplx', { installed: true, running: true })).toBeNull();
    restore();
  });

  it('names the reason instead of a button on an unsupported host', () => {
    const restore = pinPlatform('linux');
    expect(describeRuntimeSetup('mtplx', { installed: false, running: false })).toMatchObject({
      action: null,
      blockedReason: expect.stringMatching(/only on macOS/),
    });
    restore();
  });

  it('stops at the install for llama.cpp, which cannot start without weights', () => {
    // `start: null` — llama-server takes a required model path, so an installed
    // but stopped llama.cpp gets no button at all.
    expect(describeRuntimeSetup('llama', { installed: false, running: false })).toMatchObject({ action: 'install' });
    expect(describeRuntimeSetup('llama', { installed: true, running: false })).toBeNull();
  });

  it('returns null for a runtime it has no row for', () => {
    expect(describeRuntimeSetup('orcarouter', { installed: false, running: false })).toBeNull();
    expect(describeRuntimeSetup(undefined, { installed: false, running: false })).toBeNull();
  });
});

describe('isolated server (no install sidecars)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(['llama', 'mtplx', 'slotstream', 'splash', 'mkserve', 'omlx'])('refuses %s without probing, reading or installing', async (kind) => {
    vi.stubEnv('PORTOS_SHARED_SIDECARS', '0');
    const reason = 'Install sidecars are unavailable on an isolated server. Set PORTOS_SHARED_SIDECARS=1 to opt in.';
    expect(await runLocalRuntimeSetup(kind, { action: 'pull-start' })).toEqual({ success: false, error: reason });
    expect(await readRuntimeWeights(kind)).toBe('unknown');
    expect(await runtimeSetupBlockedReason({ ...LOCAL_RUNTIMES[kind], kind, endpoint: LOCAL_RUNTIMES[kind].defaultBaseUrl })).toBe(reason);
    expect(probe.probeOpenAiModels).not.toHaveBeenCalled();
    expect(mtplxCache.listMtplxCachedModels).not.toHaveBeenCalled();
    expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
    expect(llama.installLlamaServer).not.toHaveBeenCalled();
    expect(mtplx.startMtplxServer).not.toHaveBeenCalled();
  });
});

describe('runLocalRuntimeSetup', () => {
  it('does nothing when the endpoint already answers — on ANY platform', async () => {
    // Pinned to a platform this runtime cannot be installed on: a daemon that
    // answers is running, and the macOS-only gate must not turn that into
    // "MTPLX runs only on macOS". (Left unpinned this passed on a macOS dev box
    // and failed on the Linux CI runner, which is how the ordering bug surfaced.)
    const restore = pinPlatform('linux');
    probe.probeOpenAiModels.mockResolvedValueOnce(reachable());

    const result = await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1' });
    restore();

    expect(result).toMatchObject({ success: true, message: expect.stringMatching(/already running/) });
    expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
  });

  it('delegates the MTPLX install to its PM2-backed manager', async () => {
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    const restore = pinPlatform('darwin');

    await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1' });
    restore();

    expect(mtplx.installMtplx).toHaveBeenCalled();
    // Nothing about MTPLX is installed by a command this module composes — which
    // is what keeps upstream's privileged `mtplx max --install` fan-control
    // helper out of every PortOS path.
    expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
  });

  it('stops at the install failure rather than starting a daemon that is not there', async () => {
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    mtplx.installMtplx.mockResolvedValue({ success: false, error: 'exit 1: no such formula' });
    const restore = pinPlatform('darwin');

    const result = await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1' });
    restore();

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/no such formula/) });
    expect(mtplx.startMtplxServer).not.toHaveBeenCalled();
  });

  it('refuses a host that cannot run the runtime at all', async () => {
    probe.probeOpenAiModels.mockResolvedValueOnce(unreachable);
    const restore = pinPlatform('win32');
    const result = await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1' });
    restore();
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/only on macOS/) });
  });

  it('skips the start step when the install already brought the daemon up', async () => {
    // Ollama's Homebrew service starts on install. Launching a second copy onto
    // the same port is the failure this re-probe exists to prevent.
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)      // pre-flight
      .mockResolvedValueOnce(reachable([]))    // after install
      .mockResolvedValueOnce(reachable(['qwen3']));

    const result = await runLocalRuntimeSetup('ollama', { endpoint: 'http://localhost:11434/v1' });

    expect(localLlm.installBackend).toHaveBeenCalledWith('ollama', expect.any(Function));
    expect(localLlm.controlOllamaServer).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, message: expect.stringContaining('qwen3') });
  });

  it('recognizes the installed LM Studio app and explains how to enable its CLI', async () => {
    lmStudio.isAppInstalled.mockReturnValue(true);
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    expect(await runLocalRuntimeSetup('lmstudio', { action: 'start' })).toMatchObject({
      success: false, error: expect.stringContaining('lms bootstrap'),
    });
    expect(localLlm.installBackend).not.toHaveBeenCalled();
    expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
  });

  it('starts an installed-but-stopped Ollama', async () => {
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/ollama');
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(reachable(['qwen3']));

    const result = await runLocalRuntimeSetup('ollama', { endpoint: 'http://localhost:11434/v1' });

    expect(localLlm.installBackend).not.toHaveBeenCalled();
    expect(localLlm.controlOllamaServer).toHaveBeenCalledWith('start');
    expect(result.success).toBe(true);
  });

  it('reports the install as done for llama.cpp and hands the model choice back', async () => {
    probe.probeOpenAiModels.mockResolvedValue(unreachable);

    const result = await runLocalRuntimeSetup('llama', { endpoint: 'http://127.0.0.1:8080/v1' });

    expect(llama.installLlamaServer).toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, message: expect.stringMatching(/Models → Runtimes/) });
  });

  it('stops after the install when the modal was closed', async () => {
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    const restore = pinPlatform('darwin');

    const result = await runLocalRuntimeSetup('mtplx', {
      endpoint: 'http://127.0.0.1:8000/v1',
      isCancelled: () => true,
    });
    restore();

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/Cancelled/) });
  });

  it('starts MTPLX on the port the PROVIDER points at, not a hard-coded 8000', async () => {
    // A user who moved MTPLX to 8010 would otherwise get a second server on
    // 8000 that nothing talks to.
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)           // pre-flight
      .mockResolvedValueOnce(unreachable)           // after install
      .mockResolvedValueOnce(reachable(['mtplx'])); // final confirmation
    mtplx.startMtplxServer.mockResolvedValue({ success: true, endpoint: 'http://127.0.0.1:8010/v1' });
    const restore = pinPlatform('darwin');

    const result = await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8010/v1' });
    restore();

    expect(mtplx.startMtplxServer).toHaveBeenCalledWith(expect.objectContaining({ port: 8010 }));
    expect(result).toMatchObject({ success: true, message: expect.stringContaining('http://127.0.0.1:8010/v1') });
  });

  it('refreshes the presets fronting a managed runtime once its start is confirmed, and only then', async () => {
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    const io = recordingOperatorIo();
    const restore = pinPlatform('darwin');
    probe.probeOpenAiModels.mockResolvedValueOnce(unreachable).mockResolvedValueOnce(unreachable).mockResolvedValueOnce(reachable(['mtplx']));
    await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1', io });
    expect(providerSync.syncRuntimeProviderModels).toHaveBeenCalledWith({ kind: 'mtplx', io });

    // An already-answering daemon, a failed start and an Ollama start (own sync) refresh nothing.
    providerSync.syncRuntimeProviderModels.mockClear();
    probe.probeOpenAiModels.mockResolvedValueOnce(reachable(['mtplx']));
    await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1', io });
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    mtplx.startMtplxServer.mockResolvedValueOnce({ success: false, error: 'boom' });
    await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1', io });
    restore();
    expect(providerSync.syncRuntimeProviderModels).not.toHaveBeenCalled();
  });

  it('waits out a cold model load rather than the launcher\'s short beat', async () => {
    // This flow's contract is "the endpoint answers when the button finishes",
    // so it must not inherit the LLMs-page budget that hands back a still-loading
    // server and lets a status poll finish the story.
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(reachable(['mtplx']));
    const restore = pinPlatform('darwin');

    await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1' });
    restore();

    const [{ waitMs }] = mtplx.startMtplxServer.mock.calls[0];
    expect(waitMs).toBeGreaterThanOrEqual(60_000);
  });

  it('surfaces the manager\'s refusal instead of a bare failure', async () => {
    // e.g. an empty MTPLX cache, which names the download button that fixes it.
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    mtplx.startMtplxServer.mockRejectedValue(new Error('MTPLX has no model weights cached — use "Download default checkpoint"'));
    const restore = pinPlatform('darwin');

    const result = await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1' });
    restore();

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Download default checkpoint') });
  });

  it('downloads the default checkpoint and then starts, but ONLY for `pull-start`', async () => {
    // The other half of the fix: the button the checklist now offers actually
    // fetches the weights, so the user is not sent to a terminal.
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    mtplxCache.listMtplxCachedModels.mockResolvedValue(cachedModels([
      { repo_id: 'Example/Partial', validation: { ok: false } },
      { repo_id: 'Example/Fresh', validation: { ok: true }, has_runtime_contract: true },
      { repo_id: 'Example/Existing', validation: { ok: true } },
    ]));
    streaming.runStreamingCommand.mockImplementationOnce(async (_binary, _args, onLine) => {
      onLine('Downloading checkpoint files');
      onLine('model: Example/Fresh');
      return { success: true };
    });
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(reachable(['mtplx']));
    const restore = pinPlatform('darwin');

    const beforePull = Date.now();
    const emit = vi.fn();
    const result = await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1', action: 'pull-start', emit });
    restore();

    expect(streaming.runStreamingCommand).toHaveBeenCalledWith(
      '/opt/homebrew/bin/mtplx', ['pull'], expect.any(Function), expect.objectContaining({ splitRe: expect.any(RegExp) }),
    );
    expect(emit).toHaveBeenCalledWith('Downloading checkpoint files');
    // The checkpoint the pull just landed is handed to the manager, so it does
    // not walk the same cache a second time for one start.
    expect(mtplx.startMtplxServer).toHaveBeenCalledWith(expect.objectContaining({ port: 8000, model: 'Example/Fresh' }));
    expect(result.success).toBe(true);
    const manifest = await getModelManifest();
    expect(manifest.reconciledAt).toBeNull();
    expect(manifest.models).toEqual([expect.objectContaining({
      id: 'mtplx:Example--Fresh',
      name: 'Example/Fresh',
      source: 'download',
    })]);
    expect(Date.parse(manifest.models[0].installedAt)).toBeGreaterThanOrEqual(beforePull);
    expect(Date.parse(manifest.models[0].installedAt)).toBeLessThanOrEqual(Date.now());
  });

  it('records the checkpoint before a subsequent start fails', async () => {
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    mtplxCache.listMtplxCachedModels.mockResolvedValue(cachedModels([{ repo_id: 'Example/Downloaded', validation: { ok: true } }]));
    const manifestAtStart = vi.fn();
    mtplx.startMtplxServer.mockImplementation(async () => {
      manifestAtStart(await getModelManifest());
      throw new Error('Port is already in use');
    });
    const restore = pinPlatform('darwin');

    const result = await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1', action: 'pull-start' });
    restore();

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Port is already in use') });
    expect(manifestAtStart).toHaveBeenCalledWith(expect.objectContaining({
      reconciledAt: null,
      models: [expect.objectContaining({ id: 'mtplx:Example--Downloaded', source: 'download' })],
    }));
    expect((await getModelManifest()).models).toHaveLength(1);
  });

  it('action `install` on an installed runtime stops before starting the daemon', async () => {
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    const restore = pinPlatform('darwin');

    const result = await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1', action: 'install' });
    restore();

    expect(result).toMatchObject({ success: true, message: expect.stringContaining('installed') });
    expect(mtplx.startMtplxServer).not.toHaveBeenCalled();
  });

  it('returns a failure value when the default checkpoint step throws', async () => {
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    mtplxCache.listMtplxCachedModels.mockResolvedValue(cachedModels([]));
    streaming.runStreamingCommand.mockRejectedValueOnce(new Error('spawn exploded'));
    const restore = pinPlatform('darwin');

    const result = await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1', action: 'pull-start' });
    restore();

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('spawn exploded') });
  });

  it('never downloads weights behind an explicit plain start', async () => {
    // A multi-gigabyte download is a decision; only the action that says so may
    // spend it. A `start` names the download BUTTON in prose and spends nothing.
    mtplxCache.listMtplxCachedModels.mockResolvedValue(cachedModels([]));
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    const restore = pinPlatform('darwin');

    const result = await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1', action: 'start' });
    restore();

    expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
    expect(mtplx.startMtplxServer).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Download the default model') });
    // Never a terminal command as the remedy (PRD NR-9).
    expect(result.error).not.toMatch(/terminal/);
  });

  it('resolves an ABSENT action to whatever the checklist is currently offering', async () => {
    // A client built before `pull-start` existed sends no action — but it still
    // renders THIS server's button label, so on an empty cache the user clicked
    // “Download the default model & start MTPLX”. Defaulting to a start would
    // answer that click with the exact no-weights dead end the action removes.
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    mtplxCache.listMtplxCachedModels
      .mockResolvedValueOnce(cachedModels([]))
      .mockResolvedValue(cachedModels([{ repo_id: 'Example/Fresh', validation: { ok: true } }]));
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(reachable(['mtplx']));
    const restore = pinPlatform('darwin');

    const result = await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1' });
    restore();

    expect(streaming.runStreamingCommand.mock.calls[0][1]).toEqual(['pull']);
    expect(result.success).toBe(true);
  });

  it('resolves an ABSENT action to a plain start when the cache can serve', async () => {
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(reachable(['mtplx']));
    const restore = pinPlatform('darwin');

    await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1' });
    restore();

    expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
    expect(mtplx.startMtplxServer).toHaveBeenCalled();
  });

  it('refuses `pull-start` for a runtime with no pull step BEFORE installing anything', async () => {
    // Reached after the route validated only membership in the global action
    // list. Refusing late would run Ollama's install on the way to the refusal,
    // and llama.cpp (`start: null`) would return its install-succeeded message
    // without ever refusing at all.
    pathLookup.findCommandOnPath.mockReturnValue(null);
    probe.probeOpenAiModels.mockResolvedValue(unreachable);

    for (const kind of ['ollama', 'llama']) {
      const result = await runLocalRuntimeSetup(kind, { endpoint: 'http://127.0.0.1:11434/v1', action: 'pull-start' });
      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/cannot download model weights/) });
    }
    expect(localLlm.installBackend).not.toHaveBeenCalled();
    expect(llama.installLlamaServer).not.toHaveBeenCalled();
  });

  it('hands the download a cancellation hook — the setup lock is held until it settles', async () => {
    // The route holds its single-setup lock until this promise resolves, and a
    // weights pull can run for hours. Without a hook the child ignores a closed
    // modal, so the download keeps going AND every other runtime's setup button
    // is refused for the rest of it.
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(reachable(['mtplx']));
    const isCancelled = () => false;
    const restore = pinPlatform('darwin');

    await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1', action: 'pull-start', isCancelled });
    restore();

    expect(streaming.runStreamingCommand.mock.calls[0][3]).toMatchObject({ isCancelled });
  });

  it('reads no model cache for a runtime that has none', async () => {
    // `readRuntimeWeights` is what keeps the readiness poll from spending a
    // subprocess per non-MTPLX runtime.
    await expect(readRuntimeWeights('ollama')).resolves.toBe('unknown');
    await expect(readRuntimeWeights('nonsense')).resolves.toBe('unknown');
    expect(mtplxCache.listMtplxCachedModels).not.toHaveBeenCalled();
  });

  it.each([
    ['failed', 'exit 1: connection reset'],
    ['cancelled', 'cancelled'],
  ])('neither records nor starts after a %s download', async (outcome, error) => {
    let cancelled = false;
    streaming.runStreamingCommand.mockImplementationOnce(async (_binary, _args, onLine, options) => {
      cancelled = outcome === 'cancelled';
      onLine('model: Example/Interrupted');
      return options.isCancelled() || outcome === 'failed'
        ? { success: false, error }
        : { success: true };
    });
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    const restore = pinPlatform('darwin');

    const result = await runLocalRuntimeSetup('mtplx', {
      endpoint: 'http://127.0.0.1:8000/v1', action: 'pull-start', isCancelled: () => cancelled,
    });
    restore();

    expect(mtplx.startMtplxServer).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, error: expect.stringContaining(error) });
    expect((await getModelManifest()).models).toEqual([]);
  });

  it('announces the cached checkpoint once, not once per layer', async () => {
    // The manager emits this line itself once it has the checkpoint, and both
    // layers stream into the SAME setup modal.
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(reachable(['mtplx']));
    // Stand in for the real manager's own emit, so the count covers both layers.
    mtplx.startMtplxServer.mockImplementation(async ({ model, onProgress }) => {
      if (model) onProgress(`Serving the cached MTPLX model ${model}.`);
      return { success: true, endpoint: 'http://127.0.0.1:8000/v1' };
    });
    const lines = [];
    const restore = pinPlatform('darwin');

    await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1', emit: (l) => lines.push(l) });
    restore();

    expect(lines.filter((l) => /Serving the cached MTPLX model/.test(l))).toHaveLength(1);
  });

  it('exposes every action the route may accept', () => {
    expect([...SETUP_ACTIONS].sort()).toEqual(['install', 'install-start', 'provision-start', 'pull-start', 'start']);
  });

  it('refuses when every cached MTPLX model is an incomplete download', async () => {
    mtplxCache.listMtplxCachedModels.mockResolvedValue(cachedModels([{ repo_id: 'Example/Partial', validation: { ok: false } }]));
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    const restore = pinPlatform('darwin');

    const result = await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1', action: 'start' });
    restore();

    expect(mtplx.startMtplxServer).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/none passed its own file check/) });
  });

  it('starts MTPLX on its own default when the cache cannot be READ', async () => {
    // Unreadable is not empty: blocking here would refuse a start that works.
    mtplxCache.listMtplxCachedModels.mockResolvedValue({ models: null, error: '`mtplx models` timed out' });
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(reachable(['mtplx']));
    const restore = pinPlatform('darwin');

    const result = await runLocalRuntimeSetup('mtplx', { endpoint: 'http://127.0.0.1:8000/v1' });
    restore();

    // No checkpoint to name, so the manager falls through to MTPLX's own default.
    expect(mtplx.startMtplxServer).toHaveBeenCalledWith(expect.objectContaining({ model: null }));
    expect(result.success).toBe(true);
  });

  it('does not start a server when the modal closed while the cache was being read', async () => {
    // The cache lookup is an awaited subprocess, and the caller's cancellation
    // check ran BEFORE it — without a re-check, a closed modal still leaves an
    // MTPLX server running.
    let cancelled = false;
    mtplxCache.listMtplxCachedModels.mockImplementation(async () => {
      cancelled = true; // the user closes the modal while `mtplx models` runs
      return cachedModels([{ repo_id: 'Example/MTP-Model', validation: { ok: true } }]);
    });
    pathLookup.findCommandOnPath.mockReturnValue('/opt/homebrew/bin/mtplx');
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    const restore = pinPlatform('darwin');

    const result = await runLocalRuntimeSetup('mtplx', {
      endpoint: 'http://127.0.0.1:8000/v1',
      isCancelled: () => cancelled,
    });
    restore();

    expect(mtplx.startMtplxServer).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/Cancelled/) });
  });

  it('refuses a runtime kind it has no row for', async () => {
    const result = await runLocalRuntimeSetup('made-up', { endpoint: 'http://127.0.0.1:9/v1' });
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/no automatic setup/) });
  });
});

describe('vllm — the registry offers it, the manager does it', () => {
  const vllmEndpoint = 'http://127.0.0.1:18020/v1';

  const run = async (action = null) => runLocalRuntimeSetup('vllm', { endpoint: vllmEndpoint, emit: () => {}, action });

  it('is unsupported on darwin, and says where Mac users should go instead', () => {
    const restore = pinPlatform('darwin');
    expect(describeRuntimeSetup('vllm', { installed: false, running: false })).toMatchObject({
      runtime: 'vllm',
      action: null,
      provisions: false,
      blockedReason: expect.stringMatching(/MTPLX or llama.cpp DSpark/),
    });
    restore();
  });

  it('offers a plain start on a Linux/Windows host with a prepared project', () => {
    const restore = pinPlatform('linux');
    expect(describeRuntimeSetup('vllm', { installed: true, running: false, weights: 'ready' })).toMatchObject({
      runtime: 'vllm',
      action: 'start',
      provisions: false,
      blockedReason: null,
    });
    restore();
  });

  it('offers the provisioning button — naming the payload — when nothing is prepared', () => {
    const restore = pinPlatform('linux');
    expect(describeRuntimeSetup('vllm', { installed: true, running: false, weights: 'empty' })).toEqual({
      runtime: 'vllm',
      label: 'vLLM (Qwen3.8-27B)',
      action: null, actionLabel: null, provisions: false,
      blockedReason: expect.stringMatching(/legacy HyperQwen/),
    });
    expect(SETUP_ACTIONS).toContain('provision-start');
    restore();
  });

  it('reads its setup state from the manager, and not at all on an unsupported platform', async () => {
    const linux = pinPlatform('linux');
    vllmManager.readVllmQwenSetupState.mockResolvedValue('empty');
    expect(await readRuntimeWeights('vllm')).toBe('empty');
    linux();

    // Docker is on PATH almost everywhere, so a Mac would otherwise sweep the
    // compose project's cache roots once a minute for a card it cannot have.
    const darwin = pinPlatform('darwin');
    vllmManager.readVllmQwenSetupState.mockClear();
    expect(await readRuntimeWeights('vllm')).toBe('unknown');
    expect(vllmManager.readVllmQwenSetupState).not.toHaveBeenCalled();
    darwin();
  });

  it('refuses the old provision action without starting a container', async () => {
    const restore = pinPlatform('linux');
    pathLookup.findCommandOnPath.mockReturnValue('/usr/bin/docker');
    probe.probeOpenAiModels.mockResolvedValue(unreachable);

    expect(await run('provision-start')).toMatchObject({ success: false, error: expect.stringMatching(/legacy HyperQwen/) });
    expect(vllmManager.startVllmQwenProject).not.toHaveBeenCalled();
    restore();
  });

  it('never provisions behind a plain start', async () => {
    const restore = pinPlatform('linux');
    pathLookup.findCommandOnPath.mockReturnValue('/usr/bin/docker');
    vllmManager.readVllmQwenSetupState.mockResolvedValue('ready');
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValue(reachable(['qwen3.8-27b']));

    await run(null);

    // The whole point: ~30 GB is never spent on a button that did not say so.
    expect(vllmManager.startVllmQwenProject).toHaveBeenCalledTimes(1);
    restore();
  });

  it('surfaces the manager\'s start refusal verbatim', async () => {
    const restore = pinPlatform('linux');
    pathLookup.findCommandOnPath.mockReturnValue('/usr/bin/docker');
    probe.probeOpenAiModels.mockResolvedValue(unreachable);
    vllmManager.readVllmQwenSetupState.mockResolvedValue('ready');
    vllmManager.startVllmQwenProject.mockResolvedValue({ success: false, error: 'no Qwen weights are cached yet' });

    const result = await run(null);

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/no Qwen weights are cached/) });
    restore();
  });

  it('refuses a pull-start aimed at vLLM — its provisioning step is not a model download', async () => {
    const restore = pinPlatform('linux');
    pathLookup.findCommandOnPath.mockReturnValue('/usr/bin/docker');
    probe.probeOpenAiModels.mockResolvedValue(unreachable);

    const result = await run('pull-start');

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/cannot download model weights/) });
    restore();
  });

  it('never installs docker, WSL2, or the container toolkit', async () => {
    const restore = pinPlatform('linux');
    pathLookup.findCommandOnPath.mockReturnValue(null); // docker not on PATH
    probe.probeOpenAiModels.mockResolvedValue(unreachable);

    const result = await run('provision-start');

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/legacy HyperQwen/) });
    expect(localLlm.installBackend).not.toHaveBeenCalled();
    restore();
  });
});

describe('sglang — a hardware gate in front of the same never-provision posture', () => {
  const sglangEndpoint = 'http://127.0.0.1:18021/v1';
  const hopper = { status: 'available', gpus: [{ name: 'NVIDIA H200', computeCap: '9.0', vramGb: 141 }] };
  const ampere = { status: 'available', gpus: [{ name: 'NVIDIA GeForce RTX 3090', computeCap: '8.6', vramGb: 24 }] };

  const startOnLinux = async () => {
    pathLookup.findCommandOnPath.mockReturnValue('/usr/bin/docker');
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValue(reachable(['qwen3.8-27b']));
    return runLocalRuntimeSetup('sglang', { endpoint: sglangEndpoint, emit: () => {} });
  };

  it('is unsupported on darwin, and says where Mac users should go instead', () => {
    const restore = pinPlatform('darwin');
    expect(describeRuntimeSetup('sglang', { installed: false, running: false })).toMatchObject({
      runtime: 'sglang',
      action: null,
      blockedReason: expect.stringMatching(/MTPLX or llama\.cpp DSpark/),
    });
    restore();
  });

  it('offers a start button on a Linux/Windows host with docker present', () => {
    const restore = pinPlatform('linux');
    expect(describeRuntimeSetup('sglang', { installed: true, running: false })).toMatchObject({
      runtime: 'sglang',
      action: 'start',
      blockedReason: null,
    });
    restore();
  });

  it('starts an already-prepared SGLang project from its own directory without building or pulling', async () => {
    const restore = pinPlatform('linux');
    cuda.getCudaCapability.mockResolvedValue(hopper);

    const result = await startOnLinux();

    expect(result.success).toBe(true);
    expect(streaming.runStreamingCommand).toHaveBeenCalledWith(
      'docker',
      ['compose', 'up', '-d', '--no-build', '--pull', 'never'],
      expect.any(Function),
      expect.objectContaining({ cwd: preparedSglangProject.dir, isCancelled: expect.any(Function) }),
    );
    restore();
  });

  it('refuses an Ampere card BEFORE docker, and names the vLLM path instead', async () => {
    // The cookbook has no 3090 recipe. Refuse before starting a container on that GPU.
    const restore = pinPlatform('linux');
    cuda.getCudaCapability.mockResolvedValue(ampere);

    const result = await startOnLinux();

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/local-llm-runtimes\.md#vllm-on-rtx-3090/) });
    expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
    expect(sglangProject.inspectSglangQwenProject).not.toHaveBeenCalled();
    restore();
  });

  it('says the probe failed rather than "no GPU" when nvidia-smi would not answer', async () => {
    const restore = pinPlatform('linux');
    cuda.getCudaCapability.mockResolvedValue({ status: 'unknown', gpus: [] });

    const result = await startOnLinux();

    expect(result.error).toMatch(/could not read/i);
    expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
    restore();
  });

  it('refuses to run compose when the project is not demonstrably prepared', async () => {
    const restore = pinPlatform('linux');
    cuda.getCudaCapability.mockResolvedValue(hopper);
    sglangProject.sglangStartBlockedReason.mockReturnValue('no Qwen weights are cached yet');

    const result = await startOnLinux();

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/no Qwen weights are cached/) });
    // The whole point: a 20 GB pull is never started on the user's behalf.
    expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
    restore();
  });

  it('asks WSL where the hand-prepared project is on Windows, and records the answer', async () => {
    // The whole point of #5832: SGLang ships no provisioner, so preparing it by
    // hand INSIDE the distro is the only path — and every Windows operator used
    // to be handed a `\\wsl.localhost\<distro>\…` template to look up themselves.
    const restore = pinPlatform('win32');
    cuda.getCudaCapability.mockResolvedValue(hopper);
    const lines = [];
    pathLookup.findCommandOnPath.mockReturnValue('C:\\docker.exe');
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValue(reachable(['qwen3.8-27b']));

    const result = await runLocalRuntimeSetup('sglang', { endpoint: sglangEndpoint, emit: (line) => lines.push(line) });

    expect(result.success).toBe(true);
    expect(wsl.detectWslProjectDir).toHaveBeenCalledWith('sglang-qwen38');
    expect(sglangProject.recordSglangProjectDir).toHaveBeenCalledWith(SGLANG_WSL_DIR);
    // Recorded AND applied to this run, so the inspection below it resolves the
    // detected directory even if the one-line `.env` write had failed.
    expect(process.env.SGLANG_QWEN_PROJECT_DIR).toBe(SGLANG_WSL_DIR);
    expect(lines.join('\n')).toContain(SGLANG_WSL_DIR);
    restore();
  });

  it('never spends a WSL probe when the directory is already settled', async () => {
    const restore = pinPlatform('win32');
    cuda.getCudaCapability.mockResolvedValue(hopper);
    process.env.SGLANG_QWEN_PROJECT_DIR = SGLANG_WSL_DIR;
    pathLookup.findCommandOnPath.mockReturnValue('C:\\docker.exe');
    probe.probeOpenAiModels
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValue(reachable(['qwen3.8-27b']));

    await runLocalRuntimeSetup('sglang', { endpoint: sglangEndpoint, emit: () => {} });

    // An exported value is this run's decision, and it outranks the record — so
    // there is nothing left to detect and no subprocess worth spending.
    expect(wsl.detectWslProjectDir).not.toHaveBeenCalled();
    expect(sglangProject.recordSglangProjectDir).not.toHaveBeenCalled();
    restore();
  });

  it('refuses before docker when WSL cannot answer, naming that host\'s fix and the feature doc', async () => {
    const restore = pinPlatform('win32');
    cuda.getCudaCapability.mockResolvedValue(hopper);
    wsl.detectWslProjectDir.mockResolvedValue({ dir: null, reason: 'internal-distro', distro: 'docker-desktop', distros: ['Ubuntu'] });
    pathLookup.findCommandOnPath.mockReturnValue('C:\\docker.exe');
    probe.probeOpenAiModels.mockResolvedValue(unreachable);

    const result = await runLocalRuntimeSetup('sglang', { endpoint: sglangEndpoint, emit: () => {} });

    // Docker Desktop's own distro is wiped on a reset — and the refusal names
    // the distro that ISN'T, rather than a `<distro>` placeholder.
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/docker-desktop/) });
    expect(result.error).toMatch(/wsl --set-default/);
    expect(result.error).toContain('Ubuntu');
    expect(result.error).toContain('SGLANG_QWEN_PROJECT_DIR');
    // Never reaches docker, so no image is ever pulled on a host that cannot
    // hold the project.
    expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
    expect(sglangProject.inspectSglangQwenProject).not.toHaveBeenCalled();
    restore();
  });

  it('sends a Windows host with no WSL to the feature doc, never to a clone it does not have', async () => {
    const restore = pinPlatform('win32');
    cuda.getCudaCapability.mockResolvedValue(hopper);
    wsl.detectWslProjectDir.mockResolvedValue({ dir: null, reason: 'no-wsl', error: 'spawn wsl.exe ENOENT' });
    pathLookup.findCommandOnPath.mockReturnValue('C:\\docker.exe');
    probe.probeOpenAiModels.mockResolvedValue(unreachable);

    const result = await runLocalRuntimeSetup('sglang', { endpoint: sglangEndpoint, emit: () => {} });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/wsl --install -d Ubuntu/);
    // SGLang has no provisioner, so the refusal must NOT promise that clicking
    // again places the project — it points at the doc the operator prepares it
    // from. That clause is the one piece of this refusal that is per-stack.
    expect(result.error).toContain('docs/features/local-llm-runtimes.md#sglang-on-hopper-or-blackwell');
    expect(result.error).not.toMatch(/PortOS will place the project inside it/);
    restore();
  });

  it('never installs docker or the container toolkit', async () => {
    const restore = pinPlatform('linux');
    cuda.getCudaCapability.mockResolvedValue(hopper);
    pathLookup.findCommandOnPath.mockReturnValue(null); // docker not on PATH
    probe.probeOpenAiModels.mockResolvedValue(unreachable);

    const result = await runLocalRuntimeSetup('sglang', { endpoint: sglangEndpoint, emit: () => {} });

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/does not install this stack/) });
    expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
    restore();
  });
});

it.each([
  ['splash', splash.supportsManagedSplash, splash.readInstalledSplashVersion, splash.installSplashRuntime, splash.startSplashServer],
  ['mkserve', mkserve.supportsMkserve, mkserve.readMkserveInstall, mkserve.installMkserve, mkserve.startMkserveServer],
  ['omlx', omlx.supportsOmlx, omlx.readInstalledOmlxVersion, omlx.installOmlxRuntime, omlx.startOmlxServer],
])('aborts the active %s installer without starting the runtime', async (kind, supported, installed, install, start) => {
  supported.mockReturnValue(true);
  installed.mockResolvedValue(null);
  probe.probeOpenAiModels.mockResolvedValue(unreachable);

  const controller = new AbortController();
  install.mockImplementationOnce(async ({ signal }) => {
    await waitForAbort(signal);
    signal.throwIfAborted();
  });
  const setup = runLocalRuntimeSetup(kind, { action: 'install-start', signal: controller.signal });
  try {
    await vi.waitFor(() => expect(install).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal })));
    controller.abort();
    expect(await setup).toMatchObject({ success: false, error: expect.stringContaining(controller.signal.reason.message) });
    expect(start).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    await setup;
  }
});

describe.each([
  {
    kind: 'splash', installation: '1.7.2', download: '~17 GB', installed: splash.readInstalledSplashVersion,
    supported: splash.supportsManagedSplash, install: splash.installSplashRuntime, start: splash.startSplashServer,
    progress: 'Loading Splash',
  },
  {
    kind: 'mkserve', installation: { version: 'pinned' }, download: '~19 GiB', installed: mkserve.readMkserveInstall,
    supported: mkserve.supportsMkserve, install: mkserve.installMkserve, start: mkserve.startMkserveServer,
    progress: { message: 'Loading mkserve' },
  },
])('one-click $kind setup', ({ kind, installation, download, installed, supported, install, start, progress }) => {
  beforeEach(() => {
    supported.mockReturnValue(true);
    installed.mockResolvedValue(null);
    install.mockResolvedValue({ success: true });
    start.mockImplementation(async ({ onProgress }) => {
      onProgress(progress);
      return { success: true };
    });
    probe.probeOpenAiModels.mockResolvedValueOnce(unreachable).mockResolvedValueOnce(unreachable).mockResolvedValue(reachable());
  });

  it('offers the bundled model download when missing and starts after an explicit install', async () => {
    expect(describeRuntimeSetup(kind, { installed: false, running: false })).toMatchObject({
      action: 'install-start',
      actionLabel: expect.stringContaining(download),
      provisions: true,
    });

    // An unmanaged command on PATH must not make the bundled install look present.
    pathLookup.findCommandOnPath.mockReturnValue('/usr/local/bin/example');
    const emit = vi.fn();
    expect(await runLocalRuntimeSetup(kind, { action: 'install-start', emit })).toMatchObject({ success: true });
    expect(install).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    expect(install.mock.invocationCallOrder[0]).toBeLessThan(start.mock.invocationCallOrder[0]);
    expect(emit).toHaveBeenCalledWith(typeof progress === 'string' ? progress : progress.message);
  });

  it('starts the managed install without reinstalling it', async () => {
    installed.mockResolvedValue(installation);
    expect(await runLocalRuntimeSetup(kind, { action: 'start' })).toMatchObject({ success: true });
    expect(install).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledOnce();
  });

  it('refuses to download weights if the install has disappeared since Start was shown', async () => {
    expect(await runLocalRuntimeSetup(kind, { action: 'start' })).toMatchObject({
      success: false,
      error: expect.stringContaining(download),
    });
    expect(install).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('refuses setup when the manager cannot run on this host', async () => {
    supported.mockReturnValue(false);
    expect(await runLocalRuntimeSetup(kind, { action: 'install-start' })).toMatchObject({
      success: false,
      error: expect.stringContaining('requires'),
    });
    expect(install).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('refuses setup for a custom port the managed server cannot bind', async () => {
    expect(await runLocalRuntimeSetup(kind, {
      action: 'install-start', endpoint: 'http://127.0.0.1:9100/v1',
    })).toMatchObject({ success: false, error: expect.stringContaining('Use that endpoint') });
    expect(install).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
});

describe('one-click omlx setup', () => {
  const runtime = { ...LOCAL_RUNTIMES.omlx, kind: 'omlx', endpoint: LOCAL_RUNTIMES.omlx.defaultBaseUrl };

  beforeEach(() => {
    omlx.supportsOmlx.mockResolvedValue(true);
    omlx.readInstalledOmlxVersion.mockResolvedValue(null);
    // The real manager resolves with data, never a `{ success }` verdict.
    omlx.installOmlxRuntime.mockResolvedValue({ version: '0.0.0' });
    omlx.startOmlxServer.mockResolvedValue({ endpoint: runtime.endpoint, online: true });
    probe.probeOpenAiModels.mockResolvedValueOnce(unreachable).mockResolvedValueOnce(unreachable).mockResolvedValue(reachable());
  });

  it('installs then starts, with no model download named', async () => {
    expect(describeRuntimeSetup('omlx', { installed: false, running: false })).toMatchObject({
      action: 'install-start', actionLabel: 'Install & start oMLX', provisions: false,
    });
    expect(await runLocalRuntimeSetup('omlx', { action: 'install-start' })).toMatchObject({ success: true });
    expect(omlx.installOmlxRuntime.mock.invocationCallOrder[0])
      .toBeLessThan(omlx.startOmlxServer.mock.invocationCallOrder[0]);
  });

  it('only starts an existing install', async () => {
    omlx.readInstalledOmlxVersion.mockResolvedValue('0.0.0');
    expect(describeRuntimeSetup('omlx', { installed: true, running: false })).toMatchObject({ action: 'start' });
    expect(await runLocalRuntimeSetup('omlx', { action: 'start' })).toMatchObject({ success: true });
    expect(omlx.installOmlxRuntime).not.toHaveBeenCalled();
    expect(omlx.startOmlxServer).toHaveBeenCalledOnce();
  });

  it('reports an unsupported host or a non-default endpoint as blocked', async () => {
    expect(await runtimeSetupBlockedReason(runtime)).toBeNull();
    expect(await runtimeSetupBlockedReason({ ...runtime, endpoint: 'http://127.0.0.1:9100/v1' }))
      .toContain('Use that endpoint');
    omlx.supportsOmlx.mockResolvedValue(false);
    const blockedReason = await runtimeSetupBlockedReason(runtime);
    expect(describeRuntimeSetup('omlx', { installed: false, running: false, blockedReason }))
      .toMatchObject({ action: null, blockedReason: omlx.OMLX_UNSUPPORTED_REASON });
    expect(await runLocalRuntimeSetup('omlx', { action: 'install-start' })).toMatchObject({ success: false });
    expect(omlx.installOmlxRuntime).not.toHaveBeenCalled();
  });
});

it('starts a release-installed Slotstream binary without reinstalling', async () => {
  const restore = pinPlatform('darwin');
  try {
    const executable = join(slotstreamBinDir(), 'slotstream');
    pathLookup.findCommandOnPath.mockImplementation((command) => command === executable ? executable : null);
    probe.probeOpenAiModels.mockResolvedValueOnce(unreachable).mockResolvedValueOnce(unreachable).mockResolvedValue(reachable());
    expect(await runLocalRuntimeSetup('slotstream', { action: 'start' })).toMatchObject({ success: true });
    expect(slotstream.installSlotstream).not.toHaveBeenCalled();
    expect(slotstream.startSlotstreamServer).toHaveBeenCalledOnce();
    expect(pathLookup.findCommandOnPath).toHaveBeenCalledWith(executable);
  } finally {
    restore();
  }
});
