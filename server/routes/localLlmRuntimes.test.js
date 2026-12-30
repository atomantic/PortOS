import express from '../lib/http/index.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorEvents, errorMiddleware, ServerError } from '../lib/errorHandler.js';
import { onDemandRuntimeAppNames } from '../lib/managedRuntimeApps.js';
import { request } from '../lib/testHelper.js';
import * as mtplx from '../services/mtplxServerManager.js';
import * as mtplxModels from '../services/mtplxModelManager.js';
import * as slotstream from '../services/slotstreamServerManager.js';
import * as slotstreamModels from '../services/slotstreamModelManager.js';
import * as splash from '../services/splashServerManager.js';
import * as mkserve from '../services/mkserveRuntimeManager.js';
import * as omlx from '../services/omlxServerManager.js';
import { hostControlRouteGate } from '../services/authGate.js';
import { expectHostDetailsHidden } from '../test/helpers/hostControlTestHarness.js';
import { getSplashRuntimeStatus } from '../services/splashRuntimeStatus.js';
import { saveProcessList } from '../services/pm2.js';
import { resetProviderReadinessCache } from '../services/provider/providerReadiness.js';
import { syncRuntimeProviderModels } from '../services/localRuntimeProviderSync.js';
import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import * as llama from '../services/llamaServerManager.js';
import { setLlamaServerAutoStart } from '../services/llamaServerAutoStart.js';
import * as specDecode from '../services/specDecodeModels.js';
import localLlmRuntimes from './localLlmRuntimes.js';

vi.mock('../services/llamaServerManager.js', () => ({
  getLlamaServerStatus: vi.fn(),
  getLlamaServerUpdateStatus: vi.fn(),
  startLlamaServer: vi.fn(),
  stopLlamaServer: vi.fn(),
  installLlamaServer: vi.fn(),
  upgradeLlamaServer: vi.fn(),
  waitForLlamaServerReady: vi.fn(),
}));
vi.mock('../services/llamaServerAutoStart.js', () => ({ setLlamaServerAutoStart: vi.fn() }));
vi.mock('../services/specDecodeModels.js', () => ({
  getSpecDecodePresetStatus: vi.fn(),
  downloadSpecDecodeModel: vi.fn(),
  cancelSpecDecodeModelDownload: vi.fn(),
  removeSpecDecodeModel: vi.fn(),
}));
vi.mock('../services/mtplxServerManager.js', () => ({
  getMtplxServerStatus: vi.fn(),
  startMtplxServer: vi.fn(),
  stopMtplxServer: vi.fn(),
  installMtplx: vi.fn(),
  uninstallMtplx: vi.fn(),
  waitForMtplxReady: vi.fn(),
}));
vi.mock('../services/mtplxModelManager.js', () => ({
  searchMtplxCatalog: vi.fn(),
  pullMtplxModel: vi.fn(),
  cancelMtplxModelPull: vi.fn(),
  removeMtplxModel: vi.fn(),
}));
vi.mock('../services/slotstreamServerManager.js', () => ({
  getSlotstreamServerStatus: vi.fn(),
  startSlotstreamServer: vi.fn(),
  stopSlotstreamServer: vi.fn(),
  installSlotstream: vi.fn(),
  uninstallSlotstream: vi.fn(),
  waitForSlotstreamReady: vi.fn(),
}));
vi.mock('../services/slotstreamModelManager.js', () => ({
  downloadSlotstreamModel: vi.fn(),
  cancelSlotstreamModelDownload: vi.fn(),
  removeSlotstreamModel: vi.fn(),
}));
vi.mock('../services/splashRuntimeStatus.js', () => ({ getSplashRuntimeStatus: vi.fn() }));
vi.mock('../services/splashServerManager.js', () => ({
  getSplashBundleOperation: vi.fn(),
  getSplashSlots: vi.fn(), saveSplashSlot: vi.fn(), removeSplashSlot: vi.fn(), prepareSplashSlot: vi.fn(), startSplashSlot: vi.fn(), stopSplashSlot: vi.fn(),
  getSplashCompanionStatus: vi.fn(),
  prepareSplashCompanion: vi.fn(),
  startSplashCompanion: vi.fn(),
  stopSplashCompanion: vi.fn(),
  installSplashRuntime: vi.fn(),
  upgradeSplashRuntime: vi.fn(),
  saveSplashContextWindow: vi.fn(),
  saveSplashCacheDisk: vi.fn(),
  saveSplashModel: vi.fn(),
  startSplashServer: vi.fn(),
  stopSplashServer: vi.fn(),
  uninstallSplashRuntime: vi.fn(),
}));
vi.mock('../services/mkserveRuntimeManager.js', () => ({
  getMkserveRuntimeStatus: vi.fn(),
  installMkserve: vi.fn(),
  startMkserveServer: vi.fn(),
  stopMkserveServer: vi.fn(),
  uninstallMkserve: vi.fn(),
}));
vi.mock('../services/omlxServerManager.js', () => ({
  getOmlxRuntimeStatus: vi.fn(),
  installOmlxRuntime: vi.fn(),
  startOmlxServer: vi.fn(),
  stopOmlxServer: vi.fn(),
  uninstallOmlxRuntime: vi.fn(),
}));
vi.mock('../services/pm2.js', () => ({ saveProcessList: vi.fn() }));
vi.mock('../services/provider/providerReadiness.js', () => ({ resetProviderReadinessCache: vi.fn() }));
vi.mock('../services/localRuntimeProviderSync.js', () => ({ syncRuntimeProviderModels: vi.fn() }));

const base = '/api/local-llm';
const model = 'example-org/example-model';
const endpoint = 'http://127.0.0.1:9000/v1';
const operator = { enabled: true, authenticated: true, method: 'session' };
const peer = { ...operator, method: 'peer' };
const bundleStatus = { supported: true, state: 'stopped', installed: true };
const ignoreRouteError = () => {};

beforeAll(() => errorEvents.on('error', ignoreRouteError));
afterAll(() => errorEvents.off('error', ignoreRouteError));
beforeEach(() => {
  vi.resetAllMocks();
  getSplashRuntimeStatus.mockResolvedValue(bundleStatus);
  mkserve.getMkserveRuntimeStatus.mockResolvedValue(bundleStatus);
  omlx.getOmlxRuntimeStatus.mockResolvedValue(bundleStatus);
});

function makeApp(auth = operator, io = recordingOperatorIo()) {
  const app = express();
  app.set('io', io);
  app.use(express.json());
  app.use((req, _res, next) => {
    req.portosAuthContext = auth;
    next();
  });
  app.use(hostControlRouteGate);
  app.use(base, localLlmRuntimes);
  app.use(errorMiddleware);
  return {
    io,
    get: (path) => request(app).get(`${base}/${path}`),
    post: (path, body = {}) => request(app).post(`${base}/${path}`).send(body),
    put: (path, body) => request(app).put(`${base}/${path}`).send(body),
    del: (path) => request(app).delete(`${base}/${path}`),
  };
}

