/** Use the LM Studio HTTP API and own its model and availability caches. */

import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js'
import { describeFetchError } from '../../lib/fetchErrorChain.js'

const AVAILABILITY_CACHE_TTL_MS = 30_000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
// Availability probe is short — if the local server is down we'd rather fail
// fast and degrade to "no LM Studio" than block 30s on every cold check.
const AVAILABILITY_PROBE_TIMEOUT_MS = 5_000

// Default LM Studio configuration
const normalizeBaseUrl = (value) => String(value || '').trim().replace(/\/+$/, '').replace(/\/v1$/, '')

export const DEFAULT_CONFIG = {
  baseUrl: normalizeBaseUrl(process.env.LM_STUDIO_URL || 'http://localhost:1234'),
  timeout: DEFAULT_REQUEST_TIMEOUT_MS,
  defaultThinkingModel: 'gpt-oss-20b'
}

// Cached state
let config = { ...DEFAULT_CONFIG }
let isAvailable = null
// null = not yet fetched; any array (even empty) = a cached result — mirrors
// availableModels below so an idle LM Studio (server up, 0 models loaded)
// doesn't re-hit /api/v0/models on every status poll.
let loadedModels = null
let lastLoadedModelsError = null
// null = not yet fetched; any array (even empty) = a cached result. Lets the
// catalog-overlay path (queried per keystroke) reuse the list instead of
// re-hitting /api/v0/models each time. Busted to null by resetCache().
let availableModels = null
// Last error from the model-LIST call (/api/v0/models), distinct from the
// availability probe (/v1/models): LM Studio can answer the probe yet fail the
// list, so this lets callers tell "0 models" from "couldn't list models".
let lastListError = null
let lastCheckAt = null

// Status tracking
const status = {
  lastError: null,
  lastSuccessAt: null,
  consecutiveErrors: 0
}

// The daemon never answered: 504 for a deadline, 502 otherwise. A caller's cancel gets neither.
const unreachableError = (err) => Object.assign(new Error(err.message, { cause: err }), {
  unreachable: true,
  ...(err.name === 'TimeoutError' ? { status: 504 }
    : err.name === 'AbortError' ? {} : { status: 502, code: 'UPSTREAM_UNREACHABLE' })
})

/**
 * Make a request to LM Studio API
 * @param {string} endpoint - API endpoint
 * @param {Object} options - Fetch options
 * @returns {Promise<*>} - Response data
 */
async function lmStudioRequestAt(baseUrl, endpoint, options = {}) {
  const url = `${normalizeBaseUrl(baseUrl)}${endpoint}`
  const { timeout, headers, ...rest } = options

  const response = await fetchWithTimeout(url, {
    ...rest,
    headers: {
      'Content-Type': 'application/json',
      ...headers
    }
  }, timeout || config.timeout).catch((err) => {
    throw unreachableError(err)
  })

  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw Object.assign(new Error(`LM Studio API error: ${response.status} ${response.statusText}`), { status: response.status })
  }

  return response.json().catch((err) => {
    if (err instanceof SyntaxError) throw err
    throw unreachableError(err)
  })
}

export async function lmStudioRequest(endpoint, options = {}) {
  return lmStudioRequestAt(config.baseUrl, endpoint, options)
}

/**
 * Check if LM Studio is available
 * @returns {Promise<boolean>} - True if available
 */
export async function checkLMStudioAvailable(forceRefresh = false) {
  const now = Date.now()

  // Use cached result if recent (within AVAILABILITY_CACHE_TTL_MS).
  if (!forceRefresh && lastCheckAt && now - lastCheckAt < AVAILABILITY_CACHE_TTL_MS && isAvailable !== null) {
    return isAvailable
  }

  try {
    await lmStudioRequest('/v1/models', { timeout: AVAILABILITY_PROBE_TIMEOUT_MS })
    isAvailable = true
    status.lastSuccessAt = now
    status.consecutiveErrors = 0
    status.lastError = null
    lastCheckAt = now
    return true
  } catch (err) {
    isAvailable = false
    status.lastError = describeFetchError(err)
    status.consecutiveErrors++
    lastCheckAt = now
    return false
  }
}

/**
 * Read residency from a specific provider endpoint without touching the global
 * manager's availability cache or error state.
 * @returns {Promise<{models:Array,error:string|null,unreachable?:boolean}>}
 */
