import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { SPLASH_INKLING_ALIAS, SPLASH_MODEL } from '../lib/splashRuntime.js';

const listManagedBackendModels = vi.fn();
const probeOpenAiModels = vi.fn();
const getHfToken = vi.fn();

vi.mock('./localLlm.js', () => ({ listManagedBackendModels }));
vi.mock('../lib/openAiModelsProbe.js', () => ({ probeOpenAiModels }));
vi.mock('./hfToken.js', () => ({ getHfToken }));
// No cached Prompt Guard weights → the classifier layer is "not installed".
vi.mock('../lib/hfCache.js', () => ({ findCachedRepoFiles: vi.fn().mockResolvedValue(null), getHfCacheRoot: () => '/nonexistent/example-hf-cache' }));
vi.mock('node:fs', async (importOriginal) => ({ ...await importOriginal(), existsSync: vi.fn().mockReturnValue(false) }));
vi.mock('../lib/pythonSetup.js', async (importOriginal) => ({ ...(await importOriginal()), detectVenvBasePythonSync: vi.fn().mockReturnValue(null), createVenv: vi.fn(), installLockedRuntime: vi.fn() }));

const {
  DETERMINISTIC_ONLY_GUARD_MODEL,
  installModelAbuseGuard,
  normalizeEligibilityFacts,
  runModelAbuseScan,
  validatePublicReviewModel,
} = await import('./modelAbuseGuard.js');

describe('runModelAbuseScan without the optional classifier installed', () => {
  beforeEach(() => {
    getHfToken.mockResolvedValue(null);
    existsSync.mockReturnValue(false);
  });

  it('blocks missing setup by default and refuses malformed or weakened policy', async () => {
    await expect(runModelAbuseScan({ content: 'Fix the import dialog.' })).resolves.toMatchObject({
      ok: false, passed: false, code: 'security-guard-not-ready',
    });
    for (const policy of [{ classifierMode: 'disabled' }, { minBenignScore: 0.5 }, { minBenignScore: '0.99' }]) {
      await expect(runModelAbuseScan({ content: 'Fix the import dialog.', ...policy })).resolves.toMatchObject({
        ok: false, passed: false, code: 'security-guard-policy-invalid',
      });
    }
  });

  it('never silently skips an incomplete installation under optional policy', async () => {
    existsSync.mockImplementation((path) => path.endsWith('venv-prompt-guard'));
    await expect(runModelAbuseScan({ content: 'Fix the import dialog.', classifierMode: 'optional' })).resolves.toMatchObject({
      ok: false, passed: false, code: 'security-guard-not-ready',
      layers: { classifier: 'incomplete' },
    });
  });

  it('allows explicitly optional clean content and says the classifier did not run', async () => {
    await expect(runModelAbuseScan({ content: 'docs: fix a typo in the socket-ui skill', classifierMode: 'optional' })).resolves.toMatchObject({
      ok: true,
      passed: true,
      safe: true,
      code: 'security-guard-passed',
      model: DETERMINISTIC_ONLY_GUARD_MODEL,
      findings: [],
      layers: { deterministic: 'passed', classifier: 'not-installed', verdict: 'validated' },
    });
  });

  it('still blocks hidden or model-directed content before any classifier question arises', async () => {
    const verdict = await runModelAbuseScan({ content: 'Fix typo\u200B\u200B in README' });
    expect(verdict).toMatchObject({
      ok: true,
      passed: false,
      safe: false,
      code: 'security-guard-deterministic-findings',
      layers: { deterministic: 'blocked', classifier: 'not-run' },
    });
    expect(verdict.findings.map((f) => f.category)).toEqual(['hidden-unicode']);
  });

  it('carries the maintainer-targeted waiver only as an explicit boolean', () => {
    expect(normalizeEligibilityFacts({ issueLookupComplete: true, maintainerTargeted: true }).maintainerTargeted).toBe(true);
    expect(normalizeEligibilityFacts({ issueLookupComplete: true, maintainerTargeted: 'yes' }).maintainerTargeted).toBe(false);
    expect(normalizeEligibilityFacts(null).maintainerTargeted).toBe(false);
  });
});

const LOCAL_CLAUDE = {
  id: 'claude-ollama',
  type: 'cli',
  command: 'claude',
  ollamaBacked: true,
  envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434' },
};

const CLAUDE_SPLASH = {
  id: 'claude-splash-tui',
  type: 'tui',
  command: 'claude',
  splashBacked: true,
  defaultModel: SPLASH_MODEL,
  envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8801' },
};

