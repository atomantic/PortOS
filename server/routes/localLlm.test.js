import { cancelJevTraining, trainScopeAdherenceHead } from '../services/jevTraining.js';
import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { invalidateModelObservation, registerModelObservationSocket } from '../services/modelObservation.js';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { captureSystemCapabilities } from '../lib/systemCapabilities.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';
import localLlmRoutes from './localLlm.js';
import { adoptJevHead } from '../services/jevHeads.js';
import { describeLocalPersistentMindSetup } from '../services/localPersistentMindSetup.js';
import { decide } from '../services/jev.js';
import { installLaya, scoreLaya } from '../services/layaMlx.js';
import { stopLayaWorker } from '../services/layaMlxWorker.js';
import { runLocalLlmTest, compareLocalLlmModels } from '../services/localLlmPlayground.js';
import { prepareBackendUpgrade } from '../services/localLlmBackendInstall.js';
import { acquireSoftwareJob } from '../services/softwareJobLock.js';
import { listSoftwareMaintenanceHistory } from '../services/softwareHistory.js';

// The upgrade case records a real Software history entry.
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-local-llm-') }));
afterAll(cleanupTempDataRoots);

vi.mock('../services/localLlmBackendInstall.js', async (importOriginal) => ({
  ...await importOriginal(),
  prepareBackendUpgrade: vi.fn(),
}));
import { listModels, listVisionModels, listToolUseModels, listContextPlans, installModel, cancelModelInstall, switchBackend, migrateBackend, controlOllamaServer, upgradeBackend } from '../services/localLlm.js';
import { enrichCatalogWithVariants, applyMeasuredFit, searchHuggingFaceModels } from '../services/huggingFaceCatalog.js';
import { getMeasuredFits } from '../services/localModelAssessmentStore.js';
import { listEndpointRuntimeModels } from '../services/localRuntimeEndpoints.js';
import { runAssessment } from '../services/localModelAssessments.js';
import { startSweep, getSweepStatus, cancelSweep } from '../services/localModelAssessmentSweep.js';
import { cancelOpenCodeAgentBenchmark, getOpenCodeAgentBenchmarkStatus, runOpenCodeAgentBenchmark } from '../services/localModelAgentBenchmark.js';
import { getLoadedModels, unloadModel } from '../services/ollamaManager.js';
import { getLoadedModels as getLoadedLmStudioModels, getLastLoadedModelsError as getLmStudioResidencyError, controlLmStudioServer } from '../services/lmStudioManager.js';
import { getSettings, readSettingsStrict, updateSettingsWith } from '../services/settings.js';
import { ServerError, errorEvents } from '../lib/errorHandler.js';
import { downloadSpecDecodeModel, previewSpecDecodeDownload } from '../services/specDecodeModels.js';
import { getModelScan, listModelScans, scanHfModel, scanInBackground } from '../services/modelScan.js';

const getModelAbuseGuardStatus = vi.fn(async () => ({ ready: false, modelCached: false, runtimeReady: false }));
const installModelAbuseGuard = vi.fn(async () => ({ ok: true, ready: true }));
const cancelModelAbuseGuardInstall = vi.fn();
const runModelAbuseScan = vi.fn();

// asyncHandler emits to errorEvents on every route failure; with `io` set on
// the app it always fires. Swallow it so a validation-rejection test doesn't
// trip Node's "unhandled 'error' event" — assertions go through the response.
errorEvents.on('error', () => {});

vi.mock('../lib/systemCapabilities.js', async (importOriginal) => {
  const capabilities = await importOriginal();
  return { ...capabilities, captureSystemCapabilities: vi.fn(capabilities.captureSystemCapabilities) };
});

vi.mock('../services/localLlm.js', () => ({
  getBackend: vi.fn(() => 'ollama'),
  getStatus: vi.fn(),
  listActiveInstalls: vi.fn(),
  listModels: vi.fn(async () => []),
  listVisionModels: vi.fn(async () => []),
  listVisionDisabledProviderIds: vi.fn(async () => []),
  listToolUseModels: vi.fn(async () => []),
  listContextPlans: vi.fn(),
  installModel: vi.fn(),
  cancelModelInstall: vi.fn(),
  previewInstallModel: vi.fn(async () => ({
    kind: 'install', verdict: 'ok', destPath: '/tmp/models', expectedBytes: 0, freeBytes: 1e12, requiredBytes: 0, headroomBytes: 0,
  })),
  describeInstallProgress: vi.fn((p) => p?.status || null),
  deleteModel: vi.fn(),
  switchBackend: vi.fn(),
  migrateBackend: vi.fn(),
  installBackend: vi.fn(),
  upgradeBackend: vi.fn(),
  controlOllamaServer: vi.fn(),
}));

vi.mock('../services/jev.js', async (importOriginal) => ({
  ...await importOriginal(),
  decide: vi.fn(),
}));

vi.mock('../services/jevHeads.js', () => ({ adoptJevHead: vi.fn() }));

vi.mock('../services/localPersistentMindSetup.js', () => ({
  describeLocalPersistentMindSetup: vi.fn(),
  applyLocalPersistentMindSetup: vi.fn(),
}));

vi.mock('../services/layaMlxWorker.js', () => ({ stopLayaWorker: vi.fn() }));

vi.mock('../services/layaMlx.js', () => ({
  installLaya: vi.fn(),
  scoreLaya: vi.fn(),
}));

vi.mock('../services/modelAbuseGuard.js', () => ({
  getModelAbuseGuardStatus: (...args) => getModelAbuseGuardStatus(...args),
  installModelAbuseGuard: (...args) => installModelAbuseGuard(...args),
  cancelModelAbuseGuardInstall: (...args) => cancelModelAbuseGuardInstall(...args),
  runModelAbuseScan: (...args) => runModelAbuseScan(...args),
}));

vi.mock('../services/untrustedContent.js', () => ({
  getContributionAssessmentReadiness: vi.fn(async () => ({ ready: false, code: 'untrusted-content-model-required', sources: {} })),
}));

vi.mock('../services/modelScan.js', () => ({
  listModelScans: vi.fn(async () => []),
  getModelScan: vi.fn(async () => null),
  scanHfModel: vi.fn(),
  scanInBackground: vi.fn(),
}));
vi.mock('../services/localRuntimeEndpoints.js', () => ({ listEndpointRuntimeModels: vi.fn() }));

vi.mock('../services/localLlmPlayground.js', () => ({
  runLocalLlmTest: vi.fn(),
  compareLocalLlmModels: vi.fn(),
}));

vi.mock('../services/ollamaManager.js', () => ({
  getLastLoadedModelsError: vi.fn(() => null),
  getLoadedModels: vi.fn(async () => []),
  unloadModel: vi.fn(),
  // Reached via providerExecutionReadiness.js's managed-runtime table
  // (issue #8104) whenever an unmocked module transitively imports
  // aiProvider.js — this suite never drives that path, so a no-op stub keeps
  // the module graph loadable.
  ensureProviderReady: vi.fn(async () => ({ success: true })),
  isOllamaProvider: vi.fn(() => false),
}));

vi.mock('../services/lmStudioManager.js', () => ({
  controlLmStudioServer: vi.fn(),
  getLastLoadedModelsError: vi.fn(() => null),
  getLoadedModels: vi.fn(async () => []),
}));

// Mock the HF catalog service so /catalog tests don't hit the network. The no-op
// enrichCatalogWithVariants simulates the offline/failed-enrichment case (it leaves
// the catalog's getCatalog overlay untouched), which is exactly when the route's
// raw-id installed overlay must be correct.
vi.mock('../services/huggingFaceCatalog.js', () => ({
  searchHuggingFaceModels: vi.fn(async () => []),
  enrichCatalogWithVariants: vi.fn(async (catalog) => catalog),
  applyMeasuredFit: vi.fn((models) => models),
}));

// Measured assessments are folded into the catalog fit badge. Disk-only in
// production; mocked here so a catalog listing test never touches the store.
vi.mock('../services/localModelAssessmentStore.js', () => ({
  getMeasuredFits: vi.fn(async () => ({})),
}));

vi.mock('../services/localModelAssessments.js', () => ({
  getAssessmentReport: vi.fn(async () => ({ ranked: [], excluded: [] })),
  runAssessment: vi.fn(async () => ({ verdict: 'fits' })),
  deleteAssessment: vi.fn(async () => ({ deleted: true })),
}));

vi.mock('../services/localModelAssessmentSweep.js', () => ({
  startSweep: vi.fn(async () => ({ status: 'running', total: 3, completed: 0 })),
  getSweepStatus: vi.fn(() => ({ status: 'idle', total: 0, completed: 0, results: [] })),
  cancelSweep: vi.fn(() => ({ status: 'cancelled', total: 3, completed: 1, results: [] })),
}));

vi.mock('../services/jevTraining.js', () => ({
  cancelJevTraining: vi.fn(),
  trainScopeAdherenceHead: vi.fn(),
}));
vi.mock('../services/localModelAgentBenchmark.js', () => ({
  cancelOpenCodeAgentBenchmark: vi.fn(),
  getOpenCodeAgentBenchmarkStatus: vi.fn(),
  runOpenCodeAgentBenchmark: vi.fn(async ({ backend, modelId, timeoutMs }) => ({
    backend, modelId, timeoutMs, completed: true, taskCharsPerSecond: 100,
  })),
}));

// Runtime routes are exercised directly by localLlmRuntimes.test.js; stub the
// child mount here so aggregator tests stay isolated from runtime managers
// while still covering child-router mounting and observeModelMutations.
vi.mock('./localLlmRuntimes.js', async () => {
  const { Router } = await import('../lib/http/index.js');
  const router = Router();
  router.get('/__runtimes-smoke', (_req, res) => res.json({ ok: true }));
  router.post('/__runtimes-smoke', (_req, res) => res.json({ ok: true }));
  return { default: router };
});

// Preflight helpers imported by localLlm/backendRoutes.js for POST /download-preflight.
vi.mock('../services/mtplxModelManager.js', () => ({
  previewMtplxPull: vi.fn(),
}));
vi.mock('../services/slotstreamModelManager.js', () => ({
  previewSlotstreamDownload: vi.fn(),
}));
vi.mock('../services/specDecodeModels.js', () => ({
  downloadSpecDecodeModel: vi.fn(),
  previewSpecDecodeDownload: vi.fn(async () => ({
    kind: 'spec-decode', verdict: 'ok', destPath: 'models/base.gguf', expectedBytes: 6, freeBytes: 1e12, requiredBytes: 6, headroomBytes: 0, alreadyDownloaded: false,
  })),
}));

