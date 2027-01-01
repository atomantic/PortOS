/**
 * Child-environment composition for every AI-CLI spawn.
 *
 * Two entry points:
 *   - `buildCliChildEnv` — a COMPLETE child env, handed straight to `spawn`.
 *   - `composeProviderEnv` — just the ordered provider layers, for sites that
 *     produce a DELTA someone else bases and spawns (CoS runner payload, shell
 *     session env overlay).
 *
 * Layer ORDER is load-bearing: `before` sits below `provider.envVars` (so an
 * explicit provider `GH_TOKEN` overrides the repo-owner-pinned one) and `extra`
 * above it (TERM/COLORTERM for a PTY). `cliChildEnv.test.js` asserts the order.
 */

import { withLocalServerKeyEnv } from './localServerKeys.js';
import { withSpawnCwdEnv } from './spawnCwd.js';
import { buildOpencodeEnvVars, isolatedOpenCodeEnv } from './opencodeConfig.js';
import { buildPiEndpointEnvVars } from './pi.js';
import { isCodexCommand } from './aiToolkit/internal/codex.js';
import { DEFAULT_MANAGED_OLLAMA_OPENAI_BASE_URL } from './aiToolkit/internal/ollamaBacked.js';
import { normalizeOpenAiBaseUrl } from './localProviderRuntime.js';
import {
  codexOssLocalProvider,
  localRuntimeNamespace,
  isClaudeCommand,
  parseOpencodeConfigContent,
  opencodeConfigIsLocalOnly,
} from './provider/providerModels.js';
import { isLocalInstanceEndpoint } from './localEndpoint.js';
import { SPLASH_CLAUDE_MODEL_ENV_KEYS, SPLASH_CONTEXT } from './splashRuntime.js';
import { splashHarnessTarget } from './provider/splashHarnessContext.js';
import { agentGuardEnv } from './agentGuard/index.js';
import { join, resolve } from 'node:path';
import { buildSafeCliBaseEnv, withTorchCompilerCacheEnv } from './processEnv.js';
import { isPublicReviewNoToolProfile, isPublicReviewRestrictedProfile } from './agent/agentExecutionProfiles.js';

// Claude Code defaults to 32K output tokens; thinking-capable local models can
// exceed that and wedge at an empty composer. Widened only for a Claude harness
// pointed at a LOCAL daemon; provider.envVars still wins.
const CLAUDE_LOCAL_MAX_OUTPUT_TOKENS = '65536';

// A local daemon sends nothing until prefill completes (minutes for a Stage 3
// review prompt). Claude Code's first-byte path has four ceilings, all widened:
//   • the Bun `fetch` timeout (~360s): `timeout: false` is passed only when
//     `API_FORCE_IDLE_TIMEOUT` is explicitly `0`; otherwise a silent request is
//     re-sent every ~361s regardless of other knobs.
//   • the first-byte window: `API_TIMEOUT_MS` minus a second.
//   • the byte-stream idle watchdog: `CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS`,
//     clamped to 30 minutes.
//   • the stream idle timeout: `CLAUDE_STREAM_IDLE_TIMEOUT_MS`, clamped to 30 minutes.
// A request that never answers still ends (`createRetryStallGate` in
// tuiHandshake.js, run supervision). Cloud Claude keeps stock values.
const CLAUDE_LOCAL_API_TIMEOUT_MS = '3600000';
const CLAUDE_LOCAL_FORCE_IDLE_TIMEOUT = '0';
const CLAUDE_LOCAL_STREAM_IDLE_TIMEOUT_MS = '1800000';

/**
 * True for a Claude Code harness talking to a local OpenAI/Anthropic-compatible
 * daemon (Ollama, SGLang, ...).
 *
 * Keyed on the local-backend marker set, not `ollamaBacked` alone. Hosted gateways
 * (`providerGateways.js`) are excluded; their upstream models own their budgets.
 */
function isLocalBackedClaude(provider) {
  return !!localRuntimeNamespace(provider) && isClaudeCommand(provider?.command);
}