describe('launch files in the open status reads', () => {
  const files = { model: '/example/HOST-model.gguf', draftModel: '/example/HOST-draft.gguf', projector: '/example/HOST-projector.gguf' };

  it('gives the llama.cpp model files to an operator only', async () => {
    llama.getLlamaServerStatus.mockResolvedValue({
      installed: true, running: true, endpoint, config: { ...files, alias: 'example', specType: 'draft-dspark' },
      savedLaunch: { ...files, alias: 'example', port: 9000 },
    });
    specDecode.getSpecDecodePresetStatus.mockResolvedValue([]);
    const { device } = await expectHostDetailsHidden([base, localLlmRuntimes], '/llama-server/status', /HOST-/);
    expect(device).toMatchObject({
      installed: true, running: true, endpoint, config: { alias: 'example', specType: 'draft-dspark' }, savedLaunch: { alias: 'example', port: 9000 },
    });
  });

  it.each([
    ['mtplx', () => mtplx.getMtplxServerStatus],
    ['slotstream', () => slotstream.getSlotstreamServerStatus],
  ])('gives the %s launch model to an operator only', async (runtime, status) => {
    status().mockResolvedValue({ installed: true, running: true, version: '1.0.0', config: { model: files.model, port: 9000 }, launch: { model: files.model, port: 9000 } });
    const { device } = await expectHostDetailsHidden([base, localLlmRuntimes], `/${runtime}/status`, /HOST-/);
    expect(device).toEqual({ installed: true, running: true, version: '1.0.0', config: { port: 9000 }, launch: { port: 9000 } });
  });
});

describe('PUT /llama-server/auto-start', () => {
  it('saves the toggle, refreshes readiness after a toggle-time start, and returns fresh status', async () => {
    const launched = { online: false, endpoint };
    setLlamaServerAutoStart.mockResolvedValue({ autoStart: true, started: true, reason: 'started', launched });
    llama.getLlamaServerStatus.mockResolvedValue({ installed: true, running: true, autoStart: true });
    specDecode.getSpecDecodePresetStatus.mockResolvedValue([]);

    const res = await makeApp().put('llama-server/auto-start', { enabled: true });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ autoStart: true, started: true, status: { running: true, autoStart: true } });
    expect(res.body).not.toHaveProperty('launched');
    expect(setLlamaServerAutoStart).toHaveBeenCalledWith(true);
    expect(resetProviderReadinessCache).toHaveBeenCalledTimes(1);
    expect(syncRuntimeProviderModels).toHaveBeenCalledWith(expect.objectContaining({ kind: 'llama' }));
    await syncRuntimeProviderModels.mock.calls[0][0].waitForReady();
    expect(llama.waitForLlamaServerReady).toHaveBeenCalledWith(endpoint);
  });

  it('rejects a malformed body without touching the setting', async () => {
    const res = await makeApp().put('llama-server/auto-start', { enabled: 'yes' });
    expect(res.status).toBe(400);
    expect(setLlamaServerAutoStart).not.toHaveBeenCalled();
  });
});

describe('llama-server routes', () => {
  const preset = { id: 'test-preset', label: 'Test', specType: 'draft-dspark', model: null, draftModel: null };

  beforeEach(() => {
    llama.getLlamaServerStatus.mockResolvedValue({ installed: true, running: false });
    llama.getLlamaServerUpdateStatus.mockResolvedValue({
      version: null,
      latestVersion: null,
      updateAvailable: false,
      canUpgrade: false,
      downloadUrl: 'https://github.com/ggml-org/llama.cpp/releases',
    });
    specDecode.getSpecDecodePresetStatus.mockResolvedValue([preset]);
    specDecode.downloadSpecDecodeModel.mockResolvedValue({ success: true, path: 'models/base.gguf', file: 'base.gguf' });
    specDecode.cancelSpecDecodeModelDownload.mockReturnValue(true);
    specDecode.removeSpecDecodeModel.mockResolvedValue({ success: true, deleted: true, path: 'models/base.gguf' });
  });

  it('GET /llama-server/status returns status with the weight presets', async () => {
    const res = await makeApp().get('llama-server/status');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      installed: true,
      running: false,
      presets: [preset],
    });
  });

  it('GET /llama-server/status keeps Homebrew probes out of lifecycle status', async () => {
    const res = await makeApp().get('llama-server/status');

    expect(res.status).toBe(200);
    expect(llama.getLlamaServerUpdateStatus).not.toHaveBeenCalled();
    expect(res.body).not.toHaveProperty('updateAvailable');
  });

  it('GET /llama-server/update-status returns llama.cpp update metadata', async () => {
    llama.getLlamaServerUpdateStatus.mockResolvedValueOnce({
      version: '0.1.1-dev',
      latestVersion: '0.3.0',
      updateAvailable: true,
      canUpgrade: true,
      downloadUrl: 'https://github.com/ggml-org/llama.cpp/releases',
    });

    const res = await makeApp().get('llama-server/update-status');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      version: '0.1.1-dev',
      latestVersion: '0.3.0',
      updateAvailable: true,
      canUpgrade: true,
    });
  });

  it('GET /llama-server/status publishes the drafter-free spec types', async () => {
    // The card renders the picker from this list, so a launch with no drafter
    // GGUF (`ngram-map-k`) has to be reachable without the user knowing the
    // llama.cpp vocabulary by heart.
    const res = await makeApp().get('llama-server/status');
    expect(res.status).toBe(200);
    expect(res.body.specTypes.map((entry) => entry.id)).toEqual(
      expect.arrayContaining(['ngram-map-k', 'draft-dflash', 'none']),
    );
  });

  it('POST /llama-server/download-model fetches one preset GGUF', async () => {
    const res = await makeApp().post('llama-server/download-model', { presetId: 'test-preset', role: 'model' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, path: 'models/base.gguf' });
    expect(specDecode.downloadSpecDecodeModel).toHaveBeenCalledWith(expect.objectContaining({ presetId: 'test-preset', role: 'model' }));
  });

  it('POST /llama-server/download-model rejects an unknown role', async () => {
    const res = await makeApp().post('llama-server/download-model', { presetId: 'test-preset', role: 'sneaky' });

    expect(res.status).toBe(400);
    expect(specDecode.downloadSpecDecodeModel).not.toHaveBeenCalled();
  });

  it('POST /llama-server/download-model/cancel cancels one active preset download', async () => {
    const res = await makeApp().post('llama-server/download-model/cancel', { presetId: 'test-preset', role: 'model' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, cancelled: true });
    expect(specDecode.cancelSpecDecodeModelDownload).toHaveBeenCalledWith({ presetId: 'test-preset', role: 'model' });
  });

  it('POST /llama-server/download-model/remove deletes one preset GGUF', async () => {
    const res = await makeApp().post('llama-server/download-model/remove', { presetId: 'test-preset', role: 'model' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, deleted: true, path: 'models/base.gguf' });
    expect(specDecode.removeSpecDecodeModel).toHaveBeenCalledWith({ presetId: 'test-preset', role: 'model' });
  });

  it('POST /llama-server/download-model/remove rejects an unknown role', async () => {
    const res = await makeApp().post('llama-server/download-model/remove', { presetId: 'test-preset', role: 'sneaky' });

    expect(res.status).toBe(400);
    expect(specDecode.removeSpecDecodeModel).not.toHaveBeenCalled();
  });

  it('POST /llama-server/start rejects invalid payload', async () => {
    const res = await makeApp().post('llama-server/start', {});
    expect(res.status).toBe(400);
    expect(llama.startLlamaServer).not.toHaveBeenCalled();
  });

  it.each([true, false])('refreshes provider models after a successful start (online=%s)', async (online) => {
    const { io, post } = makeApp();
    llama.startLlamaServer.mockResolvedValueOnce({ success: true, online, endpoint });
    expect((await post('llama-server/start', { model: 'preset' })).status).toBe(200);
    expect(resetProviderReadinessCache).toHaveBeenCalledOnce();
    expect(syncRuntimeProviderModels).toHaveBeenCalledExactlyOnceWith({
      kind: 'llama', io, waitForReady: online ? null : expect.any(Function),
    });
    if (!online) {
      llama.waitForLlamaServerReady.mockResolvedValueOnce({ ready: true });
      await syncRuntimeProviderModels.mock.calls[0][0].waitForReady();
      expect(llama.waitForLlamaServerReady).toHaveBeenCalledWith(endpoint);
    }
  });

  it('skips provider-model refresh when start throws', async () => {
    llama.startLlamaServer.mockRejectedValueOnce(new ServerError('refused', { status: 400 }));
    expect((await makeApp().post('llama-server/start', { model: 'preset' })).status).toBe(400);
    expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
  });

  it('skips provider-model refresh for a successful stop', async () => {
    llama.stopLlamaServer.mockResolvedValueOnce({ success: true });
    expect((await makeApp().post('llama-server/stop')).status).toBe(200);
    expect(resetProviderReadinessCache).toHaveBeenCalledOnce();
    expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
  });

  it('reports an externally owned daemon as a conflict on stop', async () => {
    llama.stopLlamaServer.mockResolvedValueOnce({
      success: false, message: 'An external process is listening.', code: 'EXTERNAL_PROCESS_RUNNING',
    });
    const response = await makeApp().post('llama-server/stop');
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: 'An external process is listening.', code: 'EXTERNAL_PROCESS_RUNNING' });
    expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
  });

  it('ends operator-only install progress when llama.cpp installation rejects', async () => {
    const start = { event: 'start', message: 'Installing llama.cpp via Homebrew…' };
    llama.installLlamaServer.mockImplementationOnce(async ({ onProgress }) => {
      onProgress(start);
      throw new ServerError('package manager exited', { status: 502 });
    });
    const operatorEmit = vi.fn();
    const broadcast = vi.fn();
    const { post } = makeApp(operator, { ...recordingOperatorIo(operatorEmit), emit: broadcast });

    const res = await post('llama-server/install');

    expect(res.status).toBe(502);
    expect(broadcast).not.toHaveBeenCalled();
    const progressCalls = operatorEmit.mock.calls.filter(([event]) => event === 'localLlm:progress');
    expect(progressCalls).toEqual([
      ['localLlm:progress', start],
      ['localLlm:progress', { event: 'error', message: 'llama.cpp install failed: package manager exited' }],
    ]);
  });

  it('POST /llama-server/upgrade emits progress and returns the result', async () => {
    llama.upgradeLlamaServer.mockResolvedValueOnce({ success: true, note: 'updated and restarted' });
    const { io, post } = makeApp();

    const res = await post('llama-server/upgrade');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, note: 'updated and restarted' });
    expect(llama.upgradeLlamaServer).toHaveBeenCalledWith({ onProgress: expect.any(Function) });
    expect(io.emit).toHaveBeenCalledWith(
      'localLlm:progress',
      { event: 'complete', message: 'llama.cpp updated — updated and restarted' },
    );
  });
});

