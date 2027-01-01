import { describe, it, expect } from 'vitest';
import {
  buildAgentGeneration,
  buildOpencodeConfig,
  buildOpencodeEnvVars,
  opencodeLocalBaseUrl,
  toBareModelIds,
} from './opencodeConfig.js';
import { LOCAL_RUNTIMES } from './localProviderRuntime.js';
import { PUBLIC_REVIEW_GATE_EXECUTION_PROFILE } from './agent/agentExecutionProfiles.js';
import { PROVIDER_GATEWAY_IDS } from './provider/providerGateways.js';
import { CUSTOM_OPENAI_NAMESPACE } from './serviceDefinitions.js';
import { generationControlsFor } from './provider/providerGenerationControls.js';

// Spelled out rather than imported from the module under test: these three
// permissions ARE the contract (OpenCode's own defaults deny them because no
// unattended run can answer the gate they open), so an assertion that reads
// them back out of the source would prove nothing. Named once so a fourth gate
// is one edit — every assertion below compares the WHOLE permission object, so
// adding one to the source without adding it here fails loudly.
const GATES = { question: 'deny', plan_enter: 'deny', plan_exit: 'deny' };
const gated = (wildcard) => ({ '*': wildcard, ...GATES });

describe('toBareModelIds', () => {
  it('strips the ollama/ namespace, drops empties, and dedupes', () => {
    expect(toBareModelIds(['ollama/qwen2.5:7b', 'qwen2.5:7b', '', null, 'llama3.1:8b']))
      .toEqual(['qwen2.5:7b', 'llama3.1:8b']);
  });

  it('accepts a single id', () => {
    expect(toBareModelIds('ollama/mistral:7b')).toEqual(['mistral:7b']);
  });

  it('keeps a slash-bearing id intact after stripping only the leading namespace', () => {
    expect(toBareModelIds('ollama/hf.co/user/model:tag')).toEqual(['hf.co/user/model:tag']);
  });

  it('strips the MTPLX namespace without treating slash-bearing ids as providers', () => {
    expect(toBareModelIds(['mtplx/mtplx', 'mtplx/qwen/model'], 'mtplx'))
      .toEqual(['mtplx', 'qwen/model']);
  });

  it('keeps OrcaRouter stored ids unchanged for the models map', () => {
    expect(toBareModelIds(['orcarouter/auto', 'anthropic/claude-sonnet-4.6'], 'orcarouter'))
      .toEqual(['orcarouter/auto', 'anthropic/claude-sonnet-4.6']);
  });

  it('rejects an unknown local provider key instead of silently using Ollama', () => {
    expect(() => toBareModelIds('model', 'unknown')).toThrow(/unsupported opencode local provider/i);
  });
});

