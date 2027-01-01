/** Resolve eligible configured local coding presets and their effective harness settings. */

import { LOCAL_TUI_AGENT_BENCHMARK_TARGETS } from '../lib/localAgentBenchmarkTargets.js';
import { localServerKeyForUrl } from '../lib/localServerKeys.js';
import { PORTS } from '../lib/ports.js';
import { OPENCODE_LOCAL_BASE_PROVIDERS } from '../lib/opencodeLocalProviders.js';
import { bareLocalModelId, isClaudeCommand, isOpencodeCommand, localRuntimeNamespace, parseOpencodeConfigContent, resolveCliEffort } from '../lib/provider/providerModels.js';
import { pinnedHttpRequest } from '../lib/pinnedHttpRequest.js';
import { listProviders, listSelectableProviders } from './provider/providers.js';

const supported = new Set(['splash', 'mtplx', 'ollama', 'llama', 'mkserve', 'omlx']);
const validModel = (model) => typeof model === 'string' && /^[a-zA-Z0-9][\w./:@+-]{0,199}$/.test(model) && !/[:/-]cloud(?:$|[:/])/i.test(model);
const modelId = (entry) => typeof entry === 'string' ? entry : entry?.id;

function localEndpoint(provider, runtime, harness) {
  const stored = provider.envVars?.OPENCODE_CONFIG_CONTENT;
  const config = parseOpencodeConfigContent(stored);
  if (harness === 'opencode' && stored != null && !config) return null;
  const route = harness === 'opencode'
    ? config?.provider?.[runtime]?.options?.baseURL ?? provider.endpoint ?? OPENCODE_LOCAL_BASE_PROVIDERS[runtime].options.baseURL
    : provider.envVars?.ANTHROPIC_BASE_URL;
  const url = URL.canParse(route) ? new URL(route) : null;
  if (!url || url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname)
    || !url.port || url.username || url.password || url.search || url.hash
    || !(harness === 'opencode' ? ['/v1', '/v1/'] : ['/', '/v1', '/v1/']).includes(url.pathname)) return null;
  const port = Number(url.port);
  // Only the documented llama.cpp port is a model endpoint in PortOS's own range.
  if ([PORTS.TAILCAT_FORWARD, PORTS.FLEET_LLM].includes(port)) return null;
  if (port >= PORTS.API_LOCAL && port <= PORTS.VOICE_REALTIME && !(runtime === 'llama' && port === PORTS.LLAMA_SERVER)) return null;
  url.hostname = '127.0.0.1';
  return url.origin;
}

function configuredEffort(provider, harness, model) {
  const flag = harness === 'opencode' ? '--variant' : '--effort';
  const args = Array.isArray(provider.args) ? provider.args : [];
  const position = args.findIndex((value) => typeof value === 'string' && (value === flag || value.startsWith(`${flag}=`)));
  const effort = position < 0 ? (provider.effort ?? provider.reasoningEffort)
    : args[position].split('=')[1] ?? args[position + 1];
  return resolveCliEffort(effort, provider, model);
}

function candidatesFrom(providers) {
  const seen = new Set();
  const result = [];
  for (const [id, preset] of Object.entries(LOCAL_TUI_AGENT_BENCHMARK_TARGETS)) {
    const provider = providers.find((entry) => entry.id === preset.providerId && entry.enabled && entry.type === 'tui');
    if (!provider || provider.authOnly || provider.credentialBootstrap) continue;
    const { command } = provider;
    const runtime = localRuntimeNamespace(provider);
    if (!supported.has(runtime) || !command) continue;
    const harness = preset.command === 'opencode' && isOpencodeCommand(command) ? 'opencode'
      : preset.command === 'claude' && isClaudeCommand(command) ? 'claude' : null;
    if (!harness) continue;
    const endpoint = localEndpoint(provider, runtime, harness);
    if (!endpoint) continue;
    const catalog = (provider.models ?? []).map((entry) => bareLocalModelId(modelId(entry), runtime)).filter(validModel);
    const defaultModel = bareLocalModelId(provider.defaultModel, runtime);
    const configuredCatalog = provider.modelCatalog ?? provider.models;
    const model = (preset.pinModel ? null : catalog.includes(defaultModel) && defaultModel)
      || [preset.modelId, ...preset.aliases].find((value) => catalog.includes(value))
      || (!configuredCatalog?.length && validModel(preset.modelId) ? preset.modelId : null);
    if (!model) continue;
    const effort = configuredEffort(provider, harness, model);
    const key = JSON.stringify([runtime, harness, model, effort, endpoint]);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ id, runtime, harness, model, effort, label: provider.name, provider, endpoint, command });
  }
  return result;
}

export function publicTrialCandidate({ id, runtime, harness, model, effort, label }) {
  return { id, runtime, harness, model, effort, label };
}

export async function listCodingTrialCandidates() {
  return candidatesFrom(await listSelectableProviders()).map(publicTrialCandidate);
}

export async function resolveCodingTrialCandidates(ids) {
  const [allowed, full] = await Promise.all([listCodingTrialCandidates(), listProviders()]);
  const execution = candidatesFrom(full);
  return ids.map((id) => {
    const choice = allowed.find((candidate) => candidate.id === id);
    return choice && execution.find((candidate) => candidate.id === id
      && candidate.model === choice.model && candidate.effort === choice.effort);
  });
}

// A loopback Ollama can offer cloud aliases. Require on-disk model evidence
// before Ollama receives fixture prompts, including through the Claude API.
export async function verifyCodingTrialModel({ endpoint, runtime, model }, fetcher = pinnedHttpRequest) {
  const ollama = runtime === 'ollama';
  const key = localServerKeyForUrl(endpoint);
  try {
    const response = await fetcher(`${endpoint}${ollama ? '/api/show' : '/v1/models'}`, {
      ...(ollama ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }) } : {}),
      ...(key ? { headers: { Authorization: `Bearer ${key}` } } : {}),
    }, 5_000);
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    const info = await response.json();
    if (ollama) return !info.remote_host && !info.remote_model && Object.keys(info.model_info ?? {}).length > 0;
    return Array.isArray(info.data) && info.data.some((entry) => entry?.id === model && !entry.remote_host && !entry.remote_model);
  } catch {
    return false;
  }
}