export async function getLoadedModelsAt(baseUrl, { timeout } = {}) {
  // Native and compatibility requests share the caller's probe budget.
  const options = timeout > 0 ? { timeout, signal: AbortSignal.timeout(timeout) } : {}
  const { data: nativeModels, error: nativeError } = await lmStudioRequestAt(baseUrl, '/api/v0/models', options)
    .then((payload) => ({ data: payload?.data }), (error) => ({ error }))
  if (Array.isArray(nativeModels) && nativeModels.every((model) => typeof model?.id === 'string' && typeof model.state === 'string')) {
    return {
      models: nativeModels
        .filter(model => model.state === 'loaded')
        .map(model => ({
        id: model.id,
        object: model.object || 'model',
        type: model.type,
        arch: model.arch,
        quantization: model.quantization,
        state: model.state,
        maxContextLength: model.max_context_length,
        // The window the model is actually loaded with, when the server reports it.
        ...(Number.isFinite(model.loaded_context_length) ? { loadedContextLength: model.loaded_context_length } : {}),
        ownedBy: model.publisher
        })),
      error: null
    }
  }

  // Older servers may only expose the OpenAI-compatible list.
  if (!nativeError?.status || nativeError.unreachable) {
    return {
      models: [],
      error: nativeError?.message || 'LM Studio native loaded-model endpoint returned no model list',
      unreachable: nativeError?.unreachable === true
    }
  }
  const { data: compatibleModels, error: compatibleError } = await lmStudioRequestAt(baseUrl, '/v1/models', options)
    .then((payload) => ({ data: payload?.data }), (error) => ({ error }))
  if (Array.isArray(compatibleModels) && compatibleModels.every((model) => typeof model?.id === 'string')) {
    return {
      models: compatibleModels.map(model => ({
        id: model.id,
        object: model.object,
        created: model.created,
        ownedBy: model.owned_by
      })),
      error: null
    }
  }

  return {
    models: [],
    error: compatibleError?.message || 'LM Studio compatibility endpoint returned no model list',
    unreachable: compatibleError?.unreachable === true
  }
}

/**
 * Get currently loaded models from the configured LM Studio server.
 * @param {boolean} forceRefresh - Force refresh from API
 * @returns {Promise<Array>} - Loaded models
 */
export async function getLoadedModels(forceRefresh = false) {
  if (!forceRefresh && loadedModels !== null) {
    return loadedModels
  }

  const available = await checkLMStudioAvailable(forceRefresh)
  if (!available) {
    // Don't cache — unavailable is transient, so the next call re-probes.
    lastLoadedModelsError = status.lastError || 'LM Studio is unavailable'
    return []
  }

  const result = await getLoadedModelsAt(config.baseUrl)
  lastLoadedModelsError = result.error
  if (result.error) return []
  loadedModels = result.models
  return loadedModels
}

/** Last loaded-model probe error (null only after a trustworthy list). */
export function getLastLoadedModelsError() {
  return lastLoadedModelsError
}

/**
 * Get all downloaded models (loaded and not-loaded).
 * @param {boolean} [forceRefresh] - bypass the cache (callers that read live
 *   per-model `state`, e.g. embedding-model discovery, should force).
 * @returns {Promise<Array>} - All downloaded models with state info
 */
export async function getAvailableModels(forceRefresh = false) {
  if (!forceRefresh && availableModels !== null) return availableModels
  const available = await checkLMStudioAvailable(forceRefresh)
  if (!available) {
    // Unreachable is surfaced by the availability probe (`available`), not here.
    lastListError = null
    return []
  }

  const response = await lmStudioRequest('/api/v0/models').catch((err) => ({ _err: err.message }))
  if (response?.data) {
    lastListError = null
    availableModels = response.data.map(model => ({
      id: model.id,
      type: model.type,
      arch: model.arch,
      publisher: model.publisher,
      quantization: model.quantization,
      state: model.state,
      maxContextLength: model.max_context_length
    }))
    return availableModels
  }

  // Reachable (the /v1/models probe passed) but the native model-list call
  // failed or returned no data — record it so callers can distinguish this from
  // a genuinely empty list. Fall back to loaded models for a best-effort list.
  lastListError = response?._err || 'LM Studio model list (/api/v0/models) returned no data'
  return getLoadedModels(true)
}

/** Last `/api/v0/models` list error (null if the most recent list succeeded). */
export function getLastListError() {
  return lastListError
}

/**
 * Get the recommended thinking model
 * @returns {Promise<string|null>} - Model ID or null if none available
 */
async function getRecommendedThinkingModel() {
  const models = await getLoadedModels()

  if (models.length === 0) {
    return null
  }

  // Prefer specific thinking-optimized models
  const preferredModels = [
    'gpt-oss-20b',
    'deepseek-r1',
    'qwen2.5-coder',
    'codellama',
    'mistral',
    'llama'
  ]

  for (const preferred of preferredModels) {
    const match = models.find(m =>
      m.id.toLowerCase().includes(preferred.toLowerCase())
    )
    if (match) return match.id
  }

  // Return first available model
  return models[0]?.id || null
}

/**
 * Get LM Studio status
 * @returns {Promise<Object>} - Status information
 */
export async function getStatus() {
  const available = await checkLMStudioAvailable()
  const models = available ? await getLoadedModels() : []

  return {
    available,
    baseUrl: config.baseUrl,
    loadedModels: models.length,
    models: models.map(m => m.id),
    recommendedThinkingModel: available ? await getRecommendedThinkingModel() : null,
    lastCheckAt: lastCheckAt ? new Date(lastCheckAt).toISOString() : null,
    lastSuccessAt: status.lastSuccessAt ? new Date(status.lastSuccessAt).toISOString() : null,
    lastError: status.lastError,
    consecutiveErrors: status.consecutiveErrors
  }
}

/**
 * Base URL used by sibling services (e.g. the local code-review endpoint) so they
 * talk to the same LM Studio server as the catalog UI.
 */
export function getBaseUrl() {
  return config.baseUrl
}

/**
 * Reset cached state
 */
export function resetCache() {
  isAvailable = null
  loadedModels = null
  lastLoadedModelsError = null
  availableModels = null
  lastListError = null
  lastCheckAt = null
}