describe('buildOpencodeConfig', () => {
  it('returns base config without a models map when no model provided', () => {
    const cfg = buildOpencodeConfig(null);
    expect(cfg.permission).toEqual(gated('allow'));
    expect(cfg.provider.ollama).toMatchObject({
      npm: '@ai-sdk/openai-compatible',
      name: 'Ollama (local)',
    });
    // no top-level models key, and none under the provider
    expect(cfg.models).toBeUndefined();
    expect(cfg.provider.ollama.models).toBeUndefined();
  });

  it('declares the BARE model id under provider.ollama.models (not a top-level map)', () => {
    const cfg = buildOpencodeConfig('ollama/qwen2.5:7b');
    // OpenCode has no top-level models map — it must be nested per-provider
    expect(cfg.models).toBeUndefined();
    expect(cfg.provider.ollama.models).toEqual({
      'qwen2.5:7b': { name: 'qwen2.5:7b', tool_call: true },
    });
  });

  it('declares multiple models with bare keys', () => {
    const cfg = buildOpencodeConfig(['ollama/qwen2.5:7b', 'llama3.1:8b']);
    expect(Object.keys(cfg.provider.ollama.models).sort()).toEqual(['llama3.1:8b', 'qwen2.5:7b']);
    expect(cfg.provider.ollama.models['qwen2.5:7b']).toEqual({ name: 'qwen2.5:7b', tool_call: true });
  });

  it('preserves a slash-bearing bare model id', () => {
    const cfg = buildOpencodeConfig('ollama/hf.co/user/model:tag');
    expect(cfg.provider.ollama.models['hf.co/user/model:tag']).toBeDefined();
  });

  it('preserves a custom base config (baseURL, permission, extra keys) and unions its existing models', () => {
    const base = {
      permission: 'ask',
      provider: {
        ollama: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Remote Ollama',
          options: { baseURL: 'http://gpu-box:11434/v1' },
          models: { 'kept:70b': { name: 'kept:70b', tool_call: true } },
        },
      },
    };
    const cfg = buildOpencodeConfig('qwen2.5:7b', base);
    expect(cfg.permission).toEqual(gated('ask'));
    expect(cfg.provider.ollama.options.baseURL).toBe('http://gpu-box:11434/v1');
    // hand-maintained model kept, runtime model added
    expect(cfg.provider.ollama.models['kept:70b']).toBeDefined();
    expect(cfg.provider.ollama.models['qwen2.5:7b']).toEqual({ name: 'qwen2.5:7b', tool_call: true });
    // does not mutate the caller's base object
    expect(base.provider.ollama.models['qwen2.5:7b']).toBeUndefined();
  });

  it('preserves the configured context, output and model options of a generated wrapper entry', () => {
    const base = { provider: { vllm: { models: {
      example: { name: 'Customized', limit: { context: 262144, output: 4096 }, tool_call: false },
    } } } };
    const config = buildOpencodeConfig('vllm/example', base, 'vllm');
    expect(config.provider.vllm.models.example).toEqual({
      name: 'Customized', limit: { context: 262144, output: 4096 }, tool_call: true,
    });
  });

  it('applies a preset window to only the chosen model without overwriting raw OpenCode options', () => {
    const raw = { provider: { vllm: { models: {
      example: { name: 'Customized', limit: { context: 65536, output: 4096 } },
      alternate: { limit: { context: 32768, output: 2048 } },
    } } } };
    const provider = { command: 'opencode', vllmBacked: true, defaultModel: 'example',
      envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify(raw) },
      harnessContext: { model: 'vllm/example', tokens: 262144 } };
    const { OPENCODE_CONFIG_CONTENT } = buildOpencodeEnvVars(provider, 'alternate');
    const { models } = JSON.parse(OPENCODE_CONFIG_CONTENT).provider.vllm;
    expect(models.example.limit).toEqual({ context: 262144, output: 4096 });
    expect(models.alternate.limit).toEqual({ context: 32768, output: 2048 });
    expect(JSON.parse(provider.envVars.OPENCODE_CONFIG_CONTENT)).toEqual(raw);
  });

  it('sets default limits for reviewed Splash models', () => {
    const cfg = buildOpencodeConfig(['splash/inkling2-mini', 'splash/qwen4-35b-a3b', 'splash/muse-glimmer-1.5-30b', 'splash/custom'], null, 'splash');
    const { models } = cfg.provider.splash;

    expect(models['inkling2-mini'].limit).toEqual({ context: 65536, output: 16384 });
    expect(models['qwen4-35b-a3b'].limit).toEqual({ context: 65536, output: 16384 });
    expect(models['muse-glimmer-1.5-30b'].limit).toEqual({ context: 65536, output: 16384 });
    expect(models.custom.limit).toBeUndefined();
  });

  it('declares the context of reviewed oMLX models and keeps a saved limit', () => {
    const limits = (envVars = {}) => JSON.parse(buildOpencodeEnvVars({ command: 'opencode', omlxBacked: true, models: ['ajax-9b-4bit', 'custom'], envVars }, 'ajax-9b-4bit')
      .OPENCODE_CONFIG_CONTENT).provider.omlx.models['ajax-9b-4bit'].limit;
    expect(limits()).toEqual({ context: 262144, output: 32768 });
    expect(limits({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { omlx: { models: { 'ajax-9b-4bit': { limit: { context: 50000 } } } } } }) }))
      .toEqual({ context: 50000, output: 32768 });
  });

  it('sizes default Splash output to a small pin but preserves an explicit output setting', () => {
    const model = 'qwen4-35b-a3b';
    const provider = { command: 'opencode', splashBacked: true, defaultModel: model,
      harnessContext: { model, tokens: 32768 } };
    const limits = (p) => JSON.parse(buildOpencodeEnvVars(p, model).OPENCODE_CONFIG_CONTENT).provider.splash.models[model].limit;
    expect(limits(provider)).toEqual({ context: 32768, output: 8192 });
    const explicit = { ...provider, envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify({
      provider: { splash: { models: { [model]: { limit: { input: 20000, output: 3000 } } } } },
    }) } };
    expect(limits(explicit)).toEqual({ context: 32768, input: 20000, output: 3000 });
  });

  it('declares MTPLX models under provider.mtplx with its local endpoint', () => {
    const cfg = buildOpencodeConfig('mtplx/mtplx', null, 'mtplx');
    expect(cfg.provider.ollama).toBeUndefined();
    expect(cfg.provider.mtplx).toMatchObject({
      npm: '@ai-sdk/openai-compatible',
      name: 'MTPLX (local MTP)',
      options: { baseURL: 'http://127.0.0.1:8000/v1' },
    });
    expect(cfg.provider.mtplx.models).toEqual({
      mtplx: { name: 'mtplx', tool_call: true },
    });
  });

  it('declares llama models under provider.llama with its local endpoint', () => {
    const cfg = buildOpencodeConfig(['llama/dflash', 'llama/qwen3.8-27b-dflash2'], null, 'llama');
    expect(cfg.provider.ollama).toBeUndefined();
    expect(cfg.provider.llama).toMatchObject({
      npm: '@ai-sdk/openai-compatible',
      name: 'llama.cpp (local)',
      options: { baseURL: 'http://127.0.0.1:5568/v1' },
    });
    expect(cfg.provider.llama.models).toEqual({
      dflash: { name: 'dflash', tool_call: true },
      'qwen3.8-27b-dflash2': { name: 'qwen3.8-27b-dflash2', tool_call: true },
    });
  });

  it('declares OrcaRouter models under unchanged keys and its gateway endpoint', () => {
    const cfg = buildOpencodeConfig(['orcarouter/auto', 'anthropic/claude-sonnet-4.6'], null, 'orcarouter');
    expect(cfg.provider.orcarouter).toMatchObject({
      npm: '@ai-sdk/openai-compatible',
      name: 'OrcaRouter',
      options: { baseURL: 'https://api.orcarouter.ai/v1' },
    });
    expect(Object.keys(cfg.provider.orcarouter.models).sort()).toEqual([
      'anthropic/claude-sonnet-4.6', 'orcarouter/auto',
    ]);
  });
});