// /loaded reads getSettings() to honor a user's intentionally-disabled backends,
// so mock it (defaults to no backends disabled; the disabled-case test flips it).
vi.mock('../services/settings.js', () => ({
  getSettings: vi.fn(async () => ({})),
  readSettingsStrict: vi.fn(),
  updateSettingsWith: vi.fn(),
  settingsEvents: { on: vi.fn(), emit: vi.fn(), setMaxListeners: vi.fn() },
}));

function makeApp(auth) {
  const app = express();
  app.use(express.json({ limit: '3mb' }));
  app.set('io', recordingOperatorIo());
  app.use((req, _res, next) => {
    req.portosAuthContext = auth;
    next();
  });
  app.use('/api/local-llm', localLlmRoutes);
  return app;
}

describe('managed scorer routes', () => {
  const post = (path, body = {}) => request(makeApp()).post(`/api/local-llm/${path}`).send(body);
  const premise = 'A duplicate invoice arrived.';
  const options = ['billing', 'sales'];
  const jevRequest = { premise, hypotheses: options };
  const layaRequest = { premise, instructions: 'Choose a department.', options };

  beforeEach(() => {
    decide.mockReset();
    installLaya.mockReset();
    scoreLaya.mockReset();
    stopLayaWorker.mockReset();
  });

  it('accepts a Laya install with HTTP 202', async () => {
    const result = { ok: true, installing: true };
    installLaya.mockResolvedValueOnce(result);
    const res = await post('laya-mlx/install');
    expect(res.status).toBe(202);
    expect(res.body).toEqual(result);
  });

  it.each([
    ['laya-unsupported', 400],
    ['laya-busy', 409],
  ])('returns %s as a Laya install refusal', async (code, status) => {
    installLaya.mockResolvedValueOnce({ ok: false, code });
    const res = await post('laya-mlx/install');
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ error: expect.any(String), code });
  });

  it.each([
    ['laya-request-invalid', 400],
    ['laya-unsupported', 400],
    ['laya-context-too-long', 400],
    ['laya-busy', 409],
    ['laya-not-ready', 503],
    ['laya-unavailable', 503],
    ['laya-start-failed', 503],
    ['laya-queue-full', 503],
    ['laya-timeout', 504],
    ['laya-response-invalid', 502],
    ['laya-scoring-failed', 502],
  ])('returns %s as a Laya scoring failure', async (code, status) => {
    scoreLaya.mockResolvedValueOnce({ ok: false, code, reason: 'service detail' });
    const res = await post('laya-mlx/score', layaRequest);
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ error: expect.any(String), code });
    expect(JSON.stringify(res.body)).not.toContain('service detail');
  });

  it('unloads the Laya worker on request and reports whether one was running', async () => {
    stopLayaWorker.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const first = await post('laya-mlx/unload');
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ unloaded: true });
    expect((await post('laya-mlx/unload')).body).toEqual({ unloaded: false });
    expect(stopLayaWorker).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['jev-request-invalid', 400],
    ['jev-premise-too-large', 400],
    ['jev-not-installed', 503],
    ['jev-start-failed', 503],
    ['jev-timeout', 504],
    ['jev-response-invalid', 502],
    ['jev-head-revision-mismatch', 502],
  ])('returns %s as a Jev scoring failure', async (code, status) => {
    decide.mockResolvedValueOnce({ ok: false, code });
    const res = await post('jev/score', jevRequest);
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ error: expect.any(String), code });
  });

  it('validates the Jev decision input before calling the scorer', async () => {
    const res = await post('jev/score', { ...jevRequest, hypotheses: [options[0]] });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: expect.any(String), code: 'VALIDATION_ERROR' });
    expect(decide).not.toHaveBeenCalled();
  });

  it('returns successful decisions as HTTP 200 with the service payload', async () => {
    const result = { ok: true, choice: 'billing', margin: 0.8, abstained: false };
    decide.mockResolvedValueOnce(result);
    scoreLaya.mockResolvedValueOnce(result);
    const jev = await post('jev/score', { ...jevRequest, minMargin: 0.2 });
    expect(jev.status).toBe(200);
    expect(jev.body).toEqual(result);
    expect(decide).toHaveBeenCalledWith({ premise, options, minMargin: 0.2 });
    const laya = await post('laya-mlx/score', layaRequest);
    expect(laya.status).toBe(200);
    expect(laya.body).toEqual(result);
  });
});

