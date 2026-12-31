/** Discover, inspect, evict and import models from the LM Studio model store. */

import { invalidateModelObservation } from '../modelObservation.js';
import { homedir } from 'node:os'
import { join, basename, resolve, relative, isAbsolute, sep } from 'node:path'
import { readdir, stat, copyFile, link, rm, rmdir } from 'node:fs/promises'
import { dirSize, ensureDir } from '../../lib/fileUtils.js'
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js'
import { assertDriveConnected } from '../../lib/mediaModels/driveConnection.js'
import {
  dirIsMlx, selectPrimaryGguf, selectProjectorGguf, isShardedGguf, lmStudioPublisherRepo, quantFromGgufFilename
} from '../../lib/localLlmDisk.js'
import { resetCache } from './api.js';

// LM Studio can be installed as a desktop app without the `lms` CLI on PATH and
// without the local server running — mirror scripts/setup-llm.js so status
// doesn't report "Not installed" (and offer a redundant install) in that case.
//
// macOS has one fixed bundle path, so it is checked directly. Windows and Linux
// do NOT: the installer lets the user place the app anywhere, including a
// non-system drive, so there is no fixed path to probe.
// What every platform DOES have is the app's own home directory — LM Studio
// creates `~/.lmstudio` (or the older `~/.cache/lm-studio`) on first launch, and
// `getModelsDir()` above already treats those two as its authoritative roots.
// Keying off them makes a Windows install with the server stopped and `lms`
// unbootstrapped read as installed instead of prompting to install it again.
export const LM_STUDIO_HOME_DIRS = ['.lmstudio', '.cache/lm-studio']

// ---- local-disk introspection / import (migrate fast-path) ------------------

const dirExists = (p) => stat(p).then((s) => s.isDirectory()).catch(() => false)

/** LM Studio's models root — first of the two known locations that exists. */
export async function getModelsDir() {
  const candidates = [
    process.env.LM_STUDIO_MODELS_DIR,
    join(homedir(), '.lmstudio', 'models'),
    join(homedir(), '.cache', 'lm-studio', 'models')
  ].filter(Boolean)
  for (const dir of candidates) {
    if (await dirExists(dir)) return dir
  }
  return candidates[1] // sensible default even if it doesn't exist yet
}

/**
 * Enumerate the exact `<publisher>/<repo>` folders LM Studio can delete.
 * This is disk-native so a stopped daemon does not erase downloaded inventory,
 * and one row always represents the whole repo folder (including every quant).
 */