describe('buildOpencodeEnvVars', () => {
  it('returns empty object for non-OpenCode providers', () => {
    expect(buildOpencodeEnvVars({ command: 'claude' }, 'claude-opus-4')).toEqual({});
  });

  // `OPENCODE_CONFIG_CONTENT` REPLACES the user's own ~/.config/opencode, so a
  // hand-made plain `opencode` record that declares nothing must keep getting
  // nothing — synthesizing a config would drop every provider it defines.
  it('injects nothing for a namespace-less provider that stores no config', () => {
    expect(buildOpencodeEnvVars(
      { command: 'opencode', ollamaBacked: false },
      'anthropic/claude-sonnet',
    )).toEqual({});
  });

  // A namespace-less record that DOES ship a config is the harness's own catalog
  // (the seeded OpenCode Zen wrappers): nothing to declare and no key to inject,
  // but it still needs the `small_model` pin so OpenCode's own side work stays
  // on the dispatched model instead of its built-in default.
  it('declares no provider entry for a namespace-less OpenCode provider', () => {
    const result = buildOpencodeEnvVars(
      {
        command: 'opencode',
        envVars: { OPENCODE_CONFIG_CONTENT: '{"permission":"allow"}' },
      },
      'opencode/big-pickle',
    );
    const cfg = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(cfg).toEqual({ permission: gated('allow'), small_model: 'opencode/big-pickle' });
    expect(cfg.provider).toBeUndefined();
    // No gateway key env var rides along — OpenCode authenticates Zen itself.
    expect(Object.keys(result)).toEqual(['OPENCODE_CONFIG_CONTENT']);
  });

  it('preserves a stored config and its small_model pin for a namespace-less provider', () => {
    const stored = JSON.stringify({ permission: 'ask', small_model: 'opencode/mimo-v2.5-free' });
    const result = buildOpencodeEnvVars(
      { command: 'opencode', envVars: { OPENCODE_CONFIG_CONTENT: stored } },
      'opencode/big-pickle',
    );
    expect(JSON.parse(result.OPENCODE_CONFIG_CONTENT)).toEqual({
      permission: gated('ask'),
      small_model: 'opencode/mimo-v2.5-free',
    });
  });

  it('declares the run model (bare) under provider.ollama.models', () => {
    const result = buildOpencodeEnvVars({ command: 'opencode', ollamaBacked: true, models: [], temperature: 0.6, thinking: false }, 'qwen2.5:7b');
    expect(result.OPENCODE_CONFIG_CONTENT).toBeDefined();
    const cfg = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.ollama.models['qwen2.5:7b']).toEqual({ name: 'qwen2.5:7b', tool_call: true });
    expect(cfg.agent.build).toEqual({ temperature: 0.6, think: false });
  });

  it('passes a task-level reasoning effort through to Ollama', () => {
    const cfg = buildOpencodeConfig('qwen2.5:7b', null, 'ollama', {
      temperature: '0.25',
      thinking: 'true',
      effort: 'high',
    });
    expect(cfg.agent.build).toEqual({ temperature: 0.25, think: true, reasoningEffort: 'high' });
  });

  it('clamps an effort the run model rejects instead of wedging the launch', () => {
    // NVIDIA NIM: `Unsupported Kimi K3 thinking_effort="medium"; supported
    // values are low, high, and max` — a 400 the agent hits on its first turn,
    // with the pasted prompt still sitting in the TUI.
    const provider = {
      command: 'opencode',
      gatewayBacked: 'nvidia-nim',
      models: ['moonshotai/kimi-k3'],
      defaultModel: 'moonshotai/kimi-k3',
      effort: 'medium',
    };
    const cfg = JSON.parse(
      buildOpencodeEnvVars(provider, 'moonshotai/kimi-k3').OPENCODE_CONFIG_CONTENT,
    );
    expect(cfg.agent.build).toEqual({ reasoningEffort: 'low' });
    // The record itself is untouched — the clamp is per-run.
    expect(provider.effort).toBe('medium');
  });

  it('builds OpenCode env vars for a Nodecode gateway wrapper', () => {
    const env = buildOpencodeEnvVars({
      command: 'opencode',
      gatewayBacked: 'nodecode',
      models: ['nodecode-cyber-v1'],
      defaultModel: 'nodecode-cyber-v1',
      apiKey: 'sk-nc-test',
    }, 'nodecode-cyber-v1');
    const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    expect(env.NODECODE_API_KEY).toBe('sk-nc-test');
    expect(cfg.provider.nodecode.options.baseURL).toBe('https://api.nodecode.ai/v1');
    expect(cfg.provider.nodecode.options.apiKey).toBe('sk-nc-test');
    expect(cfg.provider.nodecode.models['nodecode-cyber-v1']).toBeDefined();
    expect(cfg.small_model).toBe('nodecode/nodecode-cyber-v1');
  });

  it('builds OpenCode env vars for an Atlara gateway wrapper', () => {
    const env = buildOpencodeEnvVars({
      command: 'opencode',
      gatewayBacked: 'atlara',
      models: ['DeepSeek-V4.1-Flash'],
      defaultModel: 'DeepSeek-V4.1-Flash',
      apiKey: 'atlara-test',
    }, 'DeepSeek-V4.1-Flash');
    const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    expect(env.ATLARA_API_KEY).toBe('atlara-test');
    expect(cfg.provider.atlara.options.baseURL).toBe('https://api.atlara.ai/v1');
    expect(cfg.provider.atlara.options.apiKey).toBe('atlara-test');
    expect(cfg.provider.atlara.models['DeepSeek-V4.1-Flash']).toBeDefined();
    expect(cfg.small_model).toBe('atlara/DeepSeek-V4.1-Flash');
  });

  it('leaves an effort the run model accepts exactly as stored', () => {
    const cfg = JSON.parse(buildOpencodeEnvVars({
      command: 'opencode',
      gatewayBacked: 'nvidia-nim',
      models: ['moonshotai/kimi-k2.5'],
      effort: 'medium',
    }, 'moonshotai/kimi-k2.5').OPENCODE_CONFIG_CONTENT);
    expect(cfg.agent.build).toEqual({ reasoningEffort: 'medium' });
  });

  it('sends llama.cpp its generation defaults, routing thinking through the chat template', () => {
    // The OpenCode llama TUI is the headline case: llama.cpp has no native
    // `think` flag, so a toggle emitted as Ollama's would be silently dropped.
    const result = buildOpencodeEnvVars(
      { command: 'opencode', llamaBacked: true, models: [], temperature: 0.2, topP: 0.9, thinking: true, effort: 'high' },
      'qwen3.8-27b',
    );
    const cfg = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(cfg.agent.build).toEqual({
      temperature: 0.2,
      topP: 0.9,
      chat_template_kwargs: { enable_thinking: true },
      reasoningEffort: 'high',
    });
  });

  it('leaves a llama.cpp provider with no configured generation alone', () => {
    // Only Ollama carries the historical 0.6 default — opening the editor up to
    // the other backends must not start pinning a temperature they never had.
    const result = buildOpencodeEnvVars({ command: 'opencode', llamaBacked: true, models: [] }, 'qwen3.8-27b');
    const cfg = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(cfg.agent).toBeUndefined();
  });

  it('omits the thinking toggle for OrcaRouter, whose upstreams own it', () => {
    const cfg = buildOpencodeConfig('gpt-5', null, 'orcarouter', { temperature: 0.4, thinking: true });
    expect(cfg.agent.build).toEqual({ temperature: 0.4 });
  });

  it('declares the run model under provider.mtplx.models for MTPLX-backed OpenCode', () => {
    const result = buildOpencodeEnvVars({ command: 'opencode', mtplxBacked: true, models: ['mtplx'] }, 'mtplx');
    const cfg = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.mtplx.options.baseURL).toBe('http://127.0.0.1:8000/v1');
    expect(cfg.provider.mtplx.models.mtplx).toEqual({ name: 'mtplx', tool_call: true });
  });

  it('hands an MTPLX Inkling run its full effort level', () => {
    // OpenCode's portable ladder stops at high; Inkling's template takes up to max,
    // and MTPLX applies the OpenAI `reasoning_effort` field to the template itself.
    const model = 'mtplx-inkling-2-mini-optimized-speed';
    const cfg = JSON.parse(buildOpencodeEnvVars(
      { command: 'opencode', mtplxBacked: true, models: [model], thinking: true, effort: 'max' },
      model,
    ).OPENCODE_CONFIG_CONTENT);
    expect(cfg.agent.build).toEqual({
      chat_template_kwargs: { enable_thinking: true },
      reasoningEffort: 'max',
    });
    // A model whose template takes no level keeps the portable ladder, clamped.
    const qwen = JSON.parse(buildOpencodeEnvVars(
      { command: 'opencode', mtplxBacked: true, models: ['mtplx-qwen38-27b-optimized-speed'], effort: 'max' },
      'mtplx-qwen38-27b-optimized-speed',
    ).OPENCODE_CONFIG_CONTENT);
    expect(qwen.agent.build).toEqual({ reasoningEffort: 'high' });
  });

  it('injects the sibling OrcaRouter API key only into the composed spawn config', () => {
    const storedConfig = JSON.stringify({
      permission: 'allow',
      provider: { orcarouter: { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'https://api.orcarouter.ai/v1' } } },
    });
    const result = buildOpencodeEnvVars({
      command: 'opencode',
      orcarouterBacked: true,
      models: ['orcarouter/auto'],
      envVars: { OPENCODE_CONFIG_CONTENT: storedConfig },
      orcarouterApiKey: 'sk-orca-example',
    }, 'orcarouter/auto');
    const cfg = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.orcarouter.models['orcarouter/auto']).toEqual({ name: 'orcarouter/auto', tool_call: true });
    expect(cfg.provider.orcarouter.options.apiKey).toBe('sk-orca-example');
    expect(result.ORCAROUTER_API_KEY).toBe('sk-orca-example');
    expect(storedConfig).not.toContain('sk-orca-example');
  });

  it('declares the run model under provider.vllm at the container endpoint', () => {
    const result = buildOpencodeEnvVars({ command: 'opencode', vllmBacked: true, models: ['qwen3.8-27b'] }, 'qwen3.8-27b');
    const cfg = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.vllm.options.baseURL).toBe('http://127.0.0.1:18020/v1');
    expect(cfg.provider.vllm.models['qwen3.8-27b']).toEqual({ name: 'qwen3.8-27b', tool_call: true });
  });

  it('sends vLLM its generation defaults, routing thinking through the chat template', () => {
    // The container's own chat-template default applied instead until #4765:
    // vLLM had no THINKING_STYLE row, so buildAgentGeneration bailed and dropped
    // temperature and topP with it. `enable_thinking: false` + temperature 0.7
    // is the documented posture for tool-calling agent work on this preset.
    const result = buildOpencodeEnvVars(
      { command: 'opencode', vllmBacked: true, models: [], temperature: 0.7, topP: 0.9, thinking: false, effort: 'high' },
      'qwen3.8-27b',
    );
    const cfg = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(cfg.agent.build).toEqual({
      temperature: 0.7,
      topP: 0.9,
      chat_template_kwargs: { enable_thinking: false },
      reasoningEffort: 'high',
    });
  });

  it('leaves a vLLM provider with no configured generation alone', () => {
    // Only Ollama carries the historical 0.6 default; an unset control must stay
    // unset so the container keeps its own.
    const result = buildOpencodeEnvVars({ command: 'opencode', vllmBacked: true, models: [] }, 'qwen3.8-27b');
    expect(JSON.parse(result.OPENCODE_CONFIG_CONTENT).agent).toBeUndefined();
  });

  it('forwards the concise vLLM preset as disabled chat-template thinking', () => {
    const result = buildOpencodeEnvVars(
      { command: 'opencode', vllmBacked: true, models: [], thinking: false },
      'qwen3.8-27b',
    );
    expect(JSON.parse(result.OPENCODE_CONFIG_CONTENT).agent.build.chat_template_kwargs)
      .toEqual({ enable_thinking: false });
  });

  it("injects the vLLM container's API key into options.apiKey, and no ORCAROUTER_API_KEY", () => {
    const result = buildOpencodeEnvVars({
      command: 'opencode',
      vllmBacked: true,
      models: ['qwen3.8-27b'],
      apiKey: 'vllm-key-example',
    }, 'qwen3.8-27b');
    const cfg = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.vllm.options.apiKey).toBe('vllm-key-example');
    // The OrcaRouter env var is that vendor's, not a generic key channel.
    expect(result.ORCAROUTER_API_KEY).toBeUndefined();
  });

  it('leaves options.apiKey off a keyless local namespace even when the provider carries a key', () => {
    const cfg = JSON.parse(buildOpencodeEnvVars({
      command: 'opencode', mtplxBacked: true, models: ['mtplx'], apiKey: 'should-not-leak',
    }, 'mtplx').OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.mtplx.options.apiKey).toBeUndefined();
  });

  it('unions the provider models, defaultModel, and the run model (deduped, bare)', () => {
    const provider = {
      command: 'opencode', ollamaBacked: true,
      models: ['qwen2.5:7b', 'llama3.1:8b'], defaultModel: 'llama3.1:8b',
    };
    const cfg = JSON.parse(buildOpencodeEnvVars(provider, 'mistral:7b').OPENCODE_CONFIG_CONTENT);
    expect(Object.keys(cfg.provider.ollama.models).sort()).toEqual(['llama3.1:8b', 'mistral:7b', 'qwen2.5:7b']);
  });

  it('handles an absolute path to the opencode binary', () => {
    const result = buildOpencodeEnvVars({ command: '/opt/homebrew/bin/opencode', ollamaBacked: true, models: [] }, 'qwen2.5:7b');
    const cfg = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.ollama.models['qwen2.5:7b']).toBeDefined();
  });

  it('handles null model gracefully (no models map when nothing is configured)', () => {
    const result = buildOpencodeEnvVars({ command: 'opencode', ollamaBacked: true, models: [] }, null);
    expect(result.OPENCODE_CONFIG_CONTENT).toBeDefined();
    const cfg = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.ollama.models).toBeUndefined();
  });

  it('round-trips assistant reasoning for Ollama Inkling without changing other backend model entries', () => {
    const model = 'inkling-2-mini:26b-a5b-nvfp4';
    const ollama = JSON.parse(buildOpencodeEnvVars({
      command: 'opencode', ollamaBacked: true, models: ['inkling-2-mini', 'qwen3.8'],
      defaultModel: 'inkling-2-mini:latest',
    }, `ollama/${model}`).OPENCODE_CONFIG_CONTENT);
    for (const id of ['inkling-2-mini', 'inkling-2-mini:latest', model]) {
      expect(ollama.provider.ollama.models[id]).toEqual({
        name: id,
        tool_call: true,
        reasoning: true,
        interleaved: { field: 'reasoning' },
      });
    }
    expect(ollama.provider.ollama.models['qwen3.8']).toEqual({ name: 'qwen3.8', tool_call: true });
    const mtplx = JSON.parse(buildOpencodeEnvVars({
      command: 'opencode', mtplxBacked: true,
    }, model).OPENCODE_CONFIG_CONTENT);
    expect(mtplx.provider.mtplx.models[model]).toEqual({ name: model, tool_call: true });
  });

  it('adds the Ollama Inkling transport default to an existing model entry without losing customization', () => {
    const model = 'inkling-2-mini:26b-a5b';
    const otherTag = 'inkling-2-mini:26b-a5b-nvfp4';
    const base = { provider: { ollama: { models: {
      [model]: { name: 'Inkling remote', limit: { context: 65536 } },
      [otherTag]: { interleaved: { field: 'reasoning_content' } },
    } } } };
    const cfg = JSON.parse(buildOpencodeEnvVars({
      command: 'opencode', ollamaBacked: true, models: [otherTag],
      envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify(base) },
    }, model).OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.ollama.models[model]).toEqual({
      name: 'Inkling remote', limit: { context: 65536 }, tool_call: true,
      reasoning: true, interleaved: { field: 'reasoning' },
    });
    expect(cfg.provider.ollama.models[otherTag].interleaved).toEqual({ field: 'reasoning_content' });
  });

  it('falls back to defaultModel when no run model is passed', () => {
    const result = buildOpencodeEnvVars({ command: 'opencode', ollamaBacked: true, models: [], defaultModel: 'qwen2.5:7b' }, null);
    const cfg = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.ollama.models['qwen2.5:7b']).toBeDefined();
  });

  it('preserves a provider-customized stored baseURL instead of replacing it with the default', () => {
    const provider = {
      command: 'opencode', ollamaBacked: true, models: ['qwen2.5:7b'],
      envVars: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          permission: 'allow',
          provider: { ollama: { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'http://gpu-box:11434/v1' } } },
        }),
      },
    };
    const cfg = JSON.parse(buildOpencodeEnvVars(provider, 'qwen2.5:7b').OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.ollama.options.baseURL).toBe('http://gpu-box:11434/v1');
    expect(cfg.provider.ollama.models['qwen2.5:7b']).toBeDefined();
  });

  it('falls back to the canonical default when the stored config is unparseable', () => {
    const provider = {
      command: 'opencode', ollamaBacked: true, models: ['qwen2.5:7b'],
      envVars: { OPENCODE_CONFIG_CONTENT: 'not json' },
    };
    const cfg = JSON.parse(buildOpencodeEnvVars(provider, null).OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.ollama.options.baseURL).toBe('http://127.0.0.1:11434/v1');
    expect(cfg.provider.ollama.models['qwen2.5:7b']).toBeDefined();
  });
});