/**
 * Every knob `claudeLocalEnvDefaults` composes for a local-backed Claude
 * harness.
 *
 * Both public-review allowlists must pass all of them, or the stage reaches the
 * local daemon on cloud-shaped ceilings. Keep in lockstep with
 * `claudeLocalEnvDefaults`; `cliChildEnv.test.js` enforces it.
 */
const CLAUDE_LOCAL_TUNING_ENV_KEYS = [
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'API_TIMEOUT_MS', 'API_FORCE_IDLE_TIMEOUT',
  'CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS', 'CLAUDE_STREAM_IDLE_TIMEOUT_MS', 'MAX_THINKING_TOKENS',
];

function claudeLocalEnvDefaults(provider) {
  if (!isLocalBackedClaude(provider)) return {};
  return {
    // Splash's usual 64K window needs room for prompts and tool results.
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: provider.splashBacked === true ? '8192' : CLAUDE_LOCAL_MAX_OUTPUT_TOKENS,
    ...(provider.splashBacked === true ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(SPLASH_CONTEXT) } : {}),
    API_TIMEOUT_MS: CLAUDE_LOCAL_API_TIMEOUT_MS,
    API_FORCE_IDLE_TIMEOUT: CLAUDE_LOCAL_FORCE_IDLE_TIMEOUT,
    CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: CLAUDE_LOCAL_STREAM_IDLE_TIMEOUT_MS,
    CLAUDE_STREAM_IDLE_TIMEOUT_MS: CLAUDE_LOCAL_STREAM_IDLE_TIMEOUT_MS,
    // Zero makes Claude Code omit the `thinking` field, which Ollama maps to
    // non-thinking mode; unset keeps the adaptive budget. Ollama-only: other
    // local backends take `chat_template_kwargs.enable_thinking`, which the
    // Anthropic wire cannot carry, so the var would be a no-op off switch (see
    // `generationControlsFor` in server/lib/provider/providerGenerationControls.js).
    ...(provider.ollamaBacked === true && provider.thinking === false
      ? { MAX_THINKING_TOKENS: '0' }
      : {}),
  };
}

// Splash serves one model, but the preset's static env pins every Claude model
// slot to the default. Point them all at the model actually chosen.
function splashClaudeModelEnv(provider, model) {
  const target = splashHarnessTarget(provider, model || provider?.defaultModel);
  if (target?.kind !== 'claude') return {};
  return Object.fromEntries(SPLASH_CLAUDE_MODEL_ENV_KEYS.map((key) => [key, target.model]));
}

function claudeContextOverride(provider, model, splashClaudeMaxTokens) {
  const value = provider?.harnessContext;
  const pinnedContext = !value?.model && Number.isSafeInteger(value?.tokens) && provider?.command && isClaudeCommand(provider.command)
    && (provider.envVars?.ANTHROPIC_BASE_URL || provider.envVars?.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
  const hasSplashBudget = Number.isSafeInteger(splashClaudeMaxTokens) && splashClaudeMaxTokens > 0
    && splashHarnessTarget(provider, model)?.kind === 'claude';
  if (!pinnedContext && !hasSplashBudget) return {};
  const contextEnv = pinnedContext ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(value.tokens) } : {};
  if (provider.envVars?.CLAUDE_CODE_MAX_OUTPUT_TOKENS != null) return contextEnv;
  // Splash clamps a tool-free request to the real context left after its
  // prompt. A harness pin is not evidence of how much the runtime is serving.
  if (hasSplashBudget) {
    return { ...contextEnv, CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(splashClaudeMaxTokens) };
  }
  const defaultOutput = provider.splashBacked === true ? 8192 : isLocalBackedClaude(provider) ? Number(CLAUDE_LOCAL_MAX_OUTPUT_TOKENS) : 32000;
  const outputCap = Math.floor(value.tokens / 4);
  return {
    ...contextEnv,
    ...(defaultOutput > outputCap ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(outputCap) } : {}),
  };
}

