import { vi } from 'vitest';

// Shared module mocks for the settings.{atomicSaves,authority,core,mediaAndModels,ops}
// route suites. Only mocks that do not read the per-suite store or peers state live
// here; the state-backed mocks, the hooks and every test body stay in each suite.
// Importing this module registers the mocks, so each suite imports it first.

const settingsDataRoot = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return mkdtempSync(join(tmpdir(), 'portos-settings-routes-'));
});

vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  const { makePathsProxy } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy({
    ...actual,
    tryReadFileStrict: vi.fn(actual.tryReadFileStrict),
    atomicWrite: vi.fn(actual.atomicWrite),
  }, { dataRoot: settingsDataRoot });
});

const reconcileEidoverseRuntime = vi.hoisted(() => vi.fn(async () => ({ running: true })));

vi.mock('../services/eidoverse/eidoverseRuntime.js', () => ({ reconcileEidoverseRuntime }));

const clearPendingMergeAssessmentHolds = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('../services/mergeQueue.js', () => ({ clearPendingMergeAssessmentHolds }));

const syncSoftwareAutoMaintenanceSchedule = vi.hoisted(() => vi.fn(async () => true));

vi.mock('../services/software/softwareAutoMaintenance.js', () => ({ syncSoftwareAutoMaintenanceSchedule }));

const listLocalMediaShareCandidates = vi.hoisted(() => vi.fn());

vi.mock('../services/federatedMediaProvider.js', () => ({ listLocalMediaShareCandidates }));

const telegramInit = vi.hoisted(() => vi.fn(async () => true));

vi.mock('../services/telegram.js', () => ({ init: telegramInit }));

vi.mock('../services/userActions.js', () => ({ recordUserAction: vi.fn(async () => ({ id: 'evt' })) }));

// Defaults and settings persistence stay real; inventory probes must not spawn
// CLIs or inspect the install's configured providers in a route test.
vi.mock('../services/codeReview.js', async (importOriginal) => ({
  ...await importOriginal(),
  getReviewerCliInstalled: vi.fn(async () => ({})),
}));

const reviewerProviders = vi.hoisted(() => ({ current: [] }));

vi.mock('../services/provider/providers.js', async (importOriginal) => ({
  ...await importOriginal(),
  getAllProviders: vi.fn(async () => ({ providers: reviewerProviders.current })),
}));

vi.mock('../services/aiAssignments.js', () => ({
  getAiAssignments: vi.fn(async () => ({})),
  updateAiAssignment: vi.fn(async () => ({})),
}));

vi.mock('../services/mediaJobQueue/index.js', () => ({
  setCodexParallelLimit: vi.fn(),
  syncParallelLimits: vi.fn(),
  CODEX_PARALLEL_MIN: 1,
  CODEX_PARALLEL_MAX: 8,
  CODEX_PARALLEL_DEFAULT: 2,
  PARALLEL_LIMIT_MIN: 1,
  PARALLEL_LIMIT_MAX: 8,
  PARALLEL_LIMIT_DEFAULT: 1,
}));

vi.mock('../services/datadog.js', () => ({
  hasConfiguredInstances: vi.fn(async () => false),
}));

vi.mock('../services/jira.js', () => ({
  hasConfiguredInstances: vi.fn(async () => false),
}));

vi.mock('../lib/gitRemote.js', () => ({
  getOriginInfo: vi.fn(async () => ({ isGithub: true, owner: 'example-owner' })),
}));

vi.mock('../services/eidoverse/eidoverse.js', () => ({
  DEFAULT_EIDOVERSE_WORLDS_REPO: 'https://github.com/anima-research/eidoverse-worlds',
  normalizeEidoverseWorldsRepo: vi.fn((url) => url),
  getEidoverseStatus: vi.fn(async () => ({ installed: false, bunAvailable: true, registryAvailable: true })),
  assertEidoverseInstalled: vi.fn(async () => ({ installed: true })),
  setEidoverseWorldsOrigin: vi.fn(async () => ({ appId: 'app-eidoverse' })),
  installEidoverse: vi.fn(async () => ({ installed: true })),
}));

vi.mock('../services/eidoverse/eidoverseHost.js', () => ({
  ensureEidoverseHost: vi.fn(async () => ({ running: true, protocol: 'https', port: 5563 })),
}));

vi.mock('../services/credentialInventory.js', () => ({
  getCredentialInventory: vi.fn(async () => ({ headline: 'Most of PortOS works with no key at all.', credentials: [] })),
}));

// The iTerm2 bridge connects only while its feature is on (#8114); what a
// reconcile does is covered by services/itermBridge.test.js.
vi.mock('../services/itermBridge.js', () => ({
  reconcileItermBridge: vi.fn(async () => ({ enabled: false, connected: false })),
}));

// Docker containment reconciles its shared network and orphan containers on
// feature toggle (#12844); what a reconcile does is covered by
// services/dockerContainment.test.js.
vi.mock('../services/dockerContainment.js', () => ({
  reconcileDockerContainment: vi.fn(async () => ({ enabled: false, changed: false })),
}));

export {
  settingsDataRoot,
  reconcileEidoverseRuntime,
  clearPendingMergeAssessmentHolds,
  syncSoftwareAutoMaintenanceSchedule,
  listLocalMediaShareCandidates,
  telegramInit,
  reviewerProviders,
};
