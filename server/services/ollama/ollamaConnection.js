/** Use Ollama’s native HTTP API and track daemon availability. */

import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js'
import { readResponseJson } from '../../lib/readResponseJson.js'
import { describeFetchError } from '../../lib/fetchErrorChain.js'
import { unreachableError } from '../../lib/provider/daemonUnreachable.js'
import { sleep } from '../../lib/fileUtils.js'
import { createSingleFlight } from '../../lib/singleFlight.js'
import { managedOllamaBaseUrl, normalizeOllamaBaseUrl } from '../../lib/ollamaContext.js'
import { resetModelListCache } from './ollamaModelCache.js'
import { forgetDaemon } from './ollamaDaemonState.js';

const AVAILABILITY_CACHE_TTL_MS = 30_000
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000

// Short probe — degrade to "no Ollama" fast rather than block on a cold check.
const AVAILABILITY_PROBE_TIMEOUT_MS = 5_000

const DEFAULT_CONFIG = {
  // Ollama uses OLLAMA_HOST (host:port, no scheme) by convention; also accept
  // an explicit OLLAMA_URL. Normalize to a scheme + no trailing slash + no /v1.
  baseUrl: normalizeOllamaBaseUrl(managedOllamaBaseUrl()),
  timeout: DEFAULT_REQUEST_TIMEOUT_MS
}

let config = { ...DEFAULT_CONFIG }
let isAvailable = null
let lastCheckAt = null
// Probes share a request only within one epoch. A probe from an earlier epoch
// predates a daemon change, so its outcome is returned but never recorded.
let probeEpoch = 0
const probeFlight = createSingleFlight()

const status = { lastError: null, lastSuccessAt: null, consecutiveErrors: 0 }

export async function ollamaRequestAt(baseUrl, endpoint, options = {}) {
  const { timeout, headers, ...rest } = options
  const response = await fetchWithTimeout(`${normalizeOllamaBaseUrl(baseUrl)}${endpoint}`, {
    ...rest,
    headers: { 'Content-Type': 'application/json', ...headers }
  }, timeout ?? config.timeout).catch((err) => {
    throw unreachableError(err)
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`Ollama API error: ${response.status} ${response.statusText}${body ? ` — ${body.slice(0, 200)}` : ''}`)
  }
  return readResponseJson(response).catch((err) => {
    throw unreachableError(err)
  })
}

export async function ollamaRequest(endpoint, options = {}) {
  return ollamaRequestAt(config.baseUrl, endpoint, options)
}

/**
 * Check if Ollama is reachable (cached for AVAILABILITY_CACHE_TTL_MS).
 * Concurrent probes share one request. Pass `fresh` to observe a state change:
 * it never joins a request that was already in flight.
 */
export async function checkOllamaAvailable(forceRefresh = false, { fresh = false } = {}) {
  if (!forceRefresh && lastCheckAt && Date.now() - lastCheckAt < AVAILABILITY_CACHE_TTL_MS && isAvailable !== null) {
    return isAvailable
  }
  if (fresh) probeEpoch++
  return probeFlight.run(probeEpoch, () => probeAvailability(probeEpoch))
}

async function probeAvailability(epoch) {
  const now = Date.now()
  try {
    await ollamaRequest('/api/version', { timeout: AVAILABILITY_PROBE_TIMEOUT_MS })
    if (epoch !== probeEpoch) return true
    isAvailable = true
    status.lastSuccessAt = now
    status.consecutiveErrors = 0
    status.lastError = null
    lastCheckAt = now
    return true
  } catch (err) {
    if (epoch !== probeEpoch) return false
    isAvailable = false
    // The daemon we handed a window to is gone; whatever comes up next has to
    // be re-checked rather than credited with that window or that launch env.
    forgetDaemon()
    status.lastError = describeFetchError(err)
    status.consecutiveErrors++
    lastCheckAt = now
    return false
  }
}

export function resetAvailabilityCache() {
  isAvailable = null
  lastCheckAt = null
  probeEpoch++
  resetModelListCache()
}

export async function waitForAvailability(expected, timeoutMs, shouldAbort = () => false) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && !shouldAbort()) {
    if ((await checkOllamaAvailable(true, { fresh: true })) === expected) return true
    if (!shouldAbort()) await sleep(400)
  }
  return !shouldAbort() && (await checkOllamaAvailable(true, { fresh: true })) === expected
}

/**
 * Ollama's reported version, or `null` when it isn't answering. Exported so the
 * assessment store can record WHICH backend build a measurement was taken
 * against — a backend update is one of the things that makes a stored reading
 * stale, and there is no other way to notice it after the fact.
 */
export async function getVersion() {
  const data = await ollamaRequest('/api/version', { timeout: AVAILABILITY_PROBE_TIMEOUT_MS }).catch(() => null)
  return data?.version || null
}

/**
 * Base URL shared by the daemon client and model-management callers.
 * Used by sibling services (e.g. the local code-review endpoint) so the
 * catalog UI and the code-review path can't desync.
 */
export function getBaseUrl() {
  return config.baseUrl
}

export const getAvailabilityErrors = () => ({
  lastError: status.lastError,
  consecutiveErrors: status.consecutiveErrors,
})