it.each([
  ['llama-server', llama.getLlamaServerStatus],
  ['mtplx', mtplx.getMtplxServerStatus],
  ['slotstream', slotstream.getSlotstreamServerStatus],
  ['splash', getSplashRuntimeStatus],
  ['mkserve', mkserve.getMkserveRuntimeStatus],
  ['omlx', omlx.getOmlxRuntimeStatus],
])('GET /%s/status includes runtime logs for operator sessions only', async (runtime, readStatus) => {
  const status = { installed: true, recentLogs: [] };
  const withLogs = { ...status, recentLogs: ['fixture output'] };
  readStatus.mockImplementation(async ({ includeLogs }) => includeLogs ? withLogs : status);

  const remote = await makeApp(peer).get(`${runtime}/status`);
  expect(remote.status).toBe(200);
  expect(remote.body).toMatchObject(status);
  expect(readStatus).toHaveBeenLastCalledWith({ includeLogs: false });

  const unauthenticated = await makeApp(null).get(`${runtime}/status`);
  expect(unauthenticated.status).toBe(200);
  expect(unauthenticated.body).toMatchObject(status);
  expect(readStatus).toHaveBeenLastCalledWith({ includeLogs: false });

  const delegated = await makeApp().get(`${runtime}/status`);
  expect(delegated.status).toBe(200);
  expect(delegated.body).toMatchObject(withLogs);
  expect(readStatus).toHaveBeenLastCalledWith({ includeLogs: true });
});

describe.each([
  {
    kind: 'mtplx', start: mtplx.startMtplxServer, stop: mtplx.stopMtplxServer, install: mtplx.installMtplx,
    uninstall: mtplx.uninstallMtplx, waitFor: mtplx.waitForMtplxReady, invalid: { model: 123 },
  },
  {
    kind: 'slotstream', start: slotstream.startSlotstreamServer, stop: slotstream.stopSlotstreamServer,
    install: slotstream.installSlotstream, uninstall: slotstream.uninstallSlotstream, waitFor: slotstream.waitForSlotstreamReady,
    invalid: { memoryGb: 1 },
  },
])('$kind lifecycle', ({ kind, start, stop, install, uninstall, waitFor, invalid }) => {
  it('rejects an invalid start before launching or changing readiness', async () => {
    const response = await makeApp().post(`${kind}/start`, invalid);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(start).not.toHaveBeenCalled();
    expect(resetProviderReadinessCache).not.toHaveBeenCalled();
    expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
  });

  it.each([true, false])('returns the start result and refreshes models (online=%s)', async (online) => {
    const { io, post } = makeApp();
    const result = { success: true, online, endpoint };
    const refresh = Promise.withResolvers();
    start.mockResolvedValue(result);
    syncRuntimeProviderModels.mockReturnValue(refresh.promise);
    try {
      const response = await post(`${kind}/start`, { port: '9000', model });
      expect(response.status).toBe(200);
      expect(response.body).toEqual(result);
      expect(start).toHaveBeenCalledWith({ port: 9000, model, onProgress: expect.any(Function) });
      expect(resetProviderReadinessCache).toHaveBeenCalledOnce();
      expect(syncRuntimeProviderModels).toHaveBeenCalledExactlyOnceWith({
        kind, io, waitForReady: online ? null : expect.any(Function),
      });
      expect(waitFor).not.toHaveBeenCalled();
      if (!online) {
        await syncRuntimeProviderModels.mock.calls[0][0].waitForReady();
        expect(waitFor).toHaveBeenCalledExactlyOnceWith(endpoint);
      }
    } finally {
      refresh.resolve();
    }
  });

  it.each([{}, { code: 'EXTERNAL_PROCESS_RUNNING' }])('reports an external daemon conflict with details %j', async (details) => {
    stop.mockResolvedValue({ success: false, message: 'An external process is listening.', ...details });
    const response = await makeApp().post(`${kind}/stop`);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      error: 'An external process is listening.', code: 'EXTERNAL_PROCESS_RUNNING',
    });
    expect(resetProviderReadinessCache).not.toHaveBeenCalled();
    expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
  });

  it.each([
    ['stop', stop],
    ['install', install],
    ['uninstall', uninstall],
  ])('forwards %s and invalidates cached readiness', async (action, run) => {
    const result = { success: true, action };
    run.mockResolvedValue(result);
    const response = await makeApp().post(`${kind}/${action}`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(result);
    expect(run).toHaveBeenCalledOnce();
    expect(resetProviderReadinessCache).toHaveBeenCalledOnce();
    expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
  });
});

