/**
 * Ship disabled Atlara API and OpenCode presets to existing installs.
 *
 * Atlara (`https://api.atlara.ai/v1`, docs: https://cloud.atlara.ai/docs) is a
 * local-first, OpenAI-compatible API: one key serves open models (DeepSeek, GLM,
 * Qwen) and Claude, GPT and Gemini. It is registered as a gateway row in
 * `server/lib/serviceDefinitions.js` and projected through
 * `server/lib/provider/providerGateways.js`.
 *
 * OpenCode CLI and TUI wrappers inherit the sibling `atlara` API key at spawn
 * time (`withGatewayApiKey`) and stay keyless on disk. Direct API covers PortOS
 * text generation without a file harness. This migration is additive and never
 * contacts Atlara or changes the active provider.
 *
 * Kept in lockstep with data.reference/providers.json and
 * server/lib/aiToolkit/defaults/providers.sample.json. Later default changes
 * require a new migration.
 */

import { makeProviderSeedMigration } from './_lib.js';

const ATLARA_ENDPOINT = 'https://api.atlara.ai/v1';
const ATLARA_MODEL = 'DeepSeek-V4.1-Flash';
const ATLARA_HEAVY_MODEL = 'GLM-5.3';
const ATLARA_MODELS = [ATLARA_MODEL, ATLARA_HEAVY_MODEL, 'qwen/qwen3.8-27b'];
const OPENCODE_CONFIG_CONTENT = '{"permission":"allow","provider":{"atlara":{"npm":"@ai-sdk/openai-compatible","name":"Atlara","options":{"baseURL":"https://api.atlara.ai/v1"}}}}';

const ATLARA_API = {
  id: 'atlara',
  name: 'Atlara',
  type: 'api',
  endpoint: ATLARA_ENDPOINT,
  apiKey: '',
  models: ATLARA_MODELS,
  defaultModel: ATLARA_MODEL,
  lightModel: ATLARA_MODEL,
  mediumModel: ATLARA_MODEL,
  heavyModel: ATLARA_HEAVY_MODEL,
  timeout: 300000,
  enabled: false,
  envVars: {},
  secretEnvVars: [],
};

const OPENCODE_ATLARA_CLI = {
  id: 'opencode-atlara',
  name: 'OpenCode Atlara',
  type: 'cli',
  command: 'opencode',
  args: ['run'],
  endpoint: ATLARA_ENDPOINT,
  gatewayBacked: 'atlara',
  models: ATLARA_MODELS,
  defaultModel: ATLARA_MODEL,
  timeout: 900000,
  enabled: false,
  envVars: { OPENCODE_CONFIG_CONTENT },
  secretEnvVars: [],
  headlessArgs: [],
};

const OPENCODE_ATLARA_TUI = {
  id: 'opencode-atlara-tui',
  name: 'OpenCode Atlara TUI',
  type: 'tui',
  command: 'opencode',
  args: [],
  endpoint: ATLARA_ENDPOINT,
  gatewayBacked: 'atlara',
  models: ATLARA_MODELS,
  defaultModel: ATLARA_MODEL,
  timeout: 900000,
  enabled: false,
  envVars: { OPENCODE_CONFIG_CONTENT },
  secretEnvVars: [],
  tuiPromptDelayMs: 2500,
  tuiIdleTimeoutMs: 180000,
};

export default makeProviderSeedMigration({
  label: 'Atlara',
  defs: [ATLARA_API, OPENCODE_ATLARA_CLI, OPENCODE_ATLARA_TUI],
});
