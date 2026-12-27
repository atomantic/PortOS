import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { getCatalog } from '../lib/localLlmCatalog.js';
import { localModelSafety } from '../lib/localModelSafety.js';
import { captureSystemCapabilities, withHardwareCompatibility } from '../lib/systemCapabilities.js';
import { pinPlatform } from '../lib/testHelper.js';
import { assertIdleUnlessAcknowledged } from './nodeRuntime.js';

vi.mock('./nodeRuntime.js', () => ({ assertIdleUnlessAcknowledged: vi.fn(async () => {}) }));

// Only the stall-guard cases opt in: fake network time must not race a real
// filesystem sink. The macOS swap workflow below keeps real download writes.
const downloadSink = vi.hoisted(() => ({ create: null }));
vi.mock('node:fs', async original => {
  const actual = await original();
  return { ...actual, createWriteStream: (...args) => downloadSink.create
    ? downloadSink.create(...args) : actual.createWriteStream(...args) };
});

// vi.mock factories are hoisted above the module body, so the mutable holder
// and the mock objects must come from vi.hoisted (which runs first). The
// service captures ENV_PATH = join(PATHS.root, '.env') at import time, so each
// test sets `state.root` to a fresh temp dir and re-imports under resetModules.
const state = vi.hoisted(() => ({ root: '' }));
// Measured assessments feed the editorial recommendation (a model measured NOT
// to run here must never be recommended). The store is disk-only, so it is
// mocked here to a controllable map rather than re-rooting a data dir; keyed by
// model id, exactly as `getMeasuredFits` returns it.
const measured = vi.hoisted(() => ({ ollama: {}, lmstudio: {} }));
vi.mock('./localModelAssessmentStore.js', () => ({
  getMeasuredFits: async (backend) => measured[backend] || {},
}));
// Forces assessDownloadPreflight's verdict on its NEXT call only, then
// reverts to a fake-abundant statfs — so a two-model migrateBackend test can
// make model #1's preflight fail without also failing model #2's, and the
// other ~14 installModel/migrateBackend call sites in this file that never
// set `once` are unaffected. The statfs itself is faked (not real) so these
// tests never depend on how much free space the machine running them
// actually has — a real disk under a curated model's advertised size (e.g.
// the 16.5GB Qwen3.8-27B GGUF) would otherwise force every plain-install
// test into a false DISK_INSUFFICIENT.
const { ABUNDANT_STATFS } = vi.hoisted(() => ({ ABUNDANT_STATFS: async () => ({ bavail: 1024 ** 4, bsize: 1 }) }));
const preflightOverride = vi.hoisted(() => ({ once: null, lastCall: null }));
vi.mock('../lib/downloadPreflight.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    assessDownloadPreflight: async (opts) => {
      preflightOverride.lastCall = opts;
      const real = await actual.assessDownloadPreflight({ ...opts, statfsImpl: ABUNDANT_STATFS });
      if (!preflightOverride.once) return real;
      const verdict = preflightOverride.once;
      preflightOverride.once = null;
      return { ...real, verdict };
    },
  };
});
// `pathExists` is what routes upgradeBackend to the macOS .app path (and what the
// extract step asks about the unzipped bundle), so it has to be answerable per
// test rather than a constant false.
const pathExistsImpl = vi.hoisted(() => ({ fn: async () => false }));
vi.mock('../lib/fileUtils.js', async () => {
  const fsMod = await import('node:fs');
  return {
    PATHS: state,
    pathExists: async (p) => pathExistsImpl.fn(p),
    ensureDir: async (dir) => fsMod.mkdirSync(dir, { recursive: true }),
    sleep: async () => {},
    atomicWrite: async (file, data) => fsMod.writeFileSync(file, data),
  };
});

// The model manifest is an IO collaborator of install/delete, not part of the
// dispatch this file tests — and the fileUtils mock above deliberately omits the
// JSON readers it needs. Doubled so the recording can be asserted directly.
vi.mock('./splashServerManager.js', () => ({ deleteOllamaModelWithSplashCleanup: vi.fn(async (_id, remove) => remove()) }));
vi.mock('./modelManifest.js', () => ({
  recordModelInstall: vi.fn(async () => null),
  recordModelUninstall: vi.fn(async () => false),
}));

const probeSplashEndpointMock = vi.hoisted(() => vi.fn(async () => ({ state: 'missing' })));
vi.mock('../lib/splashProbe.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    probeSplashEndpoint: (...args) => probeSplashEndpointMock(...args),
  };
});

// The macOS .app upgrade renames / removes / stats REAL absolute paths under
// /Applications. Model only those in memory — everything else (the temp dir the
// download actually writes to) keeps the real implementation — so no test can
// touch the developer machine's own Ollama install.
const appFs = vi.hoisted(() => {
  const enoent = (op, p) => Object.assign(new Error(`ENOENT: ${op} '${p}'`), { code: 'ENOENT' });
  return {
    entries: new Map(), // absolute path -> 'dir' | 'file'
    // Consumed in order, one per /Applications rename: a `{ code, message }`
    // entry throws, `null` lets that rename through. Queued rather than a single
    // flag so a test can fail the RESTORE rename and not just the aside one.
    renameFailures: [],
    manages: (p) => String(p).startsWith('/Applications/'),
    enoent,
    reset() {
      this.entries.clear();
      this.renameFailures = [];
    },
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal();
  const patched = {
    rename: async (from, to) => {
      if (!appFs.manages(from) && !appFs.manages(to)) return real.rename(from, to);
      const forced = appFs.renameFailures.length ? appFs.renameFailures.shift() : null;
      if (forced) throw Object.assign(new Error(forced.message), { code: forced.code });
      if (!appFs.entries.has(from)) throw appFs.enoent('rename', from);
      appFs.entries.set(to, appFs.entries.get(from));
      appFs.entries.delete(from);
    },
    rm: async (target, opts) => {
      if (!appFs.manages(target)) return real.rm(target, opts);
      appFs.entries.delete(target);
    },
    stat: async (target) => {
      if (!appFs.manages(target)) return real.stat(target);
      const kind = appFs.entries.get(target);
      if (!kind) throw appFs.enoent('stat', target);
      return { isDirectory: () => kind === 'dir' };
    },
  };
  // Patch the default export too, so a module importing `fs from 'fs/promises'`
  // can't reach the unguarded real calls through the other spelling.
  return { ...real, ...patched, default: { ...(real.default ?? real), ...patched } };
});

const mocks = vi.hoisted(() => ({
  safetensors: {
    importModelFromHfSafetensors: vi.fn(async ({ modelId }) => ({ success: true, modelId }))
  },
  settings: { getSettings: vi.fn(async () => ({})) },
  ollama: {
    getBaseUrl: vi.fn(() => 'http://localhost:11434'),
    getInstalledModels: vi.fn(async () => []),
    getModelCapabilities: vi.fn(async () => []),
    getModelLayout: vi.fn(async () => ({ modelInfo: null, runner: null })),
    pullModel: vi.fn(async (id) => ({ success: true, modelId: id })),
    deleteModel: vi.fn(async (id) => ({ success: true, modelId: id })),
    getLoadedModels: vi.fn(async () => []),
    getLastLoadedModelsError: vi.fn(() => null),
    getLastInstalledModelsError: vi.fn(() => null),
    getModelsDir: vi.fn(() => '/tmp/portos-ollama-models'),
    getStatus: vi.fn(async () => ({ available: true, baseUrl: 'x', version: '1', modelCount: 0, models: [] })),
    startServer: vi.fn(async () => ({ success: true, running: true })),
    stopServer: vi.fn(async () => ({ success: true, running: false })),
    startPersistentService: vi.fn(async () => ({ success: true, running: true, persistent: true })),
    stopPersistentService: vi.fn(async () => ({ success: true, running: false, persistent: false }))
  },
  ollamaDisk: {
    // No local GGUF found by default → migrate falls back to re-pull.
    resolveLocalModel: vi.fn(async () => null),
    // Echo the requested mode as the real outcome (link mode "succeeds" in tests).
    importModelFromGguf: vi.fn(async ({ name, mode }) => ({ success: true, modelId: name, linked: mode === 'link' }))
  },
  lmstudio: {
    getBaseUrl: vi.fn(() => 'http://localhost:1234'),
    getAvailableModels: vi.fn(async () => []),
    getLoadedModels: vi.fn(async () => []),
    getLastLoadedModelsError: vi.fn(() => null),
    modelIdsReferToSameRepo: vi.fn((left, right) => String(left).split('/').pop().replace(/-GGUF$/i, '').toLowerCase()
      === String(right).split('/').pop().replace(/-GGUF$/i, '').toLowerCase()),
    deleteModel: vi.fn(async (id) => ({ success: true, modelId: id })),
    evictDownloadedQuant: vi.fn(async (id) => ({ success: true, modelId: id })),
    getModelsDir: vi.fn(async () => '/tmp/portos-lmstudio-models'),
    downloadModel: vi.fn(async (id) => ({ success: true, modelId: id })),
    getStatus: vi.fn(async () => ({ available: true, baseUrl: 'y', loadedModels: 0 })),
    resetCache: vi.fn(),
    resolveLmsBinary: vi.fn(() => null),
    isAppInstalled: vi.fn(() => false),
    getLastListError: vi.fn(() => null),
    resolveLocalModel: vi.fn(async () => null),
    importModelFromGguf: vi.fn(async ({ lmstudioId, mode }) => ({ success: true, modelId: lmstudioId, linked: mode === 'link' }))
  },
  providers: {
    getProviderById: vi.fn(async () => ({ id: 'ollama', enabled: false })),
    getAllProviders: vi.fn(async () => ({ providers: [] })),
    updateProvider: vi.fn(async () => ({})),
    // Default: every requested provider lands in one happy group. Tests that
    // care about a skip queue their own group shapes.
    refreshProviderModelsBatch: vi.fn(async (ids) => [
      { ids: [...ids], leadId: ids[0], status: 'updated', models: ['qwen2.5:7b'] }
    ])
  }
}));
vi.mock('./ollamaManager.js', () => mocks.ollama);
vi.mock('./ollamaSafetensorsImport.js', () => mocks.safetensors);
vi.mock('./ollamaDiskImport.js', () => mocks.ollamaDisk);
vi.mock('./lmStudioManager.js', () => mocks.lmstudio);
// The classification predicate comes from the REAL toolkit module rather than
// being re-implemented here: it decides which providers get refreshed at all, so
// a hand-mirrored copy would let the service and the suite drift together and
// assert nothing. Everything with a side effect stays a spy.
vi.mock('./provider/providers.js', async () => {
  const real = await import('../lib/aiToolkit/providers.js');
  return {
    ...mocks.providers,
    isOllamaBackedProvider: real.isOllamaBackedProvider
  };
});
vi.mock('./settings.js', () => mocks.settings);

// child_process is mocked so the install/upgrade paths (spawn-based streaming)
// are drivable, and commandExists is driven by the `cp.execFile` callback so the
// brew/lms presence checks stay scriptable apart from those streamed spawns.
// Defaults are benign for the rest of the suite: spawn closes clean, execFile
// rejects (→ commandExists() false).
const cp = vi.hoisted(() => ({
  defaults: {
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => child.emit('close', 0));
      return child;
    },
    execFile: (_cmd, _args, _opts, cb) => cb(new Error('ENOENT')),
  },
  spawn: null,
  execFile: null,
}));
vi.mock('../lib/childProcess.js', () => ({
  spawn: (...a) => cp.spawn(...a),
  execFile: (cmd, args, opts, cb) => cp.execFile(cmd, args, opts, cb),
}));
vi.mock('../lib/commandExists.js', () => ({
  commandExists: (cmd, args = ['--version']) =>
    new Promise((resolve) => cp.execFile(cmd, args, {}, (err) => resolve(!err))),
}));

// Which Homebrew package supplies `ollama`, and what Homebrew has published. The
// default answer (no package) keeps every other case on the GitHub comparison.
const homebrew = vi.hoisted(() => ({ channel: null, latest: null }));
vi.mock('../lib/homebrewPackage.js', () => ({
  homebrewPackageFor: () => homebrew.channel,
  fetchHomebrewLatestVersion: async () => homebrew.latest,
}));

// Build a fake `brew` child that streams `lines`, then closes with `code`.
const fakeChild = ({ code = 0, lines = [] } = {}) => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  setImmediate(() => {
    for (const l of lines) child.stdout.emit('data', Buffer.from(`${l}\n`));
    child.emit('close', code);
  });
  return child;
};

const OLLAMA_ZIP_URL = 'https://github.com/ollama/ollama/releases/download/v0.34.0/Ollama-darwin.zip';
const sha256Of = (bytes) => createHash('sha256').update(Uint8Array.from(bytes)).digest('hex');

const writeEnv = (content) => fs.writeFileSync(path.join(state.root, '.env'), content);

// A `setTimeout` macrotask always fires after every microtask queued before
// it — including chained promise `.then()`s a fire-and-forget call kicked off
// — so this reliably waits out an unwaited async chain in tests.
const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