it('passes validated MTPLX catalog filters to the search service', async () => {
  const results = [{ model }];
  const { get } = makeApp();
  mtplxModels.searchMtplxCatalog.mockResolvedValue(results);

  const invalid = await get('mtplx/models/search?limit=101');
  expect(invalid.status).toBe(400);
  expect(invalid.body.code).toBe('VALIDATION_ERROR');
  expect(mtplxModels.searchMtplxCatalog).not.toHaveBeenCalled();

  const response = await get('mtplx/models/search?query=%20fixture%20&limit=12&offset=2');
  expect(response.status).toBe(200);
  expect(response.body).toEqual(results);
  expect(mtplxModels.searchMtplxCatalog).toHaveBeenCalledExactlyOnceWith({ query: 'fixture', limit: 12, offset: 2 });
});

describe.each([
  {
    kind: 'mtplx', action: 'pull', transfer: mtplxModels.pullMtplxModel, cancel: mtplxModels.cancelMtplxModelPull,
    remove: mtplxModels.removeMtplxModel, cancelArgs: [], checkpoint: model, defaultCode: 'MTPLX_PULL_FAILED',
  },
  {
    kind: 'slotstream', action: 'download', transfer: slotstreamModels.downloadSlotstreamModel,
    cancel: slotstreamModels.cancelSlotstreamModelDownload, remove: slotstreamModels.removeSlotstreamModel,
    cancelArgs: [{ model }], checkpoint: 'example-org__example-model', defaultCode: 'SLOTSTREAM_DOWNLOAD_FAILED',
  },
])('$kind checkpoint routes', ({ kind, action, transfer, cancel, remove, cancelArgs, checkpoint, defaultCode }) => {
  const path = `${kind}/models/${action}`;

  it('forwards transfer progress and refreshes models after completion', async () => {
    const { io, post } = makeApp();
    const frame = { event: 'progress', model, downloadedBytes: 5, totalBytes: 10 };
    const result = { success: true, model };
    transfer.mockImplementation(async ({ onProgress }) => {
      onProgress(frame);
      return result;
    });

    const response = await post(path, { model });
    expect(response.status).toBe(200);
    expect(response.body).toEqual(result);
    expect(transfer).toHaveBeenCalledWith({ model, onProgress: expect.any(Function) });
    expect(io.emit).toHaveBeenCalledWith(`${kind}:download`, frame);
    expect(resetProviderReadinessCache).toHaveBeenCalledOnce();
    expect(syncRuntimeProviderModels).toHaveBeenCalledExactlyOnceWith({ kind, io, waitForReady: null });
  });

  it('reports a failed transfer as a 502 without refreshing models', async () => {
    transfer.mockResolvedValue({ success: false, error: 'Checkpoint unavailable' });
    const response = await makeApp().post(path, { model });
    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({ error: 'Checkpoint unavailable', code: defaultCode });
    expect(resetProviderReadinessCache).not.toHaveBeenCalled();
    expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
  });

  it('acknowledges cancellation and returns cancelled transfers as HTTP 200', async () => {
    const { io, post } = makeApp();
    const cancelled = { success: false, cancelled: true, model };
    const frame = { event: kind === 'slotstream' ? 'canceled' : 'cancelled', model };
    transfer.mockImplementation(async ({ onProgress }) => {
      onProgress(frame);
      return kind === 'slotstream' ? { ...cancelled, code: 'SLOTSTREAM_DOWNLOAD_CANCELLED' } : cancelled;
    });
    cancel.mockReturnValueOnce(true).mockReturnValueOnce(false);

    const cancelledResponse = await post(`${path}/cancel`, cancelArgs[0]);
    expect(cancelledResponse.status).toBe(200);
    expect(cancelledResponse.body).toEqual({ success: true, cancelled: true });
    expect(cancel).toHaveBeenCalledExactlyOnceWith(...cancelArgs);
    expect((await post(`${path}/cancel`, cancelArgs[0])).body).toEqual({ success: true, cancelled: false });

    const response = await post(path, { model });
    expect(response.status).toBe(200);
    expect(response.body).toEqual(kind === 'slotstream' ? { status: 'canceled', canceled: true, model } : cancelled);
    expect(io.emit).toHaveBeenCalledExactlyOnceWith(`${kind}:download`, frame);
    expect(resetProviderReadinessCache).not.toHaveBeenCalled();
    expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
  });

  it('removes the named checkpoint and refreshes models', async () => {
    const { io, post } = makeApp();
    const result = { success: true, model: checkpoint };
    remove.mockResolvedValue(result);
    const response = await post(`${kind}/models/remove`, { model: checkpoint });
    expect(response.status).toBe(200);
    expect(response.body).toEqual(result);
    expect(remove).toHaveBeenCalledExactlyOnceWith(checkpoint);
    expect(resetProviderReadinessCache).toHaveBeenCalledOnce();
    expect(syncRuntimeProviderModels).toHaveBeenCalledExactlyOnceWith({ kind, io, waitForReady: null });
  });
});

it.each([
  [401, 'HF_AUTH'],
  [422, 'SLOTSTREAM_NO_WEIGHTS'],
  [504, 'SLOTSTREAM_METADATA_TIMEOUT'],
])('preserves a Slotstream download failure with status %i and code %s', async (status, code) => {
  slotstreamModels.downloadSlotstreamModel.mockResolvedValue({ success: false, error: 'Checkpoint unavailable', status, code });
  const response = await makeApp().post('slotstream/models/download', { model });
  expect(response.status).toBe(status);
  expect(response.body).toMatchObject({ error: 'Checkpoint unavailable', code });
  expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
});

it('validates Slotstream removals and preserves an in-use conflict', async () => {
  const { post } = makeApp();
  const invalid = await post('slotstream/models/remove', { model: '../outside' });
  expect(invalid.status).toBe(400);
  expect(invalid.body.code).toBe('VALIDATION_ERROR');
  expect(slotstreamModels.removeSlotstreamModel).not.toHaveBeenCalled();

  slotstreamModels.removeSlotstreamModel.mockRejectedValue(new ServerError('Checkpoint is in use', {
    status: 409, code: 'SLOTSTREAM_CHECKPOINT_IN_USE',
  }));
  const response = await post('slotstream/models/remove', { model: 'example-model' });
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('SLOTSTREAM_CHECKPOINT_IN_USE');
  expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
});

