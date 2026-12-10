/**
 * Ship disabled Nodecode API and OpenCode presets to existing installs.
 *
 * Nodecode (`https://api.nodecode.ai/v1`, docs: https://nodecode.ai/docs/cyber)
 * is an OpenAI-compatible hosted API serving `nodecode-cyber-v1`, registered as
 * a gateway row in `server/lib/serviceDefinitions.js` and projected through
 * `server/lib/provider/providerGateways.js`.
 *
 * OpenCode CLI and TUI wrappers inherit the sibling `nodecode` API key at spawn
 * time (`withGatewayApiKey`) and stay keyless on disk. Direct API covers PortOS
 * text generation without a file harness. This migration is additive and never
 * contacts Nodecode or changes the active provider.
 *
 * Kept in lockstep with data.reference/providers.json and
 * server/lib/aiToolkit/defaults/providers.sample.json. Later default changes
 * require a new migration.
 */

import { makeProviderSeedMigration } from './_lib.js';

const NODECODE_ENDPOINT = 'https://api.nodecode.ai/v1';
const NODECODE_MODEL = 'nodecode-cyber-v1';
const NODECODE_MODELS = [NODECODE_MODEL];
const OPENCODE_CONFIG_CONTENT = '{"permission":"allow","provider":{"nodecode":{"npm":"@ai-sdk/openai-compatible","name":"Nodecode","options":{"baseURL":"https://api.nodecode.ai/v1"}}}}';

const NODECODE_API = {
  id: 'nodecode',
  name: 'Nodecode',
  type: 'api',
  endpoint: NODECODE_ENDPOINT,
  apiKey: '',
  models: NODECODE_MODELS,
  defaultModel: NODECODE_MODEL,
  lightModel: NODECODE_MODEL,
  mediumModel: NODECODE_MODEL,
  heavyModel: NODECODE_MODEL,
  timeout: 300000,
  enabled: false,
  envVars: {},
  secretEnvVars: [],
};

const OPENCODE_NODECODE_CLI = {
  id: 'opencode-nodecode',
  name: 'OpenCode Nodecode',
  type: 'cli',
  command: 'opencode',
  args: ['run'],
  endpoint: NODECODE_ENDPOINT,
  gatewayBacked: 'nodecode',
  models: NODECODE_MODELS,
  defaultModel: NODECODE_MODEL,
  timeout: 900000,
  enabled: false,
  envVars: { OPENCODE_CONFIG_CONTENT },
  secretEnvVars: [],
  headlessArgs: [],
};

const OPENCODE_NODECODE_TUI = {
  id: 'opencode-nodecode-tui',
  name: 'OpenCode Nodecode TUI',
  type: 'tui',
  command: 'opencode',
  args: [],
  endpoint: NODECODE_ENDPOINT,
  gatewayBacked: 'nodecode',
  models: NODECODE_MODELS,
  defaultModel: NODECODE_MODEL,
  timeout: 900000,
  enabled: false,
  envVars: { OPENCODE_CONFIG_CONTENT },
  secretEnvVars: [],
  tuiPromptDelayMs: 2500,
  tuiIdleTimeoutMs: 180000,
};

export default makeProviderSeedMigration({
  label: 'Nodecode',
  defs: [NODECODE_API, OPENCODE_NODECODE_CLI, OPENCODE_NODECODE_TUI],
});
