/** Control the LM Studio app and model lifecycle through the LMS CLI. */

import { invalidateModelObservation } from '../modelObservation.js';
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { bufferedSpawn } from '../../lib/bufferedSpawn.js'
import { adoptPathDirs, findCommandOnPath } from '../../lib/processEnv.js'
import {
  checkLMStudioAvailable,
  lmStudioRequest,
  getLoadedModels,
  getLastLoadedModelsError,
  getAvailableModels,
  resetCache,
} from './api.js';
import { modelIdsReferToSameRepo, LM_STUDIO_HOME_DIRS } from './diskModels.js';

// `lms server start|stop` only asks the already-installed app to flip its
// listener — it never downloads anything, so a minute is generous.
const LMS_CONTROL_TIMEOUT_MS = 60_000
const LMS_UNLOAD_TIMEOUT_MS = 60_000
// `lms load` reads a multi-gigabyte GGUF off disk and allocates its KV cache;
// on a cold page cache that is minutes, not seconds.
const LMS_LOAD_TIMEOUT_MS = 300_000

// Model id → the `lms load` flags PortOS loaded it with. An entry means that
// model is resident under a PortOS tuning; its absence means it is not, which is
// what lets an UNTUNED assessment tell "already at defaults, relaunch nothing"
// from "still carrying the last sweep's flags, reload without them". Without it
// a baseline reading is filed as "Backend defaults" while the model is loaded at
// the previous run's context length.
//
// Deliberately NOT cleared by `resetCache` (`runLms` resets the model caches
// after every command, including the load that just set this) and not by a
// failed availability probe either. A stale entry costs one reload nobody needed
// and still leaves the model untuned; a wrongly-dropped one silently restores
// the mislabeling this record exists to prevent. Only an unload clears it.
const tunedLoads = new Map()

/**
 * Download a model from LM Studio catalog
 * @param {string} modelId - Model identifier to download
 * @returns {Promise<Object>} - Download result
 */
export async function downloadModel(modelId) {
  const available = await checkLMStudioAvailable()
  if (!available) {
    return { success: false, error: 'LM Studio not available' }
  }

  console.log(`📥 Downloading model: ${modelId}`)

  const response = await lmStudioRequest('/api/v1/models/download', {
    method: 'POST',
    body: JSON.stringify({ model: modelId }),
    timeout: 10000
  }).catch(err => ({ _err: err.message }))

  if (response._err) {
    console.error(`⚠️ Failed to start download for ${modelId}: ${response._err}`)
    return { success: false, error: response._err, modelId }
  }

  return { success: true, modelId, ...response }
}

/**
 * Load a model into LM Studio memory
 * @param {string} modelId - Model identifier (publisher/model-name format)
 * @returns {Promise<Object>} - Load result
 */
async function loadModel(modelId) {
  const available = await checkLMStudioAvailable()
  if (!available) {
    return { success: false, error: 'LM Studio not available' }
  }

  // Use the native REST API load endpoint
  const response = await lmStudioRequest('/api/v1/models/load', {
    method: 'POST',
    body: JSON.stringify({ model: modelId }),
    timeout: 60000 // Loading can take a while
  }).catch(err => ({ _err: err.message }))

  if (response._err) {
    console.error(`⚠️ Failed to load model ${modelId}: ${response._err}`)
    return { success: false, error: response._err, modelId }
  }

  // Refresh loaded models
  await getLoadedModels(true)

  console.log(`📦 Model loaded: ${modelId}`)
  invalidateModelObservation('loaded-models')
  invalidateModelObservation('provider-readiness')

  return { success: true, modelId, ...response }
}

/**
 * Reload a model through the `lms` CLI with explicit load-time settings.
 *
 * LM Studio's context length, GPU offload, and parallelism are chosen when a
 * model is LOADED — no request field changes them, and the REST load endpoint
 * takes only a model id. `lms load` is the one path that carries them, so a
 * tuned measurement of an LM Studio model goes through here or it is measuring
 * whatever the app happened to be holding.
 *
 * The model is unloaded first: `lms load` on an already-resident model returns
 * the existing instance rather than re-loading it at the new settings, which
 * would report success for a tuning that never applied.
 *
 * An EMPTY `args` is the opposite request: reload the model with no tuning flags
 * at all, so an untuned assessment measures a model that is actually untuned
 * rather than whatever the previous sweep loaded. It is a no-op when PortOS did
 * not load this model with flags — reloading anyway would cold-load the weights
 * and the first sample would time the page-in.
 *
 * Resolves rather than throws (mirrors `controlServer`) so a caller can record
 * the refusal alongside the reading it describes.
 *
 * @param {string} modelId
 * @param {string[]} args - rendered flags, e.g. `['--context-length', '8192']`
 * @returns {Promise<{ success: boolean, unchanged?: boolean, error?: string }>}
 *   `unchanged: true` means nothing needed reloading — not a refusal.
 */
