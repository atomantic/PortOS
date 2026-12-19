// Shared provider fixtures, transport doubles, and dispatch defaults for prompt runner tests.

import { setFallbackChainCache } from '../../lib/provider/providerFallbackChainCache.js';
import { beforeEach, vi } from 'vitest';

// Usage-limit tests exercise routing, not the install's persisted usage ledger.
vi.mock('../usage/usage.js', () => ({ recordLimitBlock: vi.fn().mockResolvedValue(undefined) }));

vi.mock('../runner.js', () => ({
  createRun: vi.fn(),
  executeApiRun: vi.fn(),
  executeCliRun: vi.fn(),
  hasModelFlag: vi.fn(() => false),
  extractBakedModel: vi.fn(() => null),
  // promptRunner.js imports stopRun for the API-timeout cancel path —
  // without this mock, the timer firing would TypeError on `stopRun is
  // not a function` and crash any test that triggers the API timeout.
  stopRun: vi.fn().mockResolvedValue(undefined),
  // Called best-effort by promptRunner.js when createRun proactively
  // swapped to a fallback provider — the metadata patch updates the
  // run record's providerId/model so /runs attribution matches what
  // actually ran. Mocked as a no-op resolve.
  patchRunMetadata: vi.fn().mockResolvedValue(undefined),
  // Settles a run record a pre-execution refusal throws past (the TUI readiness
  // check and the context gate), so the Runs page never shows an attempt that
  // never ends.
  finalizeRunRecord: vi.fn().mockResolvedValue(undefined),
}));

// TUI runner is in lib (different module from services/runner.js) — mock it
// here so the central handler's tui branch is testable without spawning a
// real PTY. executeTuiRun is responsible for its own response cleanup
// (file-write directive + screen-scrape fallback), so the central handler
// just forwards result.text. Tests drive the cleaned text directly via the
// mock's onComplete payload.
// No MoA preset store: every preset id is unknown.
vi.mock('../moaPresets.js', () => ({ resolveMoaProvider: vi.fn(async () => null) }));
vi.mock('../tuiPromptRunner.js', () => ({
  executeTuiRun: vi.fn(),
}));

// Spy on the per-run Ollama registration so its routing can be asserted without a daemon.
vi.mock('../ollamaRunWindow.js', () => ({
  beginOllamaRun: vi.fn(async (provider) => ({ provider, release: vi.fn() })),
}));

vi.mock('../../lib/aiToolkit/internal/codexModelListProbe.js', () => ({ probeCodexModelsViaAppServer: vi.fn() }));

vi.mock('../../lib/provider/providerExecutionOptions.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, prepareExecutionOptions: vi.fn(actual.prepareExecutionOptions) };
});

vi.mock('../provider/providerExecutionReadiness.js', () => ({
  ensureProviderReadyForExecution: vi.fn().mockResolvedValue({ success: true }),
}));

// providers.js is a compatibility shim that throws when the toolkit hasn't
// been initialized via setAIToolkit(). Mock it so the resolveProviderAndModel
// tests can drive the active/by-id lookups directly. `getAllProviders` is
// mocked too so the retry-with-fallback path (which enumerates providers to
// look up the configured fallback) can be driven directly from tests.
vi.mock('../provider/providers.js', () => ({
  getActiveProvider: vi.fn(),
  getProviderById: vi.fn(),
  getAllProviders: vi.fn().mockResolvedValue({ activeProvider: null, providers: [] }),
}));

// initAutoFixer() registers these at boot; runPromptThroughProvider reports
// fallback lifecycle through the registry. Spies stand in for the auto-fixer
// so tests can assert it was/wasn't invoked without wiring up the task system.
const autoFixer = {
  noteFallbackStarted: vi.fn(),
  noteFallbackHandled: vi.fn(),
  noteFallbackFailed: vi.fn(),
  escalateProviderFailure: vi.fn().mockResolvedValue(undefined),
};