// A local runtime OpenCode can be pointed at but that has no THINKING_STYLE row
// does not merely lose its thinking checkbox: `buildAgentGeneration` bails on
// the missing key and returns null, taking temperature, topP and
// reasoningEffort with it. That is how the seeded vLLM providers shipped with
// every generation control silently discarded (#4765). Walk LOCAL_RUNTIMES so a
// seventh runtime cannot land with the same hole.
describe('every OpenCode-reachable local runtime forwards generation controls', () => {
  const opencodeRuntimes = Object.keys(LOCAL_RUNTIMES).filter((id) => opencodeLocalBaseUrl(id));

  it('actually walks the runtimes (a degenerate filter would pass vacuously)', () => {
    expect(opencodeRuntimes).toEqual(expect.arrayContaining(['vllm', 'sglang', 'lmstudio', 'slotstream']));
    expect(opencodeRuntimes.length).toBeGreaterThanOrEqual(5);
  });

  it.each(opencodeRuntimes)('%s', (id) => {
    expect(buildAgentGeneration({ temperature: 0.7, topP: 0.9, effort: 'high' }, id))
      .toMatchObject({ temperature: 0.7, topP: 0.9, reasoningEffort: 'high' });
  });
});

describe('LM Studio OpenCode config', () => {
  it('declares the lmstudio namespace at the local server', () => {
    const result = buildOpencodeEnvVars(
      { command: 'opencode', lmstudioBacked: true, models: ['qwen3-coder-30b'] },
      'qwen3-coder-30b',
    );
    const config = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(config.provider.lmstudio.options.baseURL).toBe('http://localhost:1234/v1');
    expect(config.provider.lmstudio.models['qwen3-coder-30b']).toEqual({ name: 'qwen3-coder-30b', tool_call: true });
  });

  it('forwards sampling but never a thinking toggle — reasoning is a load-time choice', () => {
    // LM Studio's OpenAI-compatible endpoint documents no per-request reasoning
    // field: the instance is loaded with (or without) it in the app. A toggle
    // here would pin a value nothing reads, so THINKING_STYLE.lmstudio is null —
    // which must still leave temperature/topP/effort forwarding, the #4765 hole.
    expect(buildAgentGeneration({ temperature: 0.7, topP: 0.9, thinking: true, effort: 'high' }, 'lmstudio'))
      .toEqual({ temperature: 0.7, topP: 0.9, reasoningEffort: 'high' });
  });
});