describe('local LLM playground routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('GET /catalog?variants=1 keeps an installed LM Studio recommendation installed (raw-id overlay)', async () => {
    // The route appends LM Studio's quantization to the enrichment installed list,
    // but getCatalog's normalizer can't parse `@quant` — so the overlay must get the
    // RAW ids, or an already-installed model wrongly shows Install. (Enrichment is
    // mocked to a no-op, simulating HF being unreachable.)
    listModels.mockResolvedValue([{ id: 'lmstudio-community/gemma-4-12B-it-GGUF', quantization: 'Q4_K_M' }]);

    const res = await request(makeApp({ enabled: false })).get('/api/local-llm/catalog?backend=lmstudio&variants=1');

    expect(res.status).toBe(200);
    expect(enrichCatalogWithVariants).toHaveBeenCalled();
    const entry = res.body.models.find((m) => m.id === 'lmstudio-community/gemma-4-12B-it-GGUF');
    expect(entry).toBeTruthy();
    expect(entry.installed).toBe(true);
  });

  it('GET /catalog skips HF enrichment unless variants=1 (fast local path for the playground)', async () => {
    const res = await request(makeApp()).get('/api/local-llm/catalog?backend=ollama');

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.models)).toBe(true);
    // The playground only needs catalog metadata — it must not pay for HF probes.
    expect(enrichCatalogWithVariants).not.toHaveBeenCalled();
  });

  it.each([
    ['inkling-2-mini:latest', 'mlx', false, true],
    ['inkling-2-mini:26b-a5b', 'gguf', true, false],
    ['inkling-2-mini', null, false, false],
  ])('GET /catalog classifies reused tag %s by its installed format %s', async (id, format, gguf, mlx) => {
    listModels.mockResolvedValueOnce([{ id, format }]);
    captureSystemCapabilities.mockReturnValueOnce({ platform: 'darwin', arch: 'arm64', appleSilicon: true, totalMemoryGb: 64 });

    const res = await request(makeApp()).get('/api/local-llm/catalog?backend=ollama&q=inkling');
    expect(res.status).toBe(200);
    expect(res.body.models.find((model) => model.key === 'inkling-2-mini')).toMatchObject({ installed: gguf });
    expect(res.body.models.find((model) => model.key === 'inkling-2-mini-mlx')).toMatchObject({ installed: mlx });
  });

  it('GET /catalog hides the Inkling MLX build on other platforms', async () => {
    listModels.mockResolvedValueOnce([{ id: 'inkling-2-mini:latest', format: 'mlx' }]);
    captureSystemCapabilities.mockReturnValueOnce({ platform: 'linux', arch: 'x64', appleSilicon: false, totalMemoryGb: 64 });

    const defaultRes = await request(makeApp()).get('/api/local-llm/catalog?backend=ollama&q=inkling');
    expect(defaultRes.status).toBe(200);
    expect(defaultRes.body.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'inkling-2-mini', installed: false }),
      expect.objectContaining({ key: 'huihui-inkling-2-mini-abliterated-gguf', installed: false }),
    ]));
    expect(defaultRes.body.models.some(model => model.key === 'inkling-2-mini-mlx')).toBe(false);
    expect(defaultRes.body.models.some(model => model.key === 'orcarouter-inkling-2-mini-abliterated')).toBe(false);

    listModels.mockResolvedValueOnce([{ id: 'inkling-2-mini:latest', format: 'mlx' }]);
    captureSystemCapabilities.mockReturnValueOnce({ platform: 'linux', arch: 'x64', appleSilicon: false, totalMemoryGb: 64 });

    const withRefsRes = await request(makeApp()).get('/api/local-llm/catalog?backend=ollama&q=inkling&includeReferences=1');
    expect(withRefsRes.status).toBe(200);
    // When research references are requested, the gated reference remains
    // discoverable on non-Apple hosts without being confused with a runnable MLX build.
    expect(withRefsRes.body.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'orcarouter-inkling-2-mini-abliterated', installed: false, installable: false, gated: true }),
      expect.objectContaining({ key: 'inkling-2-mini', installed: false }),
      expect.objectContaining({ key: 'huihui-inkling-2-mini-abliterated-gguf', installed: false }),
    ]));
    expect(withRefsRes.body.models.some(model => model.key === 'inkling-2-mini-mlx')).toBe(false);
  });

  it('GET /catalog serves the refreshed suggestions that fit the host memory tier', async () => {
    const memory = vi.spyOn(os, 'totalmem').mockReturnValue(32 * 1024 ** 3);
    listModels.mockResolvedValue([]);
    try {
      const laptop = await request(makeApp()).get('/api/local-llm/catalog?backend=ollama');
      expect(laptop.status).toBe(200);
      expect(laptop.body.models).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'hf.co/bartowski/Nemotron-Labs-Cascade-3-30B-A3B-GGUF:Q4_K_M', category: 'reasoning' }),
        expect.objectContaining({ id: 'translategemma:4b', category: 'multilingual' }),
      ]));
      expect(laptop.body.models.some((m) => m.key === 'ripple-preview-65b' || m.key === 'ornith-1.5-122b-a10b'))
        .toBe(false);

      memory.mockReturnValue(96 * 1024 ** 3);
      const workstation = await request(makeApp()).get('/api/local-llm/catalog?backend=ollama');
      expect(workstation.status).toBe(200);
      expect(workstation.body.models).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'ripple-preview:65b-q4_K_M', category: 'coding' }),
        expect.objectContaining({ id: 'ornith-1.5:122b', size: '77 GB' }),
      ]));
    } finally {
      memory.mockRestore();
    }
  });

  it('GET /catalog recommends Gemma for voice and leaves a retired install out of suggestions', async () => {
    captureSystemCapabilities.mockReturnValueOnce({ platform: 'darwin', arch: 'arm64', appleSilicon: true, totalMemoryGb: 64 });
    listModels.mockResolvedValueOnce([{ id: 'ministral-3:8b' }, { id: 'gemma4:26b' }]);

    const res = await request(makeApp()).get('/api/local-llm/catalog?backend=ollama');
    expect(res.status).toBe(200);
    expect(res.body.models).toContainEqual(expect.objectContaining({
      id: 'gemma4:26b',
      installed: true,
      featured: expect.objectContaining({ label: 'Voice Call pick' }),
      recommendedFor: expect.arrayContaining(['chat']),
    }));
    expect(res.body.models.some((m) => m.id === 'ministral-3:8b')).toBe(false);
  });

  it('GET /catalog exposes the managed security classifier separately from chat models', async () => {
    const res = await request(makeApp()).get('/api/local-llm/catalog?backend=ollama');

    expect(res.status).toBe(200);
    expect(res.body.securityGuards).toEqual([expect.objectContaining({
      id: 'llama-prompt-guard-2-86m',
      pipelineTag: 'text-classification',
      runtime: 'python-transformers',
    })]);
    expect(res.body.models.some((model) => model.id === 'llama-prompt-guard-2-86m')).toBe(false);
  });

  // Same guarantee for the jev scorer: a descriptor that leaked into `models`
  // would be offered by every provider/model picker that reads the catalog.
  it('GET /catalog exposes the jev decision scorer separately from chat models', async () => {
    const res = await request(makeApp()).get('/api/local-llm/catalog?backend=ollama');

    expect(res.status).toBe(200);
    expect(res.body.decisionScorers).toEqual([expect.objectContaining({
      id: 'openjev-qwen3.5-4b-nli',
      pipelineTag: 'text-classification',
      runtime: 'python-transformers',
    })]);
    expect(res.body.models.some((model) => model.id === 'openjev-qwen3.5-4b-nli')).toBe(false);
  });

  it('keeps the Prompt Guard lifecycle out of the general model installer', async () => {
    const status = await request(makeApp()).get('/api/local-llm/security-guard/status');
    expect(status.status).toBe(200);
    expect(getModelAbuseGuardStatus).toHaveBeenCalled();
    // A ready classifier must not mask a contribution assessment with no usable provider/model.
    expect(status.body.contributionAssessment).toEqual(expect.objectContaining({ ready: false, code: 'untrusted-content-model-required' }));

    const install = await request(makeApp()).post('/api/local-llm/security-guard/install').send({});
    expect(install.status).toBe(200);
    expect(installModelAbuseGuard).toHaveBeenCalledWith({ onEvent: expect.any(Function) });
    expect(installModel).not.toHaveBeenCalled();

    const cancel = await request(makeApp()).post('/api/local-llm/security-guard/install/cancel').send({});
    expect(cancel.status).toBe(200);
    expect(cancel.body).toEqual({ cancelled: true });
    expect(cancelModelAbuseGuardInstall).toHaveBeenCalled();
  });

  it('scans exactly the operator-selected text and reports a flagged verdict without treating it as an error', async () => {
    runModelAbuseScan.mockResolvedValueOnce({ ok: true, safe: false, code: 'flagged', layers: { classifier: 'blocked' }, findings: [] });
    const content = '  Content selected by the owner  ';
    const res = await request(makeApp()).post('/api/local-llm/security-guard/scan').send({ content });
    expect(res.status).toBe(200);
    expect(runModelAbuseScan).toHaveBeenCalledWith({ content });
    expect(res.body).toMatchObject({ safe: false, code: 'flagged' });
    expect(JSON.stringify(res.body)).not.toContain(content);
  });

  it('rejects invalid input and reports an unavailable scan without a safe verdict', async () => {
    const empty = await request(makeApp()).post('/api/local-llm/security-guard/scan').send({ content: '   ' });
    expect(empty.status).toBe(400);
    expect(runModelAbuseScan).not.toHaveBeenCalled();
    const oversized = await request(makeApp()).post('/api/local-llm/security-guard/scan').send({ content: 'x'.repeat(2_000_001) });
    expect(oversized.status).toBe(400);
    expect(runModelAbuseScan).not.toHaveBeenCalled();
    runModelAbuseScan.mockResolvedValueOnce({ ok: false, code: 'security-guard-not-ready' });
    const unavailable = await request(makeApp()).post('/api/local-llm/security-guard/scan').send({ content: 'Example' });
    expect(unavailable.status).toBe(503);
    expect(unavailable.body).toMatchObject({ code: 'security-guard-not-ready' });
    expect(unavailable.body.safe).toBeUndefined();
  });

  it('returns actionable Prompt Guard access prerequisites from the install route', async () => {
    installModelAbuseGuard.mockResolvedValueOnce({
      ok: false,
      code: 'security-guard-huggingface-token-required',
    });
    const missingToken = await request(makeApp()).post('/api/local-llm/security-guard/install').send({});
    expect(missingToken.status).toBe(502);
    expect(missingToken.body).toMatchObject({
      code: 'security-guard-huggingface-token-required',
      error: 'Add a Hugging Face read token before installing Prompt Guard.',
    });

    installModelAbuseGuard.mockResolvedValueOnce({
      ok: false,
      code: 'security-guard-huggingface-access-required',
    });
    const missingAccess = await request(makeApp()).post('/api/local-llm/security-guard/install').send({});
    expect(missingAccess.status).toBe(502);
    expect(missingAccess.body).toMatchObject({
      code: 'security-guard-huggingface-access-required',
      error: 'Hugging Face has not granted Prompt Guard access yet. Submit the usage request on its model card, then retry.',
    });
  });

  it('POST /install forwards force so a redownload can replace on-disk weights', async () => {
    installModel.mockResolvedValue({ success: true, modelId: 'unsloth/Qwen3.8-27B-GGUF@UD-Q4_K_M' });

    const res = await request(makeApp())
      .post('/api/local-llm/install')
      .send({ backend: 'lmstudio', modelId: 'unsloth/Qwen3.8-27B-GGUF@UD-Q4_K_M', force: true });

    expect(res.status).toBe(200);
    expect(installModel).toHaveBeenCalledWith(
      'lmstudio',
      'unsloth/Qwen3.8-27B-GGUF@UD-Q4_K_M',
      expect.any(Function),
      { force: true }
    );
  });

  it('returns the live install snapshot without probing runtimes', async () => {
    const { listActiveInstalls, getStatus } = await import('../services/localLlm.js');
    const active = { backend: 'ollama', modelId: 'example', detail: 'downloading 42%' };
    listActiveInstalls.mockReturnValueOnce([active]);
    const res = await request(makeApp()).get('/api/local-llm/install/status');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ installs: [active] });
    expect(listActiveInstalls).toHaveBeenCalledWith({ includeDetail: true });
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('reports a canceled install over HTTP and progress', async () => {
    const app = makeApp();
    installModel.mockResolvedValue({ success: false, canceled: true, code: 'INSTALL_CANCELED', modelId: 'llama3.2' });
    const res = await request(app).post('/api/local-llm/install').send({ backend: 'ollama', modelId: 'llama3.2' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'canceled', canceled: true, modelId: 'llama3.2' });
    expect(app.get('io').emit.mock.calls).toEqual([
      ['localLlm:progress', { event: 'start', message: 'Installing llama3.2 on ollama…', scope: 'model-install', backend: 'ollama', modelId: 'llama3.2' }],
      ['localLlm:progress', { event: 'canceled', message: 'llama3.2 download canceled', scope: 'model-install', backend: 'ollama', modelId: 'llama3.2' }],
    ]);
  });

  it('POST /install/cancel stops a running download and 404s when none is running', async () => {
    cancelModelInstall.mockReturnValueOnce({ success: true });
    const ok = await request(makeApp()).post('/api/local-llm/install/cancel').send({ backend: 'ollama', modelId: 'llama3.2' });
    expect(ok.status).toBe(200);
    expect(cancelModelInstall).toHaveBeenCalledWith('ollama', 'llama3.2');

    cancelModelInstall.mockReturnValueOnce({ success: false, code: 'INSTALL_NOT_RUNNING', error: 'No download of llama3.2 is running on ollama' });
    const missing = await request(makeApp()).post('/api/local-llm/install/cancel').send({ backend: 'ollama', modelId: 'llama3.2' });
    expect(missing.status).toBe(404);

    cancelModelInstall.mockReturnValueOnce({ success: false, code: 'INSTALL_NOT_CANCELABLE', error: 'llama3.2 is an Ollama import and can\'t be canceled once started' });
    const held = await request(makeApp()).post('/api/local-llm/install/cancel').send({ backend: 'ollama', modelId: 'llama3.2' });
    expect(held.status).toBe(409);
  });

  it('POST /install starts a background security scan for a Hugging Face id only', async () => {
    installModel.mockResolvedValue({ success: true, modelId: 'hf.co/example/Demo-GGUF:Q4_K_M' });
    await request(makeApp()).post('/api/local-llm/install').send({ backend: 'ollama', modelId: 'hf.co/example/Demo-GGUF:Q4_K_M' });
    expect(scanInBackground).toHaveBeenLastCalledWith({ repo: 'example/Demo-GGUF', quant: 'Q4_K_M' }, 'install');

    installModel.mockResolvedValue({ success: true, modelId: 'llama3.2' });
    await request(makeApp()).post('/api/local-llm/install').send({ backend: 'ollama', modelId: 'llama3.2' });
    expect(scanInBackground).toHaveBeenLastCalledWith(null, 'install');
  });

  it('GET /model-scans lists records and POST /model-scans scans an install id or a repo', async () => {
    listModelScans.mockResolvedValue([{ key: 'example/demo-gguf', verdict: 'clean' }]);
    const list = await request(makeApp()).get('/api/local-llm/model-scans');
    expect(list.status).toBe(200);
    expect(list.body).toEqual({ scans: [{ key: 'example/demo-gguf', verdict: 'clean' }] });

    scanHfModel.mockResolvedValue({ key: 'example/demo-gguf:q8_0', verdict: 'warn' });
    const byId = await request(makeApp()).post('/api/local-llm/model-scans').send({ backend: 'lmstudio', modelId: 'example/Demo-GGUF@Q8_0' });
    expect(byId.status).toBe(200);
    expect(byId.body.scan.verdict).toBe('warn');
    expect(scanHfModel).toHaveBeenLastCalledWith({ repo: 'example/Demo-GGUF', quant: 'Q8_0', trigger: 'manual' });

    await request(makeApp()).post('/api/local-llm/model-scans').send({ repo: 'example/Demo-GGUF', file: 'demo.Q2_K.gguf' });
    expect(scanHfModel).toHaveBeenLastCalledWith({ repo: 'example/Demo-GGUF', file: 'demo.Q2_K.gguf', trigger: 'manual' });

    const notHf = await request(makeApp()).post('/api/local-llm/model-scans').send({ backend: 'ollama', modelId: 'llama3.2' });
    expect(notHf.status).toBe(400);
    expect(notHf.body.code).toBe('NOT_HF_MODEL');

    const badFile = await request(makeApp()).post('/api/local-llm/model-scans').send({ repo: 'example/Demo-GGUF', file: '../etc/passwd' });
    expect(badFile.status).toBe(400);

    getModelScan.mockResolvedValueOnce({ key: 'example/demo-gguf', templates: [{ text: 'x' }] });
    const detail = await request(makeApp()).get('/api/local-llm/model-scans/detail?key=example%2Fdemo-gguf');
    expect(detail.body.scan.templates[0].text).toBe('x');
    const missing = await request(makeApp()).get('/api/local-llm/model-scans/detail?key=example%2Fnone');
    expect(missing.status).toBe(404);
  });

  it('POST /install without force still pulls as a regular install', async () => {
    installModel.mockResolvedValue({ success: true, modelId: 'llama3.2' });

    const res = await request(makeApp())
      .post('/api/local-llm/install')
      .send({ backend: 'ollama', modelId: 'llama3.2' });

    expect(res.status).toBe(200);
    expect(installModel).toHaveBeenCalledWith('ollama', 'llama3.2', expect.any(Function), { force: false });
  });

  it('POST /api/local-llm/download-preflight returns size, dest, and free disk without starting a transfer', async () => {
    const res = await request(makeApp())
      .post('/api/local-llm/download-preflight')
      .send({ kind: 'spec-decode', presetId: 'test-preset', role: 'model' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'spec-decode',
      destPath: 'models/base.gguf',
      expectedBytes: 6,
      freeBytes: 1e12,
      verdict: 'ok',
    });
    expect(previewSpecDecodeDownload).toHaveBeenCalledWith({ presetId: 'test-preset', role: 'model' });
    expect(downloadSpecDecodeModel).not.toHaveBeenCalled();
  });

  it('streams a single local model test with validated defaults', async () => {
    runLocalLlmTest.mockResolvedValue({
      backend: 'ollama',
      modelId: 'llama3.2',
      text: 'hello',
      runId: 'run-1',
      timings: { totalMs: 25, ttftMs: 10, chars: 5, charsPerSecond: 200 },
    });

    const res = await request(makeApp())
      .post('/api/local-llm/test/stream')
      .send({ backend: 'ollama', modelId: 'llama3.2', prompt: 'Say hello' });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.text.trim()).result.text).toBe('hello');
    expect(runLocalLlmTest).toHaveBeenCalledWith({
      backend: 'ollama',
      modelId: 'llama3.2',
      prompt: 'Say hello',
      systemPrompt: '',
      temperature: 0.3,
      maxTokens: 1000,
      timeoutMs: 300000,
      onToken: expect.any(Function),
      // Derived from res — lets a client disconnect tear down the upstream stream.
      signal: expect.any(AbortSignal),
    });
  });

  it('streams tokens then a terminal result frame as NDJSON', async () => {
    runLocalLlmTest.mockImplementation(async ({ onToken }) => {
      onToken('Hel');
      onToken('lo');
      return { backend: 'ollama', modelId: 'llama3.2', text: 'Hello', runId: 'run-1' };
    });

    const res = await request(makeApp())
      .post('/api/local-llm/test/stream')
      .send({ backend: 'ollama', modelId: 'llama3.2', prompt: 'Say hello' });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/x-ndjson/);
    const frames = res.text.trim().split('\n').map((l) => JSON.parse(l));
    expect(frames).toEqual([
      { type: 'token', delta: 'Hel', kind: 'content' },
      { type: 'token', delta: 'lo', kind: 'content' },
      { type: 'result', result: { backend: 'ollama', modelId: 'llama3.2', text: 'Hello', runId: 'run-1' } },
    ]);
  });

  it('tags reasoning tokens with kind:reasoning so the client can render them separately', async () => {
    runLocalLlmTest.mockImplementation(async ({ onToken }) => {
      onToken('thinking…', 'reasoning');
      onToken('Answer.', 'content');
      return { backend: 'ollama', modelId: 'deepseek-r1', text: 'Answer.', runId: 'run-2' };
    });

    const res = await request(makeApp())
      .post('/api/local-llm/test/stream')
      .send({ backend: 'ollama', modelId: 'deepseek-r1', prompt: 'Think then answer' });

    expect(res.status).toBe(200);
    const frames = res.text.trim().split('\n').map((l) => JSON.parse(l));
    expect(frames).toEqual([
      { type: 'token', delta: 'thinking…', kind: 'reasoning' },
      { type: 'token', delta: 'Answer.', kind: 'content' },
      { type: 'result', result: { backend: 'ollama', modelId: 'deepseek-r1', text: 'Answer.', runId: 'run-2' } },
    ]);
  });

  it('emits exactly one terminal result frame (no extra 500) when the run resolves an in-stream error', async () => {
    // A timed-out/aborted run resolves an { error, text } result rather than
    // throwing — the route must surface it as the single terminal frame.
    runLocalLlmTest.mockResolvedValue({
      backend: 'ollama', modelId: 'llama3.2', error: 'Timed out after 5000ms', text: 'partial',
    });

    const res = await request(makeApp())
      .post('/api/local-llm/test/stream')
      .send({ backend: 'ollama', modelId: 'llama3.2', prompt: 'Say hello' });

    expect(res.status).toBe(200);
    const frames = res.text.trim().split('\n').map((l) => JSON.parse(l));
    expect(frames).toEqual([
      { type: 'result', result: { backend: 'ollama', modelId: 'llama3.2', error: 'Timed out after 5000ms', text: 'partial' } },
    ]);
  });

  it('converts a pre-stream provider throw into a terminal error result frame (no 500 after headers)', async () => {
    runLocalLlmTest.mockRejectedValue(new Error('Local provider "ollama" is not configured'));

    const res = await request(makeApp())
      .post('/api/local-llm/test/stream')
      .send({ backend: 'ollama', modelId: 'llama3.2', prompt: 'Say hello' });

    expect(res.status).toBe(200); // headers flushed before the throw — never a JSON 500
    const frames = res.text.trim().split('\n').map((l) => JSON.parse(l));
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: 'result', result: { error: 'Local provider "ollama" is not configured', text: '' } });
  });

  it('compares models in the requested execution mode', async () => {
    compareLocalLlmModels.mockResolvedValue({
      mode: 'parallel',
      results: [
        { backend: 'ollama', modelId: 'a', text: 'A' },
        { backend: 'lmstudio', modelId: 'b', text: 'B' },
      ],
    });

    const targets = [
      { backend: 'ollama', modelId: 'a' },
      { backend: 'lmstudio', modelId: 'b' },
    ];
    const res = await request(makeApp())
      .post('/api/local-llm/compare')
      .send({ mode: 'parallel', targets, prompt: 'Compare this', options: { maxTokens: 64 } });

    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(2);
    expect(compareLocalLlmModels).toHaveBeenCalledWith({
      mode: 'parallel',
      targets,
      prompt: 'Compare this',
      options: {
        systemPrompt: '',
        temperature: 0.3,
        maxTokens: 64,
        timeoutMs: 300000,
      },
      signal: expect.any(AbortSignal),
    });
  });

  it('accepts an endpoint-runtime target, rejects an unknown backend, and keeps install/delete on the managed pair', async () => {
    compareLocalLlmModels.mockResolvedValue({ mode: 'round-robin', results: [] });
    const ok = await request(makeApp())
      .post('/api/local-llm/compare')
      .send({ prompt: 'p', targets: [{ backend: 'ollama', modelId: 'a' }, { backend: 'llama', modelId: 'dflash' }] });
    expect(ok.status).toBe(200);
    expect(compareLocalLlmModels.mock.calls.at(-1)[0].targets[1]).toEqual({ backend: 'llama', modelId: 'dflash' });

    const unknown = await request(makeApp())
      .post('/api/local-llm/compare')
      .send({ prompt: 'p', targets: [{ backend: 'nope', modelId: 'x' }] });
    expect(unknown.status).toBe(400);

    const install = await request(makeApp()).post('/api/local-llm/install').send({ backend: 'llama', modelId: 'dflash' });
    expect(install.status).toBe(400);
    const del = await request(makeApp()).post('/api/local-llm/delete').send({ backend: 'llama', modelId: 'dflash' });
    expect(del.status).toBe(400);
  });

  it('streams an mtplx test as token frames then a result, and a down daemon is an inline error result', async () => {
    runLocalLlmTest.mockImplementationOnce(async ({ onToken }) => {
      await onToken('Hi', 'content');
      return { backend: 'mtplx', modelId: 'm', text: 'Hi', timings: {} };
    });
    const up = await request(makeApp()).post('/api/local-llm/test/stream').send({ backend: 'mtplx', modelId: 'm', prompt: 'hi' });
    expect(up.status).toBe(200);
    expect(runLocalLlmTest.mock.calls.at(-1)[0]).toMatchObject({ backend: 'mtplx', modelId: 'm', prompt: 'hi' });
    const upFrames = up.text.trim().split('\n').map((l) => JSON.parse(l));
    expect(upFrames.map((f) => f.type)).toEqual(['token', 'result']);

    runLocalLlmTest.mockResolvedValueOnce({ backend: 'mtplx', modelId: 'm', error: 'fetch failed', text: '' });
    const down = await request(makeApp()).post('/api/local-llm/test/stream').send({ backend: 'mtplx', modelId: 'm', prompt: 'hi' });
    expect(down.status).toBe(200);
    expect(JSON.parse(down.text.trim())).toMatchObject({ type: 'result', result: { error: 'fetch failed' } });
  });

  it('lists the runtime models without running a generation', async () => {
    const runtimes = [{ id: 'llama', label: 'llama.cpp', models: [{ id: 'dflash' }], offline: false, error: null }];
    listEndpointRuntimeModels.mockResolvedValue(runtimes);
    const res = await request(makeApp()).get('/api/local-llm/runtime-models');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ runtimes });
    expect(runLocalLlmTest).not.toHaveBeenCalled();
    expect(compareLocalLlmModels).not.toHaveBeenCalled();
  });

  it('rejects empty prompts before running a model', async () => {
    const res = await request(makeApp())
      .post('/api/local-llm/test/stream')
      .send({ backend: 'ollama', modelId: 'llama3.2', prompt: '   ' });

    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers['content-type']).not.toMatch(/application\/x-ndjson/);
    expect(res.body).toMatchObject({ error: expect.any(String), code: 'VALIDATION_ERROR' });
    expect(runLocalLlmTest).not.toHaveBeenCalled();
  });

  it('limits comparisons to six targets', async () => {
    const targets = Array.from({ length: 7 }, (_, i) => ({ backend: 'ollama', modelId: `model-${i}` }));
    const res = await request(makeApp())
      .post('/api/local-llm/compare')
      .send({ targets, prompt: 'too many' });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: expect.any(String), code: 'VALIDATION_ERROR' });
    expect(compareLocalLlmModels).not.toHaveBeenCalled();
  });
});

