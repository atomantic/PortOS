import SHIPPED_PROVIDERS from '../../../../data.reference/providers.json';
import { apiGenerationOptions } from '../../../../server/lib/aiToolkit/internal/generationOptions.js';
import { LOCAL_RUNTIME_MANAGE_URLS } from '../../../../server/lib/modelPinMembership.js';
import { PROVIDER_GATEWAY_IDS } from '../../../../server/lib/provider/providerGateways.js';
import { buildAgentGeneration } from '../../../../server/lib/opencodeConfig.js';
import { CUSTOM_OPENAI_NAMESPACE } from '../../../../server/lib/serviceDefinitions.js';
import { describe, it, expect } from 'vitest';
import {
  ANTIGRAVITY_CONFIGURED_DEFAULT,
  CODEX_CONFIGURED_DEFAULT,
  GROK_CONFIGURED_DEFAULT,
  filterSelectableModels,
  KIMI_CONFIGURED_DEFAULT,
  mergeModelLists,
  effortLevelsForProvider,
  generationControlsFor,
  resolveCliEffort,
  CLAUDE_EFFORT_LEVELS,
  CODEX_EFFORT_LEVELS,
  GROK_EFFORT_LEVELS,
  isConfiguredDefaultModel,
  configuredDefaultIn,
  splitAntigravityModel,
  antigravityBaseModels,
  antigravityModelEffortLevels,
  selectableModelsForProvider,
  withStaleAntigravityPin,
  effortAwareModelOptions,
  resolveProviderModelOptions,
  codexCatalogModelIds,
  providerModelList,
  providerModelOptions,
  providerOwnModel,
  startingModelFor,
  MODEL_SOURCE,
  effectiveModelFor,
  effortSurvivingModel,
  seedModelEffort,
} from './providerModels.js';
import {
  filterGenerationModels,
  isEmbeddingModel,
  isVisionModel,
  isVisionCapableCliProvider,
  visionLocalModelFilter,
  isToolUseModel,
  localToolUseHint,
  withToolUseOptionLabel,
  withModelCapabilityOptionLabel,
  modelCapabilityInfo,
} from '../localModelHeuristics.js';
import {
  publicReviewSelectionPolicy,
  supportsPublicReviewPosture,
  PUBLIC_REVIEW_ACTIONS_POSTURE,
  PUBLIC_REVIEW_NO_TOOL_POSTURE,
} from './providerSelection.js';
import { localBackendForProvider } from './providerEndpoints.js';
import {
  knownProviderContextWindow,
  CODEX_CONTEXT_WINDOW,
  GEMINI_CONTEXT_WINDOW,
  GROK_CONTEXT_WINDOW,
  KIMI_CONTEXT_WINDOW,
  CONTEXT_WINDOW_SOURCE,
  catalogModelContextWindow,
  effectiveModelContextWindow,
  resolveModelContextWindow,
  modelOptionLabel,
} from './providerContextWindows.js';
import { isKimiProvider } from './providerTypes.js';
import { supportsModelRefresh, credentialSource, providerCardState, PROVIDER_CARD_STATE } from './providerReadiness.js';
// Use the server decorator to test the shipped catalog's actual refresh derivation.
import { withRefreshCapabilityList } from '../../../../server/lib/aiToolkit/internal/modelFetchers.js';
import * as serverProviderModels from '../../../../server/lib/provider/providerModels.js';

// The client resolves its own ladder and clamps through the server's
// clampEffortToLadder; the server's resolveCliEffort decides what the CLI
// actually receives. On a full provider record the two must agree, or the UI
// names a level the run won't use — so every case is asserted against both.
describe('resolveCliEffort', () => {
  const AGY = { id: 'antigravity-cli', command: 'agy' };
  const CLAUDE = { id: 'claude-code', command: 'claude' };
  const CODEX = { id: 'codex', command: 'codex' };
  const GROK = { id: 'grok-cli', command: 'grok' };
  const KIMI = { id: 'kimi-cli', command: 'kimi' };

  it.each([
    ['supported value passes through', 'medium', AGY, 'medium'],
    ['above agy ladder clamps down', 'xhigh', AGY, 'high'],
    ['max clamps to agy high', 'max', AGY, 'high'],
    ['ultra clamps to agy high', 'ultra', AGY, 'high'],
    ['below agy ladder takes the weakest', 'minimal', AGY, 'low'],
    ['codex-only ultra clamps on claude', 'ultra', CLAUDE, 'max'],
    ['codex-only minimal clamps on claude', 'minimal', CLAUDE, 'low'],
    ['codex accepts its whole ladder', 'minimal', CODEX, 'minimal'],
    ['codex accepts max', 'max', CODEX, 'max'],
    ['ultra resolves to codex max without a supported model', 'ultra', CODEX, 'max'],
    ['unknown value yields no flag', 'bogus', AGY, null],
    ['effort-less provider yields no flag', 'high', KIMI, null],
    // grok's ladder tops out at xhigh, so a level saved against claude/codex
    // clamps rather than dropping — on BOTH sides of the mirror.
    ['grok accepts its whole ladder', 'xhigh', GROK, 'xhigh'],
    ['above grok ladder clamps to xhigh', 'max', GROK, 'xhigh'],
    ['ultra clamps to grok xhigh', 'ultra', GROK, 'xhigh'],
    ['below grok ladder takes the weakest', 'minimal', GROK, 'low'],
    ['unset yields no flag', '', AGY, null],
    ['null yields no flag', null, CLAUDE, null],
  ])('%s', (_label, effort, provider, expected) => {
    expect(resolveCliEffort(effort, provider)).toBe(expected);
    expect(serverProviderModels.resolveCliEffort(effort, provider)).toBe(expected);
  });

  it('passes Ultra through for Sol and Terra but clamps it for Luna', () => {
    for (const model of ['gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra']) {
      expect(resolveCliEffort('ultra', CODEX, model)).toBe('ultra');
      expect(serverProviderModels.resolveCliEffort('ultra', CODEX, model)).toBe('ultra');
    }
    expect(resolveCliEffort('ultra', CODEX, 'gpt-5.6-luna')).toBe('max');
    expect(serverProviderModels.resolveCliEffort('ultra', CODEX, 'gpt-5.6-luna')).toBe('max');
  });
});