export async function loadModelWithArgs(modelId, args = []) {
  if (!modelId) return { success: false, error: 'No model was named to load.' }

  const signature = args.join(' ')
  const carried = tunedLoads.get(modelId) || null
  if (!signature && !carried) return { success: true, unchanged: true }

  // `lms load` on an already-RESIDENT model returns the existing instance rather
  // than re-loading it at the new settings, so the model has to be out of memory
  // before the load or the call reports success for a configuration that never
  // applied. That makes a refused unload fatal in both directions: a tuned load
  // would file the previous configuration's throughput under the requested
  // tuning, and a clear would file it as backend defaults.
  //
  // Gated on residency, not merely on availability. `unloadModel` also resolves
  // `{ success: false }` for a model that simply is not loaded — the ordinary
  // state before a first assessment — and reading that as a refusal would fail
  // every first run and never record its tuning. Both probes are FORCED: a
  // cached `false` availability, or a stale loaded-models list, would skip the
  // unload and hand back exactly the stale instance this guards against.
  if (await checkLMStudioAvailable(true)) {
    const resident = await getLoadedModels(true).catch(() => [])
    // `[]` from `getLoadedModels` means "nothing is loaded" OR "both list
    // endpoints failed" — the null-vs-empty sentinel trap in root AGENTS.md, and
    // `getLastLoadedModelsError` is the module's own way out of it. An
    // untrustworthy list must not read as "not resident": that skips the unload,
    // `lms load` hands back the existing instance, and the previous
    // configuration's throughput is filed under this call's. Assume resident and
    // try — a wasted unload attempt is recoverable, a stale instance is not.
    const listTrusted = getLastLoadedModelsError() === null
    const loaded = !listTrusted
      || resident.some((m) => m?.id === modelId || modelIdsReferToSameRepo(m?.id, modelId))
    const unloaded = loaded
      ? await unloadModel(modelId).catch((err) => ({ success: false, error: err?.message }))
      : { success: true }
    // Checked BEFORE the load: once `lms load` has run, a refusal is no longer
    // the whole story — the flags may genuinely be in effect.
    if (!unloaded.success) {
      return {
        success: false,
        error: unloaded.error
          || `LM Studio would not unload ${modelId}, so it is still loaded with ${carried || 'its previous settings'}`,
      }
    }
  }

  // `-y` because there is no one at a terminal to answer the model-picker prompt
  // `lms load` opens when a key matches more than one download.
  //
  // `runLms` resets the model caches, so the next reader refetches lazily —
  // forcing a refresh here would pay two loopback round trips for a value
  // nothing reads between the load and the first sample.
  const result = await runLms(['load', modelId, '-y', ...args], { timeoutMs: LMS_LOAD_TIMEOUT_MS })
  if (!result.success) return result

  if (signature) tunedLoads.set(modelId, signature)
  else tunedLoads.delete(modelId)
  console.log(`📦 LM Studio loaded ${modelId}${signature ? ` (${signature})` : ` without ${carried}`}`)
  invalidateModelObservation('loaded-models')
  invalidateModelObservation('provider-readiness')
  return { success: true }
}

/**
 * Unload a model from LM Studio memory
 * @param {string} modelId - Model identifier to unload
 * @returns {Promise<Object>} - Unload result
 */
export async function unloadModel(modelId) {
  const available = await checkLMStudioAvailable()
  if (!available) {
    return { success: false, error: 'LM Studio not available' }
  }

  let response = await lmStudioRequest('/api/v1/models/unload', {
    method: 'POST',
    body: JSON.stringify({ model: modelId }),
    timeout: 15000
  }).catch(err => ({ _err: err.message }))

  // LM Studio releases have changed the native unload payload contract. A
  // 400/404/405 means the server is reachable but this endpoint shape is not;
  // fall back to the app's own non-interactive CLI, which accepts the stable
  // model identifier returned by /api/v0/models. Do not bypass a 5xx "busy"
  // response: that is a real runtime refusal, not API drift.
  if (response._err && /\b(?:400|404|405)\b/.test(response._err)) {
    const cli = await runLms(['unload', modelId], { timeoutMs: LMS_UNLOAD_TIMEOUT_MS })
    response = cli.success ? {} : { _err: `${response._err}; ${cli.error}` }
  }

  if (response._err) {
    console.error(`⚠️ Failed to unload model ${modelId}: ${response._err}`)
    return { success: false, error: response._err, modelId }
  }

  // Refresh loaded models
  await getLoadedModels(true)

  // Whatever flags it was loaded with left with it.
  tunedLoads.delete(modelId)
  console.log(`📤 Model unloaded: ${modelId}`)
  invalidateModelObservation('loaded-models')
  invalidateModelObservation('provider-readiness')

  return { success: true, modelId }
}

/**
 * Get embeddings from local model
 * @param {string} text - Text to embed
 * @param {Object} options - Embedding options
 * @returns {Promise<Object>} - Embedding result
 */