// Codex's OSS flags select Ollama but leave Codex to pick the address. Supply
// the preset's endpoint unless the caller has configured OSS routing explicitly.
function codexOllamaEnvDefaults(provider, before, extra) {
  if (!isCodexCommand(provider?.command) || codexOssLocalProvider(provider) !== 'ollama') return {};
  if (provider.args?.some((arg, index, args) => arg === '--local-provider=lmstudio'
    || (arg === '--local-provider' && args[index + 1] === 'lmstudio'))) return {};
  if ([before, provider.envVars, extra].some((env) => env?.CODEX_OSS_BASE_URL || env?.CODEX_OSS_PORT)) return {};
  return {
    CODEX_OSS_BASE_URL: normalizeOpenAiBaseUrl(provider.endpoint) || DEFAULT_MANAGED_OLLAMA_OPENAI_BASE_URL,
  };
}

/**
 * The ordered provider env layers, without a base env, PWD pin, or strip.
 *
 * For sites that build a DELTA; sites that spawn directly want `buildCliChildEnv`.
 *
 * @param {object} options
 * @param {object|null} [options.before] - layered first, so `provider.envVars`
 *   overrides it (forgeTokenEnv, claudeSettingsEnv).
 * @param {{command?:string, envVars?:object, models?:string[], defaultModel?:string|null, ollamaBacked?:boolean, lmstudioBacked?:boolean, mtplxBacked?:boolean, llamaBacked?:boolean, vllmBacked?:boolean, sglangBacked?:boolean, gatewayBacked?:string, orcarouterBacked?:boolean, thinking?:boolean}|null} [options.provider]
 * @param {string|null} [options.model] - the model being run this invocation,
 *   unioned into the OpenCode declared-models map. Omit when the site has no
 *   per-call model — `provider.defaultModel` is always declared regardless.
 * @param {object|null} [options.extra] - layered last, so it overrides every
 *   other layer including `provider.envVars` (TERM/COLORTERM for a PTY).
 * @param {string|null} [options.safetyProfile] - a public-review execution
 *   profile, which hardens the OpenCode config (see `buildOpencodeEnvVars`).
 * @param {boolean} [options.toolFree=false] - apply OpenCode tool restrictions for a private one-shot.
 * @param {number} [options.splashClaudeMaxTokens] - output allowance for a managed Splash Claude launch.
 * @returns {object} a fresh object holding only these layers
 */
export function composeProviderEnv({ before = null, provider = null, model = null, extra = null, safetyProfile = null, toolFree = false, splashClaudeMaxTokens } = {}) {
  // `authOnly` is an identity-only provider view (`cliProviderAuthDescriptor`),
  // NOT a record to generate env from: generators below sit ABOVE `before` and
  // would overwrite the already-composed env (e.g. OpenCode's declared-models map).
  if (provider?.authOnly) return { ...(before || {}), ...(extra || {}) };
  // LAST: the key of a server PortOS launched replaces whatever the layers hold for its address.
  return withLocalServerKeyEnv({
    ...(before || {}),
    ...claudeLocalEnvDefaults(provider),
    ...codexOllamaEnvDefaults(provider, before, extra),
    ...(provider?.envVars || {}),
    ...splashClaudeModelEnv(provider, model),
    ...claudeContextOverride(provider, model, splashClaudeMaxTokens),
    // Rebuilds OPENCODE_CONFIG_CONTENT with a declared models map so the injected
    // namespaced `--model` is accepted; lands after provider.envVars to override
    // the provider's STATIC copy. `safetyProfile` reaches it because OpenCode's
    // tool posture lives in that config (`hardenOpencodeConfigForNoTool`).
    ...buildOpencodeEnvVars(provider, model, { safetyProfile, toolFree }),
    // A Pi record on a custom endpoint hands it to the PortOS endpoint extension.
    ...buildPiEndpointEnvVars(provider, model),
    ...(extra || {}),
  });
}

