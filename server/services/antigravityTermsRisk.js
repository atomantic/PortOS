/**
 * Classify how the Antigravity CLI (`agy`) is signed in, so reviewer pickers can warn when PortOS would drive a personal Google sign-in.
 *
 * Google's Antigravity terms treat driving a consumer (personal Google account)
 * Antigravity login from third-party software as grounds for suspending the
 * account, and the Antigravity FAQ calls wrapping `agy -p` inside a third-party
 * agent unsupported on consumer plans. A PortOS review run is exactly that: an
 * orchestrating agent launching `agy` unattended. The routes Google documents
 * for automated use are a Gemini API key, Application Default Credentials, or a
 * Google Cloud / Gemini Enterprise project, all of which agy selects from its
 * own settings file or environment, never from a flag:
 *
 * - API key: `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json`
 *   plus `GEMINI_API_KEY` (the env var alone has no effect per agy's docs).
 * - ADC: `AGY_ADC_AUTH=true` after `gcloud auth application-default login`.
 * - Cloud / Enterprise: `"auth": {"type": "oauth-business" | "agent-platform" | "gemini-api-key"}`.
 *
 * Anything else is agy's default personal OAuth. The result is warn-only: a
 * reviewer stays selectable and runs, because the owner decides (and a
 * federated peer may be configured differently).
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isAntigravityProvider } from '../lib/provider/providerModels.js';
import { listProviders } from './provider/providers.js';

export const AGY_AUTH_MODES = Object.freeze({
  API_KEY: 'api-key',
  ADC: 'adc',
  CLOUD: 'cloud',
  PERSONAL_OAUTH: 'personal-oauth',
  // Settings file exists but could not be parsed: not proven compliant.
  UNKNOWN: 'unknown',
});

const COMPLIANT_MODES = new Set([AGY_AUTH_MODES.API_KEY, AGY_AUTH_MODES.ADC, AGY_AUTH_MODES.CLOUD]);
const CLOUD_AUTH_TYPES = new Set(['oauth-business', 'agent-platform', 'gemini-api-key']);
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export const agySettingsPath = (home = homedir()) => join(home, '.gemini', 'antigravity-cli', 'settings.json');

/**
 * Pure classifier over agy's parsed settings and the environment it will see.
 * `settings` is `null` when the file is absent (agy's default: personal OAuth)
 * and `undefined` when it could not be read or parsed.
 */
export function classifyAgyAuth(settings, env = {}) {
  if (TRUTHY.has(String(env.AGY_ADC_AUTH || '').trim().toLowerCase())) return AGY_AUTH_MODES.ADC;
  if (settings === undefined) return AGY_AUTH_MODES.UNKNOWN;
  const authType = typeof settings?.auth?.type === 'string' ? settings.auth.type.trim().toLowerCase() : '';
  if (CLOUD_AUTH_TYPES.has(authType)) return AGY_AUTH_MODES.CLOUD;
  if (String(settings?.modelProvider || '').trim().toLowerCase() === 'gemini') return AGY_AUTH_MODES.API_KEY;
  return AGY_AUTH_MODES.PERSONAL_OAUTH;
}

export const isTermsRiskAuthMode = (mode) => !COMPLIANT_MODES.has(mode);

async function readAgySettings(home) {
  const raw = await readFile(agySettingsPath(home), 'utf8').catch((error) => (error?.code === 'ENOENT' ? null : undefined));
  if (raw == null) return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `{ [reviewerToken]: mode }` for every agy-backed reviewer whose sign-in is not
 * a documented automation route: the bare `antigravity` slug plus each
 * `provider:<id>` record that launches agy. A provider's own `envVars` (for
 * example `AGY_ADC_AUTH`) override the server environment, matching what the
 * spawned CLI sees. Compliant reviewers are absent, like the sibling
 * warn-only maps on `GET /api/code-review/defaults`.
 */
export async function getAntigravityReviewerTermsRisk({ home = homedir(), env = process.env, providers } = {}) {
  const [settings, records] = await Promise.all([
    readAgySettings(home),
    providers ? Promise.resolve(providers) : listProviders(),
  ]);
  const risk = {};
  const baseMode = classifyAgyAuth(settings, env);
  if (isTermsRiskAuthMode(baseMode)) risk.antigravity = baseMode;
  for (const provider of records) {
    if (!isAntigravityProvider(provider) || provider.type === 'api') continue;
    const mode = classifyAgyAuth(settings, { ...env, ...(provider.envVars || {}) });
    if (isTermsRiskAuthMode(mode)) risk[`provider:${provider.id}`] = mode;
  }
  return risk;
}