// aiToolkitState lookups gate the retry path on a real providerStatus
// service being present. By default the mock returns null so the retry
// short-circuits and the original error is rethrown — individual tests
// override the return value to enable the retry branch.
vi.mock('../../lib/aiToolkitState.js', () => ({
  getAIToolkitInstance: vi.fn().mockReturnValue(null),
}));

// The pre-dispatch context gate reads the daemon's live `/v1/models` through
// this module (lazily). Mocked so the suite can drive "the endpoint says 32K"
// without a daemon; the default is the no-observation answer, which is what
// every provider that is not daemon-backed (and every install whose daemon is
// down) gets — so the whole rest of the suite routes untouched.
vi.mock('../observedContextWindows.js', () => ({
  withObservedContextWindows: vi.fn(async (provider) => provider),
}));

const runner = await import('../runner.js');
const tuiRunner = await import('../tuiPromptRunner.js');
const executionReadiness = await import('../provider/providerExecutionReadiness.js');
const providers = await import('../provider/providers.js');
(await import('../provider/providerRecoveryHooks.js')).registerProviderRecoveryHandlers(autoFixer);
const toolkitState = await import('../../lib/aiToolkitState.js');
const observedWindows = await import('../observedContextWindows.js');
const { ERROR_CATEGORIES } = await import('../../lib/aiToolkit/errorDetection.js');
const { apiRunAbsoluteTimeoutMs } = await import('../../lib/aiToolkit/internal/runTimeouts.js');
const { CREATIVE_LATITUDE_HEADING, withCreativeLatitude } = await import('../../lib/creative/creativeLatitude.js');
const { runPromptThroughProvider, resolveProviderAndModel, resolveEffectiveModel, pickConfigCorrectedModel, normalizeResponseSchema, coerceResponseToSchema, isSchemaTypeCategory, buildRequestCapabilities, assertVisionRunUsedImages, resolveLocalPromptBudget } = await import('../promptRunner.js');

const apiProvider = (extra = {}) => ({
  id: 'mock-api', type: 'api', defaultModel: 'm-default', ...extra,
});
const cliProvider = (extra = {}) => ({
  id: 'codex', type: 'cli', defaultModel: 'm-default', timeout: 5000, ...extra,
});
const tuiProvider = (extra = {}) => ({
  id: 'claude-code-tui', type: 'tui', defaultModel: 'm-default', timeout: 5000, ...extra,
});

beforeEach(() => {
  setFallbackChainCache([]);
  vi.clearAllMocks();
  runner.createRun.mockResolvedValue({ runId: 'run-xyz' });
  // vi.clearAllMocks() clears calls but NOT mockReturnValue overrides,
  // so the default implementations set in vi.mock() above don't auto-reset
  // between tests. Re-apply the defaults that individual tests override
  // (hasModelFlag, extractBakedModel) so a leak-over value can't poison
  // the next test's resolveEffectiveModel run.
  runner.hasModelFlag.mockReturnValue(false);
  runner.extractBakedModel.mockReturnValue(null);
  // Defaults reset for fallback-path mocks too — same staleness concern.
  providers.getAllProviders.mockResolvedValue({ activeProvider: null, providers: [] });
  toolkitState.getAIToolkitInstance.mockReturnValue(null);
  observedWindows.withObservedContextWindows.mockImplementation(async (provider) => provider);
});

export {
  apiProvider,
  apiRunAbsoluteTimeoutMs,
  assertVisionRunUsedImages,
  autoFixer,
  buildRequestCapabilities,
  cliProvider,
  coerceResponseToSchema,
  CREATIVE_LATITUDE_HEADING,
  ERROR_CATEGORIES,
  executionReadiness,
  isSchemaTypeCategory,
  normalizeResponseSchema,
  observedWindows,
  pickConfigCorrectedModel,
  providers,
  resolveEffectiveModel,
  resolveLocalPromptBudget,
  resolveProviderAndModel,
  runner,
  runPromptThroughProvider,
  setFallbackChainCache,
  toolkitState,
  tuiProvider,
  tuiRunner,
  withCreativeLatitude,
};