export async function getEmbeddings(text, options = {}) {
  const available = await checkLMStudioAvailable()
  if (!available) {
    return { success: false, error: 'LM Studio not available' }
  }

  // Auto-discover an embedding model if none specified
  let model = options.model
  if (!model) {
    const models = await getAvailableModels(true) // need live per-model state
    const embeddingModel = models.find(m => m.type === 'embeddings' && m.state === 'loaded')
      || models.find(m => m.type === 'embeddings')
    if (embeddingModel) {
      // Load it if not already loaded
      if (embeddingModel.state !== 'loaded') {
        await loadModel(embeddingModel.id)
      }
      model = embeddingModel.id
    } else {
      return { success: false, error: 'No embedding model available in LM Studio' }
    }
  }

  const response = await lmStudioRequest('/v1/embeddings', {
    method: 'POST',
    body: JSON.stringify({ model, input: text }),
    timeout: options.timeout || 10000
  }).catch(err => ({ _err: err.message }))

  if (response._err) {
    return { success: false, error: response._err, model }
  }

  const embedding = response.data?.[0]?.embedding || []

  return {
    success: true,
    embedding,
    model,
    dimensions: embedding.length
  }
}

export function isAppInstalled() {
  if (process.platform === 'darwin' && existsSync('/Applications/LM Studio.app')) return true
  return LM_STUDIO_HOME_DIRS.some((dir) => existsSync(join(homedir(), ...dir.split('/'))))
}

/**
 * Locate LM Studio's `lms` CLI: first on PATH, then in `~/.lmstudio/bin`
 * (where `lms bootstrap` and headless `llmster` place the binary without
 * updating an already-running PortOS daemon's PATH). Adopts that directory
 * onto PATH once found so bare-name `lms` invocations work too.
 */
export function resolveLmsBinary() {
  const onPath = findCommandOnPath('lms')
  if (onPath) return onPath
  const homeBin = join(homedir(), '.lmstudio', 'bin')
  const inHome = findCommandOnPath('lms', { env: { ...process.env, PATH: homeBin, Path: homeBin } })
  if (inHome) adoptPathDirs([homeBin])
  return inHome
}

/**
 * Run one `lms` subcommand, resolving to `{ success }` or `{ success: false, error }`.
 *
 * Every `lms` call shares the same three failure shapes — the CLI is not on
 * PATH, the process timed out, or it exited non-zero — and the same rule for
 * pulling a human line out of the result (last line of stderr, else stdout).
 * They live here once so the "run \`lms bootstrap\`" instruction and the
 * error-line rule cannot be fixed for one caller and not the other.
 *
 * Resolves rather than throws (mirrors `controlOllamaServer`) so a route can
 * turn a refusal into a 502, and a measurement can record it, with the reason
 * intact.
 *
 * @param {string[]} args
 * @param {{ timeoutMs: number }} options
 */
async function runLms(args, { timeoutMs }) {
  const binary = resolveLmsBinary()
  if (!binary) {
    return {
      success: false,
      error: "LM Studio's `lms` CLI is not on PortOS's PATH. Open LM Studio once and run `lms bootstrap`, or use the app's Developer tab."
    }
  }
  // Name the SUBCOMMAND in the error, not the whole argv — a flag's value
  // ("8192") is not a flag and would otherwise land in the message as if it were
  // part of the command the user should run.
  const flagAt = args.findIndex((a) => a.startsWith('-'))
  const label = `\`lms ${args.slice(0, flagAt === -1 ? args.length : flagAt).join(' ')}\``
  const result = await bufferedSpawn(binary, args, { timeoutMs, shell: false })
  resetCache()
  if (result.timedOut) return { success: false, error: `${label} timed out after ${Math.round(timeoutMs / 1000)}s` }
  if (!result.success) {
    const detail = result.error?.message || String(result.stderr || result.stdout || '').trim().split(/\r?\n/).pop()
    return { success: false, error: detail || `${label} exited with code ${result.code}` }
  }
  return { success: true }
}

/**
 * Start or stop LM Studio's local OpenAI-compatible server via its own `lms` CLI.
 *
 * `lms` is LM Studio's CLI shim, installed by `lms bootstrap` from the app.
 * Without it there is no headless way to drive the server, and pretending
 * otherwise would report a success the user cannot see — so that case is a
 * refusal naming the one command that fixes it.
 *
 * Resolves rather than throws (mirrors `controlOllamaServer`) so the route can
 * turn a refusal into a 502 with the reason intact.
 *
 * @param {'start'|'stop'} action
 */
export async function controlServer(action) {
  if (action !== 'start' && action !== 'stop') {
    return { success: false, error: `Unknown LM Studio action: ${action}` }
  }
  const result = await runLms(['server', action], { timeoutMs: LMS_CONTROL_TIMEOUT_MS })
  if (!result.success) return result
  console.log(`📦 LM Studio server ${action === 'start' ? 'started' : 'stopped'}`)
  return { success: true }
}