describe('SGLang OpenCode config', () => {
  it('declares the sglang namespace at the loopback container endpoint', () => {
    const result = buildOpencodeEnvVars(
      { command: 'opencode', sglangBacked: true, models: ['qwen3.8-27b'] },
      'qwen3.8-27b',
    );
    const config = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    expect(config.provider.sglang.options.baseURL).toBe('http://127.0.0.1:18021/v1');
    expect(config.provider.sglang.models['qwen3.8-27b']).toEqual({ name: 'qwen3.8-27b', tool_call: true });
  });

  it('routes the thinking toggle through the chat template, like every other local endpoint', () => {
    expect(buildAgentGeneration({ thinking: false }, 'sglang'))
      .toEqual({ chat_template_kwargs: { enable_thinking: false } });
  });

  it('attaches an API key only when the operator set one', () => {
    // SGLang serves unauthenticated unless started with `--api-key`, so a blank
    // key must NOT put an empty `apiKey` into the spawned OpenCode config.
    const blank = JSON.parse(buildOpencodeEnvVars(
      { command: 'opencode', sglangBacked: true, apiKey: '', models: [] }, 'qwen3.8-27b',
    ).OPENCODE_CONFIG_CONTENT);
    expect(blank.provider.sglang.options).not.toHaveProperty('apiKey');

    const keyed = JSON.parse(buildOpencodeEnvVars(
      { command: 'opencode', sglangBacked: true, apiKey: 'operator-key', models: [] }, 'qwen3.8-27b',
    ).OPENCODE_CONFIG_CONTENT);
    expect(keyed.provider.sglang.options.apiKey).toBe('operator-key');
  });
});

