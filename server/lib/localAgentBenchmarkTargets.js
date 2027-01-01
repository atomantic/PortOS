/**
 * Local coding presets that agent checks and coding trials can run, and the model each one targets.
 *
 * `runtime` names the local runtime when it differs from the target key;
 * `pinModel` keeps the target on its own model instead of the provider's default.
 */

import { MKSERVE_MODEL } from './mkserveRuntime.js';
import { omlxModelById } from './omlxModels.js';
import { SPLASH_MODEL, splashModelById } from './splashRuntime.js';

export const LOCAL_TUI_AGENT_BENCHMARK_TARGETS = Object.freeze({
  llama: Object.freeze({
    providerId: 'opencode-llama-tui',
    command: 'opencode',
    modelId: 'dflash',
    aliases: Object.freeze(['qwen3.8-27b-dflash2']),
  }),
  mtplx: Object.freeze({
    providerId: 'opencode-mtplx-tui',
    command: 'opencode',
    modelId: 'mtplx-qwen38-27b-optimized-speed',
    aliases: Object.freeze([]),
  }),
  splash: Object.freeze({
    providerId: 'opencode-splash-tui',
    command: 'opencode',
    modelId: SPLASH_MODEL,
    aliases: Object.freeze([]),
  }),
  'splash-qwen4': Object.freeze({
    providerId: 'opencode-splash-tui',
    command: 'opencode',
    modelId: splashModelById('qwen4-35b-a3b').id,
    aliases: Object.freeze([]),
    runtime: 'splash',
    pinModel: true,
  }),
  'splash-muse-glimmer-1.5': Object.freeze({
    providerId: 'opencode-splash-tui',
    command: 'opencode',
    modelId: splashModelById('muse-glimmer-1.5-30b').id,
    aliases: Object.freeze([]),
    runtime: 'splash',
    pinModel: true,
  }),
  'omlx-ajax-4bit': Object.freeze({
    providerId: 'opencode-omlx-tui',
    command: 'opencode',
    modelId: omlxModelById('ajax-9b-4bit').id,
    aliases: Object.freeze([]),
    runtime: 'omlx',
    pinModel: true,
  }),
  'omlx-ajax-8bit': Object.freeze({
    providerId: 'opencode-omlx-tui',
    command: 'opencode',
    modelId: omlxModelById('ajax-9b-8bit').id,
    aliases: Object.freeze([]),
    runtime: 'omlx',
    pinModel: true,
  }),
  mkserve: Object.freeze({
    providerId: 'opencode-mkserve-tui',
    command: 'opencode',
    modelId: MKSERVE_MODEL,
    aliases: Object.freeze([]),
  }),
  ollama: Object.freeze({
    providerId: 'opencode-ollama-tui',
    command: 'opencode',
    modelId: 'qwen3.8:27b-mlx',
    aliases: Object.freeze([]),
  }),
  'ollama-coder': Object.freeze({
    providerId: 'opencode-ollama-tui',
    command: 'opencode',
    modelId: 'qwen3-coder:30b',
    aliases: Object.freeze([]),
    runtime: 'ollama',
    pinModel: true,
  }),
  'ollama-muse-glimmer-1.5': Object.freeze({
    providerId: 'opencode-ollama-tui',
    command: 'opencode',
    modelId: 'muse-glimmer-1.5:30b',
    aliases: Object.freeze(['muse-glimmer-1.5:latest', 'muse-glimmer-1.5']),
    runtime: 'ollama',
    pinModel: true,
  }),
  'claude-ollama': Object.freeze({
    providerId: 'claude-ollama-tui',
    command: 'claude',
    modelId: 'qwen3.8:27b-mlx',
    aliases: Object.freeze([]),
    runtime: 'ollama',
  }),
});