// Public contributor content runs through a no-tools local harness. Keep only
// runtime essentials plus the local model endpoint; never pass forge, cloud, SSH,
// auth, or arbitrary provider env vars. A second boundary beside the CLI argv.
const PUBLIC_REVIEW_ENV_KEYS = new Set([
  'PATH', 'Path', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'TMPDIR', 'TMP', 'TEMP',
  'LANG', 'LANGUAGE', 'TERM', 'COLORTERM', 'TZ', 'NODE', 'NODE_ENV', 'NODE_PATH',
  'NVM_DIR', 'NVM_BIN', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA',
  'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'HOMEDRIVE', 'HOMEPATH',
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_SMALL_FAST_MODEL',
  ...CLAUDE_LOCAL_TUNING_ENV_KEYS,
]);

// A Claude CLI on a LOCAL Anthropic-compatible runtime authenticates with a
// placeholder token, and its `--bare` argv disables the keychain, so without the
// token it exits "Not logged in". Keep the credential only for a local base URL;
// elsewhere it is a real cloud credential and stays stripped. Uses
// `isLocalInstanceEndpoint` so this boundary classifies hosts exactly like the
// runtime resolver (it also counts `0.0.0.0` and `::` as local).
const LOCAL_ANTHROPIC_CREDENTIAL_KEYS = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'];

function localAnthropicCredentialEnv(env) {
  if (!isLocalInstanceEndpoint(env?.ANTHROPIC_BASE_URL)) return {};
  return Object.fromEntries(LOCAL_ANTHROPIC_CREDENTIAL_KEYS
    .filter((key) => env[key] != null)
    .map((key) => [key, env[key]]));
}

/**
 * An OpenCode run carries its endpoint, models and (under `no-tool`) tool posture
 * in `OPENCODE_CONFIG_CONTENT`; stripping it would point the child at the user's
 * own `~/.config/opencode`. Keep it only when every declared endpoint is
 * loopback; a config naming a hosted gateway carries a real cloud key and stays
 * stripped (`providerVendors.js` scopes the OpenCode recipe to local namespaces).
 */
function opencodeLocalConfigEnv(env) {
  const raw = env?.OPENCODE_CONFIG_CONTENT;
  // `requireDeclaration`: a value declaring no endpoint was not built by PortOS
  // for an eligible provider, so it is dropped.
  return opencodeConfigIsLocalOnly(parseOpencodeConfigContent(raw), { requireDeclaration: true })
    ? { OPENCODE_CONFIG_CONTENT: raw }
    : {};
}

function allowlistEnv(env, keys) {
  return {
    ...Object.fromEntries(Object.entries(env || {}).filter(([key, value]) => (
      value != null && (keys.has(key) || key.startsWith('LC_'))
    ))),
    ...localAnthropicCredentialEnv(env),
    ...opencodeLocalConfigEnv(env),
  };
}

// Only these keys may come from bootstrap output; PATH, NODE_OPTIONS or config
// could otherwise replace the enforced recipe without changing its argv.
const BOOTSTRAP_REVIEW_AUTH_KEYS = new Set([
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY',
  'XAI_API_KEY', 'GROK_API_KEY', 'KIMI_API_KEY', 'MOONSHOT_API_KEY', 'CURSOR_API_KEY',
]);

export function buildPublicReviewCliEnv(env = {}) {
  return allowlistEnv(env, PUBLIC_REVIEW_ENV_KEYS);
}

function isolatedMtplxOpenCodeEnv(baseEnv, provider, model, directory, npmCache, cwd) {
  // OpenCode deep-merges MCP and permissions, so an empty inline map can't
  // clear definitions loaded from user files. Give it fresh config and auth
  // directories and disable project discovery before the CLI can read either.
  return withSpawnCwdEnv({
    ...isolatedOpenCodeEnv(baseEnv, directory),
    npm_config_cache: npmCache,
    npm_config_prefer_offline: 'true',
    ...buildOpencodeEnvVars(provider, model, { toolFree: true, restrictedMtplx: true }),
  }, cwd);
}