describe('local LLM memory-management routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateModelObservation('loaded-models');
  });

  it('shares residency samples across socket viewers and fences the unload response', async () => {
    getLoadedModels.mockResolvedValue([{ id: 'example-model' }]);
    getLoadedLmStudioModels.mockResolvedValue([]);
    const first = new EventEmitter();
    const second = new EventEmitter();
    first.connected = second.connected = true;
    registerModelObservationSocket(first);
    registerModelObservationSocket(second);
    first.emit('loaded-models:subscribe');
    second.emit('loaded-models:subscribe');
    try {
      const app = makeApp();
      const [a, b] = await Promise.all([
        request(app).get('/api/local-llm/loaded'),
        request(app).get('/api/local-llm/loaded'),
      ]);
      expect(a.body.ollama).toEqual([{ id: 'example-model' }]);
      expect(b.body).toEqual(a.body);
      expect(getLoadedModels).toHaveBeenCalledTimes(1);
      expect(getLoadedLmStudioModels).toHaveBeenCalledTimes(1);
      unloadModel.mockImplementationOnce(async () => {
        getLoadedModels.mockResolvedValue([]);
        return { unloaded: true, model: 'example-model' };
      });
      await request(app).post('/api/local-llm/unload').send({ backend: 'ollama', modelId: 'example-model' });
      const after = await request(app).get('/api/local-llm/loaded');
      expect(after.body.ollama).toEqual([]);
    } finally {
      first.emit('disconnect');
      second.emit('disconnect');
    }
  });

  it('GET /loaded reports models both local backends currently have resident', async () => {
      // Mirror the real getLoadedModels() field set so the fixture documents the
      // pass-through contract and would catch any future field-stripping.
    const resident = { id: 'llama3.2', name: 'llama3.2', size: 4096, sizeVram: 4096, expiresAt: null };
    const lmStudioResident = { id: 'example/lmstudio', state: 'loaded' };
    getLoadedModels.mockResolvedValue([resident]);
    getLoadedLmStudioModels.mockResolvedValue([lmStudioResident]);

    const res = await request(makeApp()).get('/api/local-llm/loaded');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ollama: [resident], lmstudio: [lmStudioResident], sourceErrors: [], disabled: [] });
    expect(getLoadedModels).toHaveBeenCalledTimes(1);
    expect(getLoadedLmStudioModels).toHaveBeenCalledWith(true);
     });

  it('GET /loaded keeps a failed disabled backend in sourceErrors but names it disabled', async () => {
      // "Mark disabled" only silences the availability NAG — it is not evidence the
      // backend holds no memory. So /loaded must still probe a disabled backend AND
      // still surface its failed residency in sourceErrors (the panel's
      // "Free everything" guard keys off that), while separately naming it in
      // `disabled` so the banner can stay quiet about it.
    getSettings.mockResolvedValueOnce({ localLlm: { lmstudio: { disabled: true } } });
    getLmStudioResidencyError.mockReturnValueOnce('LM Studio is unavailable');
    getLoadedLmStudioModels.mockResolvedValue([{ id: 'example/lmstudio', state: 'loaded' }]);

    const res = await request(makeApp()).get('/api/local-llm/loaded');

    expect(res.status).toBe(200);
       // Residency is honored — the backend is still probed…
    expect(getLoadedLmStudioModels).toHaveBeenCalledWith(true);
    expect(res.body.lmstudio).toEqual([{ id: 'example/lmstudio', state: 'loaded' }]);
       // …and its failed probe keeps the "unknown residency" status sourceErrors so
       // "Free everything" can't claim it freed a model it never saw.
    expect(res.body.sourceErrors).toContain('lmstudio');
       // The disabled flag is the signal the panel uses to hold the banner.
    expect(res.body.disabled).toEqual(['lmstudio']);
    expect(getSettings).toHaveBeenCalled();
      });

  it('GET /loaded still reports an enabled backend whose residency probe fails', async () => {
      // An enabled backend that fails its residency probe surfaces in sourceErrors
      // and is NOT in `disabled`, so the panel both shows the nag and keeps its
      // "excluded from Free everything" guard.
    getSettings.mockResolvedValueOnce({});
    getLmStudioResidencyError.mockReturnValueOnce('LM Studio is unavailable');

    const res = await request(makeApp()).get('/api/local-llm/loaded');

    expect(res.status).toBe(200);
    expect(res.body.sourceErrors).toContain('lmstudio');
       // An enabled backend is not in the disabled list.
    expect(res.body.disabled).not.toContain('lmstudio');
    expect(getLoadedLmStudioModels).toHaveBeenCalledWith(true);
      });

  it('POST /unload evicts a resident model and echoes the service result', async () => {
    // Real unloadModel() success shape is { unloaded: true, model } — NOT modelId
    // (ollamaManager.js); the handler spreads it into the response verbatim.
    unloadModel.mockResolvedValue({ unloaded: true, model: 'llama3.2' });

    const res = await request(makeApp())
      .post('/api/local-llm/unload')
      .send({ backend: 'ollama', modelId: 'llama3.2' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, unloaded: true, model: 'llama3.2' });
    expect(unloadModel).toHaveBeenCalledWith('llama3.2');
  });

  it('POST /unload treats an already-evicted model as an idempotent 200 no-op', async () => {
    unloadModel.mockResolvedValue({ unloaded: false, reason: 'not loaded' });

    const res = await request(makeApp())
      .post('/api/local-llm/unload')
      .send({ backend: 'ollama', modelId: 'llama3.2' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, unloaded: false, reason: 'not loaded', modelId: 'llama3.2' });
  });

  it('POST /unload surfaces a genuine unload failure as 502', async () => {
    unloadModel.mockResolvedValue({ unloaded: false, reason: 'Ollama unreachable' });

    const res = await request(makeApp())
      .post('/api/local-llm/unload')
      .send({ backend: 'ollama', modelId: 'llama3.2' });

    expect(res.status).toBe(502);
    // Standard error envelope (errorHandler): message in `error`, machine code
    // derived from status, the modelId carried in `context` for diagnostics.
    expect(res.body.error).toBe('Ollama unreachable');
    expect(res.body.code).toBe('BAD_GATEWAY');
    expect(res.body.context).toEqual({ modelId: 'llama3.2' });
    expect(unloadModel).toHaveBeenCalledWith('llama3.2');
  });

  it('POST /unload refuses a non-ollama backend before calling the service', async () => {
    const res = await request(makeApp())
      .post('/api/local-llm/unload')
      .send({ backend: 'lmstudio', modelId: 'some-model' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(unloadModel).not.toHaveBeenCalled();
  });

  it('POST /unload rejects a flag-like modelId via Zod validation', async () => {
    const res = await request(makeApp())
      .post('/api/local-llm/unload')
      .send({ backend: 'ollama', modelId: '-rf' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(unloadModel).not.toHaveBeenCalled();
  });
});

describe('local LLM capability routes', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('GET /tool-use-models returns the service list under `models`', async () => {
    listToolUseModels.mockResolvedValueOnce([
      { providerId: 'ollama', backend: 'ollama', id: 'phi4-mini:latest', name: 'phi4-mini:latest', toolUse: true },
    ]);

    const res = await request(makeApp()).get('/api/local-llm/tool-use-models');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      models: [
        { providerId: 'ollama', backend: 'ollama', id: 'phi4-mini:latest', name: 'phi4-mini:latest', toolUse: true },
      ],
    });
    expect(listToolUseModels).toHaveBeenCalledTimes(1);
  });

  it('GET /tool-use-models is a distinct list from /vision-models', async () => {
    // The two endpoints answer different questions; folding tool-use rows into
    // /vision-models would break its "every row is vision-capable" contract,
    // which the LoRA caption picker lists verbatim.
    listVisionModels.mockResolvedValueOnce([
      { providerId: 'ollama', backend: 'ollama', id: 'qwen2.5-vl:7b', name: 'qwen2.5-vl:7b', vision: true },
    ]);
    listToolUseModels.mockResolvedValueOnce([
      { providerId: 'ollama', backend: 'ollama', id: 'phi4-mini:latest', name: 'phi4-mini:latest', toolUse: true },
    ]);
    const app = makeApp();

    const vision = await request(app).get('/api/local-llm/vision-models');
    const tools = await request(app).get('/api/local-llm/tool-use-models');

    expect(vision.body.models.map((m) => m.id)).toEqual(['qwen2.5-vl:7b']);
    expect(vision.body.defaultBackend).toBe('ollama');
    expect(tools.body.models.map((m) => m.id)).toEqual(['phi4-mini:latest']);
  });
});

