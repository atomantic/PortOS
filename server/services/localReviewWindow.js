/**
 * Resolve a local-model reviewer's context window (and Ollama's `num_ctx`) so the review
 * transport can count its prompt against it before sending.
 *
 * Runs inside the claim bridge without server bootstrap: managers load lazily, every probe
 * is bounded, and a manager that cannot load or answer leaves the window unknown. An
 * unknown window is never a refusal (the same rule as `completionContextRefusal`).
 */

import { isSameOllamaDaemon, managedOllamaContextLength } from '../lib/ollamaContext.js'
import { ollamaBaseFromProvider, withModelNumCtx } from '../lib/aiToolkit/internal/ollamaBacked.js'
import { withAbortTimeout, awaitWithAbort } from '../lib/abortTimeout.js'

// A review reply is one bounded JSON verdict (`MAX_REVIEW_RESPONSE_LENGTH`, ~5K
// tokens) plus any thinking. A prompt-sized Ollama window leaves this much room.
export const OLLAMA_REVIEW_OUTPUT_RESERVE_TOKENS = 8192
const WINDOW_ROUNDING_TOKENS = 1024
const WINDOW_PROBE_TIMEOUT_MS = 5_000

const noop = () => {}
const positive = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}
const stripV1 = (url) => String(url || '').replace(/\/+$/, '').replace(/\/v\d+$/i, '')

/** Run one probe within `timeoutMs`; a failure (a missing manager export included) or timeout answers `null`. */
function bounded(timeoutMs, probe) {
  return withAbortTimeout(timeoutMs, signal => awaitWithAbort(Promise.resolve().then(() => probe(signal)), signal))
    .catch(() => null)
}

/**
 * Ollama: the window the hub would run this model at, sent as `num_ctx` on native `/api/chat`.
 *
 * 1. The `ollama` provider record's per-model/global `numCtx`, or the managed daemon's
 *    `OLLAMA_CONTEXT_LENGTH` — reconciled with the resident runner by `beginOllamaRun`, exactly
 *    as hub runs are, so a busy model loaded smaller is budgeted at its real window.
 * 2. Otherwise the window the model is already resident at, so the request does not reload it.
 * 3. Otherwise a window sized to this prompt plus the reply reserve, capped at the model's
 *    trained length. Sending no `num_ctx` would load the daemon default and drop the prompt's start.
 */
async function resolveOllamaWindow({ baseUrl, model, promptTokens, timeoutMs, loadOllamaProvider }) {
  const manager = await import('./ollamaManager.js').catch(() => null)
  const managed = Boolean(manager) && isSameOllamaDaemon(baseUrl, await bounded(timeoutMs, () => manager.getBaseUrl()))
  // The `ollama` provider record carries the hub's `numCtx` / `modelNumCtx`, which
  // describe the daemon at its own endpoint only.
  const record = loadOllamaProvider ? await bounded(timeoutMs, () => loadOllamaProvider()) : null
  const sameDaemon = record && isSameOllamaDaemon(ollamaBaseFromProvider(record), baseUrl)
  let provider = { ...(sameDaemon ? record : {}), id: 'ollama', endpoint: `${baseUrl}/v1` }
  let release = noop
  if (managed) {
    const run = await import('./ollamaRunWindow.js')
      .then(({ beginOllamaRun }) => beginOllamaRun(provider, model))
      .catch(() => null)
    if (run) ({ provider, release } = run)
  }
  // Every probe below is bounded and answers `null` on failure, so `release` is always handed back.
  const trained = managed ? positive(await bounded(timeoutMs, signal => manager.getModelContextLength(model, { signal, timeout: timeoutMs }))) : null
  const cap = (n) => (trained ? Math.min(n, trained) : n)
  const configured = positive(withModelNumCtx(provider, model)?.numCtx) ?? managedOllamaContextLength(provider)
  if (configured) return { contextWindow: cap(configured), numCtx: configured, release }
  const resident = managed ? positive(await bounded(timeoutMs, () => manager.getResidentModelContext(model))) : null
  if (resident) return { contextWindow: resident, numCtx: resident, release }
  const needed = Math.ceil((promptTokens + OLLAMA_REVIEW_OUTPUT_RESERVE_TOKENS) / WINDOW_ROUNDING_TOKENS) * WINDOW_ROUNDING_TOKENS
  return { contextWindow: trained, numCtx: cap(needed), release }
}

/** LM Studio: the loaded model's window (or its maximum when the server reports no loaded size). */
async function resolveLmStudioWindow({ baseUrl, model, timeoutMs }) {
  const manager = await import('./lmStudioManager.js').catch(() => null)
  if (!manager) return null
  const loaded = await bounded(timeoutMs, () => manager.getLoadedModelsAt(baseUrl, { timeout: timeoutMs }))
  const hit = Array.isArray(loaded?.models) ? loaded.models.find(entry => entry?.id === model) : null
  return positive(hit?.loadedContextLength) ?? positive(hit?.maxContextLength)
}

/** MTPLX: the `--context-window` the managed server runs with, when the reviewer targets it. */
async function resolveMtplxWindow({ baseUrl, timeoutMs }) {
  const manager = await import('./mtplxServerManager.js').catch(() => null)
  if (!manager) return null
  const endpoint = await bounded(timeoutMs, () => manager.getMtplxServerEndpoint())
  if (!endpoint || stripV1(endpoint) !== stripV1(baseUrl)) return null
  return positive(await bounded(timeoutMs, () => manager.getMtplxContextWindow()))
}

/**
 * @param {{ backend: 'ollama'|'lmstudio'|'mtplx', baseUrl: string, model: string, promptTokens: number,
 *   timeoutMs?: number, loadOllamaProvider?: () => Promise<object|null> }} args — `baseUrl` is the host root (no `/v1`)
 * @returns {Promise<{ contextWindow: number|null, numCtx: number|null, release: () => void }>}
 *   `release` must be called once the request settles (it ends Ollama's in-flight registration).
 */
export async function resolveLocalReviewWindow({ backend, baseUrl, model, promptTokens, timeoutMs = WINDOW_PROBE_TIMEOUT_MS, loadOllamaProvider = null }) {
  const probeMs = Math.max(1, Math.min(WINDOW_PROBE_TIMEOUT_MS, timeoutMs))
  if (backend === 'ollama') return resolveOllamaWindow({ baseUrl, model, promptTokens, timeoutMs: probeMs, loadOllamaProvider })
  const contextWindow = backend === 'lmstudio'
    ? await resolveLmStudioWindow({ baseUrl, model, timeoutMs: probeMs })
    : backend === 'mtplx' ? await resolveMtplxWindow({ baseUrl, timeoutMs: probeMs }) : null
  return { contextWindow, numCtx: null, release: noop }
}