// The actions stage may use its vendor's workspace sandbox but must never inherit
// forge credentials, SSH config, cloud keys or arbitrary provider env. An
// allowlist, not a blocklist, so a new server secret never leaks into a
// contributor-controlled review.
const PUBLIC_REVIEW_ACTIONS_ENV_KEYS = new Set([
  'PATH', 'Path', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'TMPDIR', 'TMP', 'TEMP',
  'LANG', 'LANGUAGE', 'TERM', 'COLORTERM', 'TZ', 'NODE', 'NODE_ENV', 'NODE_PATH',
  'NVM_DIR', 'NVM_BIN',
  'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA',
  'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'HOMEDRIVE', 'HOMEPATH',
  // Local Claude wrappers need the endpoint (else they hit the cloud or nothing)
  // and their tuning, which are credential-free numeric knobs.
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_SMALL_FAST_MODEL',
  ...CLAUDE_LOCAL_TUNING_ENV_KEYS,
]);

export function buildPublicReviewActionsCliEnv(env = {}) {
  const result = allowlistEnv(env, PUBLIC_REVIEW_ACTIONS_ENV_KEYS);
  // Public review may use the shipped Ollama daemon, without accepting a
  // user-configured destination from the Codex environment.
  if (env.CODEX_OSS_BASE_URL === DEFAULT_MANAGED_OLLAMA_OPENAI_BASE_URL) {
    result.CODEX_OSS_BASE_URL = DEFAULT_MANAGED_OLLAMA_OPENAI_BASE_URL;
  }
  return result;
}

// A web-only run reads untrusted pages (#28167), so its env is an allowlist:
// runtime essentials, the model account and its routing and CA settings.
// Everything else a provider saved is dropped, such as `CLAUDE_CODE_PLUGIN_DIRS`,
// `CLAUDE_CODE_EXTRA_BODY`, `CLAUDE_CODE_SHELL_PREFIX`, `NODE_OPTIONS` or a forge
// token, because those add tools, run code or carry a credential it cannot need.
const WEB_ONLY_ENV_KEYS = new Set([
  'PATH', 'Path', 'HOME', 'USER', 'LOGNAME', 'PWD', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LANGUAGE', 'TERM', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA',
  'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'HOMEDRIVE', 'HOMEPATH',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_OAUTH_SCOPES',
  'CLAUDE_CODE_CERT_STORE', 'CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY', 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH', 'CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH', 'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  'CLAUDE_CODE_SKIP_FOUNDRY_AUTH', 'CLAUDE_CODE_SKIP_MANTLE_AUTH', 'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
  'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK', 'AWS_PROFILE', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_ROLE_ARN', 'AWS_ROLE_SESSION_NAME', 'AWS_WEB_IDENTITY_TOKEN_FILE',
  'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'CLOUD_ML_REGION',
]);
// Keys, endpoints and model aliases of the Claude account itself.
const WEB_ONLY_ENV_PREFIXES = ['ANTHROPIC_', 'LC_'];

/**
 * The env half of the web-only posture (`webOnlyOneShotArgs` is the argv half).
 * `proxyUrl` is the run's egress guard (`egress/webOnlyEgress.js`, #28183). Saved
 * proxy settings, `NO_PROXY` included, are not in the allowlist, so nothing can
 * route around it; the guard itself chains to the user's proxy.
 */
function buildWebOnlyCliEnv(env, proxyUrl) {
  if (!proxyUrl) throw new Error('A web-only run needs its egress guard');
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key, value]) => value != null
      && (WEB_ONLY_ENV_KEYS.has(key) || WEB_ONLY_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))))),
    CLAUDE_CODE_RESTRICTED: '1',
    CLAUDE_CODE_SAFE_MODE: '1',
    // Connectors of a claude.ai sign-in arrive from the account, not from a config file.
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl,
  };
}

