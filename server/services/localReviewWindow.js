/**
 * Resolve a local-model reviewer's context window (and Ollama's `num_ctx`) so the review
 * transport can count its prompt against it before sending.
 *
 * Runs inside the claim bridge without server bootstrap: managers load lazily, every probe
 * shares one bounded deadline, and a manager that cannot load or answer leaves the window unknown. An
 * unknown window is never a refusal (the same rule as `completionContextRefusal`).
 */

import { isSameOllamaDaemon, managedOllamaContextLength } from '../lib/ollamaContext.js'
import { ollamaBaseFromProvider, withModelNumCtx } from '../lib/aiToolkit/internal/ollamaBacked.js'
import { withAbortTimeout, awaitWithAbort } from '../lib/abortTimeout.js'
import { estimateTokens } from '../lib/contextBudget.js'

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

// Chat-template framing per message (role markers, separators) and a conservative
// allowance per attached image: the shared estimator counts text only.
const MESSAGE_FRAMING_TOKENS = 16
const IMAGE_TOKEN_ALLOWANCE = 2048

/**
 * A conservative prompt-token count for chat `messages`: the shared text estimator
 * plus per-message framing and a fixed allowance per image part.
 */
export function estimateReviewPromptTokens(messages) {
  let tokens = 0
  for (const message of messages || []) {
    const parts = Array.isArray(message?.content) ? message.content : [{ type: 'text', text: message?.content }]
    const text = parts.filter(part => part?.type === 'text').map(part => part.text ?? '').join('\n')
    tokens += estimateTokens(text) + MESSAGE_FRAMING_TOKENS
      + parts.filter(part => part?.type === 'image_url').length * IMAGE_TOKEN_ALLOWANCE
  }
  return tokens
}

/**
 * Run one probe within what is left of `deadline`; a failure (a missing manager export included)
 * or timeout answers `null`.
 */
function bounded(deadline, probe) {
  const remainingMs = deadline - Date.now()
  if (remainingMs <= 0) return Promise.resolve(null)
  return withAbortTimeout(remainingMs, signal => awaitWithAbort(Promise.resolve().then(() => probe(signal, remainingMs)), signal))
    .catch(() => null)
}

/**
 * `beginOllamaRun` within `deadline`. Its registration has no abort, so one that
 * completes after the deadline is released at once instead of being leaked.
 */
function beginOllamaRunBy(deadline, provider, model) {
  if (deadline <= Date.now()) return Promise.resolve(null)
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => { settled = true; resolve(null) }, Math.max(0, deadline - Date.now()))
    import('./ollamaRunWindow.js')
      .then(({ beginOllamaRun }) => beginOllamaRun(provider, model))
      .then((run) => {
        if (settled) return run.release()
        settled = true
        clearTimeout(timer)
        resolve(run)
      }, () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(null)
      })
  })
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
async function resolveOllamaWindow({ baseUrl, model, promptTokens, deadline, loadOllamaProvider }) {
  const manager = await bounded(deadline, () => import('./ollamaManager.js'))
  const managed = Boolean(manager) && isSameOllamaDaemon(baseUrl, await bounded(deadline, () => manager.getBaseUrl()))
  // The `ollama` provider record carries the hub's `numCtx` / `modelNumCtx`, which
  // describe the daemon at its own endpoint only.
  const record = loadOllamaProvider ? await bounded(deadline, () => loadOllamaProvider()) : null
  const sameDaemon = record && isSameOllamaDaemon(ollamaBaseFromProvider(record), baseUrl)
  let provider = { ...(sameDaemon ? record : {}), id: 'ollama', endpoint: `${baseUrl}/v1` }
  let release = noop
  if (managed) {
    // Sending without the registration would bypass the runner coordination and
    // the resident-window reconciliation, so a missed deadline ends the review.
    const run = await beginOllamaRunBy(deadline, provider, model)
    if (!run) return { contextWindow: null, numCtx: null, release, unavailable: 'Ollama did not register the review run before the window-probe deadline.' }
    ;({ provider, release } = run)
  }
  // Every probe below is bounded and answers `null` on failure, so `release` is always handed back.
  const trained = managed ? positive(await bounded(deadline, (signal, timeout) => manager.getModelContextLength(model, { signal, timeout }))) : null
  const cap = (n) => (trained ? Math.min(n, trained) : n)
  const configured = positive(withModelNumCtx(provider, model)?.numCtx) ?? managedOllamaContextLength(provider)
  if (configured) return { contextWindow: cap(configured), numCtx: configured, release }
  const resident = managed ? positive(await bounded(deadline, () => manager.getResidentModelContext(model))) : null
  if (resident) return { contextWindow: resident, numCtx: resident, release }
  const needed = Math.ceil((promptTokens + OLLAMA_REVIEW_OUTPUT_RESERVE_TOKENS) / WINDOW_ROUNDING_TOKENS) * WINDOW_ROUNDING_TOKENS
  return { contextWindow: trained, numCtx: cap(needed), release }
}

/** LM Studio: the loaded model's window (or its maximum when the server reports no loaded size). */
async function resolveLmStudioWindow({ baseUrl, model, deadline }) {
  const manager = await bounded(deadline, () => import('./lmStudioManager.js'))
  if (!manager) return null
  const loaded = await bounded(deadline, (_signal, timeout) => manager.getLoadedModelsAt(baseUrl, { timeout }))
  const hit = Array.isArray(loaded?.models) ? loaded.models.find(entry => entry?.id === model) : null
  return positive(hit?.loadedContextLength) ?? positive(hit?.maxContextLength)
}

/** MTPLX: the `--context-window` the managed server runs with, when the reviewer targets it. */
async function resolveMtplxWindow({ baseUrl, deadline }) {
  const manager = await bounded(deadline, () => import('./mtplxServerManager.js'))
  if (!manager) return null
  const endpoint = await bounded(deadline, () => manager.getMtplxServerEndpoint())
  if (!endpoint || stripV1(endpoint) !== stripV1(baseUrl)) return null
  return positive(await bounded(deadline, () => manager.getMtplxContextWindow()))
}

/**
 * @param {{ backend: 'ollama'|'lmstudio'|'mtplx', baseUrl: string, model: string, promptTokens: number,
 *   timeoutMs?: number, loadOllamaProvider?: () => Promise<object|null> }} args — `baseUrl` is the host root (no `/v1`)
 * @returns {Promise<{ contextWindow: number|null, numCtx: number|null, release: () => void, unavailable?: string }>}
 *   `release` must be called once the request settles (it ends Ollama's in-flight registration).
 *   `unavailable` names why the request must not be sent at all.
 */
export async function resolveLocalReviewWindow({ backend, baseUrl, model, promptTokens, timeoutMs = WINDOW_PROBE_TIMEOUT_MS, loadOllamaProvider = null }) {
  // One absolute deadline for every probe and the runner registration together.
  const deadline = Date.now() + Math.max(1, Math.min(WINDOW_PROBE_TIMEOUT_MS, timeoutMs))
  if (backend === 'ollama') return resolveOllamaWindow({ baseUrl, model, promptTokens, deadline, loadOllamaProvider })
  const contextWindow = backend === 'lmstudio'
    ? await resolveLmStudioWindow({ baseUrl, model, deadline })
    : backend === 'mtplx' ? await resolveMtplxWindow({ baseUrl, deadline }) : null
  return { contextWindow, numCtx: null, release: noop }
}
