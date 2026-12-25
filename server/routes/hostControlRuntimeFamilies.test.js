import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-runtime-authority-') }));
afterAll(cleanupTempDataRoots);

// Browser, harness and local-runtime writes are plain writes under the
// default-deny gate (#16018, #8798); the principal matrix lives in
// services/authGate.test.js. Real routes and schemas run with every
// runtime/store boundary doubled.
const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(), isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/modelScan.js', () => ({ listModelScans: vi.fn(async () => []), getModelScan: vi.fn(async () => null), scanHfModel: vi.fn(), scanInBackground: vi.fn() }));
vi.mock('../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({})),
  readSettingsStrict: vi.fn(async () => ({ settings: {} })),
  updateSettingsWith: vi.fn(async update => update({})),
}));
vi.mock('../services/browserService.js', () => ({
  updateConfig: vi.fn(async body => body),
  launchBrowser: vi.fn(async () => ({ running: true })),
}));
vi.mock('../services/browserStatus.js', () => ({ getBrowserStatusSnapshot: vi.fn() }));
vi.mock('../services/harnessActionStream.js', () => ({
  streamHarnessAction: vi.fn(async (_req, res) => res.json({ success: true })),
}));
vi.mock('../services/harnesses.js', () => ({
  listHarnesses: vi.fn(async () => []), refreshHarnessModels: vi.fn(),
}));
vi.mock('../services/modelObservation.js', () => ({
  observeModelMutations: () => (_req, _res, next) => next(),
  observeModelResource: (_key, read) => ({ read }),
}));
vi.mock('../services/llamaServerManager.js', () => ({
  getLlamaServerStatus: vi.fn(),
  getLlamaServerUpdateStatus: vi.fn(),
  startLlamaServer: vi.fn(),
  stopLlamaServer: vi.fn(),
  installLlamaServer: vi.fn(),
  waitForLlamaServerReady: vi.fn(),
  upgradeLlamaServer: vi.fn(),
}));
vi.mock('../services/mtplxServerManager.js', () => ({
  MTPLX_APP: 'example-runtime',
  getMtplxServerStatus: vi.fn(),
  startMtplxServer: vi.fn(),
  stopMtplxServer: vi.fn(),
  installMtplx: vi.fn(),
  waitForMtplxReady: vi.fn(),
  uninstallMtplx: vi.fn(),
}));
vi.mock('../services/slotstreamServerManager.js', () => ({
  SLOTSTREAM_APP: 'example-runtime',
  getSlotstreamServerStatus: vi.fn(),
  startSlotstreamServer: vi.fn(),
  stopSlotstreamServer: vi.fn(),
  installSlotstream: vi.fn(),
  uninstallSlotstream: vi.fn(),
  waitForSlotstreamReady: vi.fn(),
}));
vi.mock('../services/splashRuntimeStatus.js', () => ({
  getSplashRuntimeStatus: vi.fn(),
}));
vi.mock('../services/splashServerManager.js', () => ({
  getSplashCompanionStatus: vi.fn(),
  prepareSplashCompanion: vi.fn(),
  startSplashCompanion: vi.fn(),
  stopSplashCompanion: vi.fn(),
  installSplashRuntime: vi.fn(),
  upgradeSplashRuntime: vi.fn(),
  saveSplashContextWindow: vi.fn(),
  saveSplashCacheDisk: vi.fn(),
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
vi.mock('../services/slotstreamModelManager.js', () => ({
  cancelSlotstreamModelDownload: vi.fn(),
  downloadSlotstreamModel: vi.fn(),
  removeSlotstreamModel: vi.fn(),
  previewSlotstreamDownload: vi.fn(),
}));
vi.mock('../services/mtplxModelManager.js', () => ({
  searchMtplxCatalog: vi.fn(),
  pullMtplxModel: vi.fn(),
  cancelMtplxModelPull: vi.fn(),
  previewMtplxPull: vi.fn(),
  removeMtplxModel: vi.fn(),
}));
vi.mock('../services/pm2.js', () => ({
  saveProcessList: vi.fn(),
}));
vi.mock('../services/specDecodeModels.js', () => ({
  getSpecDecodePresetStatus: vi.fn(),
  downloadSpecDecodeModel: vi.fn(),
  previewSpecDecodeDownload: vi.fn(),
  cancelSpecDecodeModelDownload: vi.fn(),
  removeSpecDecodeModel: vi.fn(),
}));
vi.mock('../services/provider/providerReadiness.js', () => ({
  resetProviderReadinessCache: vi.fn(),
}));
vi.mock('../services/huggingFaceCatalog.js', () => ({
  searchHuggingFaceModels: vi.fn(),
  enrichCatalogWithVariants: vi.fn(),
  applyMeasuredFit: vi.fn(),
}));
vi.mock('../services/localModelAssessmentStore.js', () => ({
  getMeasuredFits: vi.fn(),
}));
vi.mock('../services/localLlm.js', () => ({
  getBackend: vi.fn(() => 'ollama'),
  getStatus: vi.fn(),
  listModels: vi.fn(),
  listVisionModels: vi.fn(),
  listVisionDisabledProviderIds: vi.fn(async () => []),
  listToolUseModels: vi.fn(),
  installModel: vi.fn(),
  previewInstallModel: vi.fn(),
  deleteModel: vi.fn(),
  switchBackend: vi.fn(),
  migrateBackend: vi.fn(),
  installBackend: vi.fn(),
  upgradeBackend: vi.fn(),
  controlOllamaServer: vi.fn(),
  describeInstallProgress: vi.fn(),
}));
vi.mock('../services/modelAbuseGuard.js', () => ({
  getModelAbuseGuardStatus: vi.fn(),
  installModelAbuseGuard: vi.fn(),
  cancelModelAbuseGuardInstall: vi.fn(),
}));
vi.mock('../services/jev.js', () => ({
  cancelJevInstall: vi.fn(),
  decide: vi.fn(),
  getJevStatus: vi.fn(),
  installJev: vi.fn(),
  stopJevSidecar: vi.fn(),
}));
vi.mock('../services/modelAbuseGuardCandidate.js', () => ({
  getModelAbuseGuardCandidateStatus: vi.fn(async () => ({ ready: false })),
  installModelAbuseGuardCandidate: vi.fn(async () => ({ ok: true })),
  cancelModelAbuseGuardCandidateInstall: vi.fn(() => false),
  removeModelAbuseGuardCandidate: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../services/modelAbuseGuardShadow.js', () => ({ readModelAbuseGuardShadowStats: vi.fn(async () => ({ sources: [] })) }));
vi.mock('../services/voice/conversationalGemmaAccess.js', () => ({
  checkConversationalGemmaAccess: vi.fn(async () => ({ status: 'ready' })),
}));
vi.mock('../services/voice/conversationalGemmaSetup.js', () => ({
  getConversationalGemmaSetupStatus: vi.fn(async () => ({ state: 'idle' })),
  startConversationalGemmaSetup: vi.fn(async () => ({ state: 'running' })),
  cancelConversationalGemmaSetup: vi.fn(async () => ({ state: 'cancelled' })),
}));
vi.mock('../services/layaMlxWorker.js', () => ({
  stopLayaWorker: vi.fn(() => true),
}));
vi.mock('../services/jevTraining.js', () => ({
  cancelJevTraining: vi.fn(() => ({ cancelled: true })),
}));
vi.mock('../services/embeddingHeadTraining.js', () => ({
  trainEmbeddingHead: vi.fn(async () => ({ ok: true })),
  cancelEmbeddingHeadTraining: vi.fn(() => ({ cancelled: true })),
}));
vi.mock('../services/embeddingHeads.js', () => ({
  adoptEmbeddingHead: vi.fn(async () => ({ ok: true, head: { metrics: {} } })),
  discardEmbeddingHead: vi.fn(async () => ({ ok: true, removed: true })),
}));
vi.mock('../services/decisionExamples.js', () => ({
  deleteDecisionExamples: vi.fn(async (decisionId) => ({ decisionId, deleted: 0 })),
}));
vi.mock('../services/jevRouter.js', () => ({
  readJevDecisionStats: vi.fn(),
}));
vi.mock('../services/localLlmPlayground.js', () => ({
  runLocalLlmTest: vi.fn(),
  compareLocalLlmModels: vi.fn(),
}));
vi.mock('../services/localModelAssessments.js', () => ({
  getAssessmentReport: vi.fn(),
  runAssessment: vi.fn(),
  deleteAssessment: vi.fn(),
}));
vi.mock('../services/localModelAssessmentSweep.js', () => ({
  startSweep: vi.fn(),
  getSweepStatus: vi.fn(),
  cancelSweep: vi.fn(),
}));
vi.mock('../services/localModelAgentBenchmark.js', () => ({
  runOpenCodeAgentBenchmark: vi.fn(),
  getOpenCodeAgentBenchmarkStatus: vi.fn(),
  cancelOpenCodeAgentBenchmark: vi.fn(() => ({ cancelled: true })),
}));
vi.mock('../services/modelCapabilityTests.js', () => ({
  getCapabilityTestReport: vi.fn(),
  getCapabilityTestResult: vi.fn(),
  runCapabilityTest: vi.fn(),
}));
vi.mock('../services/modelCapabilityTestStore.js', () => ({
  deleteResult: vi.fn(),
}));
vi.mock('../services/codingTrials.js', () => ({
  getCodingTrials: vi.fn(),
  startCodingTrials: vi.fn(),
  cancelCodingTrials: vi.fn(),
}));
vi.mock('../services/audioModels.js', () => ({
  listUserModels: vi.fn(),
}));
vi.mock('../services/localPersistentMindSetup.js', () => ({
  describeLocalPersistentMindSetup: vi.fn(),
  applyLocalPersistentMindSetup: vi.fn(),
}));
vi.mock('../services/pipeline/musicGen.js', () => ({
  ENGINES: {},
}));
vi.mock('../services/ollamaManager.js', () => ({
  getLastLoadedModelsError: vi.fn(),
  getLoadedModels: vi.fn(),
  unloadModel: vi.fn(),
}));
vi.mock('../services/adHocDecision.js', () => ({
  decideAdHoc: vi.fn(async () => ({ ok: true, kind: 'abstained', choice: null, index: null, margin: 0.1, confidence: null, engine: 'jev' })),
}));
vi.mock('../services/lmStudioManager.js', () => ({
  controlLmStudioServer: vi.fn(),
  getLastLoadedModelsError: vi.fn(),
  getLoadedModels: vi.fn(),
}));

import browserRoutes from './browser.js';
import harnessRoutes from './harnesses.js';
import localLlmRoutes from './localLlm.js';
import { cancelMtplxModelPull } from '../services/mtplxModelManager.js';
import { removeSlotstreamModel } from '../services/slotstreamModelManager.js';
import { uninstallSlotstream } from '../services/slotstreamServerManager.js';
import { updateConfig, launchBrowser } from '../services/browserService.js';
import { streamHarnessAction } from '../services/harnessActionStream.js';
import { listHarnesses } from '../services/harnesses.js';
import { installBackend, getStatus, listModels, installModel } from '../services/localLlm.js';
import { cancelOpenCodeAgentBenchmark, runOpenCodeAgentBenchmark } from '../services/localModelAgentBenchmark.js';
import { cancelJevTraining } from '../services/jevTraining.js';
import { cancelEmbeddingHeadTraining, trainEmbeddingHead } from '../services/embeddingHeadTraining.js';
import { adoptEmbeddingHead, discardEmbeddingHead } from '../services/embeddingHeads.js';
import { deleteDecisionExamples } from '../services/decisionExamples.js';
import { updateSettingsWith } from '../services/settings.js';
import { stopLayaWorker } from '../services/layaMlxWorker.js';
import { getModelAbuseGuardCandidateStatus, installModelAbuseGuardCandidate, removeModelAbuseGuardCandidate } from '../services/modelAbuseGuardCandidate.js';
import { checkConversationalGemmaAccess } from '../services/voice/conversationalGemmaAccess.js';
import { cancelConversationalGemmaSetup, getConversationalGemmaSetupStatus, startConversationalGemmaSetup } from '../services/voice/conversationalGemmaSetup.js';
import { decideAdHoc } from '../services/adHocDecision.js';
import { runLocalLlmTest } from '../services/localLlmPlayground.js';
import { runCapabilityTest } from '../services/modelCapabilityTests.js';
import { cancelCodingTrials, startCodingTrials } from '../services/codingTrials.js';
import { enrichCatalogWithVariants, searchHuggingFaceModels } from '../services/huggingFaceCatalog.js';
import { getMeasuredFits } from '../services/localModelAssessmentStore.js';

const mounts = [
  ['/api/browser', browserRoutes],
  ['/api/harnesses', harnessRoutes],
  ['/api/local-llm', localLlmRoutes],
];

const CODING_TRIAL_ID = '11111111-1111-4111-8111-111111111111';
const mtplxCancel = ['post', '/api/local-llm/mtplx/models/pull/cancel', undefined, cancelMtplxModelPull];
const slotstreamRemoval = ['post', '/api/local-llm/slotstream/models/remove', { model: 'example-model' }, removeSlotstreamModel];
const benchmarkCancel = ['post', '/api/local-llm/assessments/agent-benchmark/cancel', undefined, cancelOpenCodeAgentBenchmark];
const trainingCancel = ['post', '/api/local-llm/jev/heads/train/cancel', undefined, cancelJevTraining];
const codingTrialsStart = ['post', '/api/local-llm/coding-trials', { presets: ['alpha-preset', 'beta-preset'] }, startCodingTrials];
const codingTrialsCancel = ['post', '/api/local-llm/coding-trials/cancel', { id: CODING_TRIAL_ID }, cancelCodingTrials];
const enginePin = ['put', '/api/local-llm/decision-classifiers/engine', { engine: 'laya-mlx' }, updateSettingsWith];
const layaUnload = ['post', '/api/local-llm/laya-mlx/unload', undefined, stopLayaWorker];
const embeddingHeadWrites = [
  ['post', '/api/local-llm/decision-classifiers/embedding-heads/train', { decisionId: 'post-item-validity' }, trainEmbeddingHead],
  ['post', '/api/local-llm/decision-classifiers/embedding-heads/train/cancel', undefined, cancelEmbeddingHeadTraining],
  ['post', '/api/local-llm/decision-classifiers/embedding-heads/adopt', { decisionId: 'post-item-validity' }, adoptEmbeddingHead],
  ['post', '/api/local-llm/decision-classifiers/embedding-heads/discard', { decisionId: 'post-item-validity', adopted: true }, discardEmbeddingHead],
  ['put', '/api/local-llm/decision-classifiers/embedding-heads/examples/collect', { collect: false }, updateSettingsWith],
  ['post', '/api/local-llm/decision-classifiers/embedding-heads/examples/delete', { decisionId: 'post-item-validity' }, deleteDecisionExamples],
];
const decide = ['post', '/api/local-llm/decide', { premise: 'Synthetic text.', question: 'Is this a question?', options: ['yes', 'no'] }, decideAdHoc];
const candidateInstall = ['post', '/api/local-llm/security-guard/candidate/install', {}, installModelAbuseGuardCandidate];
const candidateRemoval = ['delete', '/api/local-llm/security-guard/candidate', undefined, removeModelAbuseGuardCandidate];
const gemmaAccess = ['post', '/api/local-llm/conversational-gemma/access', {}, checkConversationalGemmaAccess];
const gemmaSetup = ['post', '/api/local-llm/conversational-gemma/setup', {}, startConversationalGemmaSetup];
const gemmaCancel = ['post', '/api/local-llm/conversational-gemma/cancel', {}, cancelConversationalGemmaSetup];
const gemmaStatus = ['get', '/api/local-llm/conversational-gemma/status', undefined, getConversationalGemmaSetupStatus];
const writes = [
  candidateInstall,
  candidateRemoval,
  enginePin,
  layaUnload,
  ...embeddingHeadWrites,
  decide,
  benchmarkCancel,
  trainingCancel,
  codingTrialsCancel,
  slotstreamRemoval,
  mtplxCancel,
  ['post', '/api/local-llm/capability-tests/run', { backend: 'ollama', modelId: 'example-model', testId: 'sandbox-repair' }, runCapabilityTest],
  ['put', '/api/browser/config', { chromePath: '/opt/example/bin/chrome', headless: true }, updateConfig],
  ['post', '/api/browser/launch', {}, launchBrowser],
  ['post', '/api/harnesses/action?runtime=codex&action=uninstall', {}, streamHarnessAction],
  ['post', '/api/local-llm/slotstream/uninstall', {}, uninstallSlotstream],
  ['post', '/api/local-llm/install-backend', { backend: 'ollama' }, installBackend],
  ['post', '/api/local-llm/assessments/agent-benchmark', { backend: 'ollama', modelId: 'example-model' }, runOpenCodeAgentBenchmark],
  ['put', '/api/local-llm/jev/policy', { scopeAdherenceEnabled: false }, updateSettingsWith],
  gemmaAccess,
  gemmaSetup,
  gemmaCancel,
];

describe('operator authority for browser, harness and local-runtime management', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.enabled = false;
    installBackend.mockResolvedValue({ success: true });
    uninstallSlotstream.mockResolvedValue({ success: true });
    removeSlotstreamModel.mockResolvedValue({ success: true });
    runOpenCodeAgentBenchmark.mockResolvedValue({ completed: true });
    runCapabilityTest.mockResolvedValue({ passed: true });
    startCodingTrials.mockResolvedValue({ id: CODING_TRIAL_ID, status: 'running' });
    cancelCodingTrials.mockReturnValue({ id: CODING_TRIAL_ID, status: 'cancelling' });
    getStatus.mockResolvedValue({ available: true });
    listModels.mockResolvedValue([]);
    getMeasuredFits.mockResolvedValue({});
    installModel.mockResolvedValue({ success: true });
    runLocalLlmTest.mockResolvedValue({ text: 'example answer' });
  });

  it('refuses a remote caller before a runtime install or MTPLX pull cancellation', async () => {
    await expectRemoteRefusal(mounts, ['post', '/api/local-llm/install-backend', { backend: 'ollama' }, installBackend]);
    await expectRemoteRefusal(mounts, ['post', '/api/local-llm/slotstream/uninstall', {}, uninstallSlotstream]);
    await expectRemoteRefusal(mounts, mtplxCancel);
    await expectRemoteRefusal(mounts, slotstreamRemoval);
    await expectRemoteRefusal(mounts, benchmarkCancel);
    await expectRemoteRefusal(mounts, trainingCancel);
    await expectRemoteRefusal(mounts, codingTrialsStart);
    await expectRemoteRefusal(mounts, codingTrialsCancel);
    // Which model answers automated decisions, and whether it stays in memory, are host decisions.
    await expectRemoteRefusal(mounts, enginePin);
    await expectRemoteRefusal(mounts, layaUnload);
    // Training embeds this install's premises on the host, and adoption changes which engine answers a decision.
    // Collecting and deleting examples changes what this host keeps of its own premises.
    for (const write of embeddingHeadWrites) await expectRemoteRefusal(mounts, write);
    // Scoring loads a model on the host and reads the caller's text: an operator or a delegated agent only.
    await expectRemoteRefusal(mounts, decide);
    // Installing the shadow guard candidate downloads over a gigabyte onto the host; removing it deletes that.
    await expectRemoteRefusal(mounts, candidateInstall);
    await expectRemoteRefusal(mounts, candidateRemoval);
    // Access probing spends the stored Hugging Face token; setup installs and converts a model on the host.
    await expectRemoteRefusal(mounts, gemmaAccess);
    await expectRemoteRefusal(mounts, gemmaSetup);
    await expectRemoteRefusal(mounts, gemmaCancel);
  });

  it('refuses a remote Conversational Gemma status read, which probes host disk and binaries', async () => {
    await expectRemoteRefusal(mounts, gemmaStatus);
  });

  it('preserves local and delegated-agent runtime management and inference', async () => {
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [
      ...writes.map(([method, path, body, effect]) => [method, path, body, effect, 200]),
      [...codingTrialsStart, 202],
      [...gemmaStatus, 200],
      ['post', '/api/local-llm/install', { backend: 'ollama', modelId: 'example-model' }, installModel, 200],
      ['post', '/api/local-llm/test/stream', { backend: 'ollama', modelId: 'example-model', prompt: 'Example' }, runLocalLlmTest, 200],
    ] });
  });

  it('keeps remote status and catalog reads open', async () => {
    const app = await hostControlApp('192.0.2.10', mounts);
    for (const path of ['/api/harnesses', '/api/local-llm/status', '/api/local-llm/catalog?backend=ollama', '/api/local-llm/security-guard/candidate/status', '/api/local-llm/security-guard/candidate/agreement']) {
      expect((await callRoute(app, ['get', path])).status, path).toBe(200);
    }
    expect(listHarnesses).toHaveBeenCalledExactlyOnceWith({ fresh: false });
    // A remote read must reuse the cached probe instead of spawning a fresh one per request (#24184).
    expect(getModelAbuseGuardCandidateStatus).toHaveBeenCalledExactlyOnceWith({ reuseProbe: true });
  });

  it('requires host control for a forced harness refresh', async () => {
    const path = '/api/harnesses?fresh=1';
    await expectRemoteRefusal(mounts, ['get', path, undefined, listHarnesses]);
    const app = await hostControlApp('127.0.0.1', mounts);
    expect((await callRoute(app, ['get', path])).status).toBe(200);
    expect(listHarnesses).toHaveBeenCalledExactlyOnceWith({ fresh: true });
  });

  it('requires host control for Hugging Face search and catalog variant enrichment', async () => {
    searchHuggingFaceModels.mockResolvedValue([]);
    await expectRemoteRefusal(mounts, ['get', '/api/local-llm/catalog?backend=ollama&variants=1', undefined, enrichCatalogWithVariants]);
    await expectRemoteRefusal(mounts, ['get', '/api/local-llm/huggingface-search?backend=ollama&q=test&limit=1', undefined, searchHuggingFaceModels]);
    const app = await hostControlApp('127.0.0.1', mounts);
    expect((await callRoute(app, ['get', '/api/local-llm/catalog?backend=ollama&variants=1'])).status).toBe(200);
    expect(enrichCatalogWithVariants).toHaveBeenCalledTimes(1);
    expect((await callRoute(app, ['get', '/api/local-llm/huggingface-search?backend=ollama&q=test&limit=1'])).status).toBe(200);
    expect(searchHuggingFaceModels).toHaveBeenCalledTimes(1);
  });
});