describe('measured assessments wiring', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('folds measured evidence into the catalog fit badge', async () => {
    getMeasuredFits.mockResolvedValue({ 'example-model:14b': { fit: 'too-large', verdict: 'does-not-fit', stale: false } });
    const res = await request(makeApp()).get('/api/local-llm/catalog?backend=ollama');

    expect(res.status).toBe(200);
    expect(getMeasuredFits).toHaveBeenCalledWith('ollama');
    // The overlay runs against the SAME backend the listing was built for —
    // an LM Studio measurement must never decorate an Ollama card.
    expect(applyMeasuredFit).toHaveBeenCalledWith(res.body.models, {
      backend: 'ollama',
      measured: { 'example-model:14b': { fit: 'too-large', verdict: 'does-not-fit', stale: false } },
    });
  });

  it('still serves the catalog when the assessments store cannot be read', async () => {
    // A broken measurement file must not take the install picker down with it.
    getMeasuredFits.mockRejectedValueOnce(new Error('disk on fire'));
    const res = await request(makeApp()).get('/api/local-llm/catalog?backend=ollama');
    expect(res.status).toBe(200);
    expect(applyMeasuredFit).toHaveBeenCalledWith(expect.anything(), { backend: 'ollama', measured: {} });
  });

  it('forwards assessment progress to the shared localLlm:progress socket event', async () => {
    runAssessment.mockImplementationOnce(async ({ onProgress }) => {
      onProgress({ scope: 'assessment', backend: 'ollama', modelId: 'example-model:14b', event: 'start', sampleIndex: 1, sampleCount: 3 });
      return { verdict: 'fits' };
    });
    const app = makeApp();
    const res = await request(app)
      .post('/api/local-llm/assessments/run')
      .send({ backend: 'ollama', modelId: 'example-model:14b' });

    expect(res.status).toBe(200);
    expect(app.get('io').emit).toHaveBeenCalledWith('localLlm:progress', {
      scope: 'assessment', backend: 'ollama', modelId: 'example-model:14b', event: 'start', sampleIndex: 1, sampleCount: 3,
    });
  });

  it('POST /assessments/run returns 503 when an endpoint runtime is unconfigured', async () => {
    runAssessment.mockRejectedValueOnce(new ServerError('No endpoint is configured for the llama runtime', {
      status: 503,
      code: 'LOCAL_LLM_ENDPOINT_MISSING',
      context: { backend: 'llama' },
    }));

    const res = await request(makeApp())
      .post('/api/local-llm/assessments/run')
      .send({ backend: 'llama', modelId: 'example-model:7b' });

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'LOCAL_LLM_ENDPOINT_MISSING', context: { backend: 'llama' } });
  });

  it('POST /migrate returns 502 when a backend is unavailable', async () => {
    migrateBackend.mockResolvedValueOnce({ success: false, error: 'Source backend is unavailable' });

    const res = await request(makeApp()).post('/api/local-llm/migrate').send({ to: 'ollama' });

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: 'Source backend is unavailable', code: 'BAD_GATEWAY' });
  });

  it.each([
    ['ollama', 'qwen3.8:27b-mlx'],
    ['splash', 'inkling2-mini'],
    ['mkserve', 'thinkingmachines/Inkling-2-Mini'],
    ['mtplx', 'example/cached-inkling'],
  ])('runs the %s agent benchmark with a bounded timeout', async (backend, modelId) => {
    const res = await request(makeApp())
      .post('/api/local-llm/assessments/agent-benchmark')
      .send({ backend, modelId, timeoutMs: 120000 });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      backend, modelId, timeoutMs: 120000, completed: true,
    });
    expect(runOpenCodeAgentBenchmark).toHaveBeenCalledWith({
      backend, modelId, timeoutMs: 120000, onChange: expect.any(Function),
    });
  });

  it('pushes agent benchmark changes and serves the same status to a page opened later', async () => {
    const status = { active: { backend: 'ollama', modelId: 'example-coder:30b', cancelling: false }, lastResult: null };
    runOpenCodeAgentBenchmark.mockImplementationOnce(async ({ onChange }) => { onChange(status); return { completed: true }; });
    const app = makeApp();
    await request(app).post('/api/local-llm/assessments/agent-benchmark').send({ backend: 'ollama', modelId: 'example-coder:30b' });
    expect(app.get('io').emit).toHaveBeenCalledWith('localLlm:agent-benchmark:changed', status);

    getOpenCodeAgentBenchmarkStatus.mockReturnValueOnce(status);
    expect((await request(app).get('/api/local-llm/assessments/agent-benchmark')).body).toEqual(status);
  });

  it('returns the benchmark cancellation outcome', async () => {
    cancelOpenCodeAgentBenchmark.mockReturnValueOnce({ cancelled: true });
    const response = await request(makeApp()).post('/api/local-llm/assessments/agent-benchmark/cancel');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ cancelled: true });
    expect(cancelOpenCodeAgentBenchmark).toHaveBeenCalledOnce();
  });

  it('rejects an agent benchmark backend outside the configured local targets', async () => {
    const res = await request(makeApp())
      .post('/api/local-llm/assessments/agent-benchmark')
      .send({ backend: 'vllm', modelId: 'qwen3.8-27b-dflash2' });

    expect(res.status).toBe(400);
    expect(runOpenCodeAgentBenchmark).not.toHaveBeenCalled();
  });

  // The sweep is the overnight path: it must return as soon as the queue exists,
  // because the run outlives the request that started it.
  it('POST /assessments/sweep starts a queue and returns its snapshot', async () => {
    const res = await request(makeApp())
      .post('/api/local-llm/assessments/sweep')
      .send({ scope: 'all' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'running', total: 3 });
    expect(startSweep).toHaveBeenCalledWith(expect.objectContaining({ scope: 'all' }));
  });

  it('POST /assessments/sweep defaults to the unmeasured scope', async () => {
    const res = await request(makeApp()).post('/api/local-llm/assessments/sweep').send({});
    expect(res.status).toBe(200);
    expect(startSweep).toHaveBeenCalledWith(expect.objectContaining({ scope: 'unmeasured' }));
  });

  it('POST /assessments/sweep rejects an unknown scope rather than silently narrowing it', async () => {
    const res = await request(makeApp())
      .post('/api/local-llm/assessments/sweep')
      .send({ scope: 'everything-please' });

    expect(res.status).toBe(400);
    expect(startSweep).not.toHaveBeenCalled();
  });

  // A refused start has to be visible: a 200 with no queue behind it would leave
  // the page waiting on progress that never comes.
  it('POST /assessments/sweep 409s when the service refuses to start', async () => {
    startSweep.mockResolvedValueOnce({ status: 'running', rejected: 'a sweep is already running' });
    const res = await request(makeApp()).post('/api/local-llm/assessments/sweep').send({ scope: 'all' });
    expect(res.status).toBe(409);
  });

  // Only the model list and run count travel: the rest of the profile is server-fixed so the gate's count is what runs.
  it('POST /assessments/benchmark queues exactly the picked models on the sweep queue', async () => {
    startSweep.mockResolvedValueOnce({ status: 'running', mode: 'benchmark', total: 2 });
    const models = [{ backend: 'ollama', modelId: 'example-mlx' }, { backend: 'mtplx', modelId: 'example-mtp' }];
    const res = await request(makeApp()).post('/api/local-llm/assessments/benchmark').send({ models, contextTokens: [131072] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ mode: 'benchmark', total: 2 });
    expect(startSweep).toHaveBeenCalledWith(expect.objectContaining({ models }));
    expect(startSweep.mock.calls[0][0]).not.toHaveProperty('contextTokens');
  });

  it('POST /assessments/benchmark forwards an offered run count and refuses any other', async () => {
    startSweep.mockResolvedValueOnce({ status: 'running', mode: 'benchmark', total: 2 });
    const models = [{ backend: 'ollama', modelId: 'example-mlx' }, { backend: 'mtplx', modelId: 'example-mtp' }];
    expect((await request(makeApp()).post('/api/local-llm/assessments/benchmark').send({ models, runs: 10 })).status).toBe(200);
    expect(startSweep).toHaveBeenCalledWith(expect.objectContaining({ models, benchmarkRuns: 10 }));
    expect((await request(makeApp()).post('/api/local-llm/assessments/benchmark').send({ models, runs: 50 })).status).toBe(400);
    expect(startSweep).toHaveBeenCalledTimes(1);
  });

  it('POST /assessments/benchmark refuses one model, a duplicate pick, or a service refusal', async () => {
    const one = [{ backend: 'ollama', modelId: 'example-mlx' }];
    expect((await request(makeApp()).post('/api/local-llm/assessments/benchmark').send({ models: one })).status).toBe(400);
    expect((await request(makeApp()).post('/api/local-llm/assessments/benchmark').send({ models: [...one, ...one] })).status).toBe(400);
    expect(startSweep).not.toHaveBeenCalled();
    startSweep.mockResolvedValueOnce({ status: 'idle', rejected: 'example-mtp is not installed on mtplx' });
    const refused = await request(makeApp()).post('/api/local-llm/assessments/benchmark')
      .send({ models: [...one, { backend: 'mtplx', modelId: 'example-mtp' }] });
    expect(refused.status).toBe(409);
  });

  it('forwards sweep progress and public queue snapshots to their socket events', async () => {
    startSweep.mockImplementationOnce(async ({ onProgress, onChange }) => {
      onProgress({ scope: 'assessment-sweep', event: 'start', total: 2, completed: 0 });
      onChange({ status: 'running', settled: false, total: 2, completed: 0, results: [], cancelRequested: false });
      return { status: 'running', total: 2, completed: 0 };
    });
    const app = makeApp();
    await request(app).post('/api/local-llm/assessments/sweep').send({ scope: 'unmeasured' });

    expect(app.get('io').emit).toHaveBeenCalledWith('localLlm:progress', {
      scope: 'assessment-sweep', event: 'start', total: 2, completed: 0,
    });
    expect(app.get('io').emit).toHaveBeenCalledWith('localLlm:sweep:changed', {
      status: 'running', settled: false, total: 2, completed: 0, results: [], cancelRequested: false,
    });
  });

  // `tunings` is the ASK, not the grid — the service decides which knob sets a
  // "tuning sweep of this model" means. A client that could post the grid could
  // ask for an arbitrary batch of provider calls.
  // The service's refusals ride the existing rejected → 409 path rather than a
  // second, hand-rolled one in the handler.
  it('POST /assessments/sweep 409s when the service refuses the tuning grid', async () => {
    startSweep.mockResolvedValueOnce({ status: 'idle', rejected: 'mtplx has no tuning knobs PortOS can sweep' });
    const res = await request(makeApp())
      .post('/api/local-llm/assessments/sweep')
      .send({ backend: 'mtplx', modelId: 'example-model', tunings: true });

    expect(res.status).toBe(409);
  });

  // Half a model reference would fall through to the scope and measure every
  // installed model — hours of work nobody asked for.
  it('POST /assessments/sweep rejects a backend with no modelId', async () => {
    const res = await request(makeApp())
      .post('/api/local-llm/assessments/sweep')
      .send({ backend: 'llama', tunings: true });

    expect(res.status).toBe(400);
    expect(startSweep).not.toHaveBeenCalled();
  });

  // No wire knob shrinks the grid: the consent gate names its count from the
  // report's grid, so a request that could shrink it would run a different
  // number than the user agreed to.
  it('POST /assessments/sweep rejects an attempt to size the grid from the wire', async () => {
    const res = await request(makeApp())
      .post('/api/local-llm/assessments/sweep')
      .send({ backend: 'llama', modelId: 'example-model.gguf', tunings: true, maxVariants: 2 });

    expect(res.status).toBe(200);
    expect(startSweep.mock.calls[0][0].maxVariants).toBeUndefined();
  });

  it('POST /assessments/sweep leaves a plain model sweep untuned', async () => {
    await request(makeApp()).post('/api/local-llm/assessments/sweep').send({ scope: 'all' });
    expect(startSweep.mock.calls[0][0].tunings).toBe(false);
  });

  it('GET /assessments/sweep reports the queue without touching a provider', async () => {
    const res = await request(makeApp()).get('/api/local-llm/assessments/sweep');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'idle' });
    expect(getSweepStatus).toHaveBeenCalled();
    expect(startSweep).not.toHaveBeenCalled();
  });

  it('POST /assessments/sweep/cancel stops the queue', async () => {
    const res = await request(makeApp()).post('/api/local-llm/assessments/sweep/cancel');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'cancelled', completed: 1 });
    expect(cancelSweep).toHaveBeenCalled();
  });
});