let svc;
beforeEach(async () => {
  vi.clearAllMocks(); // clears calls, keeps the default impls defined above
  preflightOverride.once = null;
  preflightOverride.lastCall = null;
  // `clearAllMocks` clears recorded CALLS but not queued `…Once` values, and the
  // provider fan-out is fire-and-forget: a test where it correctly never runs
  // (a failed pull) leaves its `getAllProviders` answer queued and the NEXT test
  // silently consumes it. `mockReset` drops the queue and restores the default
  // implementation each spy was declared with.
  for (const fn of Object.values(mocks.providers)) fn.mockReset();
  cp.spawn = cp.defaults.spawn; // reset child_process drivers to benign defaults
  cp.execFile = cp.defaults.execFile;
  pathExistsImpl.fn = async () => false;
  appFs.reset();
  delete process.env.LLM_BACKEND;
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'portos-llm-svc-'));
  vi.resetModules();
  svc = await import('./localLlm.js');
});

afterEach(() => {
  if (state.root) {
    fs.rmSync(state.root, { recursive: true, force: true });
    state.root = '';
  }
});

describe('localLlm', () => {
  describe('getBackend', () => {
    it('defaults to ollama when .env has no marker', () => {
      expect(svc.getBackend()).toBe('ollama');
    });
    it('reads LLM_BACKEND fresh from .env', () => {
      writeEnv('LLM_BACKEND=lmstudio\nPGMODE=docker\n');
      expect(svc.getBackend()).toBe('lmstudio');
    });
    it('ignores an invalid marker', () => {
      writeEnv('LLM_BACKEND=garbage\n');
      expect(svc.getBackend()).toBe('ollama');
    });
    it('lets a valid process.env override win over an invalid .env marker', () => {
      writeEnv('LLM_BACKEND=garbage\n');
      process.env.LLM_BACKEND = 'lmstudio'; // cleared by beforeEach
      expect(svc.getBackend()).toBe('lmstudio');
    });
    it('prefers a valid process.env override over a .env marker', () => {
      writeEnv('LLM_BACKEND=ollama\n');
      process.env.LLM_BACKEND = 'lmstudio';
      expect(svc.getBackend()).toBe('lmstudio');
    });
  });

  describe('describeInstallProgress', () => {
    it('labels percent frames and every statused non-percent frame', () => {
      expect(svc.describeInstallProgress({ status: 'downloading', percent: 42 })).toBe('downloading 42%');
      expect(svc.describeInstallProgress({ percent: 0 })).toBe('downloading 0%');
      // Retry + finalize frames carry no percent — they must still render, or the
      // banner freezes at the last percentage for the whole pause.
      expect(svc.describeInstallProgress({ status: 'retrying after network error', percent: null }))
        .toBe('retrying after network error');
      expect(svc.describeInstallProgress({ status: 'finishing install from downloaded files…', percent: null, finalizing: true }))
        .toBe('finishing install from downloaded files…');
    });
    it('returns null for a frame with nothing to say', () => {
      expect(svc.describeInstallProgress({ percent: null })).toBe(null);
      expect(svc.describeInstallProgress({})).toBe(null);
      expect(svc.describeInstallProgress(null)).toBe(null);
    });
  });

  describe('switchBackend', () => {
    it('writes the marker and enables the paired (disabled) provider', async () => {
      const r = await svc.switchBackend('lmstudio');
      expect(r).toEqual({ success: true, backend: 'lmstudio' });
      expect(svc.getBackend()).toBe('lmstudio');
      expect(mocks.providers.updateProvider).toHaveBeenCalledWith('lmstudio', { enabled: true });
    });
    it('refuses a conflicting exported override before changing disk or providers', async () => {
      const saved = 'LLM_BACKEND=lmstudio\nPGMODE=docker\n';
      writeEnv(saved);
      process.env.LLM_BACKEND = 'ollama';
      const result = await svc.switchBackend('lmstudio');
      expect(result).toMatchObject({ success: false, code: 'BACKEND_OVERRIDE_CONFLICT' });
      expect(result.error).toMatch(/LLM_BACKEND.*ollama.*unset.*restart/);
      expect(fs.readFileSync(path.join(state.root, '.env'), 'utf8')).toBe(saved);
      expect(mocks.providers.getProviderById).not.toHaveBeenCalled();
      expect(mocks.providers.updateProvider).not.toHaveBeenCalled();
      expect(svc.getBackend()).toBe('ollama');
    });
    it.each(['invalid', 'lmstudio'])('allows a nonconflicting exported value %s', async override => {
      process.env.LLM_BACKEND = override;
      expect(await svc.switchBackend('lmstudio')).toEqual({ success: true, backend: 'lmstudio' });
      expect(fs.readFileSync(path.join(state.root, '.env'), 'utf8')).toContain('LLM_BACKEND=lmstudio');
      expect(svc.getBackend()).toBe('lmstudio');
      expect(mocks.providers.updateProvider).toHaveBeenCalledWith('lmstudio', { enabled: true });
    });
    it('rejects an unknown backend', async () => {
      const r = await svc.switchBackend('nope');
      expect(r.success).toBe(false);
    });
  });

  describe('ensureBackendProvider', () => {
    it('does not touch a provider already enabled with a context window set', async () => {
      mocks.providers.getProviderById.mockResolvedValueOnce({ id: 'ollama', enabled: true, numCtx: 32768 });
      await svc.ensureBackendProvider('ollama');
      expect(mocks.providers.updateProvider).not.toHaveBeenCalled();
    });
    it('defaults a context window on an enabled Ollama provider that lacks one', async () => {
      mocks.providers.getProviderById.mockResolvedValueOnce({ id: 'ollama', enabled: true });
      await svc.ensureBackendProvider('ollama');
      expect(mocks.providers.updateProvider).toHaveBeenCalledWith('ollama', { numCtx: 32768 });
    });
    it('enables and sets a context window for a disabled Ollama provider', async () => {
      mocks.providers.getProviderById.mockResolvedValueOnce({ id: 'ollama', enabled: false });
      await svc.ensureBackendProvider('ollama');
      expect(mocks.providers.updateProvider).toHaveBeenCalledWith('ollama', { enabled: true, numCtx: 32768 });
    });
  });

  describe('installModel / deleteModel dispatch', () => {
    it('routes Ollama install to pullModel', async () => {
      await svc.installModel('ollama', 'llama3.2');
      expect(mocks.ollama.pullModel).toHaveBeenCalledWith('llama3.2', expect.any(Function), { signal: expect.any(AbortSignal) });
    });
    it('cancels an in-flight install, reports it, and lists only live downloads', async () => {
      let started;
      const pulling = new Promise((resolve) => { started = resolve; });
      mocks.ollama.pullModel.mockImplementationOnce((id, onProgress, { signal }) => new Promise((resolve) => {
        onProgress({ status: 'downloading', percent: 42 });
        started();
        signal.addEventListener('abort', () => resolve({ success: false, canceled: true, code: 'INSTALL_CANCELED', modelId: id }));
      }));
      const install = svc.installModel('ollama', 'example-model:7b');
      await pulling;
      expect(svc.listActiveInstalls()[0]).not.toHaveProperty('detail');
      expect(svc.listActiveInstalls({ includeDetail: true })).toEqual([
        expect.objectContaining({ backend: 'ollama', modelId: 'example-model:7b', detail: 'downloading 42%' }),
      ]);
      // A second request for the same download is refused, not started twice.
      await expect(svc.installModel('ollama', 'example-model:7b')).resolves.toMatchObject({ code: 'INSTALL_IN_PROGRESS' });

      expect(svc.cancelModelInstall('ollama', 'example-model:7b')).toEqual({ success: true });
      await expect(install).resolves.toMatchObject({ canceled: true, code: 'INSTALL_CANCELED' });
      expect(svc.listActiveInstalls()).toEqual([]);
      expect(svc.cancelModelInstall('ollama', 'example-model:7b')).toMatchObject({ success: false, code: 'INSTALL_NOT_RUNNING' });
    });
    it('does not evict LM Studio files on a normal install', async () => {
      await svc.installModel('lmstudio', 'unsloth/Qwen3.8-27B-GGUF');
      expect(mocks.lmstudio.evictDownloadedQuant).not.toHaveBeenCalled();
      expect(mocks.lmstudio.downloadModel).toHaveBeenCalledWith('unsloth/Qwen3.8-27B-GGUF');
    });
    it('evicts existing LM Studio files before a force redownload', async () => {
      await svc.installModel('lmstudio', 'unsloth/Qwen3.8-27B-GGUF@UD-Q4_K_M', undefined, { force: true });
      expect(mocks.lmstudio.evictDownloadedQuant).toHaveBeenCalledWith('unsloth/Qwen3.8-27B-GGUF@UD-Q4_K_M');
      expect(mocks.lmstudio.downloadModel).toHaveBeenCalledWith('unsloth/Qwen3.8-27B-GGUF@UD-Q4_K_M');
    });
    it('does not download when a force LM Studio eviction fails', async () => {
      mocks.lmstudio.evictDownloadedQuant.mockResolvedValueOnce({ success: false, error: 'ambiguous' });
      const result = await svc.installModel('lmstudio', 'qwen3.8', undefined, { force: true });
      expect(result).toMatchObject({ success: false, error: 'ambiguous' });
      expect(mocks.lmstudio.downloadModel).not.toHaveBeenCalled();
    });
    it('does not download a force LM Studio redownload of a bare repo id', async () => {
      mocks.lmstudio.evictDownloadedQuant.mockResolvedValueOnce({
        success: false,
        error: 'Redownload needs a quantization tag'
      });
      const result = await svc.installModel('lmstudio', 'unsloth/Qwen3.8-27B-GGUF', undefined, { force: true });
      expect(result.success).toBe(false);
      expect(mocks.lmstudio.downloadModel).not.toHaveBeenCalled();
    });
    it('force is a no-op for Ollama beyond a regular pull', async () => {
      await svc.installModel('ollama', 'hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M', undefined, { force: true });
      expect(mocks.ollama.pullModel).toHaveBeenCalledWith('hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M', expect.any(Function), { signal: expect.any(AbortSignal) });
      expect(mocks.lmstudio.evictDownloadedQuant).not.toHaveBeenCalled();
    });
    it('routes a curated Safetensors model through Ollama create instead of registry pull', async () => {
      const onProgress = vi.fn();
      const frame = { status: 'creating model' };
      mocks.safetensors.importModelFromHfSafetensors.mockImplementationOnce((spec, report) => {
        report(frame);
        return { success: true, modelId: spec.modelId };
      });
      await svc.installModel('ollama', 'orcarouter/qwen3.8-27b-uncensored-mlx:4bit', onProgress);
      expect(mocks.safetensors.importModelFromHfSafetensors).toHaveBeenCalledWith({
        modelId: 'orcarouter/qwen3.8-27b-uncensored-mlx:4bit',
        repo: 'orcarouter/Qwen3.8-27B-Uncensored-MLX',
        subdir: '4-bit',
        minVersion: '0.19.0'
      }, expect.any(Function));
      expect(onProgress).toHaveBeenCalledWith(frame);
      expect(mocks.ollama.pullModel).not.toHaveBeenCalled();
    });
    it('refuses to cancel a Safetensors import, which cannot be stopped mid-create', async () => {
      let finish;
      mocks.safetensors.importModelFromHfSafetensors.mockImplementationOnce(({ modelId }) => new Promise((resolve) => { finish = () => resolve({ success: true, modelId }); }));
      const install = svc.installModel('ollama', 'orcarouter/qwen3.8-27b-uncensored-mlx:4bit');
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      expect(svc.listActiveInstalls()).toEqual([expect.objectContaining({ modelId: 'orcarouter/qwen3.8-27b-uncensored-mlx:4bit', cancelable: false })]);
      expect(svc.cancelModelInstall('ollama', 'orcarouter/qwen3.8-27b-uncensored-mlx:4bit')).toMatchObject({ success: false, code: 'INSTALL_NOT_CANCELABLE' });
      finish();
      await expect(install).resolves.toMatchObject({ success: true });
    });
    it('routes Ollama delete to deleteModel', async () => {
      await svc.deleteModel('ollama', 'llama3.2');
      expect(mocks.ollama.deleteModel).toHaveBeenCalledWith('llama3.2');
    });
    // The manifest is what Models → Status renders without a disk scan, so a
    // delete that leaves the row behind offers a delete button for weights that
    // are gone, and an install that never records one hides the model entirely
    // until someone rescans. Both directions asserted here because install and
    // delete each have several exits and the recording sits on only one path.
    it('records an Ollama install and clears it again on delete', async () => {
      const { recordModelInstall, recordModelUninstall } = await import('./modelManifest.js');

      await svc.installModel('ollama', 'llama3.2');
      expect(recordModelInstall).toHaveBeenCalledWith(expect.objectContaining({
        id: 'ollama:llama3.2',
        backend: 'ollama',
        action: { type: 'local-model', backend: 'ollama', modelId: 'llama3.2' },
        // Ollama tags share layers, so a per-tag size is an upper bound.
        sizeIsEstimate: true,
      }));

      await svc.deleteModel('ollama', 'llama3.2');
      expect(recordModelUninstall).toHaveBeenCalledWith({ backend: 'ollama', key: 'llama3.2' });
    });
    it('does not record a refused delete or a merely-queued LM Studio download', async () => {
      const { recordModelInstall, recordModelUninstall } = await import('./modelManifest.js');

      mocks.ollama.getLoadedModels.mockResolvedValueOnce([{ id: 'llama3.2', name: 'llama3.2' }]);
      await svc.deleteModel('ollama', 'llama3.2');
      expect(recordModelUninstall).not.toHaveBeenCalled();

      // The REST fallback only QUEUES the download (`pending`), so the weights are
      // not on disk yet — recording here would claim an install that may never land.
      const queued = await svc.installModel('lmstudio', 'unsloth/Qwen3.8-27B-GGUF');
      expect(queued).toMatchObject({ success: true, pending: true });
      expect(recordModelInstall).not.toHaveBeenCalled();
    });
    it('refuses to delete a model whose live residency check says loaded', async () => {
      mocks.ollama.getLoadedModels.mockResolvedValueOnce([{ id: 'llama3.2', name: 'llama3.2' }]);

      const result = await svc.deleteModel('ollama', 'llama3.2');

      expect(result).toMatchObject({ success: false, error: expect.stringContaining('unload') });
      expect(mocks.ollama.deleteModel).not.toHaveBeenCalled();
    });
    it('fails closed when model residency could not be verified', async () => {
      mocks.ollama.getLastLoadedModelsError.mockReturnValueOnce('probe failed');

      const result = await svc.deleteModel('ollama', 'llama3.2');

      expect(result).toMatchObject({ success: false, error: expect.stringContaining('verify') });
      expect(mocks.ollama.deleteModel).not.toHaveBeenCalled();
    });
    it('refuses an LM Studio folder delete when a normalized API alias is loaded', async () => {
      mocks.lmstudio.getLoadedModels.mockResolvedValueOnce([{ id: 'openai/example-model' }]);

      const result = await svc.deleteModel('lmstudio', 'lmstudio-community/example-model-GGUF');

      expect(result).toMatchObject({ success: false, error: expect.stringContaining('unload') });
      expect(mocks.lmstudio.deleteModel).not.toHaveBeenCalled();
    });
    it('fails closed when LM Studio residency could not be verified', async () => {
      mocks.lmstudio.getLastLoadedModelsError.mockReturnValueOnce('probe failed');

      const result = await svc.deleteModel('lmstudio', 'example/model-GGUF');

      expect(result).toMatchObject({ success: false, error: expect.stringContaining('verify') });
      expect(mocks.lmstudio.deleteModel).not.toHaveBeenCalled();
    });
    it('rejects an unknown backend', async () => {
      expect((await svc.installModel('nope', 'x')).success).toBe(false);
    });
    // installModel must resolve `{success:false}` for a disk-insufficient
    // preflight, not throw — migrateBackend's per-model loop has no
    // try/catch of its own and is written against that resolve-not-throw
    // contract (matching every other anticipated failure this function
    // already handles, e.g. the "unknown backend" case above).
    it('resolves DISK_INSUFFICIENT rather than throwing', async () => {
      preflightOverride.once = 'insufficient';
      const result = await svc.installModel('ollama', 'llama3.2');
      expect(result).toMatchObject({ success: false, code: 'DISK_INSUFFICIENT' });
      expect(mocks.ollama.pullModel).not.toHaveBeenCalled();
    });
    // A pull of a model already on disk transfers little to nothing (Ollama
    // dedupes unchanged registry layers) — sizing it against the full
    // catalog entry like a genuine net-new install can refuse a
    // "Redownload" the real transfer would finish in seconds.
    it('does not size an already-installed model against its full catalog size', async () => {
      mocks.ollama.getInstalledModels.mockResolvedValueOnce([{ id: 'llama3.2', name: 'llama3.2' }]);
      await svc.installModel('ollama', 'llama3.2', undefined, { force: true });
      expect(preflightOverride.lastCall).toMatchObject({ expectedBytes: 0 });
      expect(mocks.ollama.pullModel).toHaveBeenCalled();
    });
    it('previewInstallModel reports alreadyDownloaded for an installed model', async () => {
      mocks.ollama.getInstalledModels.mockResolvedValueOnce([{ id: 'llama3.2', name: 'llama3.2' }]);
      const preview = await svc.previewInstallModel('ollama', 'llama3.2');
      expect(preview.alreadyDownloaded).toBe(true);
      expect(preview.expectedBytes).toBe(0);
    });
    it('refreshes Ollama-backed providers after a successful install', async () => {
      mocks.providers.getAllProviders.mockResolvedValueOnce({
        providers: [
          { id: 'ollama' },
          { id: 'claude-ollama', type: 'tui', ollamaBacked: true },
          { id: 'anthropic', type: 'api', endpoint: 'https://api.anthropic.com' }
        ]
      });
      const result = await svc.installModel('ollama', 'llama3.2');
      expect(result.success).toBe(true);
      // The refresh is fire-and-forget (doesn't block the install response) —
      // flush the microtask queue so the async chain it kicks off has settled.
      await flushMicrotasks();
      // ONE batch call carrying every ollama-backed id — not a per-provider
      // loop, which is what cost a full providers.json write per provider. The
      // grouping/probing/writing inside it is the toolkit's contract and is
      // covered by lib/aiToolkit/providers.batch.test.js.
      expect(mocks.providers.refreshProviderModelsBatch).toHaveBeenCalledTimes(1);
      expect(mocks.providers.refreshProviderModelsBatch).toHaveBeenCalledWith(['ollama', 'claude-ollama']);
    });
    it('refreshes Ollama-backed providers after a successful delete', async () => {
      mocks.providers.getAllProviders.mockResolvedValueOnce({ providers: [{ id: 'ollama' }] });
      await svc.deleteModel('ollama', 'llama3.2');
      await flushMicrotasks();
      expect(mocks.providers.refreshProviderModelsBatch).toHaveBeenCalledWith(['ollama']);
    });
    it('does not refresh providers when the Ollama pull fails', async () => {
      mocks.ollama.pullModel.mockResolvedValueOnce({ success: false, error: 'boom' });
      mocks.providers.getAllProviders.mockResolvedValueOnce({ providers: [{ id: 'ollama' }] });
      await svc.installModel('ollama', 'llama3.2');
      await flushMicrotasks();
      expect(mocks.providers.refreshProviderModelsBatch).not.toHaveBeenCalled();
    });
    it('does not call the batch at all when nothing is Ollama-backed', async () => {
      mocks.providers.getAllProviders.mockResolvedValueOnce({
        providers: [{ id: 'anthropic', type: 'api', endpoint: 'https://api.anthropic.com' }]
      });
      await svc.installModel('ollama', 'llama3.2');
      await flushMicrotasks();
      expect(mocks.providers.refreshProviderModelsBatch).not.toHaveBeenCalled();
    });

    it('logs ONE line per failed group, not one per member', async () => {
      mocks.providers.getAllProviders.mockResolvedValueOnce({
        providers: [
          { id: 'local-a', type: 'cli', ollamaBacked: true },
          { id: 'local-b', type: 'tui', ollamaBacked: true }
        ]
      });
      mocks.providers.refreshProviderModelsBatch.mockResolvedValueOnce([
        { ids: ['local-a', 'local-b'], leadId: 'local-a', status: 'failed', error: new Error('unreachable') }
      ]);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const result = await svc.installModel('ollama', 'llama3.2');
      await flushMicrotasks();

      expect(result.success).toBe(true);
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(String(errSpy.mock.calls[0][0])).toMatch(/2 Ollama-backed provider\(s\) via local-a: unreachable/);
      errSpy.mockRestore();
    });

    it('logs rather than silently dropping a group whose lead provider vanished', async () => {
      // `missing` is a third outcome that must not be confused with a failed
      // probe or an empty catalog — silently dropping it would leave the
      // group's siblings stale with no trace of why.
      mocks.providers.getAllProviders.mockResolvedValueOnce({
        providers: [
          { id: 'local-a', type: 'cli', ollamaBacked: true },
          { id: 'local-b', type: 'tui', ollamaBacked: true }
        ]
      });
      mocks.providers.refreshProviderModelsBatch.mockResolvedValueOnce([
        { ids: ['local-a', 'local-b'], leadId: 'local-a', status: 'missing' }
      ]);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await svc.installModel('ollama', 'llama3.2');
      await flushMicrotasks();

      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(String(errSpy.mock.calls[0][0])).toMatch(/local-a no longer exists/);
      errSpy.mockRestore();
    });

    it('says nothing about the groups that succeeded', async () => {
      mocks.providers.getAllProviders.mockResolvedValueOnce({
        providers: [{ id: 'local-a', type: 'cli', ollamaBacked: true }]
      });
      mocks.providers.refreshProviderModelsBatch.mockResolvedValueOnce([
        // `[]` is a real, empty catalog — an update, not a skip, so no log line.
        { ids: ['local-a'], leadId: 'local-a', status: 'updated', models: [] }
      ]);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await svc.deleteModel('ollama', 'llama3.2');
      await flushMicrotasks();

      expect(errSpy).not.toHaveBeenCalled();
      errSpy.mockRestore();
    });

    it('does not fail install when the batch refresh throws', async () => {
      mocks.providers.getAllProviders.mockResolvedValueOnce({ providers: [{ id: 'ollama' }] });
      mocks.providers.refreshProviderModelsBatch.mockRejectedValueOnce(new Error('unreachable'));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const result = await svc.installModel('ollama', 'llama3.2');
      expect(result.success).toBe(true);
      await flushMicrotasks(); // let the rejection be caught internally, not surface as unhandled
      errSpy.mockRestore();
    });
  });

  describe('controlOllamaServer', () => {
    it('starts and stops Ollama through the Ollama manager', async () => {
      expect(await svc.controlOllamaServer('start')).toEqual({ success: true, running: true });
      expect(await svc.controlOllamaServer('stop')).toEqual({ success: true, running: false });
      expect(mocks.ollama.startServer).toHaveBeenCalledTimes(1);
      expect(mocks.ollama.stopServer).toHaveBeenCalledTimes(1);
    });

    it('enables and disables Ollama as a persistent service', async () => {
      expect(await svc.controlOllamaServer('enable')).toEqual({ success: true, running: true, persistent: true });
      expect(await svc.controlOllamaServer('disable')).toEqual({ success: true, running: false, persistent: false });
      expect(mocks.ollama.startPersistentService).toHaveBeenCalledTimes(1);
      expect(mocks.ollama.stopPersistentService).toHaveBeenCalledTimes(1);
    });

    it('rejects unknown Ollama service actions', async () => {
      const r = await svc.controlOllamaServer('restart');
      expect(r.success).toBe(false);
      expect(mocks.ollama.startServer).not.toHaveBeenCalled();
      expect(mocks.ollama.stopServer).not.toHaveBeenCalled();
      expect(mocks.ollama.startPersistentService).not.toHaveBeenCalled();
      expect(mocks.ollama.stopPersistentService).not.toHaveBeenCalled();
    });
  });

  describe('migrateBackend', () => {
    it('moves the OTHER backend\'s known models onto the target WITHOUT changing the default', async () => {
      writeEnv('LLM_BACKEND=lmstudio\n'); // default stays lmstudio throughout
      // Source is always the opposite of the target — here ollama is the target,
      // so lmstudio is the source regardless of which is the default.
      mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([
        { id: 'lmstudio-community/Llama-3.2-3B-Instruct-GGUF' },
        { id: 'someorg/Totally-Unknown-GGUF' } // best-effort → ollama bare name
      ]);

      const events = [];
      const r = await svc.migrateBackend('ollama', { onProgress: (e) => events.push(e) });

      expect(r.success).toBe(true);
      expect(r.from).toBe('lmstudio');
      expect(r.to).toBe('ollama');
      expect(mocks.ollama.pullModel).toHaveBeenCalledWith('llama3.2', expect.any(Function), { signal: expect.any(AbortSignal) });
      expect(r.results.find((x) => x.target === 'llama3.2').status).toBe('installed');
      expect(svc.getBackend()).toBe('lmstudio'); // default marker untouched
      expect(mocks.providers.updateProvider).not.toHaveBeenCalled(); // providers untouched
      expect(events.at(-1).event).toBe('complete');
    });

    // A thrown DISK_INSUFFICIENT out of installModel would escape this loop
    // (no try/catch here) and abort the whole migration on whichever model
    // hits it, losing every result gathered for the models before it.
    it('records one model as failed on DISK_INSUFFICIENT and still installs the next one', async () => {
      mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([
        { id: 'lmstudio-community/Llama-3.2-3B-Instruct-GGUF' },
        { id: 'someorg/Totally-Unknown-GGUF' }, // best-effort → ollama bare name
      ]);
      preflightOverride.once = 'insufficient'; // hits the FIRST model's preflight only

      const r = await svc.migrateBackend('ollama');

      expect(r.success).toBe(true); // model #2 still succeeded
      expect(r.results.find((x) => x.target === 'llama3.2')).toMatchObject({ status: 'failed' });
      expect(r.results.find((x) => x.target !== 'llama3.2').status).toBe('installed');
      expect(r.results).toHaveLength(2);
    });

    it('fails when the source backend is down', async () => {
      // Source lmstudio is down: empty models, getLastListError is null, getStatus reports unavailable
      mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([]);
      mocks.lmstudio.getStatus.mockResolvedValueOnce({ available: false });

      const events = [];
      const r = await svc.migrateBackend('ollama', { onProgress: (e) => events.push(e) });

      expect(r.success).toBe(false);
      expect(r.error).toBe('LM Studio is unavailable');
      expect(events.at(-1)).toEqual({ event: 'error', message: 'LM Studio is unavailable' });
      expect(mocks.ollama.pullModel).not.toHaveBeenCalled();
      expect(mocks.ollamaDisk.importModelFromGguf).not.toHaveBeenCalled();
    });

    it('returns success with no results when the source backend has no models', async () => {
      // Target ollama → source lmstudio (empty).
      mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([]);
      const r = await svc.migrateBackend('ollama');
      expect(r.success).toBe(true);
      expect(r.results).toEqual([]);
      expect(mocks.ollama.pullModel).not.toHaveBeenCalled();
      expect(mocks.ollamaDisk.importModelFromGguf).not.toHaveBeenCalled();
    });

    it('skips a model with no known target equivalent (→ LM Studio)', async () => {
      // Target lmstudio → source ollama.
      mocks.ollama.getInstalledModels.mockResolvedValueOnce([
        { id: 'custom-unlisted:latest', name: 'custom-unlisted:latest' }
      ]);

      const r = await svc.migrateBackend('lmstudio');
      expect(r.from).toBe('ollama');
      expect(r.results.find((x) => x.source === 'custom-unlisted:latest').status).toBe('skipped');
      expect(mocks.lmstudio.downloadModel).not.toHaveBeenCalled();
    });

    it('links a local GGUF to the target instead of downloading (default link mode)', async () => {
      mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([
        { id: 'lmstudio-community/Llama-3.2-3B-Instruct-GGUF' }
      ]);
      mocks.lmstudio.resolveLocalModel.mockResolvedValueOnce({
        ggufPath: '/models/llama-3.2-3b.gguf', projectorPath: null, isMlx: false, isSharded: false
      });

      const r = await svc.migrateBackend('ollama'); // mode defaults to 'link'
      expect(r.results[0].status).toBe('imported');
      expect(r.results[0].linked).toBe(true);
      expect(mocks.ollamaDisk.importModelFromGguf).toHaveBeenCalledWith({ name: 'llama3.2', ggufPath: '/models/llama-3.2-3b.gguf', mode: 'link' });
      expect(mocks.ollama.pullModel).not.toHaveBeenCalled(); // no network download
    });

    it('copies (not links) the local GGUF when mode is "copy"', async () => {
      mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([
        { id: 'lmstudio-community/Llama-3.2-3B-Instruct-GGUF' }
      ]);
      mocks.lmstudio.resolveLocalModel.mockResolvedValueOnce({
        ggufPath: '/models/llama-3.2-3b.gguf', projectorPath: null, isMlx: false, isSharded: false
      });

      const r = await svc.migrateBackend('ollama', { mode: 'copy' });
      expect(r.mode).toBe('copy');
      expect(r.results[0].status).toBe('imported');
      expect(r.results[0].linked).toBe(false);
      expect(mocks.ollamaDisk.importModelFromGguf).toHaveBeenCalledWith({ name: 'llama3.2', ggufPath: '/models/llama-3.2-3b.gguf', mode: 'copy' });
    });

    it('does not local-import an MLX model — falls back to re-pull', async () => {
      mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([
        { id: 'lmstudio-community/Llama-3.2-3B-Instruct-GGUF' }
      ]);
      // MLX dir has no GGUF to link/copy → must re-pull the catalog equivalent.
      mocks.lmstudio.resolveLocalModel.mockResolvedValueOnce({
        ggufPath: null, projectorPath: null, isMlx: true, isSharded: false
      });

      const r = await svc.migrateBackend('ollama');
      expect(mocks.ollamaDisk.importModelFromGguf).not.toHaveBeenCalled();
      expect(mocks.ollama.pullModel).toHaveBeenCalledWith('llama3.2', expect.any(Function), { signal: expect.any(AbortSignal) });
      expect(r.results[0].status).toBe('installed');
    });

    it('re-pulls when an Ollama-target import would drop a separate projector', async () => {
      mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([
        { id: 'lmstudio-community/Llama-3.2-3B-Instruct-GGUF' }
      ]);
      mocks.lmstudio.resolveLocalModel.mockResolvedValueOnce({
        ggufPath: '/m/w.gguf', projectorPath: '/m/mmproj.gguf', isMlx: false, isSharded: false
      });

      const r = await svc.migrateBackend('ollama');
      expect(mocks.ollamaDisk.importModelFromGguf).not.toHaveBeenCalled();
      expect(mocks.ollama.pullModel).toHaveBeenCalled();
      expect(r.results[0].status).toBe('installed');
    });

    it('fails (without touching the default or providers) when every provision fails', async () => {
      writeEnv('LLM_BACKEND=lmstudio\n');
      mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([
        { id: 'lmstudio-community/Llama-3.2-3B-Instruct-GGUF' }
      ]);
      mocks.lmstudio.resolveLocalModel.mockResolvedValueOnce(null); // no local copy → re-pull
      mocks.ollama.pullModel.mockResolvedValueOnce({ success: false, error: 'Ollama not available' });

      const r = await svc.migrateBackend('ollama');
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/no models could be provisioned/);
      expect(svc.getBackend()).toBe('lmstudio'); // default left unchanged
      expect(mocks.providers.updateProvider).not.toHaveBeenCalled(); // providers untouched
    });
  });

  describe('installBackend', () => {
    it('blocks a busy Ollama upgrade before spawning and rejects a concurrent request', async () => {
      const restorePlatform = pinPlatform('linux');
      const idle = Promise.withResolvers();
      cp.spawn = vi.fn(() => fakeChild());
      assertIdleUnlessAcknowledged.mockReturnValueOnce(idle.promise);
      const upgrade = svc.upgradeBackend('ollama');
      const blocked = expect(upgrade).rejects.toMatchObject({ code: 'SYSTEM_BUSY' });
      try {
        await expect(svc.upgradeBackend('ollama')).rejects.toMatchObject({
          status: 409, code: 'SOFTWARE_JOB_BUSY', context: { job: { id: 'ollama' } },
        });
        idle.reject(Object.assign(new Error('Busy'), { code: 'SYSTEM_BUSY' }));
        await blocked;
        expect(cp.spawn).not.toHaveBeenCalled();
        expect(await svc.upgradeBackend('ollama', undefined, undefined, { acknowledgeBusy: true })).toMatchObject({ success: true });
        expect(assertIdleUnlessAcknowledged).toHaveBeenLastCalledWith(expect.objectContaining({
          acknowledgeBusy: true, ignoreRender: { kind: 'software', key: 'ollama' },
        }));
      } finally {
        restorePlatform();
      }
    });

    it.each(['installBackend', 'upgradeBackend'])('%s uses the shared Linux prerequisite installer', async (action) => {
      const restorePlatform = pinPlatform('linux');
      cp.spawn = vi.fn(() => fakeChild());
      vi.stubEnv('PORTOS_API_TOKEN', 'fake-test-token');
      try {
        expect(await svc[action]('ollama')).toMatchObject({ success: true, backend: 'ollama' });
        expect(cp.spawn.mock.calls[0][0]).toBe('bash');
        expect(cp.spawn.mock.calls[0][1]).toEqual([expect.stringContaining(path.join('scripts', 'install-ollama.sh'))]);
        expect(cp.spawn.mock.calls[0][2].env).toMatchObject({ HOMEBREW_NO_AUTO_UPDATE: '1' });
        expect(cp.spawn.mock.calls[0][2].env).not.toHaveProperty('PORTOS_API_TOKEN');
      } finally {
        vi.unstubAllEnvs();
        restorePlatform();
      }
    });

    it('rejects an unknown backend', async () => {
      expect((await svc.installBackend('nope')).success).toBe(false);
    });

    it('returns a download hint on an unsupported platform (no install attempted)', async () => {
      const restorePlatform = pinPlatform('win32');
      try {
        const r = await svc.installBackend('lmstudio');
        expect(r.success).toBe(false);
        expect(r.error).toMatch(/lmstudio\.ai/); // surfaces the manual download link
      } finally {
        restorePlatform();
      }
    });

    it.each([
      ['0.33.3', false],
      ['0.34.0', true],
    ])('verifies Homebrew upgrade against the running version %s', async (after, success) => {
      const restorePlatform = pinPlatform('darwin');
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ tag_name: 'v0.34.0' }) })));
      cp.execFile = (_cmd, _args, _opts, cb) => cb(null, { stdout: 'ollama 0.33.3', stderr: '' });
      cp.spawn = vi.fn(() => fakeChild({ lines: ['Warning: ollama 0.33.3 already installed'] }));
      mocks.ollama.getStatus.mockResolvedValueOnce({ version: '0.33.3' }).mockResolvedValueOnce({ version: after });
      try {
        const result = await svc.upgradeBackend('ollama');
        expect(result.success).toBe(success);
        expect(cp.spawn.mock.calls.map(([cmd, args]) => [cmd, args])).toEqual([
          ['brew', ['update']], ['brew', ['upgrade', 'ollama']]
        ]);
        if (!success) expect(result.error).toMatch(/still running 0.33.3.*available release is 0.34.0/);
        else expect(result.note).toContain('0.33.3 → 0.34.0');
      } finally {
        vi.unstubAllGlobals();
        restorePlatform();
      }
    });

    it('stops an upgrade when Homebrew metadata cannot be refreshed', async () => {
      const restorePlatform = pinPlatform('darwin');
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));
      cp.execFile = (_cmd, _args, _opts, cb) => cb(null, { stdout: '', stderr: '' });
      cp.spawn = vi.fn(() => fakeChild({ code: 1 }));
      try {
        const result = await svc.upgradeBackend('ollama');
        expect(result).toMatchObject({ success: false, error: expect.stringContaining('Homebrew refresh failed') });
        expect(cp.spawn).toHaveBeenCalledTimes(1);
        expect(mocks.ollama.stopPersistentService).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        restorePlatform();
      }
    });

    it('treats a non-zero `brew install` exit as success when the package is actually on disk', async () => {
      // Repro of the real Ollama install failure: `brew install ollama` poured
      // the formula but exited 1 (mlx dep + cleanup/env-hint noise), so PortOS
      // wrongly reported failure for a successful install.
      const restorePlatform = pinPlatform('darwin');
      cp.spawn = () => fakeChild({ code: 1, lines: ['Pouring ollama…', '🍺 ollama installed', 'brew cleanup hint'] });
      // `brew --version` (gate) and `brew list --versions ollama` (presence) succeed.
      cp.execFile = (_cmd, _args, _opts, cb) => cb(null, { stdout: 'ollama 0.30.10', stderr: '' });
      try {
        const r = await svc.installBackend('ollama');
        expect(r.success).toBe(true);
        expect(r.backend).toBe('ollama');
      } finally {
        restorePlatform();
      }
    });

    it('still reports failure when `brew install` exits non-zero AND the package is absent', async () => {
      const restorePlatform = pinPlatform('darwin');
      cp.spawn = () => fakeChild({ code: 1, lines: ['Error: download failed'] });
      // brew --version succeeds (gate passes); brew list rejects (not installed).
      cp.execFile = (_cmd, args, _opts, cb) =>
        args.includes('--version') ? cb(null, { stdout: 'Homebrew 4', stderr: '' }) : cb(new Error('not installed'));
      try {
        const r = await svc.installBackend('ollama');
        expect(r.success).toBe(false);
        expect(r.error).toMatch(/Homebrew install failed/);
      } finally {
        restorePlatform();
      }
    });
  });

  // The Ollama.app download is bounded by header + idle deadlines, not a total
  // one: a stalled body aborts, a slow-but-progressing one must not (#11682).
  describe('upgradeBackend — Ollama.app download stall guard', () => {
    const tmpDirs = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('portos-ollama-upgrade-'));
    afterEach(() => {
      vi.useRealTimers();
      for (const n of tmpDirs()) fs.rmSync(path.join(os.tmpdir(), n), { recursive: true, force: true });
    });

    const run = async (downloadFetch, drive) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const restorePlatform = pinPlatform('darwin');
      const started = Promise.withResolvers();
      const sinkReady = Promise.withResolvers();
      const bytes = [];
      const progress = [];
      const waiting = [];
      downloadSink.create = () => {
        const sink = new Writable({ write(chunk, _encoding, callback) {
          bytes.push(...chunk);
          for (const waiter of waiting) if (bytes.length >= waiter.count) waiter.resolve();
          callback();
        } });
        sinkReady.resolve();
        return sink;
      };
      pathExistsImpl.fn = async (p) => p === '/Applications/Ollama.app';
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (String(url).includes('api.github.com')) {
          return { ok: true, json: async () => ({ tag_name: 'v0.34.0', assets: [{ name: 'Ollama-darwin.zip', size: 1024, browser_download_url: OLLAMA_ZIP_URL, digest: `sha256:${sha256Of(Array.from({ length: 30 }, (_, i) => i + 1))}` }] }) };
        }
        started.resolve();
        return downloadFetch(init);
      }));
      mocks.ollama.getStatus.mockResolvedValueOnce({ version: '0.33.3' });
      try {
        const p = svc.upgradeBackend('ollama', event => progress.push(event.message));
        await started.promise;
        await drive({ sinkReady: sinkReady.promise, waitForBytes: count => {
          if (bytes.length >= count) return Promise.resolve();
          const receipt = Promise.withResolvers();
          waiting.push({ count, resolve: receipt.resolve });
          return Promise.race([receipt.promise, p.then(result => {
            throw new Error(`Upgrade ended before receiving ${count} bytes: ${result.error || 'completed'}`);
          })]);
        } });
        return { result: await p, bytes, progress };
      } finally {
        downloadSink.create = null;
        vi.useRealTimers();
        mocks.ollama.getStatus.mockReset();
        vi.unstubAllGlobals();
        restorePlatform();
      }
    };

    it('aborts a body that stops emitting, removes the temp dir and returns the stall error', async () => {
      const { result: r } = await run(({ signal }) => ({
        ok: true,
        body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); signal.addEventListener('abort', () => c.error(new Error('aborted'))); } })
      }), async ({ waitForBytes }) => {
        await waitForBytes(1);
        await vi.advanceTimersByTimeAsync(60_001);
      });
      expect(r).toEqual({ success: false, error: expect.stringMatching(/no data for 60 s/) });
      expect(tmpDirs()).toEqual([]);
    });

    it('aborts when no response headers arrive in time', async () => {
      const { result: r } = await run(({ signal }) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))),
        () => vi.advanceTimersByTimeAsync(30_001));
      expect(r).toEqual({ success: false, error: expect.stringMatching(/no response from the server within 30 s/) });
      expect(tmpDirs()).toEqual([]);
    });

    it('does not abort a slow stream that keeps making progress', async () => {
      let n = 0;
      const { result, bytes, progress } = await run(() => ({
        ok: true,
        body: new ReadableStream({
          async pull(c) {
            if (n++ >= 30) return c.close();
            await new Promise((res) => setTimeout(res, 5_000));
            c.enqueue(new Uint8Array([n]));
          }
        })
      }), async ({ sinkReady, waitForBytes }) => {
        await sinkReady;
        for (let count = 1; count <= 30; count++) {
          await vi.advanceTimersByTimeAsync(5_000);
          await waitForBytes(count);
        }
        // Stop advancing virtual time at EOF; pipeline completion is owned by
        // the sink, not an arbitrary number of real event-loop turns.
      });
      expect(bytes).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
      expect(progress).toContain('Extracting…');
      expect(result).toEqual({ success: false, error: 'Extracted archive did not contain Ollama.app — release layout may have changed.' });
    });
  });

  // The .app swap is the only upgrade path that REPLACES a working install on
  // disk, so each test below pins where the bundle ends up — not which commands
  // ran. Before #7238 the old bundle was `rm`'d first and its failure swallowed,
  // which could leave the machine with no Ollama at all, or a nested
  // Ollama.app/Ollama.app reported as a successful upgrade.
  describe('upgradeBackend — macOS Ollama.app swap', () => {
    const APP = '/Applications/Ollama.app';
    const aside = () => [...appFs.entries.keys()].filter((p) => p.startsWith(`${APP}.portos-old-`));

    // The download + extract steps in upgradeBackend() are real fs/pipeline
    // code (only `cp.spawn` and `fetch` are stubbed), and a failed mv/install
    // deliberately KEEPS its `portos-ollama-upgrade-<ts>` dir — the downloaded
    // bundle is the user's only way to finish the upgrade by hand in
    // production. This test uses the real `os.tmpdir()`, so sweep any such
    // dirs this describe block created after each test (#9032).
    afterEach(() => {
      for (const name of fs.readdirSync(os.tmpdir())) {
        if (name.startsWith('portos-ollama-upgrade-')) {
          fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
        }
      }
    });

    // Runs the .app path end to end with every shell-out stubbed. `mv` mutates the
    // in-memory /Applications model the way the real one would, so the assertions
    // can read the resulting filesystem shape.
    const runMacUpgrade = async ({ mv = 'ok', running = '0.33.3', digest = `sha256:${sha256Of([0x50, 0x4b])}`, sumsText = null, codesign = 'ok' } = {}) => {
      const restorePlatform = pinPlatform('darwin');
      const extracted = { present: true };
      // `pathExists(APP)` is the dispatch check that routed upgradeBackend here, so
      // it answers true independently of the in-memory model — which lets a test
      // exercise the bundle being gone by the time the rename runs.
      // Separator-agnostic: the code under test builds the extracted bundle path
      // with `path.join`, which spells it `\Ollama.app` on Windows — a hard-coded
      // `/` made this fake report "no Ollama.app in the archive" there and turned
      // every assertion in this block into that one wrong error.
      pathExistsImpl.fn = async (p) => (p === APP ? true : /[\\/]Ollama\.app$/.test(p) && extracted.present);
      vi.stubGlobal('fetch', vi.fn(async (url) => {
        if (String(url).includes('api.github.com')) {
          const assets = [{ name: 'Ollama-darwin.zip', size: 1024, browser_download_url: OLLAMA_ZIP_URL, ...(digest ? { digest } : {}) }];
          if (sumsText !== null) assets.push({ name: 'sha256sum.txt', browser_download_url: 'https://github.com/ollama/ollama/releases/download/v0.34.0/sha256sum.txt' });
          return { ok: true, json: async () => ({ tag_name: 'v0.34.0', assets }) };
        }
        if (String(url).endsWith('sha256sum.txt')) return { ok: true, text: async () => sumsText };
        return { ok: true, body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([0x50, 0x4b])); c.close(); } }) };
      }));
      cp.spawn = vi.fn((cmd, args) => {
        if (cmd === '/usr/bin/codesign') {
          if (codesign === 'fails' && args[0] === '--verify') return fakeChild({ code: 3, lines: ['a sealed resource is missing or invalid'] });
          return fakeChild({ lines: [`TeamIdentifier=${codesign === 'wrongTeam' ? 'EVIL000000' : '3MU9H2V9Y9'}`] });
        }
        if (cmd !== 'mv') return fakeChild();
        if (mv === 'fails') return fakeChild({ code: 1, lines: ['mv: Operation not permitted'] });
        // A real `mv` consumes the source; `mv === 'nonDirectory'` is the
        // pathological landing this swap must refuse to call success.
        extracted.present = false;
        appFs.entries.set(args[1], mv === 'nonDirectory' ? 'file' : 'dir');
        return fakeChild();
      });
      mocks.ollama.getStatus
        .mockResolvedValueOnce({ version: '0.33.3' })   // `before`
        .mockResolvedValueOnce({ version: running });   // `after`, post-relaunch
      try {
        return await svc.upgradeBackend('ollama');
      } finally {
        // An abort short-circuits before `after` is read, and `clearAllMocks` in
        // beforeEach clears recorded calls but NOT a queued `…Once` value — so an
        // unconsumed one would surface in whichever later test calls getStatus next.
        mocks.ollama.getStatus.mockReset();
        vi.unstubAllGlobals();
        restorePlatform();
      }
    };

    // The trust gate: nothing may touch /Applications, strip quarantine or launch
    // unless the zip digest and the bundle's code signature both check out.
    describe('download and signature verification', () => {
      const spawned = () => cp.spawn.mock.calls.map(([cmd]) => cmd);
      const expectUntouched = (r, pattern) => {
        expect(r).toMatchObject({ success: false, error: expect.stringMatching(pattern) });
        expect(appFs.entries.get(APP)).toBe('dir');
        expect(aside()).toEqual([]);
        expect(spawned()).not.toEqual(expect.arrayContaining(['xattr']));
        expect(spawned()).not.toContain('open');
        expect(spawned()).not.toContain('mv');
      };

      it('fails closed before downloading when the release publishes no digest', async () => {
        appFs.entries.set(APP, 'dir');
        const r = await runMacUpgrade({ digest: null });
        expectUntouched(r, /no SHA-256 digest/);
        expect(spawned()).not.toContain('unzip');
      });

      it('fails closed before unzip when the downloaded zip does not match the digest', async () => {
        appFs.entries.set(APP, 'dir');
        const r = await runMacUpgrade({ digest: `sha256:${'0'.repeat(64)}` });
        expectUntouched(r, /failed SHA-256 verification/);
        expect(spawned()).not.toContain('unzip');
      });

      it('accepts a matching digest from sha256sum.txt when the API digest is absent', async () => {
        appFs.entries.set(APP, 'dir');
        const r = await runMacUpgrade({ digest: null, sumsText: `${sha256Of([0x50, 0x4b])}  Ollama-darwin.zip\n`, running: '0.34.0' });
        expect(r).toMatchObject({ success: true });
      });

      it('aborts without touching the install when codesign verification fails', async () => {
        appFs.entries.set(APP, 'dir');
        const r = await runMacUpgrade({ codesign: 'fails' });
        expectUntouched(r, /signature verification/);
        expect(spawned()).not.toContain('pkill');
      });

      it('aborts when the bundle is signed by a different TeamIdentifier', async () => {
        appFs.entries.set(APP, 'dir');
        const r = await runMacUpgrade({ codesign: 'wrongTeam' });
        expectUntouched(r, /TeamIdentifier \(EVIL000000\)/);
      });
    });

    it('aborts with the install fully intact when the old bundle cannot be moved aside', async () => {
      appFs.entries.set(APP, 'dir');
      appFs.renameFailures = [{ code: 'EPERM', message: 'Operation not permitted' }];

      const r = await runMacUpgrade();

      expect(r).toMatchObject({ success: false, error: expect.stringContaining('Could not move the existing') });
      expect(r.error).toMatch(/untouched/);
      // The working install is still exactly where it was, and no `mv` was tried.
      expect(appFs.entries.get(APP)).toBe('dir');
      expect(aside()).toEqual([]);
      expect(cp.spawn.mock.calls.map(([cmd]) => cmd)).not.toContain('mv');
    });

    it('restores the previous bundle and keeps the download when the install fails', async () => {
      appFs.entries.set(APP, 'dir');

      const r = await runMacUpgrade({ mv: 'fails' });

      expect(r.success).toBe(false);
      expect(r.error).toMatch(/previous Ollama install has been restored/);
      // The rollback landed: the bundle is back at its real path, nothing stranded.
      expect(appFs.entries.get(APP)).toBe('dir');
      expect(aside()).toEqual([]);
      // …and the downloaded bundle survived, so the user can finish by hand.
      expect(r.error).toMatch(/downloaded bundle is still at .*Ollama\.app/);
    });

    it('names where the old bundle is stranded when the rollback itself fails', async () => {
      // Worst case: the install failed AND the aside copy could not be moved back.
      // Silence here would leave the user with no Ollama and no idea where it went,
      // so the error has to carry the aside path as a breadcrumb.
      appFs.entries.set(APP, 'dir');
      appFs.renameFailures = [null, { code: 'EPERM', message: 'Operation not permitted' }];

      const r = await runMacUpgrade({ mv: 'fails' });

      expect(r.success).toBe(false);
      expect(r.error).toMatch(/could NOT be restored/);
      expect(r.error).toContain(aside()[0]); // the exact path it is stranded at
      expect(appFs.entries.has(APP)).toBe(false); // honestly reported, not claimed restored
    });

    it('refuses to call a non-directory landing a successful upgrade', async () => {
      // The pre-#7238 `rm`-then-`mv` could leave Ollama.app/Ollama.app and report
      // success. Anything that is not a bundle directory must roll back instead.
      appFs.entries.set(APP, 'dir');

      const r = await runMacUpgrade({ mv: 'nonDirectory' });

      expect(r).toMatchObject({ success: false, error: expect.stringContaining('not a directory') });
      expect(appFs.entries.get(APP)).toBe('dir'); // restored, not the stray file
      expect(aside()).toEqual([]);
    });

    it('installs over a previous bundle and clears the aside copy on success', async () => {
      appFs.entries.set(APP, 'dir');

      const r = await runMacUpgrade({ running: '0.34.0' });

      expect(r).toMatchObject({ success: true, backend: 'ollama' });
      expect(r.note).toContain('0.33.3 → 0.34.0');
      expect(appFs.entries.get(APP)).toBe('dir');
      expect(aside()).toEqual([]); // no `.portos-old-*` litter left in /Applications
    });

    it('reports failure when the running version did not advance', async () => {
      // Matches the Homebrew path's check: a second install ahead of the bundle on
      // PATH can keep serving the old binary past a perfectly successful swap.
      appFs.entries.set(APP, 'dir');

      const r = await runMacUpgrade({ running: '0.33.3' });

      expect(r).toMatchObject({ success: false, backend: 'ollama' });
      expect(r.error).toMatch(/still 0\.33\.3/);
      expect(appFs.entries.get(APP)).toBe('dir'); // the new bundle stays installed
    });

    it('treats a missing bundle as a fresh install rather than an aside-move failure', async () => {
      // Nothing registered at /Applications, so the rename raises ENOENT: that is
      // "nothing to move aside", not a failure — the upgrade proceeds with no
      // rollback copy to clean up.
      const r = await runMacUpgrade({ running: '0.34.0' });

      expect(r.success).toBe(true);
      expect(appFs.entries.get(APP)).toBe('dir');
      expect(aside()).toEqual([]);
    });
  });

  describe('listModels catalog annotations', () => {
    it.each([
      ['ollama', [
        { id: 'GEMMA4:31B' },
        { id: 'inkling-2-mini:latest', format: 'mlx' },
        { id: 'inkling-2-mini', format: 'gguf' },
        { id: 'inkling-2-mini' },
        { id: 'example/custom-uncensored', hardwareRequirements: { minMemoryGb: 8 } },
      ]],
      ['lmstudio', [
        { id: 'lmstudio-community/Gemma-4-12B-it-GGUF' },
        { id: 'AtomicChat/Inkling-2-Mini-Uncensored-GGUF' },
        { id: 'example/custom', hardwareRequirements: { minMemoryGb: 8 } },
      ]],
    ])('preserves safety and hardware annotations on %s installed cards', async (backend, rawModels) => {
      const managerList = backend === 'ollama' ? mocks.ollama.getInstalledModels : mocks.lmstudio.getAvailableModels;
      managerList.mockResolvedValueOnce(rawModels);
      const models = await svc.listModels(backend);
      const capabilities = captureSystemCapabilities();

      expect(models.map((model) => model.id)).toStrictEqual(rawModels.map((model) => model.id));
      for (const [index, raw] of rawModels.entries()) {
        const entry = getCatalog(backend, [raw]).find((candidate) => candidate.installed);
        const safety = localModelSafety(entry?.repository || raw.id);
        const expected = withHardwareCompatibility(safety, capabilities, entry?.hardwareRequirements || raw.hardwareRequirements);
        const annotationKeys = [...Object.keys(safety), 'hardwareRequirements', 'hardwareCompatibility'];
        const actual = Object.fromEntries(Object.entries(models[index]).filter(([key]) => annotationKeys.includes(key)));
        expect(actual, raw.id).toStrictEqual(expected);
      }
    });

    it.each(['llama', 'mtplx', 'splash', 'slotstream'])('keeps %s outside the managed backend list', async (backend) => {
      expect(await svc.listModels(backend)).toEqual([]);
      expect(mocks.ollama.getInstalledModels).not.toHaveBeenCalled();
      expect(mocks.lmstudio.getAvailableModels).not.toHaveBeenCalled();
    });
  });

  describe('listModels capability badges', () => {
    it('maps Ollama /api/show capabilities onto the catalog badge vocabulary', async () => {
      mocks.ollama.getInstalledModels.mockResolvedValueOnce([
        { id: 'qwen3.6:35b', name: 'qwen3.6:35b', capabilities: ['completion', 'tools', 'vision', 'thinking'] },
        { id: 'nomic-embed-text', name: 'nomic-embed-text', capabilities: ['embedding'] },
        { id: 'gemma4:31b', name: 'gemma4:31b' },
        { id: 'legacy-model', name: 'legacy-model' },
      ]);
      const models = await svc.listModels('ollama');
      expect(models.find((m) => m.id === 'qwen3.6:35b').capabilities.sort())
        .toEqual(['chat', 'reasoning', 'tools', 'vision']);
      expect(models.find((m) => m.id === 'nomic-embed-text').capabilities).toEqual(['embeddings']);
      // No reported capabilities → `null`, meaning NOT PROBED — /api/tags carries
      // no capability flags at all, so nothing was reported and nothing is known.
      // `[]` would say "this model claims nothing", which is a different and
      // untrue claim: it renders an empty badge row and makes every capability
      // test look inapplicable. Still no guessing (unlike the vision id heuristic).
      expect(models.find((m) => m.id === 'legacy-model').capabilities).toBeNull();
      expect(models.find((m) => m.id === 'gemma4:31b')).toMatchObject({
        hardwareRequirements: { minMemoryGb: 64 },
        hardwareCompatibility: { state: expect.any(String) },
      });
    });

    it('derives LM Studio badges from the native `type` field plus the shared tool-use id heuristic', async () => {
      mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([
        { id: 'qwen2.5-7b-instruct', type: 'llm' },
        { id: 'llava-1.5-7b', type: 'vlm' },
        { id: 'nomic-embed-text', type: 'embeddings' },
      ]);
      const models = await svc.listModels('lmstudio');
      expect(models.find((m) => m.id === 'qwen2.5-7b-instruct').capabilities.sort())
        .toEqual(['chat', 'tools']);
      expect(models.find((m) => m.id === 'llava-1.5-7b').capabilities.sort())
        .toEqual(['chat', 'vision']);
      expect(models.find((m) => m.id === 'nomic-embed-text').capabilities).toEqual(['embeddings']);
    });
  });

  describe('listVisionModels', () => {
    beforeEach(() => {
      mocks.providers.getProviderById.mockImplementation(async (id) => ({
        id, type: 'api', endpoint: id === 'ollama' ? 'http://127.0.0.1:11434/v1' : 'http://localhost:1234/v1',
      }));
    });

    it.each([null, [], 'unavailable'])('retains name compatibility when metadata is %j', async (metadata) => {
      mocks.ollama.getInstalledModels.mockResolvedValueOnce([{ id: 'gemma3:4b' }]);
      if (metadata === 'unavailable') mocks.ollama.getModelCapabilities.mockRejectedValueOnce(new Error('offline'));
      else mocks.ollama.getModelCapabilities.mockResolvedValueOnce(metadata);
      expect((await svc.listVisionModels()).map((m) => m.id)).toEqual(['gemma3:4b']);
    });

    it('does not offer one daemon inventory for a separately configured endpoint', async () => {
      mocks.providers.getProviderById.mockResolvedValue({ id: 'ollama', type: 'api', endpoint: 'http://example.invalid:11434/v1' });
      expect(await svc.listVisionModels()).toEqual([]);
      expect(mocks.ollama.getInstalledModels).not.toHaveBeenCalled();
      expect(mocks.ollama.getModelCapabilities).not.toHaveBeenCalled();
    });

    it('detects a vision-capable Ollama model whose id lacks a vl/vision token via /api/show capabilities', async () => {
      mocks.ollama.getInstalledModels.mockResolvedValueOnce([
        { id: 'qwen3.6:35b', name: 'qwen3.6:35b', family: 'qwen35moe' },
        // A non-vision family also stays excluded after probing /api/show.
        { id: 'granite4.1:8b', name: 'granite4.1:8b', family: 'granite' },
      ]);
      mocks.ollama.getModelCapabilities.mockImplementation(async (id) =>
        id === 'qwen3.6:35b' ? ['completion', 'vision', 'tools'] : ['completion']);

      const models = await svc.listVisionModels();
      expect(models).toEqual([
        { providerId: 'ollama', backend: 'ollama', id: 'qwen3.6:35b', name: 'qwen3.6:35b', vision: true },
      ]);
      // The text-only granite was excluded even though /api/show was consulted.
      expect(mocks.ollama.getModelCapabilities).toHaveBeenCalledWith('granite4.1:8b');
    });

    it('caps concurrent Ollama capability probes at six', async () => {
      mocks.ollama.getInstalledModels.mockResolvedValueOnce(Array.from({ length: 10 }, (_, i) => ({ id: `vision-${i}` })));
      let active = 0;
      let peak = 0;
      mocks.ollama.getModelCapabilities.mockImplementation(async () => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 0));
        active--;
        return ['vision'];
      });

      expect(await svc.listVisionModels()).toHaveLength(10);
      expect(peak).toBe(6);
    });

    it('rejects a heuristic match when /api/show reports text-only capabilities', async () => {
      mocks.ollama.getInstalledModels.mockResolvedValueOnce([
        { id: 'gemma3:1b', name: 'gemma3:1b', family: 'gemma3' },
      ]);
      mocks.ollama.getModelCapabilities.mockResolvedValueOnce(['completion']);
      expect(await svc.listVisionModels()).toEqual([]);
      expect(mocks.ollama.getModelCapabilities).toHaveBeenCalledWith('gemma3:1b');
    });

    it('appends vision-capable CLI providers, one entry per model', async () => {
      mocks.providers.getAllProviders.mockResolvedValueOnce({
        providers: [
          { id: 'codex', type: 'cli', command: 'codex', enabled: true, models: ['gpt-5'], defaultModel: 'gpt-5' },
          { id: 'claude-code', type: 'cli', command: 'claude', enabled: true, name: 'Claude Code', models: ['claude-opus-4-8', 'claude-sonnet-4-6'] },
          { id: 'antigravity-cli', type: 'cli', command: 'agy', enabled: true, models: ['gemini-4-argon'] },
          { id: 'text-only-cli', type: 'cli', command: 'pi', enabled: true, models: ['x'] }, // not vision-capable → excluded
          { id: 'lmstudio', type: 'api', enabled: true, models: [] }, // api handled elsewhere → excluded here
          { id: 'codex-off', type: 'cli', command: 'codex', enabled: false, models: ['gpt-5'] }, // disabled → excluded
        ],
      });

      const models = await svc.listVisionModels();
      const cli = models.filter((m) => m.backend === 'cli');
      expect(cli).toEqual([
        { providerId: 'codex', backend: 'cli', id: 'gpt-5', name: 'codex / gpt-5', vision: true },
        { providerId: 'claude-code', backend: 'cli', id: 'claude-opus-4-8', name: 'Claude Code / claude-opus-4-8', vision: true },
        { providerId: 'claude-code', backend: 'cli', id: 'claude-sonnet-4-6', name: 'Claude Code / claude-sonnet-4-6', vision: true },
        { providerId: 'antigravity-cli', backend: 'cli', id: 'gemini-4-argon', name: 'antigravity-cli / gemini-4-argon', vision: true },
      ]);
    });

    it('filters local-backed CLI wrappers to vision-capable models only', async () => {
      mocks.ollama.getInstalledModels.mockResolvedValueOnce([
        { id: 'qwen3.6:35b', name: 'qwen3.6:35b' },
        { id: 'qwen3-coder:30b', name: 'qwen3-coder:30b' },
      ]);
      mocks.ollama.getModelCapabilities.mockImplementation(async (id) =>
        id === 'qwen3.6:35b' ? ['completion', 'vision', 'tools'] : ['completion', 'tools']);
      mocks.providers.getAllProviders.mockResolvedValueOnce({
        providers: [
          { id: 'claude-splash', type: 'cli', command: 'claude', splashBacked: true, enabled: true, models: ['inkling2-mini', 'flint-1.1'] },
          { id: 'claude-ollama', type: 'cli', command: 'claude', ollamaBacked: true, endpoint: 'http://127.0.0.1:11434/v1', enabled: true, models: ['qwen3.6:35b', 'qwen3-coder:30b', 'llava:latest'] },
        ],
      });

      const models = await svc.listVisionModels();
      const cli = models.filter((m) => m.backend === 'cli');
      expect(cli).toEqual([
        { providerId: 'claude-splash', backend: 'cli', id: 'inkling2-mini', name: 'claude-splash / inkling2-mini', vision: true },
        { providerId: 'claude-ollama', backend: 'cli', id: 'qwen3.6:35b', name: 'claude-ollama / qwen3.6:35b', vision: true },
        { providerId: 'claude-ollama', backend: 'cli', id: 'llava:latest', name: 'claude-ollama / llava:latest', vision: true },
      ]);
    });

    it('excludes local Splash providers from vision when live Splash reports vision: false', async () => {
      probeSplashEndpointMock
        .mockImplementation(async (_model, { port } = {}) => ({ state: 'external', model: 'inkling2-mini', vision: false, port }));
      const splashProviders = {
        providers: [
          { id: 'splash', type: 'api', splashBacked: true, endpoint: 'http://127.0.0.1:8001/v1', enabled: true, models: ['inkling2-mini'] },
          { id: 'claude-splash', type: 'cli', command: 'claude', splashBacked: true, envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8001' }, enabled: true, models: ['inkling2-mini'] },
          { id: 'remote-splash', type: 'cli', command: 'claude', splashBacked: true, envVars: { ANTHROPIC_BASE_URL: 'http://192.0.2.10:8001' }, enabled: true, models: ['inkling2-mini'] },
        ],
      };
      mocks.providers.getAllProviders.mockResolvedValueOnce(splashProviders).mockResolvedValueOnce(splashProviders);

      const models = await svc.listVisionModels();
      expect(models.filter((m) => m.providerId === 'claude-splash')).toEqual([]);
      expect(models.filter((m) => m.providerId === 'remote-splash')).toEqual([
        { providerId: 'remote-splash', backend: 'cli', id: 'inkling2-mini', name: 'remote-splash / inkling2-mini', vision: true },
      ]);

      const disabled = await svc.listVisionDisabledProviderIds();
      expect(disabled).toEqual(['splash', 'claude-splash']);
      probeSplashEndpointMock.mockImplementation(async () => ({ state: 'missing' }));
    });

    it('restricts local Splash CLI vision entries to the currently served model when live', async () => {
      probeSplashEndpointMock.mockResolvedValueOnce({ state: 'external', model: 'inkling2-mini', vision: true });
      mocks.providers.getAllProviders.mockResolvedValueOnce({
        providers: [
          {
            id: 'claude-splash',
            type: 'cli',
            command: 'claude',
            splashBacked: true,
            envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8001' },
            enabled: true,
            models: ['inkling2-mini', 'qwen4-35b-a3b', 'muse-glimmer-1.5-30b'],
          },
        ],
      });

      const models = await svc.listVisionModels();
      expect(models.filter((m) => m.providerId === 'claude-splash')).toEqual([
        { providerId: 'claude-splash', backend: 'splash', id: 'inkling2-mini', name: 'claude-splash / inkling2-mini', vision: true },
      ]);
    });

    it('uses each custom Splash endpoint and its actual advertised vision ids, including opaque GGUF aliases', async () => {
      const opaque = `local-gguf-${'a'.repeat(64)}`;
      const slot = { id: 'custom-slot', type: 'cli', command: 'claude', splashBacked: true, enabled: true, defaultModel: opaque, models: [opaque], envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8010' } };
      const providers = [
        { ...slot, id: 'primary', endpoint: 'http://127.0.0.1:8001/v1', envVars: {}, models: ['inkling2-mini'], defaultModel: 'inkling2-mini' },
        slot,
        { ...slot, id: 'custom-api', type: 'api', envVars: {}, endpoint: 'http://127.0.0.1:8010/v1', modelAccess: { mode: 'allow', patterns: ['local/*'] } },
        { ...slot, id: 'other-slot', envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8011' } },
        { ...slot, id: 'remote', envVars: { ANTHROPIC_BASE_URL: 'http://192.0.2.10:8010' } },
      ];
      mocks.providers.getAllProviders.mockResolvedValueOnce({ providers }).mockResolvedValueOnce({ providers });
      probeSplashEndpointMock.mockImplementation(async (_model, { port }) => port === 8010
        ? { state: 'external', model: opaque, vision: true, models: [{ id: opaque, vision: true }, { id: `local/${opaque}`, vision: true }] }
        : { state: 'external', model: 'inkling2-mini', vision: false, models: [{ id: 'inkling2-mini', vision: false }] });
      try {
        expect(await svc.listVisionModels()).toMatchObject([
          { providerId: 'custom-slot', backend: 'splash', id: opaque },
          { providerId: 'custom-slot', backend: 'splash', id: `local/${opaque}` },
          { providerId: 'custom-api', backend: 'splash', id: `local/${opaque}` },
        ]);
        expect(await svc.listVisionDisabledProviderIds()).toEqual(['primary', 'other-slot']);
        expect(probeSplashEndpointMock).toHaveBeenCalledWith(opaque, { port: 8010, includeModels: true });
      } finally { probeSplashEndpointMock.mockImplementation(async () => ({ state: 'missing' })); }
    });
  });

  describe('listToolUseModels', () => {
    it('reports a tool-capable Ollama model whose id the TOOL_USE_RE does not match', async () => {
      mocks.ollama.getInstalledModels.mockResolvedValueOnce([
        // The bug: /api/show says `tools`, but no id-regex alternative matches
        // `phi4-mini` — so the agent picker warned "no known tool use".
        { id: 'phi4-mini:latest', name: 'phi4-mini:latest', family: 'phi3' },
        { id: 'gemma3:4b', name: 'gemma3:4b', family: 'gemma3' },
      ]);
      mocks.ollama.getModelCapabilities.mockImplementation(async (id) =>
        id === 'phi4-mini:latest' ? ['completion', 'tools'] : ['completion', 'vision']);

      const models = await svc.listToolUseModels();
      expect(models).toEqual([
        { providerId: 'ollama', backend: 'ollama', id: 'phi4-mini:latest', name: 'phi4-mini:latest', toolUse: true },
      ]);
    });

    it('consults /api/show even for an id the regex already matches', async () => {
      // Unlike the vision path there is no id short-circuit: an id-regex hit is
      // exactly what the client can already decide for itself, so skipping the
      // round-trip would leave this endpoint adding nothing.
      mocks.ollama.getInstalledModels.mockResolvedValueOnce([
        { id: 'qwen3.6:35b', name: 'qwen3.6:35b', family: 'qwen35moe' },
      ]);
      mocks.ollama.getModelCapabilities.mockResolvedValue(['completion', 'tools']);

      const models = await svc.listToolUseModels();
      expect(models.map((m) => m.id)).toEqual(['qwen3.6:35b']);
      expect(mocks.ollama.getModelCapabilities).toHaveBeenCalledWith('qwen3.6:35b');
    });

    it('falls back to the id regex when /api/show reports no capabilities', async () => {
      // Empty array = the daemon didn't answer / doesn't report — NOT an
      // explicit "no tools". Regex-only is then the best answer available.
      mocks.ollama.getInstalledModels.mockResolvedValueOnce([
        { id: 'qwen3.6:35b', name: 'qwen3.6:35b', family: 'qwen35moe' },
        { id: 'phi4-mini:latest', name: 'phi4-mini:latest', family: 'phi3' },
      ]);
      mocks.ollama.getModelCapabilities.mockResolvedValue([]);

      const models = await svc.listToolUseModels();
      expect(models.map((m) => m.id)).toEqual(['qwen3.6:35b']);
    });

    it('reads LM Studio tool capability off the normalized catalog badges', async () => {
      // LM Studio reports no tool flag, so `lmStudioBadgeCapabilities` already
      // resolved `tools` from the shared id heuristic — reading that keeps this
      // endpoint and the Local LLMs tab's badges from ever disagreeing.
      mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([
        { id: 'mistral-7b-instruct', type: 'llm' },
        { id: 'nomic-embed-text', type: 'embeddings' },
        { id: 'some-unknown-model', type: 'llm' },
      ]);

      const models = await svc.listToolUseModels();
      expect(models).toEqual([
        { providerId: 'lmstudio', backend: 'lmstudio', id: 'mistral-7b-instruct', name: 'mistral-7b-instruct', toolUse: true },
      ]);
    });

    it('never emits CLI-provider rows (no per-model capability to report)', async () => {
      mocks.providers.getAllProviders.mockResolvedValueOnce({
        providers: [
          { id: 'claude-code', type: 'cli', command: 'claude', enabled: true, models: ['claude-opus-4-8'] },
        ],
      });
      const models = await svc.listToolUseModels();
      expect(models.some((m) => m.backend === 'cli')).toBe(false);
    });

    it('survives a backend being down — the other still reports', async () => {
      mocks.ollama.getInstalledModels.mockRejectedValueOnce(new Error('ollama down'));
      mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([{ id: 'mistral-7b-instruct', type: 'llm' }]);

      const models = await svc.listToolUseModels();
      expect(models.map((m) => m.id)).toEqual(['mistral-7b-instruct']);
    });
  });

  describe('getLatestOllamaVersion', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('fetches the latest release, strips the leading v, and caches it', async () => {
      const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ tag_name: 'v0.5.7' }) }));
      vi.stubGlobal('fetch', fetchMock);
      expect(await svc.getLatestOllamaVersion()).toBe('0.5.7');
      // Second call within the TTL reuses the cache — no extra network hit.
      expect(await svc.getLatestOllamaVersion()).toBe('0.5.7');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('returns null on a failed lookup and backs off instead of refetching every call', async () => {
      const fetchMock = vi.fn(async () => { throw new Error('network down'); });
      vi.stubGlobal('fetch', fetchMock);
      expect(await svc.getLatestOllamaVersion()).toBeNull();
      expect(await svc.getLatestOllamaVersion()).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('getStatus update detection', () => {
    afterEach(() => vi.unstubAllGlobals());

    const stubLatest = (tag) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ tag_name: tag }) })));

    it('flags updateAvailable when the latest release is newer than the running version', async () => {
      mocks.ollama.getStatus.mockResolvedValueOnce({ available: true, baseUrl: 'x', version: '0.5.4', modelCount: 0, models: [] });
      stubLatest('v0.5.7');
      const s = await svc.getStatus();
      expect(s.ollama.version).toBe('0.5.4');
      expect(s.ollama.latestVersion).toBe('0.5.7');
      expect(s.ollama.updateAvailable).toBe(true);
    });

    it('does not flag an update when already on the latest version', async () => {
      mocks.ollama.getStatus.mockResolvedValueOnce({ available: true, baseUrl: 'x', version: '0.5.7', modelCount: 0, models: [] });
      stubLatest('v0.5.7');
      const s = await svc.getStatus();
      expect(s.ollama.updateAvailable).toBe(false);
    });

    it('cannot flag an update when Ollama is stopped (no running version to compare)', async () => {
      mocks.ollama.getStatus.mockResolvedValueOnce({ available: false, baseUrl: 'x', version: null, modelCount: 0, models: [] });
      stubLatest('v0.5.7');
      const s = await svc.getStatus();
      expect(s.ollama.latestVersion).toBe('0.5.7');
      expect(s.ollama.updateAvailable).toBe(false);
    });

    it('does not flag an update when GitHub is unreachable (latest unknown)', async () => {
      mocks.ollama.getStatus.mockResolvedValueOnce({ available: true, baseUrl: 'x', version: '0.5.4', modelCount: 0, models: [] });
      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
      const s = await svc.getStatus();
      expect(s.ollama.latestVersion).toBeNull();
      expect(s.ollama.updateAvailable).toBe(false);
    });
  });

  describe('Homebrew-managed Ollama', () => {
    const FORMULA = { manager: 'homebrew', kind: 'formula', name: 'ollama', thirdPartyTap: false };
    const stubGithub = (tag) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ tag_name: tag }) })));
    const running = (version) => ({ available: true, baseUrl: 'x', version, modelCount: 0, models: [] });
    let restorePlatform;

    beforeEach(() => {
      restorePlatform = pinPlatform('darwin');
      homebrew.channel = FORMULA;
      homebrew.latest = '0.40.14';
      stubGithub('v0.40.15');
    });
    afterEach(() => {
      restorePlatform();
      homebrew.channel = null;
      homebrew.latest = null;
      pathExistsImpl.fn = async () => false;
      vi.unstubAllGlobals();
    });

    it('offers no update while Homebrew has not published the GitHub release', async () => {
      mocks.ollama.getStatus.mockResolvedValueOnce(running('0.40.14'));
      expect((await svc.getStatus()).ollama).toMatchObject({
        latestVersion: '0.40.14', latestVersionSource: 'homebrew', upstreamAheadVersion: '0.40.15',
        installChannel: { kind: 'formula', name: 'ollama' }, updateAvailable: false,
      });
    });

    it('offers the update once Homebrew publishes one', async () => {
      homebrew.latest = '0.40.15';
      mocks.ollama.getStatus.mockResolvedValueOnce(running('0.40.14'));
      expect((await svc.getStatus()).ollama).toMatchObject({
        latestVersion: '0.40.15', latestVersionSource: 'homebrew', upstreamAheadVersion: null, updateAvailable: true,
      });
    });

    it.each([
      ['a failed Homebrew read', () => { homebrew.latest = null; }],
      ['a third-party tap', () => { homebrew.channel = { ...FORMULA, thirdPartyTap: true }; }],
      ['a present Ollama.app, which the updater replaces from GitHub', () => { pathExistsImpl.fn = async () => true; }],
    ])('compares against GitHub for %s', async (_name, arrange) => {
      arrange();
      mocks.ollama.getStatus.mockResolvedValueOnce(running('0.40.14'));
      expect((await svc.getStatus()).ollama).toMatchObject({
        latestVersion: '0.40.15', latestVersionSource: 'github', upstreamAheadVersion: null, updateAvailable: true,
      });
    });

    const upgrade = async (before, after) => {
      cp.execFile = (_cmd, _args, _opts, cb) => cb(null, { stdout: 'ok', stderr: '' });
      cp.spawn = vi.fn(() => fakeChild({ lines: [] }));
      mocks.ollama.getStatus.mockResolvedValueOnce({ version: before }).mockResolvedValueOnce({ version: after });
      return svc.upgradeBackend('ollama');
    };

    it('counts reaching the newest Homebrew version as success even when GitHub is ahead', async () => {
      expect(await upgrade('0.40.13', '0.40.14')).toMatchObject({ success: true, note: expect.stringContaining('0.40.13 → 0.40.14') });
    });

    it('says Homebrew has not published the release when an upgrade changes nothing', async () => {
      const result = await upgrade('0.40.14', '0.40.14');
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/0\.40\.14 is the newest Homebrew has published.*0\.40\.15 is out/);
    });

    it('still fails when the running version stays behind what Homebrew published', async () => {
      homebrew.latest = '0.40.15';
      const result = await upgrade('0.40.13', '0.40.14');
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/still running 0\.40\.14.*available release is 0\.40\.15/);
    });

    it('does not blame Homebrew when the service stays below a version Homebrew already has', async () => {
      const result = await upgrade('0.40.13', '0.40.13');
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/still running 0\.40\.13.*available release is 0\.40\.14.*Homebrew has published it/);
      expect(result.error).not.toMatch(/newest Homebrew has published/);
    });
  });

  describe('getStatus Ollama diagnostics', () => {
    it('preserves the manager context-window diagnostics', async () => {
      const contextLength = { runtime: 32768, applied: 65536, agentMinimum: 65536 };
      mocks.ollama.getStatus.mockResolvedValueOnce({
        available: true,
        baseUrl: 'x',
        version: '0.5.7',
        modelCount: 0,
        models: [],
        contextLength,
      });

      const status = await svc.getStatus();

      expect(status.ollama.contextLength).toEqual(contextLength);
    });

    it('keeps a null runtime and separates a failed model read from an empty list', async () => {
      mocks.ollama.getStatus.mockResolvedValueOnce({
        available: true,
        baseUrl: 'x',
        version: '0.5.7',
        modelCount: 0,
        models: [],
        contextLength: { runtime: null, applied: 65536, agentMinimum: 65536 },
      });
      mocks.ollama.getLastInstalledModelsError.mockReturnValueOnce('Ollama model list failed');

      const failedStatus = await svc.getStatus();

      expect(failedStatus.ollama.contextLength.runtime).toBeNull();
      expect(failedStatus.ollama.models).toEqual([]);
      expect(failedStatus.ollama.modelsError).toBe('Ollama model list failed');

      const emptyStatus = await svc.getStatus();
      expect(emptyStatus.ollama.models).toEqual([]);
      expect(emptyStatus.ollama.modelsError).toBeNull();
    });
  });

  describe('getStatus editorial recommendation with measured evidence', () => {
    const installed = [
      { id: 'qwen3.6:35b', name: 'qwen3.6:35b', params: '35B' },
      { id: 'gemma4:9b', name: 'gemma4:9b', params: '9B' },
    ];
    beforeEach(() => {
      measured.ollama = {};
      measured.lmstudio = {};
      mocks.ollama.getStatus.mockResolvedValue({ available: true, baseUrl: 'x', version: '0.5.7', modelCount: 2, models: installed });
    });
    afterEach(() => { measured.ollama = {}; measured.lmstudio = {}; });

    it('recommends the heuristic pick when nothing has been measured', async () => {
      const s = await svc.getStatus();
      expect(s.ollama.recommendations.editorial.id).toBe('qwen3.6:35b');
      expect(s.ollama.recommendations.editorial.evidence).toBe('estimated');
    });

    it('refuses to recommend a model measured NOT to run on this machine', async () => {
      measured.ollama = { 'qwen3.6:35b': { verdict: 'does-not-fit', stale: false } };
      const s = await svc.getStatus();
      expect(s.ollama.recommendations.editorial.id).toBe('gemma4:9b');
      expect(s.ollama.recommendations.editorial.ruledOutByMeasurement).toEqual(['qwen3.6:35b']);
    });
  });
});

