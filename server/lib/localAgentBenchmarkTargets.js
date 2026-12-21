/**
 * Preset targets shared by the Agent Check picker, request validation, and execution.
 *
 * `runtime` names the local runtime when it differs from the target key;
 * `pinModel` keeps the target on its own model instead of the provider's default.
 */

import { MKSERVE_MODEL } from './mkserveRuntime.js';
import { SPLASH_MODEL, splashModelById } from './splashRuntime.js';

export const LOCAL_TUI_AGENT_BENCHMARK_TARGETS = Object.freeze({
  llama: Object.freeze({
    providerId: 'opencode-llama-tui',
    label: 'OpenCode llama TUI (Qwen3.8-27B served as dflash)',
    command: 'opencode',
    modelId: 'dflash',
    aliases: Object.freeze(['qwen3.8-27b-dflash2']),
  }),
  mtplx: Object.freeze({
    providerId: 'opencode-mtplx-tui',
    label: 'OpenCode MTPLX TUI',
    command: 'opencode',
    modelId: 'mtplx-qwen38-27b-optimized-speed',
    aliases: Object.freeze([]),
  }),
  splash: Object.freeze({
    providerId: 'opencode-splash-tui',
    label: 'OpenCode Splash TUI',
    command: 'opencode',
    modelId: SPLASH_MODEL,
    aliases: Object.freeze([]),
  }),
  'splash-qwen4': Object.freeze({
    providerId: 'opencode-splash-tui',
    label: 'OpenCode Splash TUI (Qwen4-35B-A3B)',
    command: 'opencode',
    modelId: splashModelById('qwen4-35b-a3b').id,
    aliases: Object.freeze([]),
    runtime: 'splash',
    pinModel: true,
  }),
  'splash-muse-glimmer-1.5': Object.freeze({
    providerId: 'opencode-splash-tui',
    label: 'OpenCode Splash TUI (Muse Glimmer 1.5 30B)',
    command: 'opencode',
    modelId: splashModelById('muse-glimmer-1.5-30b').id,
    aliases: Object.freeze([]),
    runtime: 'splash',
    pinModel: true,
  }),
  mkserve: Object.freeze({
    providerId: 'opencode-mkserve-tui',
    label: 'OpenCode mkserve TUI',
    command: 'opencode',
    modelId: MKSERVE_MODEL,
    aliases: Object.freeze([]),
  }),
  ollama: Object.freeze({
    providerId: 'opencode-ollama-tui',
    label: 'OpenCode Ollama TUI',
    command: 'opencode',
    modelId: 'qwen3.8:27b-mlx',
    aliases: Object.freeze([]),
  }),
  'ollama-coder': Object.freeze({
    providerId: 'opencode-ollama-tui',
    label: 'OpenCode Ollama TUI (Qwen3-Coder 30B)',
    command: 'opencode',
    modelId: 'qwen3-coder:30b',
    aliases: Object.freeze([]),
    runtime: 'ollama',
    pinModel: true,
  }),
  'ollama-muse-glimmer-1.5': Object.freeze({
    providerId: 'opencode-ollama-tui',
    label: 'OpenCode Ollama TUI (Muse Glimmer 1.5 30B)',
    command: 'opencode',
    modelId: 'muse-glimmer-1.5:30b',
    aliases: Object.freeze(['muse-glimmer-1.5:latest', 'muse-glimmer-1.5']),
    runtime: 'ollama',
    pinModel: true,
  }),
  'claude-ollama': Object.freeze({
    providerId: 'claude-ollama-tui',
    label: 'Claude Ollama TUI',
    command: 'claude',
    modelId: 'qwen3.8:27b-mlx',
    aliases: Object.freeze([]),
    runtime: 'ollama',
  }),
});