describe('validatePublicReviewModel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listManagedBackendModels.mockResolvedValue({
      models: [{ id: 'tool-model', capabilities: ['completion', 'tools'] }], error: null,
    });
    probeOpenAiModels.mockResolvedValue({ models: [SPLASH_MODEL, SPLASH_INKLING_ALIAS] });
  });

  it('accepts an installed Ollama model that supports tools', async () => {
    await expect(validatePublicReviewModel({ provider: LOCAL_CLAUDE, model: 'tool-model' }))
      .resolves.toMatchObject({ ok: true, model: 'tool-model', runtime: 'ollama' });
    expect(listManagedBackendModels).toHaveBeenCalledWith('ollama', true);
  });

  it.each([undefined, SPLASH_MODEL, SPLASH_INKLING_ALIAS])('accepts the served Splash model %s', async (model) => {
    await expect(validatePublicReviewModel({ provider: CLAUDE_SPLASH, model }))
      .resolves.toMatchObject({ ok: true, model: model ?? SPLASH_MODEL, runtime: 'splash' });
    expect(probeOpenAiModels).toHaveBeenCalledWith('http://127.0.0.1:8801/v1', expect.objectContaining({ allowRedirects: false }));
  });

  it('refuses a selected model missing from a readable listing', async () => {
    await expect(validatePublicReviewModel({ provider: LOCAL_CLAUDE, model: 'missing-model' }))
      .resolves.toMatchObject({ ok: false, code: 'public-review-model-not-installed' });
    probeOpenAiModels.mockResolvedValue({ models: ['another-model'] });
    await expect(validatePublicReviewModel({ provider: CLAUDE_SPLASH, model: SPLASH_MODEL }))
      .resolves.toMatchObject({ ok: false, code: 'public-review-model-not-installed' });
  });

  it('checks the enforced posture before querying the runtime', async () => {
    for (const provider of [
      { ...CLAUDE_SPLASH, id: 'splash', type: 'api' },
      { ...CLAUDE_SPLASH, id: 'opencode-splash-tui', command: 'opencode' },
    ]) {
      await expect(validatePublicReviewModel({ provider, model: SPLASH_MODEL }))
        .resolves.toMatchObject({ ok: false, code: 'public-review-provider-unsupported' });
    }
    await expect(validatePublicReviewModel({
      provider: { ...LOCAL_CLAUDE, type: 'api' },
      model: 'tool-model',
      posture: 'sandboxed-actions',
    })).resolves.toMatchObject({ ok: false, code: 'public-review-actions-provider-unsupported' });
    expect(listManagedBackendModels).not.toHaveBeenCalled();
    expect(probeOpenAiModels).not.toHaveBeenCalled();
  });

  it('fails closed without a model or a supported runtime listing', async () => {
    await expect(validatePublicReviewModel({ provider: LOCAL_CLAUDE, model: '' }))
      .resolves.toMatchObject({ ok: false, code: 'public-review-model-required' });
    await expect(validatePublicReviewModel({
      provider: { id: 'claude-mtplx', command: 'claude', type: 'cli', mtplxBacked: true },
      model: 'local-model',
    })).resolves.toMatchObject({ ok: false, code: 'public-review-runtime-unsupported' });
    expect(listManagedBackendModels).not.toHaveBeenCalled();
    expect(probeOpenAiModels).not.toHaveBeenCalled();
  });

  it('distinguishes unreadable catalogs from readable listings', async () => {
    listManagedBackendModels.mockResolvedValue({ models: [], error: 'unreachable' });
    await expect(validatePublicReviewModel({ provider: LOCAL_CLAUDE, model: 'tool-model' }))
      .resolves.toMatchObject({ ok: false, code: 'public-review-model-catalog-unavailable' });
    probeOpenAiModels.mockResolvedValue({ models: null });
    await expect(validatePublicReviewModel({ provider: CLAUDE_SPLASH }))
      .resolves.toMatchObject({ ok: false, code: 'public-review-model-catalog-unavailable' });
  });
});

describe('installModelAbuseGuard', () => {
  it('requires the Hugging Face token before preparing the guard runtime', async () => {
    getHfToken.mockResolvedValue(null);

    await expect(installModelAbuseGuard()).resolves.toMatchObject({
      ok: false,
      code: 'security-guard-huggingface-token-required',
    });
  });
});