// Both managers cache an EMPTY array on a failed read rather than throwing, so
// `[]` alone cannot say whether the backend has no models or could not be asked.
// Callers that fall back to a stored list (the persistent-mind task catalog) and
// callers that report the failure (the assessment report) both key on `error`.
describe('listManagedBackendModels', () => {
  it('reports a read backend with no models as a genuinely empty list', async () => {
    mocks.ollama.getInstalledModels.mockResolvedValueOnce([]);
    expect(await svc.listManagedBackendModels('ollama')).toEqual({ models: [], error: null });
  });

  // When LM Studio is unreachable, getAvailableModels returns [] and sets
  // lastListError = null (the status card reads available separately).
  // listManagedBackendModels consults the availability probe to surface
  // 'LM Studio is unavailable' so callers do not mistake an outage for an
  // empty model catalog.
  it('separates an unreadable LM Studio list from an empty one when probe reports unavailable', async () => {
    mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([]);
    mocks.lmstudio.getLastListError.mockReturnValueOnce(null);
    mocks.lmstudio.getStatus.mockResolvedValueOnce({ available: false });
    expect(await svc.listManagedBackendModels('lmstudio'))
      .toEqual({ models: [], error: 'LM Studio is unavailable' });
  });

  it('reports a reachable LM Studio backend with no models as a genuinely empty list', async () => {
    mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([]);
    mocks.lmstudio.getLastListError.mockReturnValueOnce(null);
    mocks.lmstudio.getStatus.mockResolvedValueOnce({ available: true });
    expect(await svc.listManagedBackendModels('lmstudio'))
      .toEqual({ models: [], error: null });
  });

  it('reports a listing that threw outright, with no models', async () => {
    mocks.ollama.getInstalledModels.mockRejectedValueOnce(new Error('Ollama unreachable'));
    expect(await svc.listManagedBackendModels('ollama'))
      .toEqual({ models: null, error: 'Ollama unreachable' });
  });

  it('refuses an unknown backend rather than answering an empty catalog', async () => {
    const result = await svc.listManagedBackendModels('not-a-backend');
    expect(result.models).toBeNull();
    expect(result.error).toMatch(/unknown backend/);
  });
});

