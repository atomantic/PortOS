import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Mock the settings store before importing the SUT — the resolver reads
// `settings.codeReview` synchronously on every call and we want test-local
// control of that value without touching disk.
const mockedSettings = { current: {}, writes: Promise.resolve() }
vi.mock('./settings.js', () => ({
  getSettings: () => Promise.resolve(mockedSettings.current),
  refreshSettingsIfChangedOnDisk: vi.fn(),
  updateSettingsWith: vi.fn((mutate) => {
    const write = mockedSettings.writes.then(async () => {
      mockedSettings.current = await mutate(mockedSettings.current)
      return mockedSettings.current
    })
    mockedSettings.writes = write.catch(() => {})
    return write
  }),
  // Stub the EventEmitter shape the module subscribes to for cache
  // invalidation — only `.on()` is hit at import time; the SUT never emits.
  settingsEvents: { on: () => {}, emit: () => {} },
}))
// Same one-liner stub for the two backend managers — `getCodeReviewDefaults`
// + `pickCodeReviewDefaults` don't touch them, only `runLocalCodeReview`
// does, and those tests stub `global.fetch` directly.
// Window probes (`localReviewWindow.js`) read the managers too: each test sets
// the window its backend reports; `null` is "the manager could not say".
const unknownWindows = { lmstudio: null, mtplx: null, ollamaTrained: null, ollamaResident: null, ollamaRecord: null,
  ollamaRegistration: async () => () => {} }
const mockedWindows = { ...unknownWindows }
// The window resolver falls back to an ambient OLLAMA_CONTEXT_LENGTH, which a
// developer machine running Ollama often exports; pin it unset so the mocked
// windows below are the only input.
beforeEach(() => {
  Object.assign(mockedWindows, unknownWindows)
  vi.stubEnv('OLLAMA_CONTEXT_LENGTH', '')
})
afterEach(() => { vi.unstubAllEnvs() })
vi.mock('./lmStudioManager.js', () => ({
  getBaseUrl: () => 'http://localhost:1234',
  getLoadedModelsAt: async () => ({ models: mockedWindows.lmstudio ? [{ id: 'm', maxContextLength: mockedWindows.lmstudio }] : [], error: null }),
}))
// MTPLX's endpoint is resolved through a DYNAMIC import in the SUT (its manager
// drags in the managed-daemon/PM2 graph), and it reports the OpenAI `/v1` root
// rather than the host root — both halves of what the reviewer has to tolerate.
vi.mock('./mtplxServerManager.js', () => ({
  getMtplxServerEndpoint: () => Promise.resolve('http://127.0.0.1:8000/v1'),
  getMtplxContextWindow: async () => mockedWindows.mtplx,
}))
// Ollama's per-model `/api/show` capability probe, which the reviewer now
// consults BEFORE attaching `reasoning_effort`. Default `null` = "probe could
// not answer", the sentinel that keeps a test on the reactive 400-retry path;
// individual tests set an authoritative array to drive the proactive one.
const mockedOllamaCapabilities = { current: null }
vi.mock('./ollamaManager.js', () => ({
  getBaseUrl: () => 'http://localhost:11434',
  getModelCapabilities: () => Promise.resolve(mockedOllamaCapabilities.current),
  getModelContextLength: async () => mockedWindows.ollamaTrained,
  getResidentModelContext: async () => mockedWindows.ollamaResident,
  beginOllamaWorkAfterReload: () => mockedWindows.ollamaRegistration(),
  getInFlightOllamaWorkCount: () => 1,
  unloadModel: async () => ({ unloaded: false }),
}))
// The claim bridge has no toolkit instance, so the reviewer reads the `ollama`
// provider record (its `numCtx`) through the toolkit's provider store; keep that
// read off disk.
vi.mock('../lib/aiToolkit/providers.js', () => ({
  createProviderService: () => ({ getProviderById: async (id) => (id === 'ollama' ? mockedWindows.ollamaRecord : null) }),
}))
// Reviewer-CLI-installed probe: stub the shared execFile-based helper so the
// test controls per-binary results without touching the real PATH.
const commandExistsMock = { impl: async () => true }
vi.mock('../lib/commandExists.js', () => ({ commandExists: (...args) => commandExistsMock.impl(...args) }))

// Vitest 5 clears mock call histories before each case by default.
vi.mock('./provider/providerStatus.js', () => ({
  markProviderUsageLimit: vi.fn(),
  markProviderUnavailable: vi.fn(),
}))
import { markProviderUsageLimit } from './provider/providerStatus.js'

import { isLocalLlmReviewer, pickCodeReviewDefaults, getCodeReviewDefaults, resolveReviewLoopOptions, getReviewerCliInstalled, getReviewerConfigHealth, reportReviewerFailure, reportReviewerSuccess, reviewerConfigFaultsFromHealth, pickAvailableReviewerGroups, REVIEWER_PAUSE_MS, __resetCodeReviewDefaultsCache, __resetReviewerCliInstalledCache, __resetThinkingUnsupportedCache } from './codeReview.js'
import { codeReviewSettingsSchema } from '../lib/cos/cosValidation.js'
import { MODEL_SELECTABLE_REVIEWERS, EFFORT_SELECTABLE_REVIEWERS } from '../lib/reviewerConfig.js'
import { updateSettingsWith } from './settings.js'