// These drive the Effort/model pickers in the CoS task + schedule forms. The
// client helper delegates to server/lib/provider/providerModels.js and adds the
// published-field fallback, so pin both sides together here.
describe('effortLevelsForProvider', () => {
  const CASES = [
    ['antigravity CLI', { id: 'antigravity-cli', command: 'agy' }, ['low', 'medium', 'high']],
    ['antigravity TUI', { id: 'antigravity-tui' }, ['low', 'medium', 'high']],
    ['path-configured agy', { id: 'custom', command: '/Users/x/.local/bin/agy' }, ['low', 'medium', 'high']],
    ['claude code', { id: 'claude-code', command: 'claude' }, CLAUDE_EFFORT_LEVELS],
    ['codex', { id: 'codex', command: 'codex' }, CODEX_EFFORT_LEVELS],
    ['OpenCode Ollama', { id: 'opencode-ollama', command: 'opencode', ollamaBacked: true }, ['low', 'medium', 'high']],
    // OpenCode forwards `reasoningEffort` to whichever local backend it is wired
    // to, so the ladder belongs to every local namespace, not just Ollama.
    ['OpenCode llama TUI', { id: 'opencode-llama-tui', command: 'opencode', llamaBacked: true }, ['low', 'medium', 'high']],
    ['OpenCode MTPLX', { id: 'opencode-mtplx', command: 'opencode', mtplxBacked: true }, ['low', 'medium', 'high']],
    ['OpenCode vLLM TUI', { id: 'opencode-vllm-tui', command: 'opencode', vllmBacked: true }, ['low', 'medium', 'high']],
    ['OpenCode SGLang TUI', { id: 'opencode-sglang-tui', command: 'opencode', sglangBacked: true }, ['low', 'medium', 'high']],
    ['OpenCode LM Studio', { id: 'opencode-lmstudio', command: 'opencode', lmstudioBacked: true }, ['low', 'medium', 'high']],
    ['OpenCode with no local backend', { id: 'opencode', command: 'opencode' }, null],
    // grok DOES have an effort control (`--reasoning-effort`, aliased `--effort`);
    // its ladder stops at xhigh, which is why it is not simply CLAUDE's.
    ['grok CLI', { id: 'grok-cli', command: 'grok' }, GROK_EFFORT_LEVELS],
    ['grok TUI', { id: 'grok-tui' }, GROK_EFFORT_LEVELS],
    ['path-configured grok', { id: 'custom', command: '/Users/x/.grok/bin/grok' }, GROK_EFFORT_LEVELS],
    // The bare `grok` id is the HTTP API provider — no CLI, so no flag to carry a level.
    ['grok API provider', { id: 'grok', type: 'api' }, null],
    ['blank command is not claude', { id: 'ollama' }, null],
  ];

  it.each(CASES)('%s', (_label, provider, expected) => {
    expect(effortLevelsForProvider(provider)).toEqual(expected);
    expect(serverProviderModels.effortLevelsForProvider(provider)).toEqual(expected);
  });

  // Codex's ladder is model-gated in BOTH directions: the gpt-6 family adds
  // `ultra` and drops `minimal` (sending it fails the run with HTTP 400
  // `unsupported_value`). A client that still offers the rung shows the user a
  // level whose only outcome is a dead run, so pin the gate on both sides.
  it.each([
    ['gpt-6-astra', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']],
    ['gpt-6.1-nova', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['gpt-5.6-sol', ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']],
    ['gpt-5.3-codex-spark', CODEX_EFFORT_LEVELS],
  ])('codex ladder for %s', (model, expected) => {
    const codex = { id: 'codex', command: 'codex' };
    expect(effortLevelsForProvider(codex, model)).toEqual(expected);
    expect(serverProviderModels.effortLevelsForProvider(codex, model)).toEqual(expected);
  });
});

// Which providers the Generation Defaults block is offered for. The rule has to
// match what the server actually forwards, or the editor advertises a control
// that does nothing: `buildAgentGeneration` (server/lib/opencodeConfig.js) for
// the OpenCode wrappers, `apiGenerationOptions`
// (server/lib/aiToolkit/internal/generationOptions.js) for HTTP runs.
describe('generationControlsFor', () => {
  it.each([
    ['OpenCode llama TUI', { id: 'opencode-llama-tui', type: 'tui', command: 'opencode', llamaBacked: true }, { temperature: true, topP: true, thinking: true }],
    ['OpenCode MTPLX', { id: 'opencode-mtplx', type: 'tui', command: 'opencode', mtplxBacked: true }, { temperature: true, topP: true, thinking: true }],
    // vLLM routes the thinking toggle through the chat template like the other
    // two. Both sides were written before `vllmBacked` existed, so the editor
    // hid the whole block while the server discarded every control anyway
    // (#4765).
    ['OpenCode vLLM TUI', { id: 'opencode-vllm-tui', type: 'tui', command: 'opencode', vllmBacked: true }, { temperature: true, topP: true, thinking: true }],
    // SGLang takes the same chat-template thinking toggle, and shipped with the
    // controls wired from day one so it never repeated vLLM's hole.
    ['OpenCode SGLang TUI', { id: 'opencode-sglang-tui', type: 'tui', command: 'opencode', sglangBacked: true }, { temperature: true, topP: true, thinking: true }],
    // A Claude harness on Ollama is forwarded only MAX_THINKING_TOKENS
    // (server/lib/cliChildEnv.js) — it owns its own sampling.
    ['Claude Ollama TUI', { id: 'claude-ollama-tui', type: 'tui', command: 'claude', ollamaBacked: true }, { temperature: false, topP: false, thinking: true }],
    ['blank Claude command', { id: 'claude-ollama', type: 'tui', command: '', ollamaBacked: true }, { temperature: false, topP: false, thinking: true }],
    // ...but a Claude harness on ANY OTHER local backend gets no control at all.
    // MAX_THINKING_TOKENS is the harness's only thinking lever, and it means
    // "off" solely on Ollama; SGLang takes `chat_template_kwargs.enable_thinking`,
    // which the Anthropic wire cannot carry, so the toggle would pin a value
    // nothing reads. Sampling was never forwardable on a Claude harness either,
    // which would have left the block rendering one inert select.
    ['Claude SGLang TUI', { id: 'claude-sglang-tui', type: 'tui', command: 'claude', sglangBacked: true }, null],
    // LM Studio forwards temperature/top_p like any OpenAI-compatible endpoint,
    // but reasoning is a property of the LOADED model instance there — no
    // per-request field carries it, so the toggle would pin a value nothing
    // reads (THINKING_STYLE.lmstudio is null on the server).
    ['OpenCode LM Studio', { id: 'opencode-lmstudio', type: 'tui', command: 'opencode', lmstudioBacked: true }, { temperature: true, topP: true, thinking: false }],
    ['native Ollama API', { id: 'ollama', type: 'api', endpoint: 'http://localhost:11434/v1' }, { temperature: true, topP: true, thinking: true }],
    // OrcaRouter proxies cloud models that own their own reasoning switch.
    ['OpenCode OrcaRouter', { id: 'opencode-orcarouter', type: 'tui', command: 'opencode', orcarouterBacked: true }, { temperature: true, topP: true, thinking: false }],
    // Same posture for every gateway: upstream models own their reasoning switch.
    ['OpenCode OpenRouter', { id: 'opencode-openrouter', type: 'tui', command: 'opencode', gatewayBacked: 'openrouter' }, { temperature: true, topP: true, thinking: false }],
    ['OpenCode NVIDIA NIM', { id: 'opencode-nvidia-nim', type: 'tui', command: 'opencode', gatewayBacked: 'nvidia-nim' }, { temperature: true, topP: true, thinking: false }],
    ['OpenCode Nodecode', { id: 'opencode-nodecode', type: 'tui', command: 'opencode', gatewayBacked: 'nodecode' }, { temperature: true, topP: true, thinking: false }],
    ['OpenCode Atlara', { id: 'opencode-atlara', type: 'tui', command: 'opencode', gatewayBacked: 'atlara' }, { temperature: true, topP: true, thinking: false }],
    ['cloud API provider', { id: 'anthropic', type: 'api', endpoint: 'https://api.anthropic.com/v1' }, null],
    ['vendor CLI', { id: 'claude-code', type: 'cli', command: 'claude' }, null],
    // Codex, Hermes and Pi never read temperature, top_p or thinking from the
    // provider record (no harness branch in server/lib/cliChildEnv.js or
    // opencodeConfig.js), so a local or gateway record must not offer them.
    ['shipped Codex Ollama', SHIPPED_PROVIDERS.providers['codex-ollama'], null],
    ['shipped Codex LM Studio', SHIPPED_PROVIDERS.providers['codex-lmstudio'], null],
    ['materialized Hermes on Ollama', { id: 'hermes.cli@ollama', type: 'cli', command: 'hermes', ollamaBacked: true }, null],
    ['materialized Pi on a hosted gateway', { id: 'pi.cli@nvidia-nim', type: 'cli', command: 'pi', gatewayBacked: 'nvidia-nim' }, null],
    // OpenCode on a custom OpenAI-compatible service forwards temperature and
    // top_p; the gateway-style posture (no thinking toggle) applies to it.
    ['OpenCode custom OpenAI-compatible', { id: 'opencode.cli@custom-openai', type: 'cli', command: 'opencode', customOpenaiBacked: true }, { temperature: true, topP: true, thinking: false }],
    // Direct API sampling is forwarded only from a local backend
    // (apiGenerationOptions returns {} otherwise), so neither a hosted gateway
    // nor a custom OpenAI-compatible endpoint offers controls.
    ['direct API on a hosted gateway', { id: 'openrouter-api', type: 'api', gatewayBacked: 'openrouter' }, null],
    ['direct API on a custom OpenAI-compatible service', { id: 'custom-openai-api', type: 'api', customOpenaiBacked: true, endpoint: 'https://models.example.test/v1' }, null],
    // Plain OpenCode with no backend marker has no namespace for buildAgentGeneration to key on.
    ['plain OpenCode', { id: 'opencode', type: 'tui', command: 'opencode' }, null],
    // The Claude harness forwards a thinking signal only through the persisted
    // ollamaBacked marker (cliChildEnv.js); an endpoint alone does not qualify.
    ['Claude harness on an Ollama endpoint without the marker', { id: 'claude-ollama-endpoint', type: 'tui', command: 'claude', endpoint: 'http://127.0.0.1:11434' }, null],
  ])('%s', (_label, provider, expected) => {
    expect(generationControlsFor(provider)).toEqual(expected);
  });
});

describe('generation controls match direct API forwarding', () => {
  const generation = { temperature: 0.73, topP: 0.91, thinking: false };
  const localBackends = Object.keys(LOCAL_RUNTIME_MANAGE_URLS).map((id) => [id, { [`${id}Backed`]: true }]);

  it.each([
    ...localBackends,
    ['ollama (native provider ID)', { id: 'ollama' }],
    ...PROVIDER_GATEWAY_IDS.map((id) => [id, { id }]),
  ])('direct API on %s', (_id, identity) => {
    const provider = { type: 'api', ...identity, ...generation };
    const options = apiGenerationOptions(provider);

    const controls = {
      temperature: options.temperature === generation.temperature,
      topP: options.top_p === generation.topP,
      thinking: typeof (options.think ?? options.chat_template_kwargs?.enable_thinking) === 'boolean',
    };

    expect(generationControlsFor(provider)).toEqual(Object.values(controls).some(Boolean) ? controls : null);
  });
});

describe('generation controls match OpenCode forwarding', () => {
  // buildAgentGeneration keys on the OpenCode namespace; a namespace with no
  // THINKING_STYLE row forwards nothing, so the editor must hide the block.
  const generation = { temperature: 0.73, topP: 0.91, thinking: false };
  const providerFor = (id, marker) => ({ id: `opencode-${id}`, type: 'tui', command: 'opencode', ...marker });
  const cases = [
    ...Object.keys(LOCAL_RUNTIME_MANAGE_URLS).map((id) => [id, providerFor(id, { [`${id}Backed`]: true })]),
    ...PROVIDER_GATEWAY_IDS.map((id) => [id, providerFor(id, { gatewayBacked: id })]),
    ['portos-custom', providerFor(CUSTOM_OPENAI_NAMESPACE, { customOpenaiBacked: true })],
  ];

  it.each(cases)('OpenCode namespace %s', (key, provider) => {
    const build = buildAgentGeneration(generation, key);
    const controls = {
      temperature: build?.temperature === generation.temperature,
      topP: build?.topP === generation.topP,
      thinking: typeof (build?.think ?? build?.chat_template_kwargs?.enable_thinking) === 'boolean',
    };

    expect(generationControlsFor(provider)).toEqual(Object.values(controls).some(Boolean) ? controls : null);
  });
});

describe('effortLevelsForProvider on a sanitized inventory', () => {
  // The safe settings payload (server/services/aiAssignments.js) omits command/
  // path/env and publishes the derived ladder instead. The server's own answer
  // for such a record is null, so the published fields are the only rung —
  // except for Antigravity, whose server null is final: the catalog names no
  // tier for that model, and the provider-level ladder must not resurrect one.
  const CATALOG = ['gemini-3.6-flash-high', 'gemini-3.6-flash-medium', 'gemini-3.6-flash-low', 'claude-sonnet-4-6'];

  it('reads the published ladder, but never lets it resurrect an Antigravity tier', () => {
    const agy = {
      id: 'antigravity-cli',
      models: CATALOG,
      effortLevels: ['low', 'medium', 'high'],
      effortLevelsByModel: { 'gemini-3.6-flash': ['low', 'medium', 'high'] },
    };
    expect(effortLevelsForProvider(agy, 'gemini-3.6-flash')).toEqual(['low', 'medium', 'high']);
    expect(effortLevelsForProvider(agy, 'claude-sonnet-4-6')).toBeNull();
    expect(effortLevelsForProvider(agy, 'not-in-catalog')).toBeNull();

    const custom = { id: 'custom-agent', effortLevels: ['low', 'medium', 'high'], effortLevelsByModel: { m: ['low', 'high'] } };
    expect(effortLevelsForProvider(custom, 'm')).toEqual(['low', 'high']);
    expect(effortLevelsForProvider(custom)).toEqual(['low', 'medium', 'high']);
    expect(resolveCliEffort('max', custom)).toBe('high');
  });
});

// Antigravity lists one model id per effort tier (`gemini-3.6-flash-high`), but
// agy also takes the BASE id with a separate `--effort` flag — so the pickers
// show base models and carry effort as its own control. The split is the
// server's (re-exported), so a client-side base id always matches what the
// server rebuilds.
describe('Antigravity base-model split', () => {
  // The catalog `agy models` prints — the shipped provider list mirrors it.
  const CATALOG = [
    ANTIGRAVITY_CONFIGURED_DEFAULT,
    'gemini-3.6-flash-high', 'gemini-3.6-flash-medium', 'gemini-3.6-flash-low',
    'gemini-3.1-pro-high', 'gemini-3.1-pro-low',
    'claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gpt-oss-120b-medium',
  ];
  const BASES = [
    ANTIGRAVITY_CONFIGURED_DEFAULT,
    'gemini-3.6-flash', 'gemini-3.1-pro',
    'claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gpt-oss-120b',
  ];

  it.each([
    ['gemini-3.6-flash-high', { base: 'gemini-3.6-flash', effort: 'high' }],
    ['gpt-oss-120b-medium', { base: 'gpt-oss-120b', effort: 'medium' }],
    ['claude-opus-4-6-thinking', { base: 'claude-opus-4-6-thinking', effort: null }],
    [ANTIGRAVITY_CONFIGURED_DEFAULT, { base: ANTIGRAVITY_CONFIGURED_DEFAULT, effort: null }],
    ['', { base: '', effort: null }],
  ])('splitAntigravityModel(%s)', (id, expected) => {
    expect(splitAntigravityModel(id)).toEqual(expected);
  });

  it('strips + dedupes the catalog into base models', () => {
    expect(antigravityBaseModels(CATALOG)).toEqual(BASES);
  });

  it.each([
    ['gemini-3.6-flash', ['low', 'medium', 'high']],
    // agy: `gemini-3.1-pro has no "medium" effort (available: low, high)`.
    ['gemini-3.1-pro', ['low', 'high']],
    ['gpt-oss-120b', ['medium']],
    ['claude-sonnet-4-6', []],
    // The sentinel is the shipped agy defaultModel, so a picker opens on it —
    // it means "model unknown" (full ladder), not "this model has no tiers".
    [ANTIGRAVITY_CONFIGURED_DEFAULT, null],
  ])('antigravityModelEffortLevels(%s)', (model, expected) => {
    expect(antigravityModelEffortLevels(model, CATALOG)).toEqual(expected);
  });

  it('narrows the picker ladder per selected model, and hides it for a tier-less model', () => {
    const agy = { id: 'antigravity-cli', command: 'agy', models: CATALOG };
    for (const [model, expected] of [
      ['gemini-3.6-flash', ['low', 'medium', 'high']],
      ['gemini-3.1-pro', ['low', 'high']],
      ['claude-sonnet-4-6', null],
    ]) {
      expect(effortLevelsForProvider(agy, model)).toEqual(expected);
      expect(serverProviderModels.effortLevelsForProvider(agy, model)).toEqual(expected);
    }
    // Clamping follows the narrowed ladder, so agy never sees an invalid pair.
    expect(resolveCliEffort('medium', agy, 'gemini-3.1-pro')).toBe('low');
    expect(serverProviderModels.resolveCliEffort('medium', agy, 'gemini-3.1-pro')).toBe('low');
  });

  it('rewrites only Antigravity model lists', () => {
    expect(selectableModelsForProvider({ id: 'antigravity-cli', command: 'agy' }, CATALOG)).toEqual(BASES);
    expect(selectableModelsForProvider({ id: 'codex', command: 'codex' }, CATALOG)).toEqual(CATALOG);
    expect(selectableModelsForProvider(null, CATALOG)).toEqual(CATALOG);
  });

  // The pickers that carry their own effort control (CoS tasks/schedules/jobs,
  // the Three.js generator, the /do:* drawer) collapse the list to base models,
  // so a record saved before the split holds an id the list no longer contains.
  describe('withStaleAntigravityPin', () => {
    const agy = { id: 'antigravity-cli', command: 'agy' };

    it('re-adds a stored suffixed id that the base list dropped', () => {
      expect(withStaleAntigravityPin(agy, BASES, 'gemini-3.6-flash-high'))
        .toEqual([...BASES, 'gemini-3.6-flash-high']);
    });

    it('leaves an id the list already offers alone', () => {
      expect(withStaleAntigravityPin(agy, BASES, 'gemini-3.6-flash')).toEqual(BASES);
    });

    it('never re-surfaces the configured-default sentinel or an unsuffixed stale pin', () => {
      // filterSelectableModels exists to hide the sentinel; a typo'd pin is not
      // a legacy tier, so neither qualifies for the escape hatch.
      expect(withStaleAntigravityPin(agy, ['gemini-3.6-flash'], ANTIGRAVITY_CONFIGURED_DEFAULT))
        .toEqual(['gemini-3.6-flash']);
      expect(withStaleAntigravityPin(agy, ['gemini-3.6-flash'], 'gemini-9-typo'))
        .toEqual(['gemini-3.6-flash']);
    });

    it('is a no-op for a non-Antigravity provider whose model merely ends in -high', () => {
      const codex = { id: 'codex', command: 'codex' };
      expect(withStaleAntigravityPin(codex, ['gpt-5'], 'some-model-high')).toEqual(['gpt-5']);
    });
  });

  describe('effortAwareModelOptions', () => {
    it('collapses to base models, strips the sentinel, and pins a legacy id', () => {
      const agy = { id: 'antigravity-cli', command: 'agy', models: CATALOG };
      expect(effortAwareModelOptions(agy, 'gemini-3.6-flash-high')).toEqual([
        'gemini-3.6-flash', 'gemini-3.1-pro',
        'claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gpt-oss-120b',
        'gemini-3.6-flash-high',
      ]);
    });

    it('passes a non-Antigravity catalog through untouched', () => {
      const codex = { id: 'codex', command: 'codex', models: ['gpt-5', 'gpt-5-mini'] };
      expect(effortAwareModelOptions(codex, 'gpt-5')).toEqual(['gpt-5', 'gpt-5-mini']);
      expect(effortAwareModelOptions(codex, 'saved-model')).toEqual(['gpt-5', 'gpt-5-mini', 'saved-model']);
      expect(effortAwareModelOptions(null, '')).toEqual([]);
    });
  });

  // #6306: the CoS picker must offer the SIGNED-IN account's catalog, and must
  // never be emptied by a cold cache or a failed read.
  describe('resolveProviderModelOptions (Codex account catalog)', () => {
    const SHIPPED = ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.4'];
    const codex = (codexModelCatalog) => ({
      id: 'codex', name: 'Codex CLI', type: 'cli', command: 'codex', models: SHIPPED, codexModelCatalog,
    });

    it('offers the account catalog when one was fetched', () => {
      const result = resolveProviderModelOptions(
        codex({ models: [{ id: 'gpt-5.4' }, { id: 'gpt-5.4-mini' }], fetchedAt: 1, error: null }),
        'gpt-5.4',
      );
      expect(result.models).toEqual(['gpt-5.4', 'gpt-5.4-mini']);
      expect(result.source).toBe(MODEL_SOURCE.account);
      expect(result.unlistedSelection).toBe(false);
    });

    it('keeps the shipped list for a never-fetched catalog and for a failed read', () => {
      for (const catalog of [
        undefined,
        { models: null, fetchedAt: null, error: null },
        { models: null, fetchedAt: null, error: { code: 'protocol', message: 'boom' } },
        // A failed read hands back a LAST-KNOWN-GOOD list, which is not an answer
        // about the account either — the shipped list stands.
        { models: [{ id: 'gpt-5.4' }], fetchedAt: 1, error: { code: 'protocol', message: 'boom' } },
      ]) {
        const result = resolveProviderModelOptions(codex(catalog), '');
        expect(result.models).toEqual(SHIPPED);
        expect(result.source).toBe(MODEL_SOURCE.shipped);
      }
    });

    it('reports a successfully-read empty catalog as its own state, not as shipped', () => {
      const result = resolveProviderModelOptions(codex({ models: [], fetchedAt: 1, error: null }), '');
      expect(result.models).toEqual([]);
      expect(result.source).toBe(MODEL_SOURCE.accountEmpty);
    });

    it('retains a stored model the catalog no longer lists, flagged', () => {
      const result = resolveProviderModelOptions(
        codex({ models: [{ id: 'gpt-5.4' }], fetchedAt: 1, error: null }),
        'gpt-6-astra',
      );
      expect(result.models).toEqual(['gpt-5.4', 'gpt-6-astra']);
      expect(result.unlistedSelection).toBe(true);
    });

    // #7327 — the shipped branch used to hardcode `unlistedSelection: false`, so
    // the flag fired ONLY for a Codex account catalog and every other picker
    // (Media Gen, CoS schedule, per-app overrides) rendered a rotted pin as a
    // perfectly normal option. It now asks the same `modelPinIsOffered` rule the
    // spawner and the retired-pin audit use.
    describe('shipped catalog (#7327)', () => {
      const agy = (models) => ({ id: 'antigravity-cli', command: 'agy', models });
      const AGY_CATALOG = ['gemini-3.6-flash-low', 'gemini-3.6-flash-high', 'claude-sonnet-4-6'];

      it('flags a retired pin AND keeps it selectable', () => {
        const result = resolveProviderModelOptions(agy(AGY_CATALOG), 'gemini-3.5-flash');
        expect(result.unlistedSelection).toBe(true);
        // Selectable and flagged are complementary — a picker that hid the pin
        // would render blank and read as "no model".
        expect(result.models).toContain('gemini-3.5-flash');
        expect(result.source).toBe(MODEL_SOURCE.shipped);
      });

      it('does not flag a legacy agy pin whose BASE is still listed', () => {
        // `withStaleAntigravityPin` already keeps this selectable; the server
        // splits it into base + `--effort` and runs it, so flagging it would be
        // a false "your pin is gone".
        const result = resolveProviderModelOptions(agy(AGY_CATALOG), 'gemini-3.6-flash-high');
        expect(result.unlistedSelection).toBe(false);
        expect(result.models).toContain('gemini-3.6-flash-high');
      });

      it('never flags a local-daemon pin, whose catalog is only a cached snapshot', () => {
        const ollama = { id: 'opencode-ollama', command: 'opencode', ollamaBacked: true, models: ['ollama/qwen3:8b'] };
        expect(resolveProviderModelOptions(ollama, 'qwen3:32b').unlistedSelection).toBe(false);
      });

      it('never flags an empty catalog or a configured-default sentinel', () => {
        // "We have no catalog" must not read as "the model is gone".
        expect(resolveProviderModelOptions({ id: 'custom', models: [] }, 'anything').unlistedSelection).toBe(false);
        const sentinel = resolveProviderModelOptions(agy(AGY_CATALOG), ANTIGRAVITY_CONFIGURED_DEFAULT);
        expect(sentinel.unlistedSelection).toBe(false);
        // ...and it is not appended either: `filterSelectableModels` exists to
        // keep the sentinel OUT of a task's model picker.
        expect(sentinel.models).not.toContain(ANTIGRAVITY_CONFIGURED_DEFAULT);
      });

      it('keeps a working-but-unlisted pin selectable WITHOUT flagging it', () => {
        // Selectable and flagged answer different questions. A local daemon's
        // `models` is a cached snapshot, so an installed model missing from it
        // is neither retired nor renderable — coupling the append to the flag
        // left the select blank and the pin was lost on the next save.
        const ollama = { id: 'opencode-ollama', command: 'opencode', ollamaBacked: true, models: ['ollama/qwen3:8b'] };
        const result = resolveProviderModelOptions(ollama, 'qwen3:32b');
        expect(result.unlistedSelection).toBe(false);
        expect(result.models).toContain('qwen3:32b');
      });

      it('appends a retired BARE pin that withStaleAntigravityPin deliberately skips', () => {
        // That helper only keeps an id carrying an effort SUFFIX. Without the
        // append here a bare retired pin matched no option and the select
        // rendered blank.
        const codex = { id: 'codex', command: 'codex', models: ['gpt-5', 'gpt-5-mini'] };
        const result = resolveProviderModelOptions(codex, 'gpt-4o');
        expect(result.unlistedSelection).toBe(true);
        expect(result.models).toEqual(['gpt-5', 'gpt-5-mini', 'gpt-4o']);
      });
    });

    it('leaves a non-subscription provider on its own catalog', () => {
      const agy = { id: 'antigravity-cli', command: 'agy', models: CATALOG, codexModelCatalog: { models: [], error: null } };
      expect(resolveProviderModelOptions(agy, '').source).toBe(MODEL_SOURCE.shipped);
      expect(codexCatalogModelIds({ codexModelCatalog: { models: null, error: null } })).toBeNull();
    });

    it('is the raw list every other picker reads, so none reimplements the fallback', () => {
      // providerModelList is the ONE place the account catalog enters a picker —
      // useProviderModels, AppProviderPin and the allowlist controls all read it.
      expect(providerModelList(codex({ models: [{ id: 'gpt-5.4' }], fetchedAt: 1, error: null })))
        .toEqual(['gpt-5.4']);
      expect(providerModelList(codex({ models: null, fetchedAt: null, error: null }))).toEqual(SHIPPED);
      // A successfully-read EMPTY catalog must NOT fall through to defaultModel:
      // the account really has no models, and the default is one of them.
      expect(providerModelList({ ...codex({ models: [], fetchedAt: 1, error: null }), models: [], defaultModel: 'gpt-6-astra' }))
        .toEqual([]);
      // Non-Codex providers keep the defaultModel fallback for an empty list.
      expect(providerModelList({ id: 'x', models: [], defaultModel: 'only-default' })).toEqual(['only-default']);
    });

    it('is what effortAwareModelOptions returns, so every picker agrees', () => {
      const provider = codex({ models: [{ id: 'gpt-5.4' }], fetchedAt: 1, error: null });
      expect(effortAwareModelOptions(provider, '')).toEqual(resolveProviderModelOptions(provider, '').models);
    });
  });

  describe('effectiveModelFor', () => {
    it('falls back to the provider default when no model is pinned', () => {
      expect(effectiveModelFor({ defaultModel: 'gemini-3.6-flash' }, '')).toBe('gemini-3.6-flash');
      expect(effectiveModelFor({ defaultModel: 'gemini-3.6-flash' }, 'gemini-3.1-pro')).toBe('gemini-3.1-pro');
      expect(effectiveModelFor(null, null)).toBe('');
    });
  });

  describe('seedModelEffort', () => {
    const agy = { id: 'antigravity-cli', command: 'agy' };

    it('reads a legacy suffixed id back as base + its baked tier', () => {
      expect(seedModelEffort(agy, 'gemini-3.6-flash-high', '')).toEqual({
        model: 'gemini-3.6-flash', effort: 'high',
      });
    });

    it('lets an explicitly stored effort win over the baked suffix', () => {
      expect(seedModelEffort(agy, 'gemini-3.6-flash-high', 'low')).toEqual({
        model: 'gemini-3.6-flash', effort: 'low',
      });
    });

    it('leaves another provider alone even when its model ends in -high', () => {
      const codex = { id: 'codex', command: 'codex' };
      expect(seedModelEffort(codex, 'some-model-high', '')).toEqual({
        model: 'some-model-high', effort: '',
      });
    });

    it('normalizes nullish input to empty strings', () => {
      expect(seedModelEffort(agy, null, null)).toEqual({ model: '', effort: '' });
    });
  });

  // A model with no tiers HIDES the effort select. Without this the previous
  // effort sat in state with no UI left to clear it, and every submit still sent
  // it — an invocation agy rejects, plus a persisted level the run never used.
  describe('effortSurvivingModel', () => {
    const agy = { id: 'antigravity-cli', command: 'agy', models: CATALOG, defaultModel: ANTIGRAVITY_CONFIGURED_DEFAULT };

    it('drops the effort when the newly-picked model has no tiers at all', () => {
      // `claude-sonnet-4-6` ships in the agy catalog with no -low/-medium/-high
      // siblings, so effortLevelsForProvider returns null and the select vanishes.
      expect(effortSurvivingModel(agy, 'claude-sonnet-4-6', 'high')).toBe('');
    });

    it('keeps an effort the new model still offers', () => {
      expect(effortSurvivingModel(agy, 'gemini-3.6-flash', 'high')).toBe('high');
    });

    it('keeps an out-of-ladder effort when the ladder merely NARROWS', () => {
      // gemini-3.1-pro has no `medium`, but EffortSelect renders an explicit
      // "medium (runs as low)" option — the clamp stays visible, so don't
      // silently discard what the user picked.
      expect(effortSurvivingModel(agy, 'gemini-3.1-pro', 'medium')).toBe('medium');
    });

    it('falls back to the provider default when the model is cleared', () => {
      // Blank model = "use the provider default", which for agy is the sentinel —
      // an UNKNOWN model, so the full ladder applies and the effort survives.
      expect(effortSurvivingModel(agy, '', 'high')).toBe('high');
    });

    it('drops the effort for a provider with no effort control at all', () => {
      expect(effortSurvivingModel({ id: 'kimi-cli', command: 'kimi' }, 'kimi-k2', 'high')).toBe('');
    });

    it('normalizes a nullish effort to the empty sentinel', () => {
      expect(effortSurvivingModel(agy, 'gemini-3.6-flash', null)).toBe('');
    });
  });
});

// Regression guard for the provider-edit form: an Antigravity provider publishes
// a real `agy models` catalog while its defaultModel/tiers stay on the sentinel.
// filterGenerationModels strips the sentinel, so the edit form needs this to
// render an explicit option for it — otherwise those four selects hold a value
// matching no option and render blank, reading as "no model configured".
describe('configuredDefaultIn', () => {
  it('finds the sentinel in a mixed catalog', () => {
    expect(configuredDefaultIn([ANTIGRAVITY_CONFIGURED_DEFAULT, 'gemini-3.1-pro-high']))
      .toBe(ANTIGRAVITY_CONFIGURED_DEFAULT);
    expect(configuredDefaultIn(['gpt-5.6-terra', CODEX_CONFIGURED_DEFAULT]))
      .toBe(CODEX_CONFIGURED_DEFAULT);
  });

  it('returns null when the list carries no sentinel', () => {
    expect(configuredDefaultIn(['gpt-5.6-terra', 'gpt-5.6-sol'])).toBeNull();
    expect(configuredDefaultIn([])).toBeNull();
    expect(configuredDefaultIn(null)).toBeNull();
    expect(configuredDefaultIn(undefined)).toBeNull();
  });

  // The sentinel it finds must be exactly what filterGenerationModels removed,
  // or the option's value still won't match the select's value.
  it('finds precisely the value the generation filter drops', () => {
    const models = [ANTIGRAVITY_CONFIGURED_DEFAULT, 'gemini-3.1-pro-high', 'claude-sonnet-4-6'];
    const sentinel = configuredDefaultIn(models);
    expect(filterGenerationModels(models)).not.toContain(sentinel);
    expect([...filterGenerationModels(models), sentinel].sort()).toEqual([...models].sort());
  });
});

describe('the models a one-shot text run may name', () => {
  // [provider, options (null = "provider default"), the one a picker opens on, what a request without a model runs]
  it.each([
    ['its default first', { type: 'api', models: ['gpt-x', 'gpt-y'], defaultModel: 'gpt-y' }, ['gpt-x', 'gpt-y'], 'gpt-y', 'gpt-y'],
    ['no embedding model', { type: 'api', models: ['nomic-embed-text:latest', 'llama3.1:8b'], defaultModel: 'nomic-embed-text:latest' }, ['llama3.1:8b'], 'llama3.1:8b', ''],
    ['a default outside an empty list', { type: 'api', models: [], defaultModel: 'gemma' }, ['gemma'], 'gemma', 'gemma'],
    ['nothing listed', { type: 'cli', models: [], defaultModel: null, args: ['run'] }, [null], '', ''],
    ['only a placeholder', { type: 'cli', models: [KIMI_CONFIGURED_DEFAULT], defaultModel: KIMI_CONFIGURED_DEFAULT }, [null], '', ''],
    ['a placeholder beside real models', { type: 'cli', models: [ANTIGRAVITY_CONFIGURED_DEFAULT, 'gemini-x'], defaultModel: 'gemini-x' }, ['gemini-x'], 'gemini-x', 'gemini-x'],
    ['a placeholder as the default', { type: 'cli', models: [ANTIGRAVITY_CONFIGURED_DEFAULT, 'gemini-x'], defaultModel: ANTIGRAVITY_CONFIGURED_DEFAULT }, [null, 'gemini-x'], '', ''],
    ['arguments that name the model', { type: 'tui', models: ['claude-x', 'claude-y'], defaultModel: 'claude-x', args: ['--model', 'claude-y'] }, [null], '', 'claude-y'],
  ])('%s', (_name, provider, options, start, own) => {
    expect(providerModelOptions(provider)).toEqual(options);
    expect(startingModelFor(provider)).toBe(start);
    expect(providerOwnModel(provider)).toBe(own);
  });
});

describe('filterSelectableModels', () => {
  it('drops configured-default sentinels', () => {
    expect(filterSelectableModels([
      'gpt-4',
      CODEX_CONFIGURED_DEFAULT,
      ANTIGRAVITY_CONFIGURED_DEFAULT,
      GROK_CONFIGURED_DEFAULT,
      'gpt-5',
    ])).toEqual(['gpt-4', 'gpt-5']);
  });

  it('returns an empty array for null/undefined input', () => {
    expect(filterSelectableModels(null)).toEqual([]);
    expect(filterSelectableModels(undefined)).toEqual([]);
  });

  it('passes lists through unchanged when no sentinel present', () => {
    expect(filterSelectableModels(['a', 'b'])).toEqual(['a', 'b']);
  });
});

describe('isEmbeddingModel / filterGenerationModels', () => {
  it('flags embedding models and not chat models', () => {
    expect(isEmbeddingModel('nomic-embed-text:latest')).toBe(true);
    expect(isEmbeddingModel('mxbai-embed-large')).toBe(true);
    expect(isEmbeddingModel('qwen3.6:35b')).toBe(false);
    expect(isEmbeddingModel('')).toBe(false);
  });

  // These name no `embed` marker at all, so the anchored markers miss them and
  // they read as chat models — the picker would offer `all-minilm`, and the
  // daemon answers `400 "all-minilm:latest" does not support chat`.
  it('flags embedding models whose id carries no embed marker', () => {
    expect(isEmbeddingModel('all-minilm:latest')).toBe(true);
    expect(isEmbeddingModel('all-minilm:33m')).toBe(true);
    expect(isEmbeddingModel('paraphrase-multilingual:latest')).toBe(true);
  });

  it('drops sentinels and embedding models from generation lists', () => {
    expect(filterGenerationModels([
      CODEX_CONFIGURED_DEFAULT,
      'nomic-embed-text:latest',
      'all-minilm:latest',
      'qwen3.6:35b',
      'llama3.2:latest',
    ])).toEqual(['qwen3.6:35b', 'llama3.2:latest']);
  });
});

describe('isVisionModel', () => {
  it('flags known vision model ids', () => {
    for (const id of [
      'qwen2.5-vl:7b', 'qwen2.5vl', 'qwen2.5vl:32b', 'llava:latest', 'moondream:latest', 'minicpm-v:8b',
      'llama3.2-vision:11b', 'pixtral-12b', 'gemma3:4b', 'internvl2:8b', 'glm-4v:9b',
    ]) {
      expect(isVisionModel(id), id).toBe(true);
    }
  });

  it('does not flag text-only models or non-strings', () => {
    for (const id of ['llama3.1:8b', 'qwen2.5:7b', 'gpt-oss:20b', '']) {
      expect(isVisionModel(id), id).toBe(false);
    }
    expect(isVisionModel(null)).toBe(false);
  });
});

describe('isVisionCapableCliProvider', () => {
  it('accepts Claude, Codex, Grok and Antigravity CLIs, including a path-configured command', () => {
    expect(isVisionCapableCliProvider({ type: 'cli', command: 'codex' })).toBe(true);
    expect(isVisionCapableCliProvider({ type: 'cli', command: 'grok' })).toBe(true);
    expect(isVisionCapableCliProvider({ type: 'cli', command: 'claude' })).toBe(true);
    expect(isVisionCapableCliProvider({ type: 'cli', command: '/opt/homebrew/bin/claude' })).toBe(true);
    expect(isVisionCapableCliProvider({ type: 'cli', command: 'agy' })).toBe(true);
    expect(isVisionCapableCliProvider({ type: 'cli', command: '/usr/local/bin/agy' })).toBe(true);
    expect(isVisionCapableCliProvider({ type: 'cli', command: 'antigravity' })).toBe(true);
  });

  it('rejects API providers and non-vision CLIs', () => {
    expect(isVisionCapableCliProvider({ type: 'api', command: 'codex' })).toBe(false);
    expect(isVisionCapableCliProvider({ type: 'cli', command: 'aider' })).toBe(false);
    expect(isVisionCapableCliProvider({ type: 'tui', command: 'claude' })).toBe(false);
    expect(isVisionCapableCliProvider({ type: 'tui', command: 'agy' })).toBe(false);
    expect(isVisionCapableCliProvider(null)).toBe(false);
  });
});

describe('isToolUseModel', () => {
  it('flags known tool-use-capable model ids', () => {
    for (const id of [
      'qwen2.5:7b', 'qwen3:32b', 'llama3.1:8b', 'llama3.3:70b',
      'mistral-small:24b', 'mixtral:8x7b', 'command-r:35b', 'hermes3:8b', 'glm-4:9b', 'gpt-oss:20b',
    ]) {
      expect(isToolUseModel(id), id).toBe(true);
    }
  });

  it('does not flag non-tool families or non-strings', () => {
    for (const id of ['llama3:8b', 'gemma2:9b', 'phi3:mini', 'nomic-embed-text', '']) {
      expect(isToolUseModel(id), id).toBe(false);
    }
    expect(isToolUseModel(null)).toBe(false);
  });
});

describe('localToolUseHint', () => {
  const ollama = { name: 'Ollama', endpoint: 'http://localhost:11434/v1' };

  it('flags a local tool-capable model', () => {
    expect(localToolUseHint('qwen3.6:35b', ollama)).toEqual({ toolCapable: true });
  });

  it('flags a local non-tool model (Gemma narrates instead of acting)', () => {
    // Gemma 3, not 4 — tool support landed in Gemma 4, so `gemma4:*` is a
    // tool-capable id and can't stand in for "narrates instead of acting".
    expect(localToolUseHint('gemma3:4b', ollama)).toEqual({ toolCapable: false });
    expect(localToolUseHint('gemma2:9b', ollama)).toEqual({ toolCapable: false });
  });

  it('annotates every local-runtime marker, Splash included', () => {
    // `inkling` is a tool-use family, so a Splash preset must get the hint like the other runtimes.
    expect(localToolUseHint('inkling-1', { name: 'Splash', splashBacked: true })).toEqual({ toolCapable: true });
    expect(localToolUseHint('gemma3:4b', { name: 'Splash', splashBacked: true })).toEqual({ toolCapable: false });
  });

  it('returns null for cloud providers (their ids do not encode family)', () => {
    const cloud = { name: 'OpenAI', endpoint: 'https://api.openai.com/v1' };
    expect(localToolUseHint('gpt-4o', cloud)).toBeNull();
    expect(localToolUseHint('gemma3:4b', undefined)).toBeNull();
  });

  it('flags a renamed Ollama-backed CLI/TUI wrapper (no "ollama" name/endpoint)', () => {
    // The incident's provider class: a claude-ollama-tui wrapper the user renamed,
    // so localBackendForProvider misses it — but it still carries ollamaBacked.
    const wrapper = { id: 'my-local-agent', name: 'My Local Agent', ollamaBacked: true };
    expect(localToolUseHint('gemma3:4b', wrapper)).toEqual({ toolCapable: false });
    expect(localToolUseHint('qwen3.6:35b', wrapper)).toEqual({ toolCapable: true });
    // Also via ANTHROPIC_BASE_URL pointing at the Ollama daemon.
    const viaBase = { name: 'Renamed', envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434/v1' } };
    expect(localToolUseHint('gemma3:4b', viaBase)).toEqual({ toolCapable: false });
  });

  it('returns null for a blank id', () => {
    expect(localToolUseHint('', ollama)).toBeNull();
  });

  describe('authoritative capability union (useToolUseModelIds)', () => {
    // The map is keyed by the PROVIDER ID the server enumerated, so the fixture
    // provider needs one.
    const ollamaProvider = { id: 'ollama', name: 'Ollama', endpoint: 'http://localhost:11434/v1' };

    it('flags a tool-capable model the id regex does not recognize', () => {
      // The bug: `phi4-mini` reports the `tools` capability from Ollama's
      // /api/show, but no TOOL_USE_RE alternative matches it — so the picker
      // said "⚠ no known tool use" while the Local LLMs tab's Agents badge,
      // reading the same capabilities, disagreed.
      expect(localToolUseHint('phi4-mini:latest', ollamaProvider)).toEqual({ toolCapable: false });
      const ids = { ollama: new Set(['phi4-mini:latest']) };
      expect(localToolUseHint('phi4-mini:latest', ollamaProvider, ids)).toEqual({ toolCapable: true });
      expect(withToolUseOptionLabel('phi4-mini:latest', 'phi4-mini:latest', ollamaProvider, ids))
        .toBe('phi4-mini:latest · 🔧 tool use');
    });

    it('keeps the regex verdict for a model the server did not list (union, not substitution)', () => {
      // A fetched-and-legitimately-EMPTY set is not a veto: the server can only
      // ADD to the regex, never subtract from it, so a regex hit still wins.
      const ids = { ollama: new Set(), lmstudio: new Set() };
      expect(localToolUseHint('qwen3.6:35b', ollamaProvider, ids)).toEqual({ toolCapable: true });
      expect(localToolUseHint('gemma3:4b', ollamaProvider, ids)).toEqual({ toolCapable: false });
    });

    it('falls back to regex-only when the fetch never landed or failed (null map)', () => {
      // `null` = not fetched / failed — distinct from a fetched empty map above.
      // Both degrade to the regex, but only the empty map is a real answer.
      expect(localToolUseHint('qwen3.6:35b', ollamaProvider, null)).toEqual({ toolCapable: true });
      expect(localToolUseHint('phi4-mini:latest', ollamaProvider, null)).toEqual({ toolCapable: false });
      expect(localToolUseHint('phi4-mini:latest', ollamaProvider, undefined)).toEqual({ toolCapable: false });
    });

    it('never lets one provider vouch for another (keyed by enumerated provider)', () => {
      // A CUSTOM provider pointed at a DIFFERENT Ollama host resolves to the same
      // backend but was never enumerated — a matching id there is a coincidence,
      // and a false "tool-capable" wedges the agent. It stays regex-only.
      const ids = { ollama: new Set(['phi4-mini:latest']) };
      const remote = { id: 'ollama-remote', name: 'Remote Ollama', endpoint: 'http://192.0.2.10:11434/v1' };
      expect(localToolUseHint('phi4-mini:latest', remote, ids)).toEqual({ toolCapable: false });
      // Same for a renamed Ollama-backed wrapper with its own provider id.
      const wrapper = { id: 'my-local-agent', name: 'My Local Agent', ollamaBacked: true };
      expect(localToolUseHint('phi4-mini:latest', wrapper, ids)).toEqual({ toolCapable: false });
    });

    it('still returns null for cloud providers even with a map present', () => {
      const cloud = { id: 'openai', name: 'OpenAI', endpoint: 'https://api.openai.com/v1' };
      expect(localToolUseHint('gpt-4o', cloud, { openai: new Set(['gpt-4o']) })).toBeNull();
    });
  });
});

describe('withToolUseOptionLabel', () => {
  const ollama = { name: 'Ollama', endpoint: 'http://localhost:11434/v1' };

  it('marks recognized-tool vs unrecognized local models', () => {
    expect(withToolUseOptionLabel('qwen3.6:35b', 'qwen3.6:35b', ollama)).toBe('qwen3.6:35b · 🔧 tool use');
    // Non-match is worded as unverified, not a false-certain negative — the id
    // regex is a positive allowlist, so a miss only means "not recognized".
    expect(withToolUseOptionLabel('gemma3:4b', 'gemma3:4b', ollama)).toBe('gemma3:4b · ⚠ no known tool use');
  });

  it('leaves cloud provider labels unchanged', () => {
    const cloud = { name: 'OpenAI', endpoint: 'https://api.openai.com/v1' };
    expect(withToolUseOptionLabel('gpt-4o', 'GPT-4o', cloud)).toBe('GPT-4o');
  });
});

describe('withModelCapabilityOptionLabel', () => {
  it('combines tool-use and image-analysis badges from shared capability maps', () => {
    const provider = { id: 'ollama', name: 'Ollama' };
    expect(withModelCapabilityOptionLabel('example-vlm', 'Example VLM', provider, {
      toolUseIdsByProvider: { ollama: new Set(['example-vlm']) },
      visionIdsByProvider: { ollama: new Set(['example-vlm']) },
    })).toBe('Example VLM · 🔧 tool use · 🖼 image analysis');
  });

  it('marks CLI providers with image analysis without model-specific metadata', () => {
    expect(withModelCapabilityOptionLabel('example-model', 'Example model', { type: 'cli', command: 'claude' }, {
      includeToolUse: false,
    })).toBe('Example model · 🖼 image analysis');
  });

  it('does not mark non-vision models on local-backed CLI providers with image analysis', () => {
    expect(withModelCapabilityOptionLabel('inkling2-mini', 'inkling2-mini', { id: 'claude-splash', type: 'cli', command: 'claude', splashBacked: true }))
      .toBe('inkling2-mini · 🔧 tool use · 🖼 image analysis');
    expect(withModelCapabilityOptionLabel('qwen3-coder:30b', 'qwen3-coder:30b', { id: 'claude-ollama', type: 'cli', command: 'claude', ollamaBacked: true }))
      .toBe('qwen3-coder:30b · 🔧 tool use');
  });
});

describe('localBackendForProvider', () => {
  it('detects Ollama by id, endpoint, or name', () => {
    expect(localBackendForProvider({ id: 'ollama' })).toBe('ollama');
    expect(localBackendForProvider({ endpoint: 'http://localhost:11434/v1' })).toBe('ollama');
    expect(localBackendForProvider({ name: 'Ollama' })).toBe('ollama');
  });

  it('detects LM Studio by id, endpoint, or name', () => {
    expect(localBackendForProvider({ id: 'lmstudio' })).toBe('lmstudio');
    expect(localBackendForProvider({ endpoint: 'http://localhost:1234/v1' })).toBe('lmstudio');
    expect(localBackendForProvider({ name: 'LM Studio' })).toBe('lmstudio');
    expect(localBackendForProvider({ name: 'lm-studio' })).toBe('lmstudio');
  });

  it('returns null for cloud providers', () => {
    expect(localBackendForProvider({ endpoint: 'https://api.openai.com/v1', name: 'OpenAI' })).toBeNull();
    expect(localBackendForProvider({})).toBeNull();
    expect(localBackendForProvider(null)).toBeNull();
  });
});

describe('modelCapabilityInfo', () => {
  const ollama = { id: 'ollama', name: 'Ollama', endpoint: 'http://localhost:11434/v1' };

  it('uses the canonical local runtime report, including an intentional empty set', () => {
    expect(modelCapabilityInfo(ollama, 'qwen3.6:35b', {
      capabilitiesByBackend: { ollama: { 'qwen3.6:35b': ['chat', 'tools', 'vision'] } },
    })).toEqual({
      capabilities: ['chat', 'tools', 'vision'],
      source: 'runtime',
      recommendation: null,
    });
    expect(modelCapabilityInfo(ollama, 'gemma3:4b', {
      capabilitiesByBackend: { ollama: { 'gemma3:4b': [] } },
    })).toEqual({ capabilities: [], source: 'runtime', recommendation: null });
  });

  it('marks the backend editorial pick without treating it as a capability', () => {
    const recommendation = { id: 'qwen3.6:35b', reason: 'Best fit for local text work.' };
    expect(modelCapabilityInfo(ollama, 'qwen3.6:35b', {
      capabilitiesByBackend: { ollama: { 'qwen3.6:35b': ['chat', 'tools'] } },
      recommendations: { ollama: recommendation },
    }).recommendation).toBe(recommendation);
  });

  it('does not let a local status map vouch for a custom remote provider', () => {
    const remoteOllama = { id: 'remote-ollama', name: 'Remote Ollama', endpoint: 'http://192.0.2.10:11434/v1' };
    expect(modelCapabilityInfo(remoteOllama, 'phi4-mini:latest', {
      capabilitiesByBackend: { ollama: { 'phi4-mini:latest': ['chat', 'tools'] } },
    })).toEqual({ capabilities: null, source: 'unknown', recommendation: null });
  });

  it('does not let the canonical provider id override a remote endpoint', () => {
    const remoteCanonicalOllama = { ...ollama, endpoint: 'http://192.0.2.10:11434/v1' };
    expect(modelCapabilityInfo(remoteCanonicalOllama, 'phi4-mini:latest', {
      capabilitiesByBackend: { ollama: { 'phi4-mini:latest': ['chat', 'tools'] } },
      recommendations: { ollama: { id: 'phi4-mini:latest', reason: 'Local-only recommendation.' } },
    })).toEqual({ capabilities: null, source: 'unknown', recommendation: null });
  });

  it('distinguishes a failed local capability probe from a reported empty set', () => {
    expect(modelCapabilityInfo(ollama, 'qwen3.6:35b', {
      capabilitiesByBackend: { ollama: { 'qwen3.6:35b': null } },
    })).toEqual({ capabilities: null, source: 'runtime-unknown', recommendation: null });
  });

  it('shows known CLI harness capabilities separately from per-model metadata', () => {
    expect(modelCapabilityInfo({ id: 'codex', type: 'cli', command: 'codex' }, 'gpt-5'))
      .toEqual({ capabilities: ['tools', 'vision'], source: 'provider', recommendation: null });
    expect(modelCapabilityInfo({ id: 'claude-ollama', type: 'cli', command: 'claude', ollamaBacked: true }, 'qwen3-coder:30b'))
      .toEqual({ capabilities: ['tools'], source: 'inferred', recommendation: null });
    expect(modelCapabilityInfo({ id: 'claude-splash', type: 'cli', command: 'claude', splashBacked: true }, 'inkling2-mini'))
      .toEqual({ capabilities: ['tools', 'vision'], source: 'inferred', recommendation: null });
  });

  it('keeps a local model unknown while its authoritative status is loading', () => {
    expect(modelCapabilityInfo(ollama, 'qwen3.6:35b', { loading: true }))
      .toEqual({ capabilities: null, source: 'loading', recommendation: null });
  });
});

describe('knownProviderContextWindow', () => {
  it('resolves vendor windows for bare commands', () => {
    expect(knownProviderContextWindow({ id: 'codex-tui', type: 'tui', command: 'codex' })).toBe(CODEX_CONTEXT_WINDOW);
    expect(knownProviderContextWindow({ id: 'antigravity-cli', type: 'cli', command: 'agy' })).toBe(GEMINI_CONTEXT_WINDOW);
    expect(knownProviderContextWindow({ id: 'grok-cli', type: 'cli', command: 'grok' })).toBe(GROK_CONTEXT_WINDOW);
    expect(knownProviderContextWindow({ id: 'grok-tui', type: 'tui', command: 'grok' })).toBe(GROK_CONTEXT_WINDOW);
    expect(knownProviderContextWindow({ id: 'kimi-cli', type: 'cli', command: 'kimi' })).toBe(KIMI_CONTEXT_WINDOW);
    expect(knownProviderContextWindow({ id: 'kimi-tui', type: 'tui', command: 'kimi' })).toBe(KIMI_CONTEXT_WINDOW);
  });

  it('normalizes command paths to the basename for vendor windows (#2337)', () => {
    expect(knownProviderContextWindow({ id: 'custom', type: 'cli', command: '/opt/homebrew/bin/grok' })).toBe(GROK_CONTEXT_WINDOW);
    expect(knownProviderContextWindow({ id: 'custom', type: 'cli', command: '/opt/homebrew/bin/kimi' })).toBe(KIMI_CONTEXT_WINDOW);
    expect(knownProviderContextWindow({ id: 'custom', type: 'tui', command: '/usr/local/bin/codex' })).toBe(CODEX_CONTEXT_WINDOW);
    expect(knownProviderContextWindow({ id: 'custom', type: 'cli', command: '/opt/homebrew/bin/agy' })).toBe(GEMINI_CONTEXT_WINDOW);
    expect(knownProviderContextWindow({ id: 'custom', type: 'cli', command: './bin/codex' })).toBe(CODEX_CONTEXT_WINDOW);
    expect(knownProviderContextWindow({ id: 'custom', type: 'cli', command: 'C:\\tools\\grok.exe' })).toBe(GROK_CONTEXT_WINDOW);
    expect(knownProviderContextWindow({ id: 'custom', type: 'cli', command: '/opt/homebrew/bin/mycli' })).toBeNull();
  });

  it('returns null for non-process providers', () => {
    expect(knownProviderContextWindow({ id: 'codex', type: 'api', command: 'codex' })).toBeNull();
  });
});

describe('a Codex preset on a third-party service or API-key billing', () => {
  // The shape `GET /api/providers` publishes: secrets masked, markers kept.
  const thirdParty = {
    id: 'codex.cli@nvidia-nim', type: 'cli', command: 'codex', enabled: true, serviceId: 'nvidia-nim', gatewayBacked: 'nvidia-nim',
    envVars: { OPENAI_BASE_URL: 'https://models.example.com/v1', OPENAI_API_KEY: '' }, secretEnvVars: ['OPENAI_API_KEY'],
    models: ['vendor/model-a'], codexModelCatalog: { models: [{ id: 'gpt-5.4' }], error: null }, missingPrerequisites: [],
  };

  it("keeps the service's own models and key check", () => {
    expect(resolveProviderModelOptions(thirdParty, '').models).toEqual(['vendor/model-a']);
    expect(credentialSource(thirdParty)).toEqual({ kind: 'env', ref: 'OPENAI_API_KEY' });
    const card = providerCardState(thirdParty, { codexAccount: { status: 'signed-out' } });
    expect(card.state).toBe(PROVIDER_CARD_STATE.BLOCKED);
    expect(card.missing.map((entry) => entry.code)).not.toContain('codexAccount');
  });

  it('claims no Codex window, leaving a local preset on its numCtx', () => {
    const lmStudio = { id: 'codex-lmstudio', type: 'cli', command: 'codex', lmstudioBacked: true, numCtx: 32768 };
    expect(resolveModelContextWindow(lmStudio, 'qwen3-32b').tokens).toBe(32768);
    expect(knownProviderContextWindow(thirdParty)).toBeNull();
    expect(knownProviderContextWindow({ type: 'cli', command: 'codex', codexAuthMode: 'api' })).toBeNull();
  });
});

describe('isKimiProvider (re-exported from server providerModels)', () => {
  it('matches the shipped ids and a path/exe command, rejects others', () => {
    expect(isKimiProvider({ id: 'kimi-cli' })).toBe(true);
    expect(isKimiProvider({ id: 'kimi-tui' })).toBe(true);
    expect(isKimiProvider({ id: 'custom', command: '/opt/homebrew/bin/kimi' })).toBe(true);
    expect(isKimiProvider({ id: 'custom', command: 'C:\\tools\\Kimi.exe' })).toBe(true);
    expect(isKimiProvider({ id: 'grok-cli', command: 'grok' })).toBe(false);
    expect(isKimiProvider(null)).toBe(false);
  });

  it('treats the kimi configured-default sentinel as a configured default', () => {
    expect(isConfiguredDefaultModel(KIMI_CONFIGURED_DEFAULT)).toBe(true);
    expect(filterSelectableModels([KIMI_CONFIGURED_DEFAULT, 'kimi-k2'])).toEqual(['kimi-k2']);
  });
});

describe('supportsModelRefresh', () => {
  // Guards the AI Providers page's "Refresh Models" button. It is now a READ of
  // the server-derived `canRefreshModels` field — the server owns the one
  // per-vendor fetcher table (server/lib/aiToolkit/internal/modelFetchers.js)
  // and the providers route decorates every payload with the answer.
  //
  // What used to be here was a ~40-line hand-written mirror of both server
  // dispatch arms, "kept in lockstep" by a comment, plus a parity test that
  // re-implemented the server dispatch a SECOND time — so it only proved the
  // mirror matched the test's own copy. Both are gone with #3620/#3616.
  it('reads the flag the server put on the payload', () => {
    expect(supportsModelRefresh({ id: 'claude-code', canRefreshModels: true })).toBe(true);
    expect(supportsModelRefresh({ id: 'codex', canRefreshModels: false })).toBe(false);
  });

  it('ignores the command/name/type shapes it used to sniff', () => {
    // The whole point: the client no longer has an opinion. A codex provider
    // the server says it CAN refresh gets a button; a claude provider the
    // server says it cannot, does not.
    expect(supportsModelRefresh({ type: 'cli', command: 'codex', name: 'Codex CLI', canRefreshModels: true })).toBe(true);
    expect(supportsModelRefresh({ type: 'cli', command: 'claude', name: 'Claude Code CLI', canRefreshModels: false })).toBe(false);
    expect(supportsModelRefresh({ type: 'api', endpoint: 'http://localhost:1234/v1', canRefreshModels: false })).toBe(false);
  });

  it('hides the button when the field is absent — an older server, not a hint to guess', () => {
    // Strict `=== true`: guessing from the shape is what produced a button that
    // 404'd on every click. Absent means "this server does not say", so stay quiet.
    expect(supportsModelRefresh({ id: 'claude-code', type: 'cli', command: 'claude', name: 'Claude Code CLI' })).toBe(false);
    expect(supportsModelRefresh({ id: 'x', canRefreshModels: 'yes' })).toBe(false);
    expect(supportsModelRefresh({ id: 'x', canRefreshModels: 1 })).toBe(false);
  });

  it('does not throw on a nullish provider', () => {
    expect(supportsModelRefresh(null)).toBe(false);
    expect(supportsModelRefresh(undefined)).toBe(false);
  });

  // The shipped-catalog walk, retargeted at the payload field. It used to
  // compare this predicate against a hand transcription of the server dispatch;
  // now it runs the SERVER's own decorator over the shipped seed and asserts the
  // button visibility that produces. That is the real lockstep gate: a provider
  // added to the seed without a fetcher-table row (how codex and kimi-cli ended
  // up with a 404ing button) shows up here.
  it('agrees with the server decorator for every shipped provider', () => {
    const decorated = withRefreshCapabilityList(Object.values(SHIPPED_PROVIDERS.providers));
    expect(decorated.length).toBeGreaterThan(20);

    const withButton = decorated.filter(supportsModelRefresh).map((p) => p.id).sort();
    // Intentional shipped-catalog contract: a newly seeded provider must either
    // have a usable fetcher or stay out of this list.
    expect(withButton).toEqual([
      'antigravity-cli', 'antigravity-tui', 'atlara', 'cerebras', 'claude-code', 'claude-code-tui',
      // #8034: claude-code-bedrock stays off this list. Its command is `claude`,
      // but the cached catalog is first-party ids, so a refresh would overwrite
      // the Bedrock catalog and strand defaultModel. The card keeps the stored list.
      'claude-ollama', 'claude-ollama-tui',
      'claude-sglang', 'claude-sglang-tui', 'claude-splash', 'codex', 'codex-lmstudio',
      'codex-ollama', 'codex-tui',
      'cursor-cli',
      'cursor-tui', 'grok', 'llama-server', 'lmstudio', 'mkserve', 'mtplx', 'nvidia-nim', 'ollama',
      'opencode-atlara', 'opencode-atlara-tui',
      'opencode-glimmer-ollama-tui', 'opencode-inkling-splash-tui', 'opencode-llama-tui',
      'opencode-lmstudio', 'opencode-lmstudio-tui',
      'opencode-mkserve', 'opencode-mkserve-tui', 'opencode-mtplx', 'opencode-mtplx-tui',
      'opencode-nvidia-nim', 'opencode-nvidia-nim-tui',
      'opencode-ollama',
      'opencode-ollama-tui', 'opencode-openrouter', 'opencode-openrouter-tui',
      'opencode-orcarouter', 'opencode-orcarouter-tui', 'opencode-qwen4-splash-tui',
      'opencode-sglang', 'opencode-sglang-tui', 'opencode-splash', 'opencode-splash-glimmer-companion-tui', 'opencode-splash-tui',
      'opencode-vllm', 'opencode-vllm-tui',
      // The Zen API record is an ordinary OpenAI-compatible endpoint. Its CLI/TUI
      // wrappers are deliberately ABSENT: they carry no namespace marker, which
      // is what makes OpenCode resolve `opencode/*` through its own built-in
      // provider — nothing here can enumerate that, and Models → Harnesses
      // ("Refresh models") is where their catalog comes from instead.
      'opencode-zen',
      'openrouter', 'orcarouter', 'pi-cli', 'pi-tui', 'slotstream', 'splash',
    ]);
  });
});

describe('effectiveModelContextWindow', () => {
  it('matches known model windows before provider defaults', () => {
    expect(effectiveModelContextWindow({ type: 'tui' }, 'gpt-5.5')).toBe(1_000_000);
    expect(effectiveModelContextWindow({ type: 'tui' }, 'gpt-5.4')).toBe(1_000_000);
    expect(effectiveModelContextWindow({ type: 'tui' }, 'gpt-5.4-mini')).toBe(400_000);
    expect(effectiveModelContextWindow({ type: 'tui' }, 'gpt-5.4-nano')).toBe(128_000);
    expect(effectiveModelContextWindow({ type: 'tui' }, 'claude-opus-5')).toBe(1_000_000);
    expect(effectiveModelContextWindow({ type: 'tui' }, 'global.anthropic.claude-opus-5')).toBe(1_000_000);
    expect(effectiveModelContextWindow({ type: 'tui' }, 'claude-opus-4-8')).toBe(1_000_000);
    expect(effectiveModelContextWindow({ type: 'api', endpoint: 'https://api.example.test/v1' }, 'claude-sonnet-5')).toBe(1_000_000);
    expect(effectiveModelContextWindow({ type: 'api', endpoint: 'https://api.example.test/v1' }, 'claude-sonnet-4-6')).toBe(1_000_000);
    expect(effectiveModelContextWindow({ type: 'api', endpoint: 'https://api.example.test/v1' }, 'us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe(200_000);
    expect(effectiveModelContextWindow({ type: 'api', endpoint: 'https://api.example.test/v1' }, 'claude-haiku-4-5')).toBe(200_000);
    expect(effectiveModelContextWindow({ type: 'api', endpoint: 'https://generativelanguage.googleapis.com/v1beta' }, 'gemini-2.5-pro')).toBe(1_048_576);
  });

  it('uses canonical provider windows for configured-default process providers', () => {
    expect(effectiveModelContextWindow({ id: 'codex-tui', type: 'tui', command: 'codex' }, CODEX_CONFIGURED_DEFAULT)).toBe(1_000_000);
    expect(effectiveModelContextWindow({ id: 'antigravity-cli', type: 'cli', command: 'agy' }, ANTIGRAVITY_CONFIGURED_DEFAULT)).toBe(1_048_576);
    expect(effectiveModelContextWindow({ id: 'grok-cli', type: 'cli', command: 'grok' }, GROK_CONFIGURED_DEFAULT)).toBe(256_000);
    expect(effectiveModelContextWindow({ id: 'grok-tui', type: 'tui', command: 'grok' }, GROK_CONFIGURED_DEFAULT)).toBe(256_000);
  });

  it('matches the server planner for local and cloud api defaults', () => {
    expect(effectiveModelContextWindow({ type: 'api', endpoint: 'http://localhost:8000/v1' }, 'unknown')).toBeNull();
    expect(effectiveModelContextWindow({ type: 'api', endpoint: 'http://127.0.0.1:8000/v1' }, 'unknown')).toBeNull();
    expect(effectiveModelContextWindow({ type: 'api', endpoint: 'https://api.example.test/v1' }, 'unknown')).toBe(128_000);
  });

  it('prefers the window the provider catalog reported for that model', () => {
    // The same rungs as the server's effectiveContextWindow: catalog beats the
    // regex table, and both beat the blanket 128K assumption that made a
    // 1M-context model look capped.
    const wrapper = { id: 'opencode-openrouter-tui', type: 'tui', command: 'opencode', modelContextWindows: { 'stealth/ox-alpha': 1_000_000 } };
    expect(effectiveModelContextWindow(wrapper, 'stealth/ox-alpha')).toBe(1_000_000);
    expect(effectiveModelContextWindow(wrapper, 'openrouter/auto')).toBe(128_000);
    expect(effectiveModelContextWindow(
      { type: 'api', endpoint: 'https://api.example.test/v1', modelContextWindows: { 'claude-sonnet-4-6': 200_000 } },
      'claude-sonnet-4-6'
    )).toBe(200_000);
    expect(catalogModelContextWindow({ modelContextWindows: { m: 0 } }, 'm')).toBeNull();
    expect(catalogModelContextWindow({ modelContextWindows: { m: 1_000 } }, 'other')).toBeNull();
  });

  it('separates a reported window from a guessed one so the UI can flag it', () => {
    const src = (p, m) => resolveModelContextWindow(p, m).source;
    expect(src({ type: 'tui', contextWindow: 64_000 }, 'm')).toBe(CONTEXT_WINDOW_SOURCE.OVERRIDE);
    // Every rung that reports a REAL window reads the same to the UI.
    expect(src({ type: 'tui', modelContextWindows: { m: 1_000_000 } }, 'm')).toBe(CONTEXT_WINDOW_SOURCE.REPORTED);
    expect(src({ type: 'tui' }, 'claude-opus-5')).toBe(CONTEXT_WINDOW_SOURCE.REPORTED);
    expect(src({ id: 'codex-tui', type: 'tui', command: 'codex' }, CODEX_CONFIGURED_DEFAULT)).toBe(CONTEXT_WINDOW_SOURCE.REPORTED);
    expect(src({ type: 'api', endpoint: 'http://localhost:11434/v1', numCtx: 32_768 }, 'unknown')).toBe(CONTEXT_WINDOW_SOURCE.REPORTED);
    // The only rung that is a guess rather than a report.
    expect(src({ type: 'tui', command: 'opencode' }, 'unknown')).toBe(CONTEXT_WINDOW_SOURCE.ASSUMED);
    expect(src({ type: 'api', endpoint: 'http://localhost:8000/v1' }, 'unknown')).toBeNull();
  });

  it('labels an option from the catalog, without stamping the assumed window on every option', () => {
    const provider = { type: 'tui', command: 'opencode', modelContextWindows: { 'stealth/ox-alpha': 1_000_000 } };
    expect(modelOptionLabel('stealth/ox-alpha', undefined, provider)).toBe('stealth/ox-alpha (1M ctx)');
    // The provider-level/assumed rungs are deliberately excluded — they would
    // annotate every option with the same guess.
    expect(modelOptionLabel('openrouter/auto', undefined, provider)).toBe('openrouter/auto');
    // A live local probe still wins: it is the window the model is loaded at.
    expect(modelOptionLabel('stealth/ox-alpha', { 'stealth/ox-alpha': 32768 }, provider)).toBe('stealth/ox-alpha (32K ctx)');
  });

  it('bounds every wider rung by an Ollama daemon\'s launch numCtx', () => {
    // #7466: `numCtx` is the window the daemon was LAUNCHED with, so it bounds
    // every wider rung — a typed override included — exactly as the server's
    // budgeter and its pre-dispatch gate do. A card promising 64K against a 32K
    // daemon is a budget the run would then be refused for.
    const ollama = { type: 'api', endpoint: 'http://localhost:11434/v1' };
    expect(effectiveModelContextWindow({ ...ollama, contextWindow: 64_000, numCtx: 32_768 }, 'unknown')).toBe(32_768);
    expect(effectiveModelContextWindow({ ...ollama, numCtx: 32_768 }, 'unknown')).toBe(32_768);
    expect(effectiveModelContextWindow({ ...ollama, numCtx: 8_192, modelContextWindows: { 'qwen3:32b': 40_960 } }, 'qwen3:32b')).toBe(8_192);
    // A clamped window is the daemon's own report, not the override it replaced.
    expect(resolveModelContextWindow({ ...ollama, contextWindow: 64_000, numCtx: 32_768 }, 'unknown').source)
      .toBe(CONTEXT_WINDOW_SOURCE.REPORTED);
    // The picker has to agree with the meter beside it — one form must not
    // offer "(40K ctx)" under a card that says the budget is 8K.
    expect(modelOptionLabel('qwen3:32b', undefined, { ...ollama, numCtx: 8_192, modelContextWindows: { 'qwen3:32b': 40_960 } }))
      .toBe('qwen3:32b (8K ctx)');
  });

  it('leaves a non-Ollama endpoint alone, since nothing there honors num_ctx', () => {
    expect(effectiveModelContextWindow({ type: 'api', endpoint: 'http://localhost:1234/v1', contextWindow: 64_000, numCtx: 32_768 }, 'unknown')).toBe(64_000);
    expect(effectiveModelContextWindow({ type: 'api', endpoint: 'http://localhost:1234/v1', numCtx: 32_768 }, 'unknown')).toBe(32_768);
  });
});

describe('modelOptionLabel', () => {
  it('appends a context parenthetical when known', () => {
    expect(modelOptionLabel('qwen3.6:35b', { 'qwen3.6:35b': 32768 })).toBe('qwen3.6:35b (32K ctx)');
  });

  it('returns the bare id when context is unknown', () => {
    expect(modelOptionLabel('gpt-4o', {})).toBe('gpt-4o');
    expect(modelOptionLabel('gpt-4o')).toBe('gpt-4o');
    expect(modelOptionLabel('gpt-4o', { 'gpt-4o': 0 })).toBe('gpt-4o');
  });
});

describe('mergeModelLists', () => {
  it('unions lists, de-dupes, preserves order, drops falsy', () => {
    expect(mergeModelLists(['a', 'b'], ['b', 'c'], undefined, [null, 'd', '']))
      .toEqual(['a', 'b', 'c', 'd']);
  });

  it('returns [] for no input', () => {
    expect(mergeModelLists()).toEqual([]);
    expect(mergeModelLists(undefined, null)).toEqual([]);
  });
});

describe('visionLocalModelFilter', () => {
  // `id` matters: the authoritative map is keyed by the provider id the SERVER
  // enumerated, so only these canonical ids can be vouched for.
  const ollama = { id: 'ollama', name: 'Ollama', endpoint: 'http://localhost:11434' };
  const lmstudio = { id: 'lmstudio', name: 'LM Studio', endpoint: 'http://localhost:1234' };
  const cloud = { id: 'openai', name: 'OpenAI', endpoint: 'https://api.openai.com/v1' };

  it('keeps only vision models for local backends (ollama/lm studio)', () => {
    expect(visionLocalModelFilter('qwen2.5vl:32b', ollama)).toBe(true);
    expect(visionLocalModelFilter('llava:latest', lmstudio)).toBe(true);
    // Text-only / embedding local models are filtered out.
    expect(visionLocalModelFilter('qwen2.5-coder:32b', ollama)).toBe(false);
    expect(visionLocalModelFilter('nomic-embed-text', ollama)).toBe(false);
  });

  it('accepts a server-reported vision id the stale id regex does not know', () => {
    // Multimodal models whose id carries no `vl`/`vision` marker (Muse Glimmer,
    // Ministral 3) are invisible to the regex — without the authoritative map a
    // user whose only VLMs are those gets an empty picker.
    expect(visionLocalModelFilter('muse-glimmer:30b', ollama)).toBe(false);
    expect(visionLocalModelFilter('muse-glimmer:30b', ollama, { ollama: new Set(['muse-glimmer:30b']) })).toBe(true);
    expect(visionLocalModelFilter('qwen3.6:35b', ollama, { ollama: new Set(['qwen3.6:35b']) })).toBe(true);
  });

  it('unions rather than replaces — the map never vetoes a regex match', () => {
    // Fetched-but-empty (no local VLM reported) still keeps regex matches, and a
    // map that omits a model the regex knows must not hide it.
    expect(visionLocalModelFilter('llava:latest', ollama, { ollama: new Set() })).toBe(true);
    expect(visionLocalModelFilter('llava:latest', ollama, { ollama: new Set(['muse-glimmer:30b']) })).toBe(true);
    // ...and it still can't smuggle a text-only model past the filter.
    expect(visionLocalModelFilter('qwen2.5-coder:32b', ollama, { ollama: new Set(['muse-glimmer:30b']) })).toBe(false);
  });

  it('scopes capabilities to the enumerated provider — an id is not a capability', () => {
    // The same id can be a VLM on one backend and text-only on another; a flat
    // set would mark it eligible for either. LM Studio says it's vision; Ollama
    // never reported it, so on Ollama only the regex may speak (and it says no).
    const lmOnly = { ollama: new Set(), lmstudio: new Set(['shared-id:latest']) };
    expect(visionLocalModelFilter('shared-id:latest', lmstudio, lmOnly)).toBe(true);
    expect(visionLocalModelFilter('shared-id:latest', ollama, lmOnly)).toBe(false);
  });

  it('does not vouch for a custom provider pointed at a host the server never enumerated', () => {
    // A custom provider at a REMOTE ollama resolves to the ollama backend, but
    // the local /vision-models result says nothing about that host — so a local
    // VLM's id must not make a same-named remote model "vision".
    const remote = { id: 'ollama-udev', name: 'Ollama (udev)', endpoint: 'http://udev:11434' };
    const localOnly = { ollama: new Set(['muse-glimmer:30b']) };
    expect(visionLocalModelFilter('muse-glimmer:30b', ollama, localOnly)).toBe(true);
    expect(visionLocalModelFilter('muse-glimmer:30b', remote, localOnly)).toBe(false);
  });

  it('leaves cloud providers untouched regardless of the authoritative map', () => {
    expect(visionLocalModelFilter('gpt-4o', cloud, { ollama: new Set() })).toBe(true);
  });

  it('leaves cloud/API providers untouched (multimodal ids that miss the local regex pass)', () => {
    // gpt-4o / claude are multimodal but their ids do not encode "vision";
    // a local-name heuristic must NOT hide them on a cloud provider.
    expect(visionLocalModelFilter('gpt-4o', cloud)).toBe(true);
    expect(visionLocalModelFilter('claude-opus-4-8', cloud)).toBe(true);
  });

  it('filters local-runtime-marked providers (splash, local-backed CLI wrappers) by vision capability', () => {
    const splashApi = { id: 'splash', name: 'Splash (local)', type: 'api', splashBacked: true };
    const claudeSplash = { id: 'claude-splash', name: 'Claude Code · Splash (local)', type: 'cli', command: 'claude', splashBacked: true };
    const claudeOllama = { id: 'claude-ollama', name: 'Claude Code · Ollama', type: 'cli', command: 'claude', ollamaBacked: true };
    expect(visionLocalModelFilter('inkling2-mini', splashApi)).toBe(true);
    expect(visionLocalModelFilter('qwen4-35b-a3b', claudeSplash)).toBe(true);
    expect(visionLocalModelFilter('inkling2-mini', splashApi, { splash: false })).toBe(false);
    expect(visionLocalModelFilter('inkling2-mini', claudeSplash, { 'claude-splash': false })).toBe(false);
    expect(withModelCapabilityOptionLabel('inkling2-mini', 'inkling2-mini', claudeSplash, { visionIdsByProvider: { 'claude-splash': false } }))
      .toBe('inkling2-mini · 🔧 tool use');
    expect(visionLocalModelFilter('flint-1.1', splashApi)).toBe(false);
    expect(visionLocalModelFilter('qwen3-coder:30b', claudeOllama)).toBe(false);
    expect(visionLocalModelFilter('llava:latest', claudeOllama)).toBe(true);
  });

  it('treats an unknown/undefined provider as non-local (no filtering)', () => {
    expect(visionLocalModelFilter('some-text-model', undefined)).toBe(true);
  });
});

// @vitest-environment node

describe('publicReviewSelectionPolicy', () => {
  const LOCAL_CLAUDE = {
    id: 'claude-ollama',
    type: 'cli',
    command: 'claude',
    endpoint: 'http://127.0.0.1:11434',
    publicReviewPostures: ['no-tool'],
  };
  const GROK = { id: 'grok-cli', type: 'cli', command: 'grok', publicReviewPostures: ['no-tool', 'sandboxed-actions'] };
  const INSTALLED = { ollama: ['safe-model', 'tool-model'] };

  it('reads eligibility from the server-published postures, not a vendor list', () => {
    expect(supportsPublicReviewPosture(GROK, PUBLIC_REVIEW_ACTIONS_POSTURE)).toBe(true);
    expect(supportsPublicReviewPosture(LOCAL_CLAUDE, PUBLIC_REVIEW_ACTIONS_POSTURE)).toBe(false);
    expect(supportsPublicReviewPosture({ id: 'x', type: 'cli', publicReviewPostures: [] }, PUBLIC_REVIEW_NO_TOOL_POSTURE)).toBe(false);
  });

  it('falls back to the legacy booleans so an older server still renders a picker', () => {
    expect(supportsPublicReviewPosture({ id: 'legacy', publicReviewSupported: true }, PUBLIC_REVIEW_NO_TOOL_POSTURE)).toBe(true);
    expect(supportsPublicReviewPosture({ id: 'legacy', publicReviewActionsSupported: true }, PUBLIC_REVIEW_ACTIONS_POSTURE)).toBe(true);
    expect(supportsPublicReviewPosture({ id: 'legacy' }, PUBLIC_REVIEW_NO_TOOL_POSTURE)).toBe(false);
  });

  it('offers installed local models regardless of tool capability', () => {
    const policy = publicReviewSelectionPolicy(PUBLIC_REVIEW_NO_TOOL_POSTURE, INSTALLED);
    expect(policy.model('safe-model', LOCAL_CLAUDE)).toBe(true);
    expect(policy.model({ id: 'tool-model', capabilities: ['chat', 'tools'] }, LOCAL_CLAUDE)).toBe(true);
    expect(policy.model('unlisted-model', LOCAL_CLAUDE)).toBe(false);
    expect(policy.model('grok-4', GROK)).toBe(true);
  });

  it('never accepts a model on a provider that cannot enforce the posture', () => {
    const policy = publicReviewSelectionPolicy(PUBLIC_REVIEW_ACTIONS_POSTURE);
    expect(policy.provider(LOCAL_CLAUDE)).toBe(false);
    expect(policy.model('safe-model', LOCAL_CLAUDE)).toBe(false);
    expect(policy.model('grok-4', GROK)).toBe(true);
  });
});

describe('localToolUseHint for Ollama-backed wrappers', () => {
  const ids = { ollama: new Set(['brand-new-family:7b']) };
  const tui = { id: 'claude-ollama-tui', type: 'tui', command: 'claude', ollamaBacked: true, envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434' } };

  it('borrows the managed ollama list for a loopback wrapper without a regex entry', () => {
    expect(localToolUseHint('brand-new-family:7b', tui, ids)).toEqual({ toolCapable: true });
    expect(localToolUseHint('brand-new-family:7b', { ...tui, envVars: {}, endpoint: 'http://127.0.0.1:11434/v1' }, ids)).toEqual({ toolCapable: true });
  });

  it('stays regex-only for a wrapper pointed at another host', () => {
    const remote = { ...tui, envVars: { ANTHROPIC_BASE_URL: 'http://gpu-box.example.com:11434' } };
    expect(localToolUseHint('brand-new-family:7b', remote, ids)).toEqual({ toolCapable: false });
  });
});