describe('small-model pin', () => {
  const gatewayProvider = (extra = {}) => ({
    command: 'opencode',
    gatewayBacked: 'openrouter',
    apiKey: 'sk-or-v1-example',
    models: ['openrouter/auto', 'stealth/ox-alpha'],
    ...extra,
  });

  it('pins OpenCode\'s auxiliary model to the run model so a gateway run bills nothing else', () => {
    const config = JSON.parse(
      buildOpencodeEnvVars(gatewayProvider(), 'stealth/ox-alpha').OPENCODE_CONFIG_CONTENT,
    );
    expect(config.small_model).toBe('openrouter/stealth/ox-alpha');
  });

  it('leaves a stored small_model alone', () => {
    const stored = JSON.stringify({
      permission: 'allow',
      small_model: 'openrouter/anthropic/claude-haiku-4.5',
      provider: { openrouter: { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'https://openrouter.ai/api/v1' } } },
    });
    const config = JSON.parse(
      buildOpencodeEnvVars(gatewayProvider({ envVars: { OPENCODE_CONFIG_CONTENT: stored } }), 'stealth/ox-alpha')
        .OPENCODE_CONFIG_CONTENT,
    );
    expect(config.small_model).toBe('openrouter/anthropic/claude-haiku-4.5');
  });

  it('pins a local runtime too — spawns inherit process.env, so an unset auxiliary model can reach a cloud provider the operator never opted into', () => {
    const config = JSON.parse(
      buildOpencodeEnvVars({ command: 'opencode', ollamaBacked: true, models: ['qwen3'] }, 'qwen3')
        .OPENCODE_CONFIG_CONTENT,
    );
    expect(config.small_model).toBe('ollama/qwen3');
  });
});