// Minimal stand-ins for the deps resolveReviewLoopOptions is handed by its
// callers (agentCliSpawning / agentCompletionCleanup) — kept trivial so the
// test exercises the resolver's own model-map assembly, not the validation schemas.
const testDeps = {
  normalize: (meta, fallback) => (Array.isArray(meta?.reviewers) && meta.reviewers.length ? meta.reviewers : (fallback || ['copilot'])),
  isTruthyMeta: (v) => v === true,
}

describe('codeReview helpers', () => {

  afterEach(() => {
    mockedSettings.current = {}
    __resetCodeReviewDefaultsCache()
    __resetReviewerCliInstalledCache()
    __resetThinkingUnsupportedCache()
    mockedOllamaCapabilities.current = null
    commandExistsMock.impl = async () => true
    vi.restoreAllMocks()
  })




  describe('isLocalLlmReviewer', () => {
    it('classifies only lmstudio + ollama as local-LLM reviewers', () => {
      expect(isLocalLlmReviewer('lmstudio')).toBe(true)
      expect(isLocalLlmReviewer('ollama')).toBe(true)
      expect(isLocalLlmReviewer('copilot')).toBe(false)
      expect(isLocalLlmReviewer('codex')).toBe(false)
      expect(isLocalLlmReviewer('')).toBe(false)
      expect(isLocalLlmReviewer(undefined)).toBe(false)
    })
  })

  describe('pickCodeReviewDefaults', () => {
    // Every effort-capable reviewer reports `null` when nothing is configured.
    // Derived from the roster for the same reason NO_MODELS below is: the keys
    // `pickCodeReviewDefaults` emits come from that roster too, so a hand-listed
    // copy would need editing in lockstep with every future addition (`cursor`
    // joined when its ladder landed) and says nothing extra when it is.
    const NO_EFFORTS = Object.fromEntries(EFFORT_SELECTABLE_REVIEWERS.map((r) => [`${r}Effort`, null]))
    // Same for every model-selectable reviewer — `antigravity` joined the roster
    // when agy's `--model` became pinnable (#3728), `grok` when `grok --model`
    // did (#3729). Derived from the roster, because `pickCodeReviewDefaults`
    // derives its keys the same way: a hand-listed copy would have to be edited
    // in lockstep with every future addition and says nothing extra when it is.
    const NO_MODELS = Object.fromEntries(MODEL_SELECTABLE_REVIEWERS.map((r) => [`${r}Model`, null]))
    // The gate's own stored choices — all unset here, which reads as "on, and
    // inheriting whatever the chain runs". Deliberately its own block rather
    // than more `<reviewer>*` scalars: it is a different review with a different
    // question, and the user can run it on a different model.
    const NO_GOAL_FIDELITY = { goalFidelity: { enabled: true, backend: null, model: null, effort: null } }
    it('returns no reviewers when settings has no codeReview slice', () => {
      expect(pickCodeReviewDefaults(null)).toEqual({
        reviewers: [],
        usernames: [],
        optionalReviewers: [],
        reviewerMaxRounds: {},
        stopMode: 'all',
        reviewerApplies: false,
        ...NO_MODELS,
        ...NO_EFFORTS,
        ...NO_GOAL_FIDELITY,
      })
      expect(pickCodeReviewDefaults({})).toEqual({
        reviewers: [],
        usernames: [],
        optionalReviewers: [],
        reviewerMaxRounds: {},
        stopMode: 'all',
        reviewerApplies: false,
        ...NO_MODELS,
        ...NO_EFFORTS,
        ...NO_GOAL_FIDELITY,
      })
    })

    it('strips unknown reviewer enum values from a hand-edited settings.json', () => {
      const out = pickCodeReviewDefaults({
        codeReview: { reviewers: ['antigravity', 'bogus', 'lmstudio', 'antigravity'] },
      })
      expect(out.reviewers).toEqual(['antigravity', 'lmstudio'])
    })

    it('maps legacy gemini defaults to antigravity', () => {
      const out = pickCodeReviewDefaults({
        codeReview: { reviewers: ['gemini', 'lmstudio'] },
      })
      expect(out.reviewers).toEqual(['antigravity', 'lmstudio'])
    })

    it('coerces invalid stop-mode + reviewerApplies + model strings', () => {
      const out = pickCodeReviewDefaults({
        codeReview: {
          reviewers: ['copilot'],
          stopMode: 'nope',
          reviewerApplies: 'truthy-string',
          lmstudioModel: '',
          ollamaModel: 42,
          codexModel: '',
          claudeModel: '',
        },
      })
      expect(out.stopMode).toBe('all')
      expect(out.reviewerApplies).toBe(false)
      expect(out.lmstudioModel).toBeNull()
      expect(out.ollamaModel).toBeNull()
      expect(out.codexModel).toBeNull()
      expect(out.claudeModel).toBeNull()
    })

    it('passes through a valid full payload', () => {
      const out = pickCodeReviewDefaults({
        codeReview: {
          reviewers: ['codex', 'lmstudio'],
          optionalReviewers: ['lmstudio', 'bogus'],
          reviewerMaxRounds: { lmstudio: 1, codex: 0, bogus: 2, ollama: -1 },
          stopMode: 'on-clean',
          reviewerApplies: true,
          lmstudioModel: 'qwen2.5-coder:7b',
          ollamaModel: 'codellama',
          codexModel: 'gpt-5.6-sol',
          claudeModel: 'qwen2.5:7b',
          antigravityModel: 'gemini-3.6-flash',
          grokModel: 'grok-code-fast-1',
          piModel: 'example/model',
        },
      })
      expect(out).toEqual({
        reviewers: ['codex', 'lmstudio'],
        usernames: [],
        // 'bogus' is dropped (not a known reviewer); 'lmstudio' survives.
        optionalReviewers: ['lmstudio'],
        // 'bogus' (unknown token) and ollama's negative cap are dropped; an
        // explicit 0 survives as "loop until clean".
        reviewerMaxRounds: { lmstudio: 1, codex: 0 },
        stopMode: 'on-clean',
        reviewerApplies: true,
        lmstudioModel: 'qwen2.5-coder:7b',
        ollamaModel: 'codellama',
        codexModel: 'gpt-5.6-sol',
        claudeModel: 'qwen2.5:7b',
        antigravityModel: 'gemini-3.6-flash',
        grokModel: 'grok-code-fast-1',
        piModel: 'example/model',
        cursorModel: null,
        opencodeModel: null,
        kiloModel: null,
        kimiModel: null,
        mtplxModel: null,
        ...NO_EFFORTS,
        ...NO_GOAL_FIDELITY,
      })
    })

    it('normalizes arbitrary reviewer usernames (strips @, dedupes, drops unsafe)', () => {
      const out = pickCodeReviewDefaults({
        codeReview: {
          usernames: ['@CodeReviewbot', 'codereviewbot', 'bad token!', 'my-org/reviewers'],
        },
      })
      expect(out.usernames).toEqual(['CodeReviewbot', 'my-org/reviewers'])
    })

    it('defaults usernames to an empty array when absent', () => {
      expect(pickCodeReviewDefaults({ codeReview: { reviewers: ['copilot'] } }).usernames).toEqual([])
    })

  })

  describe('getCodeReviewDefaults', () => {
    it('reselects cached tiers at pause expiry without changing saved priority', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1000);
      mockedSettings.current = { codeReview: {
        reviewers: ['codex', 'ollama'],
        reviewerFallbackGroups: [['codex', 'ollama'], ['lmstudio'], ['claude']],
        reviewerHealth: { codex: { pausedUntil: 2000 }, lmstudio: { pausedUntil: 1500 } },
      } };
      try {
        // Partially paused primary and wholly paused fallback both skip.
        expect((await getCodeReviewDefaults()).reviewers).toEqual(['claude']);
        vi.setSystemTime(1499);
        expect((await getCodeReviewDefaults()).reviewers).toEqual(['claude']);
        vi.setSystemTime(1500);
        expect((await getCodeReviewDefaults()).reviewers).toEqual(['lmstudio']);
        vi.setSystemTime(2000);
        expect((await getCodeReviewDefaults()).reviewers).toEqual(['codex', 'ollama']);
        expect(mockedSettings.current.codeReview.reviewerFallbackGroups).toEqual([['codex', 'ollama'], ['lmstudio'], ['claude']]);
        mockedSettings.current.codeReview.reviewerHealth = { codex: { pausedUntil: 3000 }, lmstudio: { pausedUntil: 3000 }, claude: { pausedUntil: 3000 } };
        __resetCodeReviewDefaultsCache();
        expect((await getCodeReviewDefaults()).reviewers).toEqual(['codex', 'ollama']);
        mockedSettings.current.codeReview.reviewerFallbackGroups = [];
        __resetCodeReviewDefaultsCache();
        expect((await getCodeReviewDefaults()).reviewers).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reads from the settings store and runs the same pick logic', async () => {
      mockedSettings.current = {
        codeReview: { reviewers: ['ollama'], ollamaModel: 'codellama' },
      }
      const out = await getCodeReviewDefaults()
      expect(out.reviewers).toEqual(['ollama'])
      expect(out.ollamaModel).toBe('codellama')
      expect(out.stopMode).toBe('all')
    })

    it('keeps the reviewer chain empty when nothing is configured', async () => {
      mockedSettings.current = {}
      const out = await getCodeReviewDefaults()
      expect(out.reviewers).toEqual([])
      expect(out.codexModel).toBeNull()
    })

    it('exposes only persisted configuration faults as reviewer health', () => {
      const defaults = pickCodeReviewDefaults({
        codeReview: {
          reviewers: ['ollama'],
          reviewerHealth: {
            ollama: { code: 'NO_MODEL', reason: 'configuration', lastFailureAt: 123 },
            codex: { pausedUntil: 999, reason: 'quota', lastFailureAt: 456 },
          },
        },
      })
      expect(defaults.reviewerConfigFaults).toEqual({
        ollama: { code: 'NO_MODEL', lastFailureAt: 123 },
      })
    })
  })

  describe('reviewer configuration health', () => {
    it('records config faults from a real failed review and clears them after success', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['ollama'] } }

      await reportReviewerFailure('ollama', {
        code: 'NO_MODEL',
        error: 'No model configured for ollama reviewer',
      }, 100)
      expect(reviewerConfigFaultsFromHealth(mockedSettings.current.codeReview)).toEqual({
        ollama: { code: 'NO_MODEL', lastFailureAt: 100 },
      })
      expect(vi.mocked(updateSettingsWith).mock.lastCall[1]).toEqual({ skipUserAction: true })
      expect(await getReviewerConfigHealth()).toMatchObject({
        status: 'warning',
        configFaults: { ollama: { code: 'NO_MODEL' } },
      })

      await reportReviewerSuccess('ollama', 200)
      expect(vi.mocked(updateSettingsWith).mock.lastCall[1]).toEqual({ skipUserAction: true })
      expect(reviewerConfigFaultsFromHealth(mockedSettings.current.codeReview)).toEqual({})
      expect(await getReviewerConfigHealth()).toEqual({ status: 'ok', configFaults: {} })
    })

    it.each([
      ['launch', 'Check the configured Codex executable'],
      ['timeout', 'Retry capability inspection'],
      ['required_rpc', 'Update Codex to a compatible version'],
    ])('keeps the %s speed probe category and projects approved health guidance', async (probeFailure, action) => {
      const reviewer = 'provider:example-cli'
      const code = 'EXECUTION_OPTIONS_UNSUPPORTED'
      const raw = 'synthetic private process output'
      mockedSettings.current = { codeReview: { reviewers: [reviewer] } }
      const stage = probeFailure === 'timeout' ? { probeStage: 'config/read' } : {}
      await reportReviewerFailure(reviewer, { code, probeFailure, ...stage, error: raw }, 100)
      const config = mockedSettings.current.codeReview
      expect(config.reviewerHealth[reviewer]).toEqual({ code, reason: 'configuration', probeFailure, ...stage, failureCount: 1, lastFailureAt: 100 })
      expect(codeReviewSettingsSchema.parse(config)).toEqual(config)
      expect(await getReviewerConfigHealth()).toMatchObject({ status: 'warning', configFaults: {
        [reviewer]: { code, probeFailure, ...stage, message: expect.stringContaining(action) },
      } })
      expect(pickCodeReviewDefaults(mockedSettings.current).reviewerConfigFaults[reviewer].message).toContain(action)
      if (stage.probeStage) expect(pickCodeReviewDefaults(mockedSettings.current).reviewerConfigFaults[reviewer].message).toContain('Last awaited RPC: config/read.')
      await reportReviewerFailure(reviewer, { code, probeFailure: raw, probeStage: raw, error: raw }, 200)
      expect(reviewerConfigFaultsFromHealth(mockedSettings.current.codeReview)).toEqual({ [reviewer]: { code, lastFailureAt: 200 } })
      expect(JSON.stringify(mockedSettings.current)).not.toContain(raw)
      await reportReviewerSuccess(reviewer, 300)
      expect(await getReviewerConfigHealth()).toEqual({ status: 'ok', configFaults: {} })
    })

    it('records a headless command refusal as a warning without pausing or changing optional policy, then clears it', async () => {
      const reviewer = 'provider:example-cli'
      const config = { reviewers: [reviewer], optionalReviewers: [reviewer] }
      mockedSettings.current = { codeReview: config }
      await reportReviewerFailure(reviewer, { code: 'REVIEWER_COMMAND_PERMISSION_DENIED', error: 'synthetic-private-diagnostic' }, 100)
      expect(mockedSettings.current.codeReview).toEqual({ ...config, reviewerHealth: {
        [reviewer]: { code: 'REVIEWER_COMMAND_PERMISSION_DENIED', reason: 'configuration', failureCount: 1, lastFailureAt: 100 },
      } })
      expect(codeReviewSettingsSchema.parse(mockedSettings.current.codeReview)).toEqual(mockedSettings.current.codeReview)
      expect(await getReviewerConfigHealth()).toMatchObject({ status: 'warning', configFaults: { [reviewer]: { code: 'REVIEWER_COMMAND_PERMISSION_DENIED' } } })
      await reportReviewerSuccess(reviewer, 200)
      expect(mockedSettings.current.codeReview).toEqual(config)
    })

    it('persists and reports only safe malformed diagnostics without pausing or changing reviewer policy', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['ollama'], optionalReviewers: ['ollama'] } }
      const config = structuredClone(mockedSettings.current.codeReview)
      await reportReviewerFailure('ollama', {
        code: 'MALFORMED_REVIEW', error: 'synthetic-private-output',
        diagnostics: { reason: 'invalid_json', finishReason: 'synthetic-secret', responseLengthChars: 50000, output: 'synthetic-private-output' },
      }, 100)
      const diagnostics = { reason: 'invalid_json', finishReason: 'unknown', responseLengthChars: 20001, responseLengthCapped: true }
      expect(mockedSettings.current.codeReview).toEqual({ ...config, reviewerHealth: {
        ollama: { code: 'MALFORMED_REVIEW', reason: 'malformed', failureCount: 1, lastFailureAt: 100, diagnostics },
      } })
      expect(codeReviewSettingsSchema.parse(mockedSettings.current.codeReview)).toEqual(mockedSettings.current.codeReview)
      expect(await getReviewerConfigHealth()).toEqual({ status: 'warning', configFaults: {}, malformedReviews: { ollama: { lastFailureAt: 100, diagnostics } } })
      // Missing metrics stay absent, not zero or a claim of truncation.
      await reportReviewerFailure('ollama', { code: 'MALFORMED_REVIEW' }, 200)
      expect(mockedSettings.current.codeReview.reviewerHealth.ollama.diagnostics).toEqual({
        reason: 'unknown', finishReason: 'unknown', responseLengthChars: null, responseLengthCapped: null,
      })
      await reportReviewerSuccess('ollama', 300)
      expect(mockedSettings.current.codeReview).toEqual(config)
    })

    it('keeps an active quota pause when malformed output is reported and cleared', async () => {
      mockedSettings.current = { codeReview: { reviewerHealth: { ollama: { pausedUntil: 500, reason: 'quota', lastFailureAt: 1 } } } }
      await reportReviewerFailure('ollama', { code: 'MALFORMED_REVIEW' }, 100)
      expect(mockedSettings.current.codeReview.reviewerHealth.ollama.pausedUntil).toBe(500)
      expect(await reportReviewerSuccess('ollama', 200)).toBe(false)
      expect(await reportReviewerSuccess('ollama', 600)).toBe(true)
    })

    it('does not turn a real transport failure into a configuration fault', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['ollama'] } }
      expect(await reportReviewerFailure('ollama', { error: 'ollama timed out' }, 100)).toBe(false)
      expect(reviewerConfigFaultsFromHealth(mockedSettings.current.codeReview)).toEqual({})
    })

    it.each([
      { error: 'Reviewer stopped after a 4290-byte diff' },
      { message: 'Reviewer stopped after a 4020-byte diff' },
      { error: 'The reviewer process exhausted its memory capacity and credit allowance: resource exhausted' },
      { error: 'Reviewer process failed', text: 'Review: credit, capacity, quota and rate limit handling changed' },
      { error: 'Reviewer process failed', output: 'HTTP 429: out of credits' },
    ])('keeps non-quota failures transient despite byte counts or model prose: %j', async (failure) => {
      const reviewer = 'provider:example-cli'
      mockedSettings.current = { codeReview: { reviewerFallbackGroups: [[reviewer], ['claude']] } }
      await reportReviewerFailure(reviewer, failure, 1000)
      await vi.dynamicImportSettled()
      expect(mockedSettings.current.codeReview.reviewerHealth[reviewer]).toMatchObject({
        reason: 'provider_error', failureCount: 1,
      })
      expect(mockedSettings.current.codeReview.reviewerHealth[reviewer].pausedUntil).toBeUndefined()
      expect(pickAvailableReviewerGroups(mockedSettings.current.codeReview, 1000)).toEqual([reviewer])
      expect(markProviderUsageLimit).not.toHaveBeenCalled()
    })

    it('persists measured process timeouts in reviewer health without stream contents', async () => {
      await reportReviewerFailure('provider:example-cli', { code: 'REVIEWER_PROCESS_TIMEOUT',
        error: 'Reviewer process emitted output but did not exit — no output activity for 1800000ms', text: 'quota billing', diagnostics: { cli: {
          phase: 'output-open', elapsedMs: 600000, stdoutBytes: 100, stderrBytes: 0,
          argv: '/private/prompt', firstOutputMs: 'secret',
        } } }, 1000)
      const entry = mockedSettings.current.codeReview.reviewerHealth['provider:example-cli']
      expect(entry).toMatchObject({ reason: 'provider_error', diagnostics: { cli: {
        phase: 'output-open', elapsedMs: 600000, stdoutBytes: 100, firstOutputMs: null,
      } } })
      expect(codeReviewSettingsSchema.safeParse({ reviewerHealth: { 'provider:example-cli': entry } }).success).toBe(true)
      expect(JSON.stringify(entry)).not.toContain('/private/prompt')
      expect(JSON.stringify(entry)).not.toContain('secret')
    })

    it('gives timeouts precedence over quota-like diagnostics without marking provider usage', async () => {
      const failure = {
        error: 'ollama reviewer process did not finish — timed out after 300000ms for a 5 KiB (4290 bytes) diff.',
        stderr: 'HTTP 429 quota exhausted',
      }
      mockedSettings.current = { codeReview: {} }
      expect(await reportReviewerFailure('ollama', failure, 1000)).toBe(false)
      expect(mockedSettings.current.codeReview.reviewerHealth).toBeUndefined()
      await reportReviewerFailure('provider:example-cli', failure, 1000)
      await vi.dynamicImportSettled()
      expect(mockedSettings.current.codeReview.reviewerHealth['provider:example-cli']).toMatchObject({
        reason: 'provider_error', failureCount: 1,
      })
      expect(mockedSettings.current.codeReview.reviewerHealth['provider:example-cli'].pausedUntil).toBeUndefined()
      expect(markProviderUsageLimit).not.toHaveBeenCalled()
    })

    it.each([
      { error: 'HTTP 429' },
      { error: 'HTTP/1.1 429' },
      { error: 'Your credit balance is too low' },
      { message: 'status 402' },
      { stderr: 'statusCode: 429' },
      { stderr: 'status_code=402' },
      { stderr: '429 Too Many Requests' },
      { error: 'insufficient_quota' },
      { error: "You've hit your usage limit" },
      { error: 'out of credits' },
      { status: 429 },
      { statusCode: 402 },
      { code: 'rate_limit_exceeded' },
      { error: { code: 'insufficient_quota' } },
      { reason: 'quota', error: 'Reviewer timed out after 300000ms' },
    ])('preserves provider quota evidence and explicit quota reports: %j', async (failure) => {
      const reviewer = 'provider:example-cli'
      mockedSettings.current = { codeReview: {} }
      await reportReviewerFailure(reviewer, failure, 1000)
      await vi.dynamicImportSettled()
      expect(mockedSettings.current.codeReview.reviewerHealth[reviewer]).toMatchObject({
        reason: 'quota', pausedUntil: 1000 + REVIEWER_PAUSE_MS,
      })
      expect(markProviderUsageLimit).toHaveBeenCalledWith('example-cli', expect.any(Object))
    })

    it('preserves another reviewer failure arriving while a success clears its warning', async () => {
      mockedSettings.current = { codeReview: {
        reviewerHealth: { opencode: { code: 'REVIEWER_ACCESS_DENIED', reason: 'configuration', lastFailureAt: 100 } },
      } }
      await Promise.all([
        reportReviewerSuccess('opencode', 200),
        reportReviewerFailure('ollama', { code: 'NO_MODEL' }, 200),
      ])
      expect(mockedSettings.current.codeReview.reviewerHealth).toEqual({
        ollama: { code: 'NO_MODEL', reason: 'configuration', failureCount: 1, lastFailureAt: 200 },
      })
    })

    it('counts concurrent provider failures against the persisted record and pauses on the second', async () => {
      const reviewer = 'provider:opencode-zen'
      mockedSettings.current = { codeReview: { reviewerFallbackGroups: [[reviewer], ['claude']] } }
      const transient = { error: 'Unexpected server error. Check server logs for details.' }
      await Promise.all([
        reportReviewerFailure(reviewer, transient, 1000),
        reportReviewerFailure(reviewer, transient, 1000),
      ])
      expect(mockedSettings.current.codeReview.reviewerHealth[reviewer]).toMatchObject({
        pausedUntil: 1000 + REVIEWER_PAUSE_MS,
        reason: 'unavailable',
        failureCount: 2,
      })
      expect(pickAvailableReviewerGroups(mockedSettings.current.codeReview, 1000)).toEqual(['claude'])
    })

    it('recognizes free API quota limits and pauses provider for 24h', async () => {
      mockedSettings.current = { codeReview: {
        reviewerFallbackGroups: [['provider:opencode-orcarouter'], ['provider:nvidia-nim'], ['claude']],
      } }

      // Initial active group is tier 0
      expect(pickAvailableReviewerGroups(mockedSettings.current.codeReview, 1000)).toEqual(['provider:opencode-orcarouter'])

      // Quota limit hit: "hit our limit for the day"
      const recorded = await reportReviewerFailure('provider:opencode-orcarouter', {
        error: 'You have hit our limit for the day. Please upgrade or try again tomorrow.',
      }, 1000)
      expect(recorded).toBe(true)
      expect(mockedSettings.current.codeReview.reviewerHealth['provider:opencode-orcarouter']).toMatchObject({
        pausedUntil: 1000 + REVIEWER_PAUSE_MS,
        reason: 'quota',
        failureCount: 1,
        lastFailureAt: 1000,
      })

      // Fallback system activates next tier
      expect(pickAvailableReviewerGroups(mockedSettings.current.codeReview, 1000)).toEqual(['provider:nvidia-nim'])
    })

    it('recognizes orcarouter/free allowance exhaustion from error or stderr as a quota pause', async () => {
      mockedSettings.current = { codeReview: {
        reviewerFallbackGroups: [['provider:opencode-orcarouter'], ['provider:nvidia-nim']],
      } }

      const recorded = await reportReviewerFailure('provider:opencode-orcarouter', {
        stderr: 'your orcarouter/free allowance is used up — top up your balance and call a specific model with wallet billing to keep going https://www.orcarouter.ai/console/billing?ref=err_free_used#add-credits (request id: 202610050240447368436058268d9d6QLnEhQ5n)',
      }, 2000)
      expect(recorded).toBe(true)
      expect(mockedSettings.current.codeReview.reviewerHealth['provider:opencode-orcarouter']).toMatchObject({
        pausedUntil: 2000 + REVIEWER_PAUSE_MS,
        reason: 'quota',
        failureCount: 1,
        lastFailureAt: 2000,
      })
      expect(pickAvailableReviewerGroups(mockedSettings.current.codeReview, 2000)).toEqual(['provider:nvidia-nim'])
    })

    it('accepts an explicit failure reason (e.g. quota or unavailable) directly from an agent', async () => {
      mockedSettings.current = { codeReview: {
        reviewerFallbackGroups: [['provider:opencode-orcarouter'], ['provider:nvidia-nim']],
      } }

      const recorded = await reportReviewerFailure('provider:opencode-orcarouter', {
        reason: 'quota',
        error: 'Custom quota error message from agent',
      }, 3000)
      expect(recorded).toBe(true)
      expect(mockedSettings.current.codeReview.reviewerHealth['provider:opencode-orcarouter']).toMatchObject({
        pausedUntil: 3000 + REVIEWER_PAUSE_MS,
        reason: 'quota',
        failureCount: 1,
        lastFailureAt: 3000,
      })
      expect(pickAvailableReviewerGroups(mockedSettings.current.codeReview, 3000)).toEqual(['provider:nvidia-nim'])
    })

    it('tracks repeated provider errors and marks provider temporarily unavailable on second failure', async () => {
      mockedSettings.current = { codeReview: {
        reviewerFallbackGroups: [['provider:opencode-zen'], ['provider:antigravity-cli']],
      } }

      // 1st failure: general provider error (e.g. 500 or timeout), not yet paused
      const first = await reportReviewerFailure('provider:opencode-zen', {
        error: 'Unexpected server error. Check server logs for details.',
      }, 1000)
      expect(first).toBe(true)
      expect(mockedSettings.current.codeReview.reviewerHealth['provider:opencode-zen']).toMatchObject({
        reason: 'provider_error',
        failureCount: 1,
        lastFailureAt: 1000,
      })
      expect(mockedSettings.current.codeReview.reviewerHealth['provider:opencode-zen'].pausedUntil).toBeUndefined()
      // Still tier 0 on 1st transient failure
      expect(pickAvailableReviewerGroups(mockedSettings.current.codeReview, 1000)).toEqual(['provider:opencode-zen'])

      // 2nd failure: repeated failure triggers temporary unavailability
      const second = await reportReviewerFailure('provider:opencode-zen', {
        error: 'Unexpected server error. Check server logs for details.',
      }, 1500)
      expect(second).toBe(true)
      expect(mockedSettings.current.codeReview.reviewerHealth['provider:opencode-zen']).toMatchObject({
        pausedUntil: 1500 + REVIEWER_PAUSE_MS,
        reason: 'unavailable',
        failureCount: 2,
        lastFailureAt: 1500,
      })

      // Next tier is now active!
      expect(pickAvailableReviewerGroups(mockedSettings.current.codeReview, 1500)).toEqual(['provider:antigravity-cli'])
    })
  })

  describe('getReviewerCliInstalled', () => {
    it('probes only CLI reviewers, resolving each through reviewerCliBinary', async () => {
      const probed = []
      commandExistsMock.impl = async (binary) => { probed.push(binary); return binary !== 'agy' }
      const out = await getReviewerCliInstalled()
      expect(out).toEqual({ claude: true, antigravity: false, codex: true, grok: true, cursor: true, opencode: true, kilo: true, kimi: true, pi: true })
      expect(probed.sort()).toEqual(['agy', 'claude', 'codex', 'cursor-agent', 'grok', 'kilo', 'kimi', 'opencode', 'pi'])
    })

    it('caches the result within the TTL — a second call does not re-probe', async () => {
      let calls = 0
      commandExistsMock.impl = async () => { calls += 1; return true }
      await getReviewerCliInstalled()
      const initialCalls = calls
      await getReviewerCliInstalled()
      expect(calls).toBe(initialCalls) // one probe per CLI reviewer, only on the first call
    })

    it('probes with the longer 15s timeout these heavier agentic CLIs need', async () => {
      const seenOpts = []
      commandExistsMock.impl = async (_binary, _args, opts) => { seenOpts.push(opts); return true }
      await getReviewerCliInstalled()
      expect(seenOpts).toEqual(seenOpts.map(() => ({ timeoutMs: 15_000 })))
    })
  })

  describe('resolveReviewLoopOptions', () => {
    it('uses the reviewer config normalizer by default', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['copilot'] } }
      const out = await resolveReviewLoopOptions({ reviewers: ['grok'] })
      expect(out.reviewers).toEqual(['grok'])
    })

    // Reviewers inspecting public PR content are advisory only — the follow-up
    // must never hand an untrusted diff to a second process with write authority.
    // Pinned on the resolver itself because this is the one place the rule lives:
    // a task pin and a saved default that both ask for it are still refused.
    it('forces reviewerApplies off no matter what the task or the defaults ask for', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['codex'], reviewerApplies: true } }
      const out = await resolveReviewLoopOptions({ reviewerApplies: true }, testDeps)
      expect(out.reviewerApplies).toBe(false)
    })

    it('falls back from a paused scheduled task reviewer to the first healthy system tier', async () => {
      const pausedUntil = Date.now() + 60_000
      mockedSettings.current = {
        codeReview: {
          reviewers: ['codex'],
          reviewerFallbackGroups: [['codex'], ['ollama'], ['claude']],
          reviewerHealth: {
            grok: { pausedUntil },
            codex: { pausedUntil },
          },
        },
      }

      const out = await resolveReviewLoopOptions({ reviewers: ['grok'] }, testDeps)

      expect(out.reviewers).toEqual(['ollama'])
    })

    it('assembles a reviewer-keyed model map from the per-CLI-reviewer scalars', async () => {
      mockedSettings.current = {
        codeReview: {
          reviewers: ['codex', 'claude'],
          codexModel: 'gpt-5.6-sol',
          claudeModel: 'qwen2.5:7b',
        },
      }
      const out = await resolveReviewLoopOptions({}, testDeps)
      expect(out.reviewerModels).toEqual({ codex: 'gpt-5.6-sol', claude: 'qwen2.5:7b' })
      // The codex-scalar option is gone — callers thread the map now.
      expect(out.codexModel).toBeUndefined()
    })

    it('omits reviewers with no configured model (absent = CLI default)', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['codex', 'claude'], codexModel: 'gpt-5.6-sol' } }
      const out = await resolveReviewLoopOptions({}, testDeps)
      expect(out.reviewerModels).toEqual({ codex: 'gpt-5.6-sol' })
    })

    it('returns an empty map when no reviewer has a configured model', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['copilot', 'codex'] } }
      const out = await resolveReviewLoopOptions({}, testDeps)
      expect(out.reviewerModels).toEqual({})
    })

    it('carries a local-LLM model pin too, so a per-task one can reach the endpoint (#3133)', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['copilot', 'ollama'], ollamaModel: 'codellama' } }
      const out = await resolveReviewLoopOptions({}, testDeps)
      // /api/code-review/local's own default reads the GLOBAL settings scalar and
      // can't see a task-level pin, so the pin has to travel in this map instead
      // of being dropped as a CLI-only concern.
      expect(out.reviewerModels).toEqual({ ollama: 'codellama' })
    })

    it('lets a task-level model map (including an explicitly empty one) override the defaults', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['codex'], codexModel: 'gpt-5.6-sol' } }
      const pinned = await resolveReviewLoopOptions({ reviewerModels: { codex: 'gpt-tier-b' } }, testDeps)
      expect(pinned.reviewerModels).toEqual({ codex: 'gpt-tier-b' })
      // An explicit `{}` is a real "use each reviewer's own default for this task"
      // choice, not an absent field — it must not fall back to the scalars.
      const cleared = await resolveReviewLoopOptions({ reviewerModels: {} }, testDeps)
      expect(cleared.reviewerModels).toEqual({})
    })

    it('carries an antigravity model pin and splits a suffixed id into model + effort', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['antigravity'], antigravityModel: 'gemini-3.6-flash' } }
      expect((await resolveReviewLoopOptions({}, testDeps)).reviewerModels)
        .toEqual({ antigravity: 'gemini-3.6-flash' })
      // `agy models` lists each tier as its own id; agy validates the model/effort
      // PAIR, so a typed suffixed pin has to reach the invocation already split.
      mockedSettings.current = { codeReview: { reviewers: ['antigravity'], antigravityModel: 'gemini-3.6-flash-high' } }
      __resetCodeReviewDefaultsCache()
      const split = await resolveReviewLoopOptions({}, testDeps)
      expect(split.reviewerModels).toEqual({ antigravity: 'gemini-3.6-flash' })
      expect(split.reviewerEfforts).toEqual({ antigravity: 'high' })
    })

    it('drops a pin on a reviewer that takes no model', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['copilot'] } }
      const out = await resolveReviewLoopOptions({ reviewerModels: { copilot: 'nope', '@bot': 'nope' } }, testDeps)
      expect(out.reviewerModels).toEqual({})
    })

    it('inherits the defaults\' ~max round caps when the task pinned none', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['ollama'], reviewerMaxRounds: { ollama: 1 } } }
      const out = await resolveReviewLoopOptions({}, testDeps)
      expect(out.reviewerMaxRounds).toEqual({ ollama: 1 })
    })

    it('lets a task-level cap map (including an explicitly empty one) override the defaults', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['ollama'], reviewerMaxRounds: { ollama: 1 } } }
      const pinned = await resolveReviewLoopOptions({ reviewerMaxRounds: { ollama: 3 } }, testDeps)
      expect(pinned.reviewerMaxRounds).toEqual({ ollama: 3 })
      // An explicitly empty map is a real "no caps for this task" choice.
      const cleared = await resolveReviewLoopOptions({ reviewerMaxRounds: {} }, testDeps)
      expect(cleared.reviewerMaxRounds).toEqual({})
    })

    // The effort map is the twin of the model map above and rides the same
    // returned bundle. Dropping the `reviewerEfforts` key here silently disables
    // every per-reviewer effort pin across the review loop, so these pin the key
    // itself as much as the precedence.
    it('assembles a reviewer-keyed effort map from the per-reviewer scalars', async () => {
      mockedSettings.current = {
        codeReview: {
          reviewers: ['codex', 'claude'],
          codexEffort: 'xhigh',
          claudeEffort: 'high',
        },
      }
      const out = await resolveReviewLoopOptions({}, testDeps)
      expect(out.reviewerEfforts).toEqual({ codex: 'xhigh', claude: 'high' })
    })

    it('omits reviewers with no configured effort (absent = the reviewer\'s own default)', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['codex', 'claude'], codexEffort: 'high' } }
      const out = await resolveReviewLoopOptions({}, testDeps)
      expect(out.reviewerEfforts).toEqual({ codex: 'high' })
    })

    it('returns an empty effort map when no reviewer has one configured', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['copilot', 'codex'] } }
      const out = await resolveReviewLoopOptions({}, testDeps)
      expect(out.reviewerEfforts).toEqual({})
    })

    it('carries a local-LLM effort pin too, so a per-task one can reach the endpoint', async () => {
      // `/api/code-review/local`'s own default reads the GLOBAL settings scalar
      // and can't see a task-level pin, so the pin travels in this map instead.
      mockedSettings.current = { codeReview: { reviewers: ['copilot', 'ollama'], ollamaEffort: 'low' } }
      const out = await resolveReviewLoopOptions({}, testDeps)
      expect(out.reviewerEfforts).toEqual({ ollama: 'low' })
    })

    it('lets a task-level effort map (including an explicitly empty one) override the defaults', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['codex'], codexEffort: 'high' } }
      const pinned = await resolveReviewLoopOptions({ reviewerEfforts: { codex: 'minimal' } }, testDeps)
      expect(pinned.reviewerEfforts).toEqual({ codex: 'minimal' })
      // An explicit `{}` is a real "use each reviewer's own default effort for
      // this task" choice, not an absent field.
      const cleared = await resolveReviewLoopOptions({ reviewerEfforts: {} }, testDeps)
      expect(cleared.reviewerEfforts).toEqual({})
    })

    it('drops an effort pin a reviewer\'s own ladder does not accept', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['antigravity', 'copilot'] } }
      // `agy` really does reject `--effort max`, and `copilot` is a GitHub review
      // with no effort control at all — both are dropped, not clamped.
      const out = await resolveReviewLoopOptions(
        { reviewerEfforts: { antigravity: 'max', copilot: 'high', '@bot': 'high' } },
        testDeps,
      )
      expect(out.reviewerEfforts).toEqual({})
    })

    it('strips only the unusable entries from a mixed effort map', async () => {
      mockedSettings.current = { codeReview: { reviewers: ['codex', 'antigravity'] } }
      const out = await resolveReviewLoopOptions(
        { reviewerEfforts: { codex: 'minimal', antigravity: 'max' } },
        testDeps,
      )
      // `minimal` is on codex's ladder and `max` is not on agy's — one bad entry
      // must not take the whole map down with it.
      expect(out.reviewerEfforts).toEqual({ codex: 'minimal' })
    })

    it('drops a stale out-of-ladder scalar from the saved defaults', async () => {
      // settings.json is hand-editable, so the scalars are re-validated rather
      // than trusted — an unusable level must not surface as a pin.
      mockedSettings.current = { codeReview: { reviewers: ['antigravity'], antigravityEffort: 'ultra' } }
      const out = await resolveReviewLoopOptions({}, testDeps)
      expect(out.reviewerEfforts).toEqual({})
    })
  })


})