describe('local LLM aggregator assembly', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateModelObservation('loaded-models');
  });

  it('mounts localLlmRuntimes and invalidates model observations on child-router mutations', async () => {
    getLoadedModels.mockResolvedValue([{ id: 'before-model' }]);
    getLoadedLmStudioModels.mockResolvedValue([]);
    const viewer = new EventEmitter();
    viewer.connected = true;
    registerModelObservationSocket(viewer);
    viewer.emit('loaded-models:subscribe');
    try {
      const app = makeApp();
      const before = await request(app).get('/api/local-llm/loaded');
      expect(before.status).toBe(200);
      expect(before.body.ollama).toEqual([{ id: 'before-model' }]);
      expect(getLoadedModels).toHaveBeenCalledTimes(1);

      const read = await request(app).get('/api/local-llm/__runtimes-smoke');
      expect(read.status).toBe(200);
      expect(read.body).toEqual({ ok: true });
      expect(getLoadedModels).toHaveBeenCalledTimes(1);

      getLoadedModels.mockResolvedValue([]);
      const mutated = await request(app).post('/api/local-llm/__runtimes-smoke').send({});
      expect(mutated.status).toBe(200);
      expect(mutated.body).toEqual({ ok: true });

      const after = await request(app).get('/api/local-llm/loaded');
      expect(after.status).toBe(200);
      expect(after.body.ollama).toEqual([]);
      expect(getLoadedModels.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      viewer.emit('disconnect');
    }
  });
});