describe('interactive-gate denials', () => {
  // OpenCode resolves a permission with findLast over the config's entries, and
  // the root block is merged after the vendor's own agent defaults — so the
  // blanket allow PortOS writes used to override OpenCode's built-in
  // question/plan_enter/plan_exit denials and hand an unattended local model a
  // `question` tool it then stalled the whole run on.
  it('denies every interactive gate under the blanket allow, wildcard first', () => {
    const permission = buildOpencodeConfig('qwen3', null, 'ollama').permission;
    // Order is load-bearing: OpenCode resolves a permission by findLast over
    // the config's entries, so a denial after the wildcard is what wins.
    expect(Object.keys(permission)[0]).toBe('*');
    expect(permission).toEqual(gated('allow'));
  });

  it('overrides a stored config that allows a gate outright', () => {
    const stored = JSON.stringify({ permission: { '*': 'allow', question: 'allow' } });
    const config = JSON.parse(buildOpencodeEnvVars(
      { command: 'opencode', ollamaBacked: true, models: ['qwen3'], envVars: { OPENCODE_CONFIG_CONTENT: stored } },
      'qwen3',
    ).OPENCODE_CONFIG_CONTENT);
    expect(config.permission.question).toBe('deny');
    expect(config.permission['*']).toBe('allow');
  });

  // OpenCode resolves with findLast and a '*' KEY matches every permission, so
  // the last rule wins outright. Overwriting a gate key in place would keep its
  // original position — a stored config listing 'question' BEFORE the wildcard
  // would emit { question: 'deny', '*': 'allow' } and the trailing wildcard
  // would allow it right back. The denials have to be re-appended, not merged.
  it('re-appends a gate the stored block listed before its wildcard', () => {
    const stored = JSON.stringify({ permission: { question: 'allow', '*': 'allow' } });
    const config = JSON.parse(buildOpencodeEnvVars(
      { command: 'opencode', ollamaBacked: true, models: ['qwen3'], envVars: { OPENCODE_CONFIG_CONTENT: stored } },
      'qwen3',
    ).OPENCODE_CONFIG_CONTENT);
    const keys = Object.keys(config.permission);
    expect(keys.indexOf('question')).toBeGreaterThan(keys.indexOf('*'));
    expect(config.permission).toEqual(gated('allow'));
  });

  it('keeps the rest of a stored permission block', () => {
    const stored = JSON.stringify({ permission: { '*': 'allow', bash: 'ask' } });
    const config = JSON.parse(buildOpencodeEnvVars(
      { command: 'opencode', ollamaBacked: true, models: ['qwen3'], envVars: { OPENCODE_CONFIG_CONTENT: stored } },
      'qwen3',
    ).OPENCODE_CONFIG_CONTENT);
    expect(config.permission.bash).toBe('ask');
    expect(config.permission.question).toBe('deny');
  });
});

