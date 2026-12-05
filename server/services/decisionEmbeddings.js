/**
 * The install's embeddings provider as the embedding-head decision engine may use it: on this machine, with an explicit model.
 *
 * PREMISES NEVER LEAVE THE MACHINE. A decision premise can be a Brain note, a
 * message, an agent report or a drill answer, and every other decision engine
 * keeps it local, so this one does too: the provider is used only when the
 * endpoint it embeds against is a loopback address. Anything else, a LAN or
 * tailnet daemon included, makes the engine unsupported and is never called for
 * a premise. There is no in-process embeddings model today, so loopback is the
 * whole test.
 *
 * A model must be named, not discovered: a head is tied to the model it was
 * trained on, and a discovered one could change under it between two calls.
 *
 * Reads settings through `readSettingsStrict`, the read every decision-engine
 * status path uses. Nothing here is imported at boot.
 */

import { isLoopbackEndpoint } from '../lib/localEndpoint.js';

/** A decision answer waits at most this long for its vector; a slower provider passes the question to the next engine. */
const DECISION_EMBED_TIMEOUT_MS = 15_000;

// Each backend's manager owns the base URL it embeds against; only the configured one is loaded.
const BASE_URLS = {
  ollama: async () => (await import('./ollamaManager.js')).getBaseUrl(),
  lmstudio: async () => (await import('./lmStudioManager.js')).getBaseUrl(),
};

const refusal = (code, provider = null) => ({ ok: false, code, provider });

/**
 * The provider and model the engine may embed with: `{ ok: true, provider, model }`, or `{ ok: false, code }` with
 * `embedding-head-no-provider`, `embedding-head-provider-not-local` or `embedding-head-no-model`. Reads settings and the
 * backend's base URL; never calls the backend.
 */
export async function resolveDecisionEmbeddings() {
  const { readSettingsStrict } = await import('./settings.js');
  const state = await readSettingsStrict();
  const embeddings = state.corrupt ? null : state.settings?.embeddings;
  const provider = embeddings?.provider;
  if (!provider || provider === 'none') return refusal('embedding-head-no-provider');
  const baseUrl = Object.hasOwn(BASE_URLS, provider) ? await BASE_URLS[provider]() : null;
  if (!isLoopbackEndpoint(baseUrl)) return refusal('embedding-head-provider-not-local', provider);
  if (typeof embeddings.model !== 'string' || !embeddings.model.trim()) return refusal('embedding-head-no-model', provider);
  return { ok: true, provider, model: embeddings.model };
}

/**
 * One premise's vector from a provider `resolveDecisionEmbeddings` accepted: `{ ok: true, vector }` or
 * `{ ok: false, code: 'embedding-head-unavailable' }`. The provider and model are passed through so the call goes to
 * exactly the backend that was checked. The text is never logged.
 */
export async function embedDecisionText(text, resolved, { timeout = DECISION_EMBED_TIMEOUT_MS } = {}) {
  if (resolved?.ok !== true) return { ok: false, code: 'embedding-head-unavailable' };
  const { embedText } = await import('./embeddings.js');
  const out = await embedText(text, { provider: resolved.provider, model: resolved.model, timeout })
    .catch(() => null);
  if (!out?.success || !Array.isArray(out.embedding)) return { ok: false, code: 'embedding-head-unavailable' };
  return { ok: true, vector: out.embedding };
}