describe('Jev integration policies', () => {
  it('resolves inherited modes and changes only scorer fields, preserving other policies', async () => {
    let persisted = { unrelated: true, untrustedContent: {
      defaults: { jevMode: 'prefer', classifierMode: 'required' },
      sources: { messages: { jevMode: 'only' }, email: { model: 'example-model' },
        'github-issue': { providerId: 'example-provider', jevMinMargin: 0.4 } },
    } };
    readSettingsStrict.mockImplementation(async () => ({ corrupt: false, settings: persisted }));
    updateSettingsWith.mockImplementation(async mutate => (persisted = mutate(persisted)));
    const app = makeApp();
    const before = await request(app).get('/api/local-llm/jev/policy');
    expect(before.body.sources.email.jevMode).toBe('only');
    expect(before.body.sources['github-issue']).toEqual({ jevMode: 'prefer', jevMinMargin: 0.4 });
    // GitHub notification sorting is listed with the mode it inherits, and its own mode can be set.
    expect(before.body.sources['github-notification']).toEqual({ jevMode: 'prefer', jevMinMargin: null });
    const sorting = await request(app).put('/api/local-llm/jev/policy').send({ sources: { 'github-notification': { jevMode: 'only' } } });
    expect(sorting.status).toBe(200);
    expect(sorting.body.sources['github-notification'].jevMode).toBe('only');
    expect(sorting.body.sources['github-issue']).toEqual({ jevMode: 'prefer', jevMinMargin: 0.4 });
    const changed = await request(app).put('/api/local-llm/jev/policy').send({
      sources: { email: { jevMode: 'disabled' } }, scopeAdherenceEnabled: false,
    });
    expect(changed.status).toBe(200);
    expect(changed.body.scopeAdherenceEnabled).toBe(false);
    expect(changed.body.sources.email.jevMode).toBe('disabled');
    expect(persisted.untrustedContent.sources.email.model).toBe('example-model');
    expect(persisted.untrustedContent.sources['github-issue'].providerId).toBe('example-provider');
    expect(persisted.unrelated).toBe(true);
    const invalid = await request(app).put('/api/local-llm/jev/policy').send({ sources: { email: { classifierMode: 'optional' } } });
    expect(invalid.status).toBe(400);
  });

  it('reports each own-text decision in shadow until its mode is set, and stores each mode beside the engine pin', async () => {
    let persisted = { untrustedContent: { scopeAdherenceEnabled: false }, decisionClassifiers: { engine: 'jev' } };
    readSettingsStrict.mockImplementation(async () => ({ corrupt: false, settings: persisted }));
    updateSettingsWith.mockImplementation(async mutate => (persisted = mutate(persisted)));
    const app = makeApp();
    expect((await request(app).get('/api/local-llm/jev/policy')).body.decisionModes)
      .toEqual({ 'brain-destination': 'shadow', 'importer-content-type': 'shadow', 'agent-failure-class': 'shadow', 'post-item-validity': 'shadow' });

    const changed = await request(app).put('/api/local-llm/jev/policy').send({ decisionModes: { 'importer-content-type': 'prefer' } });
    expect(changed.status).toBe(200);
    // One decision's mode is set; the other stays in shadow.
    expect(changed.body.decisionModes).toEqual({ 'brain-destination': 'shadow', 'importer-content-type': 'prefer', 'agent-failure-class': 'shadow', 'post-item-validity': 'shadow' });
    expect(persisted.decisionClassifiers).toEqual({ engine: 'jev', modes: { 'importer-content-type': 'prefer' } });
    expect(persisted.untrustedContent.scopeAdherenceEnabled).toBe(false);

    const brain = await request(app).put('/api/local-llm/jev/policy').send({ decisionModes: { 'brain-destination': 'prefer' } });
    expect(brain.body.decisionModes).toEqual({ 'brain-destination': 'prefer', 'importer-content-type': 'prefer', 'agent-failure-class': 'shadow', 'post-item-validity': 'shadow' });
    const stored = { engine: 'jev', modes: { 'importer-content-type': 'prefer', 'brain-destination': 'prefer' } };
    expect(persisted.decisionClassifiers).toEqual(stored);

    // A patch that names no mode leaves the stored ones alone.
    await request(app).put('/api/local-llm/jev/policy').send({ scopeAdherenceEnabled: true });
    expect(persisted.decisionClassifiers).toEqual(stored);

    // The public-action signal is measured only: it has no mode to set.
    for (const decisionModes of [{ 'importer-content-type': 'only' }, { 'brain-destination': 'only' }, { 'agent-failure-class': 'off' }, { 'scope-adherence': 'prefer' }, { 'message-triage': 'prefer' }, { 'task-acts-in-public': 'prefer' }]) {
      const invalid = await request(app).put('/api/local-llm/jev/policy').send({ decisionModes });
      expect(invalid.status, JSON.stringify(decisionModes)).toBe(400);
    }
    expect(persisted.decisionClassifiers).toEqual(stored);
  });
});


describe('local LLM default switching', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns the actionable conflict to the client and never emits completion', async () => {
    const error = 'LLM_BACKEND is exported as ollama. Change or unset that environment override and restart PortOS before setting lmstudio as the default.';
    switchBackend.mockResolvedValue({ success: false, code: 'BACKEND_OVERRIDE_CONFLICT', error });
    const app = makeApp();
    const res = await request(app).post('/api/local-llm/switch').send({ to: 'lmstudio' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(error);
    const progress = app.get('io').emit.mock.calls;
    expect(progress.some(([, payload]) => payload.event === 'complete')).toBe(false);
    expect(progress.some(([, payload]) => payload.event === 'error' && payload.message === error)).toBe(true);
  });

  it('returns 502 with the existing error envelope when a switch fails', async () => {
    const error = 'Backend unavailable';
    switchBackend.mockResolvedValue({ success: false, error });

    const res = await request(makeApp()).post('/api/local-llm/switch').send({ to: 'lmstudio' });

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error, code: 'INTERNAL_ERROR' });
  });

  it('returns a successful default change and emits completion', async () => {
    switchBackend.mockResolvedValue({ success: true, backend: 'lmstudio' });
    const app = makeApp();
    const res = await request(app).post('/api/local-llm/switch').send({ to: 'lmstudio' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, backend: 'lmstudio' });
    expect(app.get('io').emit.mock.calls.some(([, payload]) => payload.event === 'complete')).toBe(true);
  });
});