/**
 * Compose the complete environment an AI-CLI child process is spawned with.
 *
 * Layering, lowest precedence first: `baseEnv` → the `composeProviderEnv` layers
 * → then `PWD` pinned to `cwd`, `CLAUDECODE` stripped, and — only when `guard`
 * is true — the pm2 guard shim prepended to the final `PATH`.
 *
 * @param {object} options
 * @param {NodeJS.ProcessEnv|object} [options.baseEnv=process.env] - env to
 *   start from. It is filtered through `buildSafeCliBaseEnv`; every later
 *   explicit layer still overlays it.
 * @param {object|null} [options.before] - see `composeProviderEnv`.
 * @param {object|null} [options.provider] - see `composeProviderEnv`.
 * @param {string|null} [options.model] - see `composeProviderEnv`.
 * @param {string|undefined|null} options.cwd - the directory being handed to
 *   `spawn`/`pty.spawn`; `PWD` is pinned to it (see `withSpawnCwdEnv`). Pass it
 *   whenever the spawn names a cwd; `server/test/guards/runtime/spawnCwd.test.js` only counts such a call.
 * @param {object|null} [options.extra] - see `composeProviderEnv`.
 * @param {object|null} [options.bootstrapEnv] - Explicit credential-command output; only recognized auth keys pass, in ordinary runs or an opted-in no-tool review.
 * @param {boolean} [options.toolFree=false] - see `composeProviderEnv`.
 * @param {boolean} [options.webOnly=false] - keep only what `buildWebOnlyCliEnv` allows.
 * @param {string} [options.webOnlyProxyUrl] - the run's egress guard; required with `webOnly`, else this throws.
 * @param {number} [options.splashClaudeMaxTokens] - output allowance for a managed Splash Claude launch.
 * @param {string} [options.openCodeIsolationDir] - private per-run directory for the restricted MTPLX OpenCode recipe.
 * @param {boolean} [options.guard=false] - prepend the pm2 guard shim onto the
 *   final `PATH` so an unrestricted agent can't `pm2 kill` the shared daemon.
 *   Only agent-spawning sites opt in.
 * @returns {object} a fresh env object safe to hand straight to `spawn`
 */
export function buildCliChildEnv({
  baseEnv = process.env,
  before = null,
  provider = null,
  model = null,
  cwd,
  extra = null,
  guard = false,
  bootstrapEnv = null,
  safetyProfile = null,
  toolFree = false,
  webOnly = false,
  webOnlyProxyUrl,
  splashClaudeMaxTokens,
  openCodeIsolationDir,
  openCodeNpmCache,
} = {}) {
  if (toolFree && openCodeIsolationDir) return isolatedMtplxOpenCodeEnv(baseEnv, provider, model, openCodeIsolationDir, openCodeNpmCache, cwd);
  const composed = withTorchCompilerCacheEnv(withSpawnCwdEnv(
    { ...buildSafeCliBaseEnv(baseEnv, provider, model), ...composeProviderEnv({ before, provider, model, extra, safetyProfile, toolFree, splashClaudeMaxTokens }) },
    cwd,
  ), join(resolve(cwd || process.cwd()), '.cache'));

  const env = webOnly
    ? buildWebOnlyCliEnv(composed, webOnlyProxyUrl)
    : isPublicReviewNoToolProfile(safetyProfile)
    ? buildPublicReviewCliEnv(composed)
    : isPublicReviewRestrictedProfile(safetyProfile)
      ? buildPublicReviewActionsCliEnv(composed)
      : composed;

  if ((!safetyProfile || isPublicReviewNoToolProfile(safetyProfile)) && provider?.credentialBootstrap?.envCommand) {
    Object.assign(env, Object.fromEntries(Object.entries(bootstrapEnv || {})
      .filter(([key, value]) => BOOTSTRAP_REVIEW_AUTH_KEYS.has(key) && typeof value === 'string')));
  }

  // Else a spawned Claude CLI thinks it is nested in the session PortOS runs in.
  delete env.CLAUDECODE;

  // Applied to the FINAL PATH, or a provider-configured PATH drops the shim.
  if (guard) Object.assign(env, agentGuardEnv(env));

  return env;
}
