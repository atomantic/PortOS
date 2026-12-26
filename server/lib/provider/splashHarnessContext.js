/** Identify Splash coding presets that follow the managed runtime or retain an explicit context limit. */

import { SPLASH_COMPANION_MODEL, SPLASH_COMPANION_ORIGIN, SPLASH_CONTEXT, SPLASH_ORIGIN, isLocalSplashModelId, splashModelById } from '../splashRuntime.js';
import { isLocalInstanceHost } from '../localEndpoint.js';
import { bareLocalModelId, getOpencodeLocalProviderNamespace, isClaudeCommand, isOpencodeCommand, parseOpencodeConfigContent } from './providerModels.js';

function loopbackSplashOrigin(endpoint, apiPath = false) {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' || !isLocalInstanceHost(url.hostname) || url.username || url.password || url.search || url.hash) return null;
    if (apiPath ? !['/v1', '/v1/'].includes(url.pathname) : url.pathname !== '/') return null;
    return url.origin;
  } catch { return null; }
}

export const CLAUDE_CONTEXT_ENV_KEY = 'CLAUDE_CODE_MAX_CONTEXT_TOKENS';

export function splashHarnessTarget(provider, model = provider?.defaultModel) {
  if (provider?.splashBacked !== true) return null;
  const bareId = bareLocalModelId(model, 'splash');
  const modelId = splashModelById(bareId)?.id ?? (isLocalSplashModelId(bareId) ? bareId : null);
  if (!modelId) return null;
  if (provider.command && isClaudeCommand(provider.command)) {
    const endpoint = provider.envVars?.ANTHROPIC_BASE_URL;
    const origin = loopbackSplashOrigin(endpoint);
    if (!origin) return null;
    return { kind: 'claude', model: modelId, legacy: provider.envVars?.[CLAUDE_CONTEXT_ENV_KEY], ...(origin !== SPLASH_ORIGIN ? { origin } : {}) };
  }
  if (!isOpencodeCommand(provider.command) || getOpencodeLocalProviderNamespace(provider) !== 'splash') return null;
  const config = parseOpencodeConfigContent(provider.envVars?.OPENCODE_CONFIG_CONTENT);
  const splash = config?.provider?.splash;
  const endpoint = splash?.options?.baseURL;
  const origin = loopbackSplashOrigin(endpoint, true);
  if (!origin) return null;
  if (origin === SPLASH_COMPANION_ORIGIN && modelId !== SPLASH_COMPANION_MODEL) return null;
  const companion = origin === SPLASH_COMPANION_ORIGIN;
  return { kind: 'opencode', model: modelId, legacy: splash.models?.[modelId]?.limit?.context, ...(companion ? { companion: true } : origin !== SPLASH_ORIGIN ? { origin } : {}) };
}

export function followsSplashContext(provider, target) {
  if (!target) return false;
  if (provider.harnessContext?.followRuntime === true) return true;
  if (Number.isSafeInteger(provider.harnessContext?.tokens)) return false;
  // The old bundled Claude preset wrote exactly the fixed 64K default into
  // envVars. Different hand-entered values remain pins until the user opts in.
  return target.legacy == null || target.legacy === '' ||
    (target.kind === 'claude' && String(target.legacy) === String(SPLASH_CONTEXT));
}