describe('local LLM catalog and loaded query validation', () => {
  it('GET /catalog 400s on a repeated backend key and never lists models', async () => {
    listModels.mockClear();
    const res = await request(makeApp()).get('/api/local-llm/catalog?backend=ollama&backend=lmstudio');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(listModels).not.toHaveBeenCalled();
  });

  it.each([
    ['backend=invalid'],
    ['backend=ollama&variants=yes'],
    [`backend=ollama&q=${'x'.repeat(161)}`],
  ])('GET /catalog rejects invalid query %s before listing models', async (query) => {
    listModels.mockClear();
    const res = await request(makeApp()).get(`/api/local-llm/catalog?${query}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(listModels).not.toHaveBeenCalled();
  });

  it('GET /loaded 400s on a repeated fresh key and never reads residency', async () => {
    getLoadedModels.mockClear();
    const res = await request(makeApp()).get('/api/local-llm/loaded?fresh=1&fresh=0');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(getLoadedModels).not.toHaveBeenCalled();
  });
});

describe('local LLM setup and context reads', () => {
  it('returns the checklist when local Persistent Mind setup is inapplicable', async () => {
    const checklist = { applicable: false, recommendation: null, ready: false, steps: [{ id: 'recommendation', status: 'skipped' }] };
    describeLocalPersistentMindSetup.mockResolvedValueOnce(checklist);

    const response = await request(makeApp()).get('/api/local-llm/persistent-mind-setup');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(checklist);
  });

  it('returns the installed model context recommendations', async () => {
    const context = { plans: [{ modelId: 'example-model', recommended: 8192 }], cacheType: 'q8_0' };
    listContextPlans.mockResolvedValueOnce(context);

    const response = await request(makeApp()).get('/api/local-llm/context-plans');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(context);
  });
});

describe('local LLM service and upgrade routes', () => {
  const progressEvents = (app) => app.get('io').emit.mock.calls
    .filter(([topic]) => topic === 'localLlm:progress')
    .map(([, payload]) => payload.event);

  describe.each([
    ['ollama-service', controlOllamaServer, 'enable', 'restart'],
    ['lmstudio-service', controlLmStudioServer, 'stop', 'enable'],
  ])('POST /%s', (path, control, action, invalidAction) => {
    beforeEach(() => control.mockReset());

    it('validates the action before invoking the service or emitting progress', async () => {
      const app = makeApp();
      const response = await request(app).post(`/api/local-llm/${path}`).send({ action: invalidAction });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(control).not.toHaveBeenCalled();
      expect(progressEvents(app)).toEqual([]);
    });

    it('passes a supported action through and emits terminal completion', async () => {
      const app = makeApp();
      const result = { success: true };
      control.mockResolvedValueOnce(result);

      const response = await request(app).post(`/api/local-llm/${path}`).send({ action });

      expect(response.status).toBe(200);
      expect(response.body).toEqual(result);
      expect(control).toHaveBeenCalledExactlyOnceWith(action);
      expect(progressEvents(app)).toEqual(['start', 'complete']);
    });

    it('returns a service failure and emits a terminal error', async () => {
      const app = makeApp();
      const error = 'Service unavailable';
      control.mockResolvedValueOnce({ success: false, error });

      const response = await request(app).post(`/api/local-llm/${path}`).send({ action });

      expect(response.status).toBe(502);
      expect(response.body.error).toBe(error);
      expect(progressEvents(app)).toEqual(['start', 'error']);
    });
  });

  it('restores buffered Ollama output only for an operator session', async () => {
    const { getStatus } = await import('../services/localLlm.js');
    const job = { id: 'ollama-job', lines: [{ message: 'Downloading Ollama' }] };
    const status = { ollama: { available: true, job, lastJob: job } };
    getStatus.mockResolvedValueOnce(status).mockResolvedValueOnce(status);
    const auth = { enabled: true, authenticated: true };
    const operator = await request(makeApp({ ...auth, method: 'session' })).get('/api/local-llm/status');
    const peer = await request(makeApp({ ...auth, method: 'peer' })).get('/api/local-llm/status');
    expect(operator.body.ollama).toMatchObject({ job, lastJob: job });
    expect(peer.body.ollama).toMatchObject({
      available: true, job: { id: job.id, lines: [] }, lastJob: { id: job.id, lines: [] },
    });
  });

  it('accepts an Ollama upgrade while it is still running and broadcasts completion', async () => {
    const app = makeApp();
    const { promise, resolve } = Promise.withResolvers();
    const run = vi.fn((progress) => {
      progress({ event: 'start', message: 'Downloading update' });
      return promise;
    });
    prepareBackendUpgrade.mockImplementation(async () => ({
      ...acquireSoftwareJob('ollama', { label: 'An Ollama upgrade' }),
      run,
    }));

    const response = await request(app).post('/api/local-llm/upgrade-backend').send({ backend: 'ollama', acknowledgeBusy: true });
    expect(response.status).toBe(202);
    const { jobId } = response.body;
    expect(response.body).toEqual({ started: true, jobId: expect.any(String) });
    expect(prepareBackendUpgrade).toHaveBeenCalledWith('ollama', { acknowledgeBusy: true });
    await vi.waitFor(() => expect(run).toHaveBeenCalledExactlyOnceWith(expect.any(Function)));
    expect(app.get('io').emit).toHaveBeenCalledWith('localLlm:progress', expect.objectContaining({
      jobId, kind: 'ollama-upgrade', event: 'progress', message: 'Downloading update',
    }));
    const collision = await request(app).post('/api/local-llm/upgrade-backend').send({ backend: 'ollama' });
    expect(collision.status).toBe(409);
    expect(collision.body).toMatchObject({ code: 'SOFTWARE_JOB_BUSY', context: { job: { id: 'ollama' } } });
    resolve({ success: true, before: '0.10.1', after: '0.10.2', note: 'Version updated' });
    await vi.waitFor(() => expect(app.get('io').emit).toHaveBeenCalledWith('localLlm:progress', expect.objectContaining({
      jobId, kind: 'ollama-upgrade', event: 'complete', message: 'Ollama upgraded — Version updated',
    })));
    expect((await listSoftwareMaintenanceHistory()).runs).toContainEqual(expect.objectContaining({
      component: 'Ollama', kind: 'ollama-upgrade', before: '0.10.1', after: '0.10.2', error: null,
    }));
    prepareBackendUpgrade.mockReset();
  });

  it('returns 502 on upgrade failure and never emits completion', async () => {
    const app = makeApp();
    const error = 'Upgrade unavailable';
    upgradeBackend.mockResolvedValueOnce({ success: false, error });

    const response = await request(app).post('/api/local-llm/upgrade-backend').send({ backend: 'lmstudio' });

    expect(response.status).toBe(502);
    expect(response.body.error).toBe(error);
    expect(progressEvents(app)).toEqual(['error']);
  });
});

describe('Hugging Face catalog search', () => {
  beforeEach(() => searchHuggingFaceModels.mockClear());

  it('validates the query before searching', async () => {
    const response = await request(makeApp()).get('/api/local-llm/huggingface-search?backend=lmstudio&limit=31');

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(searchHuggingFaceModels).not.toHaveBeenCalled();
  });

  it('passes the installed LM Studio quantization and the numeric limit to search', async () => {
    const id = 'example-org/model-GGUF';
    const models = [{ id }];
    listModels.mockResolvedValueOnce([{ id, quantization: 'Q4_K_M' }]);
    searchHuggingFaceModels.mockResolvedValueOnce(models);

    const response = await request(makeApp()).get('/api/local-llm/huggingface-search?backend=lmstudio&q=example&limit=7');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ backend: 'lmstudio', source: 'huggingface', models });
    expect(searchHuggingFaceModels).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      backend: 'lmstudio', query: 'example', category: 'all', limit: 7, installedIds: [`${id}@Q4_K_M`],
    }));
  });
});

describe('JEV head training cancellation', () => {
  it('acknowledges a cancellation and reports it on the original training request', async () => {
    const result = { ok: false, cancelled: true, code: 'jev-head-training-cancelled' };
    const { promise: started, resolve: markStarted } = Promise.withResolvers();
    const { promise: finished, resolve: finishTraining } = Promise.withResolvers();
    trainScopeAdherenceHead.mockImplementationOnce(() => {
      markStarted();
      return finished;
    });
    cancelJevTraining.mockImplementationOnce(() => {
      finishTraining(result);
      return { cancelled: true };
    });

    const app = makeApp();
    const training = request(app).post('/api/local-llm/jev/heads/train').send({}).then(response => response);
    await started;
    const cancelled = await request(app).post('/api/local-llm/jev/heads/train/cancel');
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toEqual({ cancelled: true });
    const response = await training;
    expect(response.status).toBe(200);
    expect(response.body).toEqual(result);
  });
});

describe('JEV head training refusals', () => {
  const train = () => request(makeApp()).post('/api/local-llm/jev/heads/train').send({});

  it.each([
    ['jev-head-runtime-unavailable', 503, /must be installed and ready/],
    ['jev-corpus-no-clauses', 422, /no clauses to train against/],
    ['jev-corpus-too-small', 422, /too little merged history/],
    ['jev-corpus-gold-too-small', 422, /held-out check set is too small/],
    ['jev-corpus-split-overlap', 422, /both the training and the held-out set/],
    ['jev-head-revision-mismatch', 422, /different .* model revision .* not saved/],
    ['jev-head-invalid', 422, /failed its structure checks/],
    ['jev-head-too-large', 422, /larger than PortOS will load/],
  ])('answers the %s refusal as a %i with an actionable message and its code', async (code, status, message) => {
    trainScopeAdherenceHead.mockResolvedValueOnce({ ok: false, code });
    const res = await train();
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ code, error: expect.stringMatching(message) });
    expect(res.body.error).not.toMatch(/[/\\]/);
  });

  it.each([
    ['jev-corpus-forge-unavailable', /could not be read for its history/],
    ['jev-head-training-failed', /Training a project head failed/],
    ['jev-some-future-code', /^Training a project head failed\.$/],
  ])('keeps %s a 502 fault with a readable message', async (code, message) => {
    trainScopeAdherenceHead.mockResolvedValueOnce({ ok: false, code });
    const res = await train();
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code, error: expect.stringMatching(message) });
  });

  it('defaults a refusal with no code to the training fault', async () => {
    trainScopeAdherenceHead.mockResolvedValueOnce({ ok: false });
    const res = await train();
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('jev-head-training-failed');
  });
});

describe('JEV head adoption', () => {
  const decisionId = 'issue-comment-reply';
  const adopt = (decision) => request(makeApp()).post('/api/local-llm/jev/heads/adopt').send({ decisionId: decision });

  beforeEach(() => adoptJevHead.mockReset());

  it('rejects unknown decisions before invoking the head store', async () => {
    const response = await adopt('unknown-decision');

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(adoptJevHead).not.toHaveBeenCalled();
  });

  it('surfaces the adoption gate refusal', async () => {
    const code = 'jev-head-revision-mismatch';
    adoptJevHead.mockResolvedValueOnce({ ok: false, code });

    const response = await adopt(decisionId);

    expect(response.status).toBe(400);
    expect(response.body.code).toBe(code);
    expect(adoptJevHead).toHaveBeenCalledExactlyOnceWith(decisionId);
  });

  it('returns only the adopted decision and its metrics', async () => {
    const metrics = { macroF1: 0.9 };
    adoptJevHead.mockResolvedValueOnce({ ok: true, head: { metrics, weights: [0.5] } });

    const response = await adopt(decisionId);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ adopted: true, decisionId, metrics });
    expect(adoptJevHead).toHaveBeenCalledExactlyOnceWith(decisionId);
  });
});