it.each([
  ['mtplx/start', mtplx.startMtplxServer, {}],
  ['slotstream/start', slotstream.startSlotstreamServer, {}],
  ['mtplx/models/pull', mtplxModels.pullMtplxModel, { model }],
  ['mtplx/models/remove', mtplxModels.removeMtplxModel, { model }],
  ['slotstream/models/download', slotstreamModels.downloadSlotstreamModel, { model }],
])('does not refresh models when /%s throws', async (path, run, body) => {
  run.mockRejectedValue(new ServerError('Refused', { status: 400 }));
  const response = await makeApp().post(path, body);
  expect(response.status).toBe(400);
  expect(resetProviderReadinessCache).not.toHaveBeenCalled();
  expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
});

it.each([peer, null])('refuses oMLX uninstall without host control (%j)', async (auth) => {
  const response = await makeApp(auth).post('omlx/uninstall');
  expect(response.status).toBe(403);
  expect(response.body.code).toBe('HOST_CONTROL_FORBIDDEN');
  expect(omlx.uninstallOmlxRuntime).not.toHaveBeenCalled();
});

describe.each([
  {
    kind: 'splash', label: 'Splash', getStatus: getSplashRuntimeStatus, install: splash.installSplashRuntime, upgrade: splash.upgradeSplashRuntime,
    start: splash.startSplashServer, stop: splash.stopSplashServer, uninstall: splash.uninstallSplashRuntime,
  },
  {
    kind: 'mkserve', label: 'mkserve', getStatus: mkserve.getMkserveRuntimeStatus, install: mkserve.installMkserve, upgrade: mkserve.installMkserve,
    start: mkserve.startMkserveServer, stop: mkserve.stopMkserveServer, uninstall: mkserve.uninstallMkserve,
  },
  {
    kind: 'omlx', label: 'oMLX', getStatus: omlx.getOmlxRuntimeStatus, install: omlx.installOmlxRuntime, upgrade: omlx.installOmlxRuntime,
    start: omlx.startOmlxServer, stop: omlx.stopOmlxServer, uninstall: omlx.uninstallOmlxRuntime,
  },
])('$kind background lifecycle', ({ kind, label, getStatus, install, upgrade, start, stop, uninstall }) => {
  it.each([
    ['install', install],
    ['upgrade', upgrade],
    ['start', start],
    ['stop', stop],
    ['uninstall', uninstall],
  ])('accepts %s, reports its progress, and holds the operation slot until completion', async (action, run) => {
    const { get, io, post } = makeApp();
    const work = Promise.withResolvers();
    const message = `${label}: Processing fixture`;
    run.mockImplementation(({ onProgress }) => {
      onProgress({ message: 'Processing fixture' });
      return work.promise;
    });

    try {
      const accepted = await post(`${kind}/${action}`);
      expect(accepted.status).toBe(202);
      expect(accepted.body.operation).toMatchObject({ id: expect.any(String), action });
      const operation = { ...accepted.body.operation, message };
      const status = await get(`${kind}/status`);
      expect(status.status).toBe(200);
      expect(status.body).toEqual({ ...bundleStatus, operation, lastError: null });
      expect(io.emit).toHaveBeenCalledWith('localLlm:progress', { event: 'progress', message, runtime: kind, operation });

      const competingAction = action === 'start' ? 'install' : 'start';
      expect((await post(`${kind}/${competingAction}`)).status).toBe(409);
      expect(run).toHaveBeenCalledOnce();
      expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
    } finally {
      work.resolve();
    }

    expect((await get(`${kind}/status`)).body).toEqual({ ...bundleStatus, operation: null, lastError: null });
    expect(io.emit).toHaveBeenCalledWith('localLlm:progress', expect.objectContaining({
      event: 'complete', runtime: kind, operation: null, lastError: null,
    }));
    if (action === 'start') {
      expect(syncRuntimeProviderModels).toHaveBeenCalledExactlyOnceWith({ kind, io, waitForReady: null });
    } else {
      expect(start).not.toHaveBeenCalled();
      expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
    }
  });

  it('refuses caller-supplied launch overrides', async () => {
    const response = await makeApp().post(`${kind}/start`, { executable: 'fixture' });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    ['install', false, install],
    ['upgrade', true, upgrade],
  ])('cancels %s and holds the slot through teardown (explicit ID: %s)', async (action, useId, run) => {
    const { get, io, post } = makeApp();
    const work = Promise.withResolvers();
    run.mockReturnValue(work.promise);

    try {
      const accepted = await post(`${kind}/${action}`);
      expect(accepted.status).toBe(202);
      const { operation } = accepted.body;
      const { onProgress, signal } = run.mock.calls[0][0];

      const mismatch = await post(`${kind}/cancel`, { operationId: '61d3819b-c7ab-476c-be68-81355beebdae' });
      expect(mismatch.status).toBe(200);
      expect(mismatch.body).toEqual({ cancelled: false });
      expect(signal.aborted).toBe(false);

      const cancelled = await post(`${kind}/cancel`, useId ? { operationId: operation.id } : undefined);
      expect(cancelled.status).toBe(200);
      expect(cancelled.body).toMatchObject({
        cancelled: true, operation: { id: operation.id, action, cancelling: true },
      });
      expect(signal.aborted).toBe(true);
      onProgress('Late progress');
      expect((await get(`${kind}/status`)).body.operation).toEqual(cancelled.body.operation);
      expect((await post(`${kind}/uninstall`)).status).toBe(409);
      expect(uninstall).not.toHaveBeenCalled();
    } finally {
      const signal = run.mock.calls[0]?.[0].signal;
      if (signal?.aborted) work.reject(signal.reason);
      else work.resolve();
    }

    expect((await get(`${kind}/status`)).body).toEqual({ ...bundleStatus, operation: null, lastError: null });
    expect((await post(`${kind}/cancel`)).body).toEqual({ cancelled: false });
    expect(io.emit).toHaveBeenCalledWith('localLlm:progress', expect.objectContaining({
      event: 'cancelled', runtime: kind, operation: null, lastError: null,
    }));
  });

  it.each([
    ['install', install],
    ['start', start],
  ])('surfaces a failed %s in status and emits the ServerError message until retry', async (action, run) => {
    const { get, io, post } = makeApp();
    const message = 'Runtime is busy. Stop the external process first.';
    run.mockRejectedValueOnce(new ServerError(message, { status: 409 }));

    try {
      expect((await post(`${kind}/${action}`)).status).toBe(202);
      expect((await get(`${kind}/status`)).body).toEqual({ ...bundleStatus, operation: null, lastError: message });
      expect(io.emit).toHaveBeenCalledWith('localLlm:progress', {
        event: 'error', runtime: kind, message: `${label}: ${message}`, operation: null, lastError: message,
      });
      expect(syncRuntimeProviderModels).not.toHaveBeenCalled();
    } finally {
      const retry = Promise.withResolvers();
      run.mockReturnValueOnce(retry.promise);
      try {
        const accepted = await post(`${kind}/${action}`);
        expect(accepted.status).toBe(202);
        expect((await get(`${kind}/status`)).body).toEqual({
          ...bundleStatus, operation: accepted.body.operation, lastError: null,
        });
      } finally {
        retry.resolve();
      }
    }
    expect((await get(`${kind}/status`)).body).toEqual({ ...bundleStatus, operation: null, lastError: null });
  });

  it('redacts unexpected failure details from status and operator progress', async () => {
    const { get, io, post } = makeApp();
    const detail = 'Fixture failure at /private/runtime/weights';
    const publicMessage = 'Operation failed. See PortOS server logs for details.';
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    install.mockRejectedValueOnce(new Error(detail));
    try {
      const accepted = await post(`${kind}/install`);
      expect(accepted.status).toBe(202);
      expect(accepted.text).not.toContain(detail);
      const status = await get(`${kind}/status`);
      expect(status.body).toEqual({ ...bundleStatus, operation: null, lastError: publicMessage });
      expect(status.text).not.toContain(detail);
      expect(io.emit).toHaveBeenCalledWith('localLlm:progress', {
        event: 'error', runtime: kind, message: `${label}: ${publicMessage}`, operation: null, lastError: publicMessage,
      });
      expect(JSON.stringify(io.emit.mock.calls)).not.toContain(detail);
      expect(log).toHaveBeenCalledWith(expect.stringContaining(detail));
    } finally {
      log.mockRestore();
      install.mockResolvedValueOnce({});
      await post(`${kind}/install`);
    }
  });

  it('reports idle, service-initiated, and route-initiated operation states in status', async () => {
    const { get, post } = makeApp();

    // Idle: absent or null status.operation normalizes to null.
    expect((await get(`${kind}/status`)).body).toEqual({ ...bundleStatus, operation: null, lastError: null });
    getStatus.mockResolvedValueOnce({ ...bundleStatus, operation: null });
    expect((await get(`${kind}/status`)).body).toEqual({ ...bundleStatus, operation: null, lastError: null });

    // Service-initiated string operation normalizes to { id: null, action, message: '' }.
    getStatus.mockResolvedValueOnce({ ...bundleStatus, operation: 'start' });
    expect((await get(`${kind}/status`)).body).toEqual({
      ...bundleStatus,
      operation: { id: null, action: 'start', message: '' },
      lastError: null,
    });

    // Service-initiated object operation is preserved as-is.
    const serviceOp = { id: 'svc-op', action: 'install', message: 'Installing…' };
    getStatus.mockResolvedValueOnce({ ...bundleStatus, operation: serviceOp });
    expect((await get(`${kind}/status`)).body).toEqual({
      ...bundleStatus,
      operation: serviceOp,
      lastError: null,
    });

    // Route-initiated operation takes precedence over daemon-reported status.operation.
    const work = Promise.withResolvers();
    start.mockReturnValueOnce(work.promise);
    getStatus.mockResolvedValueOnce({ ...bundleStatus, operation: 'start' });
    try {
      const accepted = await post(`${kind}/start`);
      expect(accepted.status).toBe(202);
      const status = await get(`${kind}/status`);
      expect(status.status).toBe(200);
      expect(status.body).toEqual({
        ...bundleStatus,
        operation: { id: accepted.body.operation.id, action: 'start', message: `${label}: Starting` },
        lastError: null,
      });
    } finally {
      work.resolve();
    }
    expect((await get(`${kind}/status`)).body).toEqual({ ...bundleStatus, operation: null, lastError: null });
  });
});