export async function listStoredModels() {
  const modelsDir = await getModelsDir()
  // A chosen folder that is away must not pass for the default folder found in its place.
  await assertDriveConnected(process.env.LM_STUDIO_MODELS_DIR || modelsDir)
  const root = await stat(modelsDir).then((entry) => entry.isDirectory(), (err) => {
    if (err?.code === 'ENOENT') return false
    throw err
  })
  if (!root) return []

  const publishers = (await readdir(modelsDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
  const targets = (await mapWithConcurrency(publishers, 4, async (publisher) => {
    const publisherDir = join(modelsDir, publisher.name)
    return (await readdir(publisherDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((repo) => ({ publisher: publisher.name, name: repo.name, dir: join(publisherDir, repo.name) }))
  })).flat()
  // Each dirSize spawns a `du` or PowerShell process, so the fan-out is capped.
  const models = await mapWithConcurrency(targets, 4, async ({ publisher, name, dir }) => ({
    id: `${publisher}/${name}`,
    publisher,
    name,
    size: await dirSize(dir, { strict: true }),
  }))
  return models.sort((a, b) => b.size - a.size)
}

const normalizeRepoKey = (s) => String(s || '')
  .split('/').pop()
  .trim()
  .toLowerCase()
  .replace(/[-.]gguf$/i, '')
  .replace(/[-.]mlx[-.].*$/i, '')

export function modelIdsReferToSameRepo(left, right) {
  const leftKey = normalizeRepoKey(left)
  const rightKey = normalizeRepoKey(right)
  return Boolean(leftKey && rightKey && leftKey === rightKey)
}

// `lms get` skips files that already exist, so a publisher replacing a GGUF in
// place (Unsloth Dynamic 3.0, etc.) never lands unless we evict first. Strip the
// backend-specific install wrapper down to the on-disk `<publisher>/<repo>` id.
function repoIdFromInstallId(modelId) {
  return String(modelId || '')
    .trim()
    .replace(/^https?:\/\/huggingface\.co\//i, '')
    .replace(/^hf\.co\//i, '')
    .replace(/@[^/@]+$/, '')
    .replace(/:([^:/]+)$/, '')
}

function quantFromInstallId(modelId) {
  const s = String(modelId || '').trim()
  const at = s.match(/@([^/@]+)$/)
  if (at) return at[1]
  const colon = s.match(/:([^:/]+)$/)
  return colon ? colon[1] : null
}

function ggufMatchesQuant(filename, quant) {
  const parsed = quantFromGgufFilename(filename)
  return parsed != null && parsed.toLowerCase() === String(quant).toLowerCase()
}

/**
 * Remove on-disk LM Studio files so a subsequent `lms get` actually re-fetches
 * them. A quant-tagged id (`repo@UD-Q4_K_M` / `hf.co/repo:UD-Q4_K_M`) evicts
 * only matching GGUFs and leaves sibling quants alone. A bare repo id fails —
 * we cannot name the file to replace, and wiping the folder would drop sibling
 * quants. Missing files are success (`missing: true`) so a first-time install
 * can share this path. Ambiguous ids refuse, same as deleteModel.
 * @returns {Promise<{ success: boolean, modelId: string, missing?: boolean, error?: string }>}
 */
export async function evictDownloadedQuant(modelId, unloadIfAvailable) {
  const repoId = repoIdFromInstallId(modelId)
  const quant = quantFromInstallId(modelId)
  // A bare `publisher/repo` cannot name the GGUF to replace. Evicting the whole
  // folder would drop sibling quants; leaving files in place makes `lms get`
  // skip them and report a fake success. Callers must pass `repo@QUANT`.
  if (!quant) {
    return {
      success: false,
      error: 'Redownload needs a quantization tag (e.g. repo@UD-Q4_K_M). A bare repo id would skip existing GGUFs without replacing them.',
      modelId
    }
  }
  const modelsDir = await getModelsDir()
  const matches = await findDeletableModelDirs(modelsDir, repoId)
  if (matches === null) return { success: false, error: `Invalid model id "${modelId}".`, modelId }
  if (matches.length === 0) return { success: true, missing: true, modelId }
  if (matches.length > 1) {
    return { success: false, error: `Ambiguous model id "${modelId}" matches ${matches.length} folders — redownload by exact "publisher/repo".`, modelId }
  }
  const dir = matches[0]
  if (!isModelLeafDir(modelsDir, dir)) {
    return { success: false, error: `Refusing to evict "${dir}" — not a model folder under ${modelsDir}.`, modelId }
  }

  await unloadIfAvailable(modelId)

  const files = await readdir(dir)
  const targets = files.filter((name) => /\.gguf$/i.test(name) && !/mmproj/i.test(name) && ggufMatchesQuant(name, quant))
  if (targets.length === 0) return { success: true, missing: true, modelId }
  for (const name of targets) {
    await rm(join(dir, name), { force: true })
  }
  resetCache()
  console.log(`🗑️ LM Studio evicted ${targets.length} ${quant} file(s) for redownload: ${modelId}`)
  return { success: true, modelId }
}

async function findModelDir(modelsDir, modelId) {
  // Reject `.`/`..` traversal segments before joining — mirrors the stricter
  // findDeletableModelDirs guard so the read path can't resolve outside the
  // models tree either (trusted ids today, but defense-in-depth parity).
  const segments = String(modelId || '').split('/').map((s) => s.trim()).filter(Boolean)
  if (segments.some((s) => s === '.' || s === '..')) return null
  const direct = join(modelsDir, ...segments)
  if (await dirExists(direct)) return direct

  const wanted = normalizeRepoKey(modelId)
  if (!wanted) return null
  const publishers = await readdir(modelsDir).catch(() => [])
  for (const publisher of publishers) {
    const publisherDir = join(modelsDir, publisher)
    if (!(await dirExists(publisherDir))) continue
    const repos = await readdir(publisherDir).catch(() => [])
    const repo = repos.find((name) => normalizeRepoKey(name) === wanted)
    if (repo) return join(publisherDir, repo)
  }
  return null
}

/**
 * Locate an installed LM Studio model's files on disk (no network). The model
 * id usually maps directly onto the `<publisher>/<repo>` folder, but LM Studio
 * can report an API id that differs from the downloaded repo. Fall back to a
 * normalized repo-name scan so `openai/gpt-oss-20b` can still resolve the local
 * `lmstudio-community/gpt-oss-20b-GGUF` folder. MLX models (safetensors, no
 * GGUF) return `{ isMlx: true, ggufPath: null }` so the caller routes them to
 * re-pull instead of a (impossible) file copy.
 * @returns {Promise<{ ggufPath: string|null, projectorPath: string|null, isMlx: boolean, isSharded: boolean }|null>}
 */
export async function resolveLocalModel(modelId) {
  const modelsDir = await getModelsDir()
  const dir = await findModelDir(modelsDir, modelId)
  if (!dir) return null
  const files = await readdir(dir).catch(() => [])
  if (dirIsMlx(files)) return { ggufPath: null, projectorPath: null, isMlx: true, isSharded: false }
  const primary = selectPrimaryGguf(files)
  if (!primary) return null
  const projector = selectProjectorGguf(files)
  return {
    ggufPath: join(dir, primary),
    projectorPath: projector ? join(dir, projector) : null,
    isMlx: false,
    isSharded: isShardedGguf(primary)
  }
}

/**
 * Resolve which on-disk folder(s) a delete request maps to. Unlike
 * resolveLocalModel (a best-effort fuzzy first-match for READS), deletion is
 * destructive (`rm -rf`), so this is deliberately stricter: it only ever returns
 * concrete `<publisher>/<repo>` folders (LM Studio's invariant layout), rejects
 * `.`/`..` traversal segments, and returns ALL normalized-scan matches so an
 * ambiguous id (e.g. a `-GGUF` and a `-MLX-*` variant that normalize to the same
 * key) can refuse instead of guessing the wrong one.
 * @returns {Promise<string[]|null>} matched dirs, or null for an invalid id
 */
async function findDeletableModelDirs(modelsDir, modelId) {
  const segments = String(modelId || '').split('/').map((s) => s.trim()).filter(Boolean)
  if (segments.some((s) => s === '.' || s === '..')) return null
  // Exact `<publisher>/<repo>` match takes precedence over the fuzzy scan.
  if (segments.length === 2) {
    const direct = join(modelsDir, segments[0], segments[1])
    if (await dirExists(direct)) return [direct]
  }
  const wanted = normalizeRepoKey(modelId)
  if (!wanted) return []
  const matches = []
  const publishers = await readdir(modelsDir).catch(() => [])
  for (const publisher of publishers) {
    const publisherDir = join(modelsDir, publisher)
    if (!(await dirExists(publisherDir))) continue
    const repos = await readdir(publisherDir).catch(() => [])
    for (const name of repos) {
      const repoDir = join(publisherDir, name)
      if (normalizeRepoKey(name) === wanted && await dirExists(repoDir)) matches.push(repoDir)
    }
  }
  return matches
}

/** True only when `dir` is a `<publisher>/<repo>` folder strictly under modelsDir. */
function isModelLeafDir(modelsDir, dir) {
  const rel = relative(resolve(modelsDir), resolve(dir))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false
  return rel.split(sep).length === 2
}

/**
 * Delete an installed LM Studio model. The `lms` CLI has no remove command, and
 * LM Studio's REST API exposes no delete — so we remove the model's on-disk
 * `<publisher>/<repo>/` folder directly and prune the publisher dir if empty.
 * Best-effort unloads the model first so the running app isn't left serving
 * files that no longer exist.
 * @returns {Promise<{ success: boolean, modelId: string, error?: string }>}
 */
export async function deleteModel(modelId, unloadIfAvailable) {
  const modelsDir = await getModelsDir()
  const matches = await findDeletableModelDirs(modelsDir, modelId)
  if (matches === null) return { success: false, error: `Invalid model id "${modelId}".`, modelId }
  if (matches.length === 0) {
    return { success: false, error: `Model files not found on disk for "${modelId}".`, modelId }
  }
  if (matches.length > 1) {
    return { success: false, error: `Ambiguous model id "${modelId}" matches ${matches.length} folders — delete by exact "publisher/repo".`, modelId }
  }
  const dir = matches[0]
  // Defense-in-depth: never rm the models root, a publisher dir, or anything
  // outside modelsDir — only a concrete `<publisher>/<repo>` leaf.
  if (!isModelLeafDir(modelsDir, dir)) {
    return { success: false, error: `Refusing to delete "${dir}" — not a model folder under ${modelsDir}.`, modelId }
  }
  // Unload first if the app is up and holding it (no-op/harmless otherwise).
  await unloadIfAvailable(modelId)
  const removed = await rm(dir, { recursive: true, force: true })
    .then(() => ({ ok: true })).catch((err) => ({ _err: err.message }))
  resetCache() // disk may have changed even on a partial failure — re-list fresh
  if (removed._err) return { success: false, error: removed._err, modelId }
  // Prune the now-empty publisher dir (rmdir fails harmlessly if not empty).
  await rmdir(join(dir, '..')).catch(() => {})
  console.log(`🗑️ LM Studio deleted: ${modelId} (${dir})`)
  invalidateModelObservation('loaded-models')
  invalidateModelObservation('provider-readiness')
  return { success: true, modelId }
}

/**
 * Place a local GGUF into LM Studio's model tree (no download). LM Studio indexes
 * loose GGUF files dropped under `<publisher>/<repo>/` on its next scan. In `link`
 * mode the file is hardlinked (shared on disk with the source backend's copy);
 * `copy` mode duplicates it. Link falls back to copy on any error (notably EXDEV
 * across filesystems).
 * @param {{ lmstudioId: string, ggufPath: string, projectorPath?: string|null, mode?: 'link'|'copy' }} args
 * @returns {Promise<{ success: boolean, modelId?: string, linked?: boolean, error?: string }>}
 */
export async function importModelFromGguf({ lmstudioId, ggufPath, projectorPath, mode = 'copy' }) {
  const modelsDir = await getModelsDir()
  const { publisher, repo } = lmStudioPublisherRepo(lmstudioId)
  const destDir = join(modelsDir, publisher, repo)
  // Report the actual on-disk id (sanitized) rather than the raw input, so
  // migrate results / follow-up ops match where the file really landed.
  const resolvedId = `${publisher}/${repo}`
  // Hardlink when asked; fall back to copy on any link error. Returns whether
  // the file ended up hardlinked (so the caller can report disk-sharing).
  const place = async (src, dest) => {
    if (mode === 'link' && await link(src, dest).then(() => true).catch(() => false)) return true
    await copyFile(src, dest)
    return false
  }
  let linked = false
  const r = await ensureDir(destDir)
    .then(async () => {
      const base = basename(ggufPath)
      const destName = /\.gguf$/i.test(base) ? base : `${repo}.gguf`
      linked = await place(ggufPath, join(destDir, destName))
      if (projectorPath) {
        const projBase = basename(projectorPath)
        await place(projectorPath, join(destDir, /\.gguf$/i.test(projBase) ? projBase : `${repo}-mmproj.gguf`))
      }
    })
    .then(() => ({ ok: true }))
    .catch((err) => ({ _err: err.message }))
  if (r._err) return { success: false, error: r._err, modelId: resolvedId }
  resetCache()
  console.log(`📦 LM Studio import (${linked ? 'hardlink' : 'copy'}): ${resolvedId} ← ${ggufPath}`)
  return { success: true, modelId: resolvedId, linked }
}