describe('hardenOpencodeConfigForNoTool', () => {
  // OpenCode has no read-only argv flag — this IS the vendor's enforced recipe
  // for the pr-reviewer eligibility gate, so it has to override a user's stored
  // config rather than merely default around it.
  const harden = (provider, model) => JSON.parse(
    buildOpencodeEnvVars(provider, model, { safetyProfile: PUBLIC_REVIEW_GATE_EXECUTION_PROFILE })
      .OPENCODE_CONFIG_CONTENT,
  );

  it('overrides a stored allow-everything posture', () => {
    const stored = JSON.stringify({
      permission: 'allow',
      mcp: { fetch: { type: 'local', command: ['mcp-fetch'] } },
      plugin: ['some-plugin'],
      agent: { build: { temperature: 0.2, tools: { bash: true } } },
    });
    const config = harden(
      { command: 'opencode', ollamaBacked: true, temperature: 0.2, models: ['gemma3:27b'], envVars: { OPENCODE_CONFIG_CONTENT: stored } },
      'gemma3:27b',
    );

    // The string shorthand denies EVERY permission category, including any
    // OpenCode adds later; naming three would leave a new one at its default.
    expect(config.permission).toBe('deny');
    expect(config.tools).toEqual({ '*': false });
    // Per-agent settings override the root block, and OpenCode's built-in
    // `build`/`plan` agents carry tool maps of their own.
    expect(config.agent.build.tools).toEqual({ '*': false });
    expect(config.agent.build.permission).toEqual({ edit: 'deny', bash: 'deny', webfetch: 'deny' });
    // Generation settings are configuration, not posture — they survive.
    expect(config.agent.build.temperature).toBe(0.2);
    // The agent the spawner actually selects is hardened even when the stored
    // config never mentioned it.
    expect(config.agent.plan.tools['*']).toBe(false);
    expect(config.provider.ollama.models['gemma3:27b'].tool_call).toBe(false);
    expect(config.mcp).toEqual({});
    expect(config.plugin).toEqual([]);
    expect(config.share).toBe('disabled');
    expect(config.autoupdate).toBe(false);
  });

  // The stage's effort control writes to `agent.build` (OpenCode's default
  // agent), but this profile runs `--agent plan` — so an uncopied level would
  // silently leave the gate on the backend default.
  it('carries the stage generation settings onto the agent it actually runs', () => {
    const config = harden(
      { command: 'opencode', ollamaBacked: true, temperature: 0.3, effort: 'high', models: ['gemma3:27b'] },
      'gemma3:27b',
    );
    expect(config.agent.plan.reasoningEffort).toBe('high');
    expect(config.agent.plan.temperature).toBe(0.3);
  });

  it('lets a user-declared plan agent keep its own generation settings', () => {
    const stored = JSON.stringify({ agent: { plan: { reasoningEffort: 'low' } } });
    const config = harden(
      {
        command: 'opencode',
        ollamaBacked: true,
        effort: 'high',
        models: ['gemma3:27b'],
        envVars: { OPENCODE_CONFIG_CONTENT: stored },
      },
      'gemma3:27b',
    );
    expect(config.agent.plan.reasoningEffort).toBe('low');
  });

  it('leaves the endpoint and the auxiliary-model pin intact', () => {
    const config = harden({ command: 'opencode', ollamaBacked: true, models: ['gemma3:27b'] }, 'gemma3:27b');
    expect(config.provider.ollama.options.baseURL).toBe('http://127.0.0.1:11434/v1');
    expect(config.small_model).toBe('ollama/gemma3:27b');
  });
});

describe('the provider form offers exactly the settings OpenCode forwards', () => {
  const generation = { temperature: 0.73, topP: 0.91, thinking: false };
  const opencode = (marker) => ({ id: 'opencode-example', type: 'tui', command: 'opencode', ...marker });

  it.each([
    ...Object.keys(LOCAL_RUNTIMES).map((id) => [id, opencode({ [`${id}Backed`]: true })]),
    ...PROVIDER_GATEWAY_IDS.map((id) => [id, opencode({ gatewayBacked: id })]),
    [CUSTOM_OPENAI_NAMESPACE, opencode({ customOpenaiBacked: true })],
  ])('%s', (namespace, provider) => {
    const build = buildAgentGeneration(generation, namespace);
    expect(generationControlsFor(provider)).toEqual({
      temperature: build.temperature === generation.temperature,
      topP: build.topP === generation.topP,
      thinking: typeof (build.think ?? build.chat_template_kwargs?.enable_thinking) === 'boolean',
    });
  });
});