it('accepts the repair flag only on mkserve install', async () => {
  const { post } = makeApp();
  mkserve.installMkserve.mockResolvedValue({});
  const accepted = await post('mkserve/install', { repair: true });
  expect(accepted.status).toBe(202);
  expect(accepted.body.operation.action).toBe('repair');
  expect(mkserve.installMkserve).toHaveBeenCalledWith(expect.objectContaining({ repair: true }));
  expect((await post('mkserve/start', { repair: true })).status).toBe(400);
  expect((await post('splash/install', { repair: true })).status).toBe(400);
  expect(mkserve.startMkserveServer).not.toHaveBeenCalled();
  expect(splash.installSplashRuntime).not.toHaveBeenCalled();
});

it('validates and saves the Splash context only while the runtime is idle', async () => {
  const { post, put } = makeApp();
  const work = Promise.withResolvers();
  const contextWindow = 1000000;
  const save = (value) => put('splash/context', { contextWindow: value });
  expect((await save(1010000)).status).toBe(400);
  expect((await save('1000000')).status).toBe(400);

  splash.installSplashRuntime.mockReturnValue(work.promise);
  try {
    expect((await post('splash/install')).status).toBe(202);
    const blocked = await save(contextWindow);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('Splash already has an operation in progress.');
    expect(splash.saveSplashContextWindow).not.toHaveBeenCalled();
  } finally {
    work.resolve();
  }

  const result = { requestedContextWindow: contextWindow };
  splash.saveSplashContextWindow.mockResolvedValue(result);
  const response = await save(contextWindow);
  expect(response.status).toBe(200);
  expect(response.body).toEqual(result);
  expect(splash.saveSplashContextWindow).toHaveBeenCalledExactlyOnceWith(contextWindow);
});

it('validates cache quota and refuses changes during a managed operation', async () => {
  const { post, put } = makeApp();
  const save = (cacheDiskGib) => put('splash/cache-disk', { cacheDiskGib });
  for (const value of [0, -1, 64.5, '64G', null]) expect((await save(value)).status).toBe(400);
  const work = Promise.withResolvers();
  splash.installSplashRuntime.mockReturnValue(work.promise);
  try {
    expect((await post('splash/install')).status).toBe(202);
    expect((await save(64)).status).toBe(409);
    expect(splash.saveSplashCacheDisk).not.toHaveBeenCalled();
  } finally {
    work.resolve();
  }
  splash.saveSplashCacheDisk.mockResolvedValue({ requestedCacheDiskGib: 64 });
  expect((await save(64)).body).toEqual({ requestedCacheDiskGib: 64 });
  expect(splash.saveSplashCacheDisk).toHaveBeenCalledExactlyOnceWith(64);
});