describe('syncLocalProviderModels', () => {
  const emit = vi.fn();
  const providerFixtures = {
    ollama: [
      { id: 'ollama', type: 'api', endpoint: 'http://localhost:11434/v1', models: ['example-a:7b'] },
      { id: 'claude-ollama', type: 'tui', ollamaBacked: true, models: ['example-a:7b'] },
    ],
    lmstudio: [
      { id: 'lmstudio', type: 'api', endpoint: 'http://localhost:1234/v1', models: ['example-a-7b'] },
      { id: 'opencode-lmstudio', type: 'cli', lmstudioBacked: true, endpoint: 'http://localhost:1234/v1', models: ['example-a-7b'] },
    ],
  };
  const installedIds = {
    ollama: (ids) => mocks.ollama.getInstalledModels.mockResolvedValue(ids.map((id) => ({ id, name: id }))),
    lmstudio: (ids) => mocks.lmstudio.getAvailableModels.mockResolvedValue(ids.map((id) => ({ id }))),
  };
  const stored = { ollama: 'example-a:7b', lmstudio: 'example-a-7b' };
  const added = { ollama: 'example-b:3b', lmstudio: 'example-b-3b' };

  beforeEach(async () => {
    const { setIo } = await import('./socketIo.js');
    emit.mockClear();
    setIo(recordingOperatorIo(emit));
    mocks.providers.refreshProviderModelsBatch.mockImplementation(async (ids) => [
      { ids: [...ids], leadId: ids[0], status: 'updated' },
    ]);
  });

  it.each(['ollama', 'lmstudio'])('leaves a %s catalog that already matches the daemon untouched', async (backend) => {
    installedIds[backend]([stored[backend]]);
    await expect(svc.syncLocalProviderModels({ providers: providerFixtures[backend] })).resolves.toBe(false);
    expect(mocks.providers.refreshProviderModelsBatch).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it.each(['ollama', 'lmstudio'])('picks up %s models installed or removed outside PortOS on the next read', async (backend) => {
    const providers = providerFixtures[backend];
    installedIds[backend]([stored[backend], added[backend]]);
    await expect(svc.syncLocalProviderModels({ providers })).resolves.toBe(true);
    expect(mocks.providers.refreshProviderModelsBatch).toHaveBeenCalledWith(providers.map((p) => p.id));
    expect(emit).toHaveBeenCalledWith('providers:changed');

    // Same installed set on the next read: no second refresh or write.
    await expect(svc.syncLocalProviderModels({ providers })).resolves.toBe(false);
    expect(mocks.providers.refreshProviderModelsBatch).toHaveBeenCalledTimes(1);

    // Removed from a terminal: the following read sees it.
    installedIds[backend]([stored[backend]]);
    await svc.syncLocalProviderModels({ providers });
    expect(mocks.providers.refreshProviderModelsBatch).toHaveBeenCalledTimes(2);
  });

  it('refreshes when one provider is stale even though a sibling already lists every model', async () => {
    installedIds.lmstudio([stored.lmstudio, added.lmstudio]);
    const providers = [
      { ...providerFixtures.lmstudio[0], models: [stored.lmstudio, added.lmstudio] },
      { ...providerFixtures.lmstudio[1], models: [] },
    ];
    await expect(svc.syncLocalProviderModels({ backend: 'lmstudio', providers })).resolves.toBe(true);
    expect(mocks.providers.refreshProviderModelsBatch).toHaveBeenCalledWith(['lmstudio', 'opencode-lmstudio']);
  });

  it('retries on the next read when part of the refresh failed', async () => {
    const providers = providerFixtures.lmstudio;
    installedIds.lmstudio([stored.lmstudio, added.lmstudio]);
    mocks.providers.refreshProviderModelsBatch.mockResolvedValueOnce([
      { ids: ['lmstudio'], leadId: 'lmstudio', status: 'updated' },
      { ids: ['opencode-lmstudio'], leadId: 'opencode-lmstudio', status: 'failed', error: new Error('unreachable') },
    ]);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(svc.syncLocalProviderModels({ backend: 'lmstudio', providers })).resolves.toBe(true);
    await svc.syncLocalProviderModels({ backend: 'lmstudio', providers });
    expect(mocks.providers.refreshProviderModelsBatch).toHaveBeenCalledTimes(2);
    errSpy.mockRestore();
  });

  it('probes nothing for a backend with no enabled provider on its local daemon', async () => {
    const providers = [
      { id: 'anthropic', type: 'api', endpoint: 'https://api.anthropic.com' },
      { id: 'lmstudio', type: 'api', endpoint: 'http://localhost:1234/v1', enabled: false },
      { id: 'remote-lmstudio', type: 'api', name: 'LM Studio box', endpoint: 'http://192.0.2.10:1234/v1' },
    ];
    await expect(svc.syncLocalProviderModels({ providers })).resolves.toBe(false);
    expect(mocks.ollama.getInstalledModels).not.toHaveBeenCalled();
    expect(mocks.lmstudio.getAvailableModels).not.toHaveBeenCalled();
  });

  it('never makes a read wait on a managed daemon that lives on another host', async () => {
    mocks.lmstudio.getBaseUrl.mockReturnValueOnce('http://192.0.2.10:1234');
    await svc.syncLocalProviderModels({ backend: 'lmstudio', providers: [{ id: 'lmstudio', type: 'api', endpoint: 'http://192.0.2.10:1234/v1' }] });
    expect(mocks.lmstudio.getAvailableModels).not.toHaveBeenCalled();
  });

  it('leaves catalogs alone when LM Studio is unreachable', async () => {
    mocks.lmstudio.getAvailableModels.mockResolvedValueOnce([]);
    mocks.lmstudio.getStatus.mockResolvedValueOnce({ available: false });
    await expect(svc.syncLocalProviderModels({ providers: providerFixtures.lmstudio })).resolves.toBe(false);
    expect(mocks.providers.refreshProviderModelsBatch).not.toHaveBeenCalled();
  });

  it('refreshes LM Studio-backed providers once after an `lms get` install and after a delete', async () => {
    cp.execFile = (cmd, _args, _opts, cb) => (cmd === 'lms' ? cb(null, '', '') : cb(new Error('ENOENT')));
    mocks.providers.getAllProviders.mockResolvedValue({
      providers: [...providerFixtures.lmstudio, ...providerFixtures.ollama],
    });

    expect((await svc.installModel('lmstudio', 'example/model-GGUF')).success).toBe(true);
    await flushMicrotasks();
    expect(mocks.providers.refreshProviderModelsBatch).toHaveBeenCalledTimes(1);
    expect(mocks.providers.refreshProviderModelsBatch).toHaveBeenCalledWith(['lmstudio', 'opencode-lmstudio']);

    expect((await svc.deleteModel('lmstudio', 'example/model-GGUF')).success).toBe(true);
    await flushMicrotasks();
    expect(mocks.providers.refreshProviderModelsBatch).toHaveBeenCalledTimes(2);
    expect(mocks.providers.refreshProviderModelsBatch).toHaveBeenLastCalledWith(['lmstudio', 'opencode-lmstudio']);
    expect(emit).toHaveBeenCalledWith('providers:changed');
  });

  it('retries `lms get` with a full Hugging Face URL when bare owner/repo fails as an unknown Hub artifact', async () => {
    const calls = [];
    cp.execFile = (cmd, args, _opts, cb) => {
      if (cmd !== 'lms') return cb(new Error('ENOENT'));
      calls.push(args);
      if (args[2] === 'lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0') {
        const err = new Error('Command failed');
        err.stderr = 'Error: Failed to resolve artifact "lmstudio-community/qwen4-35b-a3b-gguf": The artifact does not exist or you do not have permission to read it';
        return cb(err, '', err.stderr);
      }
      return cb(null, '', '');
    };
    mocks.providers.getAllProviders.mockResolvedValue({ providers: [] });

    const res = await svc.installModel('lmstudio', 'lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0');
    expect(res).toEqual({ success: true, modelId: 'lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0' });
    expect(calls.filter((args) => args[0] === 'get')).toEqual([
      ['get', '-y', 'lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0'],
      ['get', '-y', 'https://huggingface.co/lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0'],
    ]);
  });
});