it('refuses a Splash model change while a Splash operation is running, without saving it', async () => {
  const { post, put } = makeApp();
  const work = Promise.withResolvers();
  splash.installSplashRuntime.mockReturnValue(work.promise);
  try {
    expect((await post('splash/install')).status).toBe(202);
    const blocked = await put('splash/model', { model: 'qwen4-35b-a3b' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('Splash already has an operation in progress.');
    expect(splash.saveSplashModel).not.toHaveBeenCalled();
  } finally {
    work.resolve();
  }

  const result = { selectedModel: 'qwen4-35b-a3b', preparedModels: [], selectedModelPrepared: false };
  splash.saveSplashModel.mockResolvedValue(result);
  const response = await put('splash/model', { model: 'qwen4-35b-a3b' });
  expect(response.status).toBe(200);
  expect(splash.saveSplashModel).toHaveBeenCalledExactlyOnceWith('qwen4-35b-a3b');
});

it('accepts reviewed Splash choices and local content IDs but never paths or repository names', async () => {
  const { put } = makeApp();
  const save = (model) => put('splash/model', { model });
  expect((await save('example/unlisted-model')).status).toBe(400);
  expect((await put('splash/model', { model: 'qwen4-35b-a3b', extra: true })).status).toBe(400);
  expect(splash.saveSplashModel).not.toHaveBeenCalled();

  const result = { selectedModel: 'qwen4-35b-a3b', preparedModels: ['inkling2-mini'], selectedModelPrepared: false };
  splash.saveSplashModel.mockResolvedValue(result);
  const response = await save('qwen4-35b-a3b');
  expect(response.status).toBe(200);
  expect(response.body).toEqual(result);
  expect(splash.saveSplashModel).toHaveBeenCalledExactlyOnceWith('qwen4-35b-a3b');
  const local = `local-gguf-${'a'.repeat(64)}`;
  expect((await save('local-gguf-../../weights.gguf')).status).toBe(400);
  expect((await makeApp(peer).put('splash/model', { model: local })).status).toBe(403);
  expect((await save(local)).status).toBe(200);
  expect(splash.saveSplashModel).toHaveBeenLastCalledWith(local);
});

it('syncs provider models and clears update notifications when a Splash upgrade restarts Splash', async () => {
  const { runtimeUpdateEvents } = await import('../services/runtimeUpdateEvents.js');
  const changed = vi.fn();
  runtimeUpdateEvents.on('changed', changed);
  try {
    const work = Promise.withResolvers();
    splash.upgradeSplashRuntime.mockReturnValue(work.promise);
    const { io, post } = makeApp();
    expect((await post('splash/upgrade')).status).toBe(202);
    work.resolve({ success: true, restarted: true });
    await vi.waitFor(() => {
      expect(io.emit).toHaveBeenCalledWith('localLlm:progress', expect.objectContaining({
        event: 'complete',
        runtime: 'splash',
        message: 'Splash: update complete and restarted.',
      }));
    });
    expect(changed).toHaveBeenCalledOnce();
    expect(syncRuntimeProviderModels).toHaveBeenCalledExactlyOnceWith({ kind: 'splash', io, waitForReady: null });
  } finally {
    runtimeUpdateEvents.off('changed', changed);
  }
});

it('save-startup excludes every on-demand runtime from the boot dump', async () => {
  const result = { saved: true };
  saveProcessList.mockResolvedValue(result);
  const response = await makeApp().post('save-startup');
  expect(response.status).toBe(200);
  expect(response.body).toEqual(result);
  expect(saveProcessList).toHaveBeenCalledExactlyOnceWith(null, { exclude: onDemandRuntimeAppNames() });
});

it('save-startup maps a PM2 CLI timeout to 504 PM2_TIMEOUT', async () => {
  saveProcessList.mockRejectedValue(Object.assign(new Error('pm2 save timed out after 30s'), { code: 'PM2_TIMEOUT', timedOut: true }));
  const response = await makeApp().post('save-startup');
  expect(response.status).toBe(504);
  expect(response.body).toMatchObject({ code: 'PM2_TIMEOUT' });
});

it('save-startup maps a PM2 CLI failure to 502 PM2_SAVE_FAILED without leaking raw stderr', async () => {
  saveProcessList.mockRejectedValue(new Error('[PM2] Error: EACCES /Users/example/.pm2/dump.pm2'));
  const response = await makeApp().post('save-startup');
  expect(response.status).toBe(502);
  expect(response.body).toMatchObject({ code: 'PM2_SAVE_FAILED', error: expect.stringMatching(/^Could not save the PM2 process list/) });
  expect(JSON.stringify(response.body)).not.toContain('/Users/example');
});

it('save-startup passes an existing ServerError through unchanged', async () => {
  saveProcessList.mockRejectedValue(new ServerError('Nope', { status: 409, code: 'CONFLICT_TEST' }));
  const response = await makeApp().post('save-startup');
  expect(response.status).toBe(409);
  expect(response.body).toMatchObject({ error: 'Nope', code: 'CONFLICT_TEST' });
});

it('validates slot config and action routes and requires host control', async () => {
  const slot = { port: 8010, name: 'Qwen', model: 'qwen4-35b-a3b', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  splash.saveSplashSlot.mockResolvedValue({ slot });
  expect((await makeApp(peer).put('splash/slots', slot)).status).toBe(403);
  expect((await makeApp().put('splash/slots', { ...slot, port: 8001 })).status).toBe(400);
  expect((await makeApp().put('splash/slots', { ...slot, model: '--arbitrary' })).status).toBe(400);
  expect((await makeApp().put('splash/slots', { ...slot, extra: 'argv' })).status).toBe(400);
  expect(splash.saveSplashSlot).not.toHaveBeenCalled();
  expect((await makeApp().put('splash/slots', slot)).status).toBe(200);
  expect(splash.saveSplashSlot).toHaveBeenCalledExactlyOnceWith(slot);
  splash.startSplashSlot.mockResolvedValue({ success: true });
  expect((await makeApp(peer).post('splash/slots/8010/action', { action: 'start' })).status).toBe(403);
  expect((await makeApp().post('splash/slots/8010/action', { action: 'start' })).status).toBe(202);
  expect(splash.startSplashSlot).toHaveBeenCalledExactlyOnceWith(8010, expect.objectContaining({ onProgress: expect.any(Function) }));
});

it('accepts previousPort for slot reassignment, clears stale port errors, and guards slot deletion', async () => {
  const slot = { port: 8012, previousPort: 8010, name: 'Qwen', model: 'qwen4-35b-a3b', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  splash.saveSplashSlot.mockResolvedValue({ slot: { ...slot, previousPort: undefined } });
  splash.removeSplashSlot.mockResolvedValue({ removed: true });
  expect((await makeApp().put('splash/slots', { ...slot, previousPort: 8001 })).status).toBe(400);
  expect(splash.saveSplashSlot).not.toHaveBeenCalled();

  const moved = await makeApp().put('splash/slots', slot);
  expect(moved.status).toBe(200);
  expect(splash.saveSplashSlot).toHaveBeenCalledExactlyOnceWith(slot);

  const app = express();
  app.set('io', recordingOperatorIo());
  app.use(express.json());
  app.use((req, _res, next) => { req.portosAuthContext = peer; next(); });
  app.use(hostControlRouteGate);
  app.use(base, localLlmRuntimes);
  app.use(errorMiddleware);
  expect((await request(app).delete(`${base}/splash/slots/8012`)).status).toBe(403);
  expect(splash.removeSplashSlot).not.toHaveBeenCalled();

  const opApp = express();
  opApp.set('io', recordingOperatorIo());
  opApp.use(express.json());
  opApp.use((req, _res, next) => { req.portosAuthContext = operator; next(); });
  opApp.use(hostControlRouteGate);
  opApp.use(base, localLlmRuntimes);
  opApp.use(errorMiddleware);
  expect((await request(opApp).delete(`${base}/splash/slots/8012`)).status).toBe(200);
  expect(splash.removeSplashSlot).toHaveBeenCalledExactlyOnceWith(8012);
});

it('limits slot diagnostics to operators and clears a stale startup error once the exact model is serving', async () => {
  const slot = { port: 8010, model: 'inkling2-mini', state: 'stopped', recentLogs: ['fixture log'] };
  splash.getSplashSlots.mockResolvedValue({ slots: [slot] });
  splash.startSplashSlot.mockRejectedValue(new ServerError('Start failed', { status: 502 }));
  expect((await makeApp(peer).get('splash/slots')).status).toBe(403);
  expect(splash.getSplashSlots).not.toHaveBeenCalled();
  expect((await makeApp().post('splash/slots/8010/action', { action: 'start' })).status).toBe(202);
  const status = async () => (await makeApp().get('splash/slots')).body;
  expect(await status()).toMatchObject({ lastErrorPort: 8010, lastError: 'Start failed', slots: [slot] });
  Object.assign(slot, { state: 'running', servedModel: 'other' });
  expect((await status()).lastError).toBe('Start failed');
  slot.servedModel = slot.model;
  expect(await status()).toMatchObject({ lastErrorPort: null, lastError: null, errors: {} });
});

it('allows independent slot actions, saves, and deletes across ports while gating same-port and bundle mutations', async () => {
  const slotA = { port: 8010, name: 'Slot A', model: 'qwen4-35b-a3b', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  const slotB = { port: 8011, name: 'Slot B', model: 'inkling2-mini', contextWindow: 131072, maxMemoryGib: 16, cacheDiskGib: 32 };
  splash.getSplashSlots.mockResolvedValue({ supported: true, installed: true, slots: [slotA, slotB] });
  splash.saveSplashSlot.mockResolvedValue({ slot: slotB });
  splash.removeSplashSlot.mockResolvedValue({ removed: true });
  splash.stopSplashSlot.mockResolvedValue({ success: true });

  const prepareA = Promise.withResolvers();
  const prepareB = Promise.withResolvers();
  const signals = new Map();
  splash.prepareSplashSlot.mockImplementation((port, { signal }) => {
    signals.set(port, signal);
    return port === 8010 ? prepareA.promise : prepareB.promise;
  });

  const { get, post, put, del } = makeApp();
  try {
    const startedA = await post('splash/slots/8010/action', { action: 'prepare' });
    expect(startedA.status).toBe(202);
    const opA = startedA.body.operation;

    // Same port is rejected with 409 SPLASH_CONFLICT.
    const conflictSamePort = await post('splash/slots/8010/action', { action: 'stop' });
    expect(conflictSamePort.status).toBe(409);
    expect(conflictSamePort.body.code).toBe('SPLASH_CONFLICT');
    expect((await put('splash/slots', slotA)).status).toBe(409);
    expect((await del('splash/slots/8010')).status).toBe(409);

    // Distinct port B succeeds for PUT, DELETE, and POST action while port A is preparing.
    expect((await put('splash/slots', slotB)).status).toBe(200);
    expect((await del('splash/slots/8011')).status).toBe(200);
    const startedB = await post('splash/slots/8011/action', { action: 'prepare' });
    expect(startedB.status).toBe(202);
    const opB = startedB.body.operation;

    // GET /splash/slots exposes both per-port operations and backward-compatible top-level operation.
    const statusRes = await get('splash/slots');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.operations).toMatchObject({
      8010: expect.objectContaining({ id: opA.id, port: 8010, action: 'prepare' }),
      8011: expect.objectContaining({ id: opB.id, port: 8011, action: 'prepare' }),
    });
    expect(statusRes.body.operation).toMatchObject({ id: opA.id, port: 8010 });

    // Cancelling opA aborts ONLY port 8010 and leaves port 8011 running.
    const cancelRes = await post('splash/slots/cancel', { operationId: opA.id });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body).toEqual({ cancelled: true });
    expect(signals.get(8010)?.aborted).toBe(true);
    expect(signals.get(8011)?.aborted).toBe(false);
  } finally {
    prepareA.resolve();
    prepareB.resolve();
  }

  // Wait for both background slot operations to clear.
  await vi.waitFor(async () => {
    const res = await get('splash/slots');
    expect(res.body.operations).toEqual({});
  });

  // Exclusive bundle upgrade blocks slot mutations across all ports with 409 SPLASH_CONFLICT.
  const upgradeWork = Promise.withResolvers();
  splash.upgradeSplashRuntime.mockReturnValue(upgradeWork.promise);
  try {
    expect((await post('splash/upgrade')).status).toBe(202);
    const blockedPut = await put('splash/slots', slotB);
    expect(blockedPut.status).toBe(409);
    expect(blockedPut.body.code).toBe('SPLASH_CONFLICT');
    expect((await del('splash/slots/8011')).status).toBe(409);
    expect((await post('splash/slots/8011/action', { action: 'stop' })).status).toBe(409);
  } finally {
    upgradeWork.resolve({ success: true });
  }
});

it('holds route-level locks on both source and destination ports across a slot port reassignment', async () => {
  const moveSlot = { port: 8012, previousPort: 8010, name: 'Slot A', model: 'qwen4-35b-a3b', contextWindow: 131072, maxMemoryGib: 40, cacheDiskGib: 32 };
  splash.getSplashSlots.mockResolvedValue({ supported: true, installed: true, slots: [] });
  splash.stopSplashSlot.mockResolvedValue({ success: true });

  // 1. A queued/active start on source port 8010 blocks PUT /splash/slots moving 8010 -> 8012.
  const startGate = Promise.withResolvers();
  splash.startSplashSlot.mockReturnValueOnce(startGate.promise);
  const { get, post, put, del } = makeApp();
  try {
    expect((await post('splash/slots/8010/action', { action: 'start' })).status).toBe(202);
    const blockedMove = await put('splash/slots', moveSlot);
    expect(blockedMove.status).toBe(409);
    expect(blockedMove.body.code).toBe('SPLASH_CONFLICT');
    expect(splash.saveSplashSlot).not.toHaveBeenCalled();
  } finally {
    startGate.resolve({ success: true });
  }
  await vi.waitFor(async () => {
    expect((await get('splash/slots')).body.operations).toEqual({});
  });

  // 2. While PUT /splash/slots moving 8010 -> 8012 is in flight, both ports are locked at the route level.
  const saveGate = Promise.withResolvers();
  const saveStarted = Promise.withResolvers();
  splash.saveSplashSlot.mockImplementationOnce(async () => {
    saveStarted.resolve();
    await saveGate.promise;
    return { slot: { ...moveSlot, previousPort: undefined } };
  });
  const pendingMove = put('splash/slots', moveSlot).then(res => res);
  try {
    await saveStarted.promise;
    const conflictSource = await post('splash/slots/8010/action', { action: 'start' });
    expect(conflictSource.status).toBe(409);
    expect(conflictSource.body.code).toBe('SPLASH_CONFLICT');
    const conflictDest = await post('splash/slots/8012/action', { action: 'start' });
    expect(conflictDest.status).toBe(409);
    expect(conflictDest.body.code).toBe('SPLASH_CONFLICT');
    expect((await del('splash/slots/8010')).status).toBe(409);
    // Unrelated port 8013 is not blocked by the 8010 -> 8012 move.
    expect((await post('splash/slots/8013/action', { action: 'stop' })).status).toBe(202);
  } finally {
    saveGate.resolve();
    const moveRes = await pendingMove;
    expect(moveRes.status).toBe(200);
  }
  await vi.waitFor(async () => {
    expect((await get('splash/slots')).body.operations).toEqual({});
  });
});
