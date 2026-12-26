/** Search Hugging Face and enrich local model catalog entries with remote metadata. */

import { fetchModels, fetchRepoModel } from './huggingFaceMetadata.js'
import { LOCAL_LLM_CATALOG, entryIdsForBackend, isBackend } from '../lib/localLlmCatalog.js'
import { ENGINES } from './pipeline/musicGen.js'
import { fetchOllamaRegistryVariants } from './ollamaRegistryCatalog.js'
import {
  applyMlxVariant,
  applyGgufVariants,
  sumWeightBytes,
  contextLengthOf,
  toResult,
  hasDrafterTag,
  hasMlxSignal,
  isMlxDrafter,
  isGatedRepo,
  toMlxResult,
  applyChosenVariant,
} from '../lib/huggingFace/variants.js';
import {
  pickGgufFile,
  customGgufFileChoices,
  formatBytes,
  CATEGORY_IDS,
  usableMemoryBytes,
  normalizeText,
  CATEGORY_SEARCH,
  REPO_ID_RE,
  hasGgufSignal,
  hasAudioSignal,
  classifyFit,
  installIdInstalled,
  applyVariant,
} from '../lib/huggingFace/scoring.js';

// Upper bound on how long the curated-catalog endpoint waits for HF variant
// enrichment. The curated catalog must stay usable offline (it was a pure local
// list before enrichment), so when HF is slow/down we return the catalog as-is
// after this budget; in-flight probes keep running and warm the repo cache, so
// the next load (or a recovered HF) enriches without delay.
const CATALOG_ENRICH_TIMEOUT_MS = 5_000

// An engine can host an arbitrary user-installed HF checkpoint only when its
// sidecar threads `--model <repo>` into from_pretrained (musicgen/audioldm2).
// ACE-Step resolves a fixed foundation checkpoint and ignores --model, so it is
// `customModels: false` and its repos are Visit-only here. The single source of
// truth for that flag is the ENGINES registry.
const engineHostsCustomRepo = (engineId) => ENGINES[engineId]?.customModels === true

// Curated audio/music suggestions surfaced at the top of the Audio & Music
// category so the headline generators are always one click from discovery even
// when the live Hub ranking buries them. `engine: null` means "no PortOS
// runtime yet" (Visit-only, experimental); `gated` flags repos that require
// accepting a license / data-sharing agreement on Hugging Face before download.
const CURATED_AUDIO_MODELS = [
  {
    repo: 'ACE-Step/acestep-v15-xl-base',
    name: 'ACE-Step v1.5 XL Base',
    description: 'Full-song generation with vocals — the ACE-Step v1.5 foundation checkpoint.',
    note: 'ACE-Step uses a fixed foundation checkpoint — install/select it from the Music studio.',
  },
  {
    repo: 'google/magenta-realtime-2',
    name: 'Magenta RealTime 2',
    description: "Google's real-time music generation model.",
    note: 'Experimental — no on-device PortOS runtime yet; open on Hugging Face to explore.',
  },
  {
    repo: 'stabilityai/stable-audio-3-medium',
    name: 'Stable Audio 3 Medium',
    description: "Stability AI's text-to-audio generation model.",
    note: 'Gated — requires accepting a data-sharing agreement on Hugging Face before download.',
    gated: true,
  },
]

// Backfill real file sizes AND native context windows from the per-model
// `?blobs=true` record (the search listing carries neither). Both are fetched
// from the same cached repo record, so a result missing either triggers one
// (deduped) per-repo fetch.
async function enrichWithSizes(results, { backend, usableBytes, installedIds = [] } = {}) {
  await Promise.allSettled(results.map(async (result) => {
    const isAudio = result.category === 'audio'
    const isMlx = result.format === 'mlx'
    const needsSize = !Number.isFinite(result.sizeBytes)
    // MLX repos carry no GGUF metadata block, so they have no native-context field.
    const needsContext = !isAudio && !isMlx && result.contextLength == null
    // Variants come only from the per-repo `?blobs=true` record (the listing
    // omits per-file sizes), so build them here for every non-audio result.
    const needsVariants = !isAudio && !result.variants
    if (!needsSize && !needsContext && !needsVariants) return
    const model = await fetchRepoModel(result.repository)
    if (!model) return
    if (isGatedRepo(model)) result.gated = true
    if (isMlx) {
      applyMlxVariant(result, model, { backend, usableBytes, installedIds })
      return
    }
    if (!isAudio) {
      applyGgufVariants(result, model, { backend, usableBytes, installedIds })
      const customFiles = customGgufFileChoices(model)
      if (customFiles.length) result.customGgufFiles = customFiles
    }
    if (needsSize && !Number.isFinite(result.sizeBytes)) {
      const bytes = isAudio
        ? sumWeightBytes(model)
        : (() => { const picked = pickGgufFile(model); return Number.isFinite(picked?.size) ? picked.size : null })()
      if (Number.isFinite(bytes)) {
        result.sizeBytes = bytes
        result.size = formatBytes(bytes) || result.size
      }
    }
    if (needsContext) {
      const ctx = contextLengthOf(model)
      if (ctx != null) result.contextLength = ctx
    }
  }))
  return results
}

// Build a result object for a curated audio suggestion. These don't come from
// the live Hub search, so synthesize a minimal model record and run it through
// the same `toResult` path (engine inference, install id, capabilities, etc.) so
// the result shape stays defined in exactly one place. `enrichWithSizes` fills
// the size from `?blobs=true`; the curated-only fields drive the UI badges and
// the score pins these above live results in the merge below.
function curatedAudioResult(entry, installedAudioRepos) {
  const synthetic = { modelId: entry.repo, downloads: 0, likes: 0, tags: [], cardData: { summary: entry.description } }
  return {
    ...toResult(synthetic, 'lmstudio', 'audio', [], installedAudioRepos, engineHostsCustomRepo),
    name: entry.name,
    suggested: true,
    note: entry.note || null,
    gated: entry.gated === true,
    score: Number.MAX_SAFE_INTEGER,
  }
}

export async function searchHuggingFaceModels({ backend, query = '', category = 'all', limit = 12, installedIds = [], installedAudioRepos = [], systemMemoryBytes = null, appleSilicon = false }) {
  if (!isBackend(backend)) return []
  const requestedCategory = CATEGORY_IDS.has(category) ? category : 'all'
  // Usable RAM drives the per-quant fit verdicts and the RAM-aware default pick;
  // null (no system-memory figure) keeps the QUANT_PRIORITY default behaviour.
  const usableBytes = usableMemoryBytes(systemMemoryBytes)
  const installedAudio = new Set(installedAudioRepos.map((r) => String(r).toLowerCase()))
  // Audio models aren't GGUF — don't constrain the Hub query (or post-filter)
  // to GGUF repos for the audio category, or ACE-Step / Stable Audio / MusicGen
  // would all be filtered out.
  const ggufOnly = requestedCategory !== 'audio'
  const search = normalizeText(query) || CATEGORY_SEARCH[requestedCategory] || 'gguf'
  // The default/category browse phrase contains "gguf" — sending that to the MLX
  // query (`filter=mlx&search=…gguf`) filters out MLX-only repos. Use a parallel
  // phrase with "gguf" swapped for "mlx" (or a bare "mlx") so the default browse
  // surfaces MLX repos, not just hand-typed queries that happen to match one.
  const mlxSearch = normalizeText(query) || CATEGORY_SEARCH[requestedCategory]?.replace(/\bgguf\b/gi, 'mlx') || 'mlx'
  const fetchLimit = Math.max(limit * 3, 30)
  // Arbitrary live MLX results are installable only through LM Studio (see
  // toMlxResult); trusted Ollama imports come from the curated catalog. Run this
  // discovery query only for LM Studio on Apple Silicon, never for Ollama,
  // non-Apple hosts, or audio. `appleSilicon` is route-injected (default false),
  // keeping tests deterministic regardless of their host.
  const wantMlx = appleSilicon && backend === 'lmstudio' && requestedCategory !== 'audio'
  // A full repo id (`owner/name`) names one model, and an original release is
  // usually safetensors the GGUF filter drops. Ask the Hub for that repo's
  // quantized derivatives too, so its runnable builds lead the results.
  const baseRepo = ggufOnly && REPO_ID_RE.test(normalizeText(query)) ? normalizeText(query) : null
  const [ggufModelsRaw, mlxModelsRaw, quantizedRaw] = await Promise.all([
    fetchModels(search, fetchLimit, ggufOnly ? 'gguf' : null),
    // MLX is optional enrichment — a transient/API-specific MLX-query failure must
    // not blank the primary GGUF results, so swallow it to an empty list. (The
    // GGUF query still throws on failure, preserving the original error behaviour.)
    wantMlx ? fetchModels(mlxSearch, fetchLimit, 'mlx').catch(() => []) : Promise.resolve([]),
    // Enrichment like the MLX query: a failure must not blank the main results.
    baseRepo ? fetchModels('', fetchLimit, ['gguf', `base_model:quantized:${baseRepo}`]).catch(() => []) : Promise.resolve([]),
  ])
  const quantizedIds = new Set(quantizedRaw.map((model) => model.id || model.modelId).filter(Boolean))
  let models = [...quantizedRaw, ...ggufModelsRaw]
  if (models.length === 0 && ggufOnly) models = await fetchModels(search, fetchLimit, null)

  const seen = new Set()
  // Curated audio suggestions lead the Audio & Music list (filtered by query
  // when the user is typing) so the headline generators are always visible.
  const curated = requestedCategory === 'audio'
    ? CURATED_AUDIO_MODELS
        .filter((entry) => {
          const q = normalizeText(query).toLowerCase()
          if (!q) return true
          return entry.repo.toLowerCase().includes(q) || entry.name.toLowerCase().includes(q)
        })
        .map((entry) => {
          seen.add(entry.repo)
          return curatedAudioResult(entry, installedAudio)
        })
    : []

  const live = models
    // GGUF categories keep the GGUF signal filter; the audio category swaps it
    // for an audio-signal filter (relaxed off GGUF, but still audio-only) so a
    // non-audio query can't surface unrelated models mislabeled as audio.
    .filter((model) => (ggufOnly ? hasGgufSignal(model) : hasAudioSignal(model)))
    // Drafter sidecars ship in GGUF too (`incoai/Qwen3.8-27B-DFlash2-GGUF`), and
    // nothing about their listing says "not a chat model" except the tag.
    .filter((model) => !hasDrafterTag(model))
    .map((model) => toResult(model, backend, requestedCategory, installedIds, installedAudio, engineHostsCustomRepo))
    .filter(Boolean)
    .filter((model) => {
      if (seen.has(model.repository)) return false
      seen.add(model.repository)
      return true
    })

  // MLX results (LM Studio + Apple Silicon only) merge into the same list — each
  // is its own card (`format: 'mlx'`), deduped against the GGUF repos already seen.
  const mlxLive = mlxModelsRaw
    .filter((model) => hasMlxSignal(model) && !isMlxDrafter(model))
    .map((model) => toMlxResult(model, requestedCategory, installedIds))
    .filter(Boolean)
    .filter((model) => {
      if (seen.has(model.repository)) return false
      seen.add(model.repository)
      return true
    })

  const results = [...curated, ...live, ...mlxLive]
    .filter((model) => requestedCategory !== 'security-uncensored' || model.reducedSafeguards)
    .sort((a, b) => Number(quantizedIds.has(b.repository)) - Number(quantizedIds.has(a.repository))
      || b.score - a.score || b.downloads - a.downloads)
    .slice(0, limit)

  return enrichWithSizes(results, { backend, usableBytes, installedIds })
}

// The Hugging Face repo backing a curated install id, or null for a bare Ollama
// registry name. LM Studio curated ids ARE HF repos (`publisher/Repo-GGUF`);
// Ollama ids are HF-backed only when prefixed `hf.co/`. Bare Ollama names
// (`llama3.2`, `qwen2.5`) pull from Ollama's own registry — those are enriched
// from the Ollama registry tags/manifests instead (see applyOllamaRegistryVariants).
function catalogRepoForBackend(backend, id) {
  const raw = String(id || '')
  if (backend === 'lmstudio') {
    const hfUrl = raw.match(/^https?:\/\/(?:www\.)?huggingface\.co\/([^/?#]+\/[^/?#]+)/i)
    return hfUrl?.[1] || (raw.includes('/') ? raw.split('@')[0] : null)
  }
  const m = raw.match(/^hf\.co\/(.+)$/i)
  return m ? m[1].split(':')[0] : null
}

// Quant tag baked into a curated install id (`<repo>@Q4_K_M` / `hf.co/<repo>:Q4`),
// so the no-RAM-budget fallback can anchor on the curator's chosen quant. Null
// for ids with no quant tag (bare LM Studio repos / bare Ollama names).
function quantFromInstallId(backend, id) {
  const raw = String(id || '')
  if (backend === 'lmstudio') {
    const at = raw.indexOf('@')
    return at >= 0 ? raw.slice(at + 1) : null
  }
  const slash = raw.indexOf('/')
  const colon = raw.lastIndexOf(':')
  return colon > slash ? raw.slice(colon + 1) : null
}

// Enrich a bare Ollama registry entry (no HF repo) in place with a per-quant
// picker built from the Ollama registry's tags + manifests — the registry-backed
// analog of applyGgufVariants. The curated id stays stable (rewriteInstallId is
// implicitly false here); the RAM-aware default is conveyed via the recommended
// variant, whose installId is the precise `<name>:<tag>` pull. Returns true when
// variants were applied, false when the model isn't on the registry / has no
// quant-tagged builds (the curated entry then keeps its single hard-coded build).
async function applyOllamaRegistryVariants(entry, { usableBytes, installedIds }) {
  const candidates = await fetchOllamaRegistryVariants(entry.id, { paramsHint: entry.params })
  if (candidates.length === 0) return false
  // Whether the user already pulled the curator's default build (`entry.id`, e.g.
  // `llama3.2` stored as `:latest`). getCatalog set entry.installed latest-normalized.
  const installedAsDefault = entry.installed === true
  const variants = candidates
    .map((c) => {
      const sizeBytes = Number.isFinite(c.sizeBytes) ? c.sizeBytes : null
      return {
        quant: c.quant,
        format: 'gguf',
        installId: c.installId,
        sizeBytes,
        size: formatBytes(sizeBytes) || c.quant,
        fit: classifyFit(sizeBytes, usableBytes)
      }
    })
    .sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0))
  // Per-quant installed state — Ollama tracks each `<name>:<tag>` build separately,
  // so the card gates Install on the selected variant (matches applyGgufVariants).
  for (const v of variants) v.installed = installIdInstalled('ollama', v.installId, installedIds)
  // The card checks installation per selected variant. If the offline overlay
  // matched a default or alias absent from the exact quant list, surface that
  // installed tag without marking an unpulled quant as installed.
  let installedDefault = variants.find((v) => v.installId === entry.id && v.installed)
  if (installedAsDefault && !variants.some((v) => v.installed)) {
    const curated = LOCAL_LLM_CATALOG.find((model) => model.key === entry.key)
    const aliases = entryIdsForBackend(curated || entry, 'ollama')
    const exactDefault = installIdInstalled('ollama', entry.id, installedIds)
    const installedId = exactDefault
      ? entry.id
      : entry.installedId || installedIds.find((id) => installIdInstalled('ollama', id, aliases))
    if (!installedId) return false
    const sizeBytes = Number.isFinite(entry.sizeBytes) ? entry.sizeBytes : null
    const quant = exactDefault ? entry.quant || quantFromInstallId('ollama', entry.id) : null
    installedDefault = {
      quant: quant || 'default',
      format: exactDefault || entry.installedId ? 'gguf' : null,
      installId: installedId,
      sizeBytes,
      size: formatBytes(sizeBytes) || entry.size || 'installed',
      fit: classifyFit(sizeBytes, usableBytes),
      installed: true
    }
    variants.unshift(installedDefault)
  }
  // Seed the quant from the curator's id (`gpt-oss:20b` has no quant tag, so this
  // is usually null) so the no-RAM-budget fallback can anchor on it.
  if (entry.quant == null) entry.quant = quantFromInstallId('ollama', entry.id)
  // Initial selection: prefer the already-installed default build (so the card reads
  // Installed, its pre-enrichment behavior) over a RAM-aware re-pull; otherwise the
  // RAM-aware pick. The other quants stay listed with their true per-tag installed
  // state + fit hints for explicit selection. Keep the stable curated id either way.
  if (installedDefault) {
    for (const v of variants) v.recommended = v === installedDefault
    applyVariant(entry, installedDefault, false)
    entry.variants = variants
  } else {
    applyChosenVariant(entry, variants, { usableBytes, rewriteInstallId: false })
  }
  entry.format = installedDefault ? installedDefault.format : 'gguf'
  return true
}

// Enrich curated-catalog entries (from localLlmCatalog.getCatalog) in place with
// the same per-quant variant picker + RAM-aware default the live HF search uses.
// HF-repo-backed entries (see catalogRepoForBackend) read their GGUF siblings;
// curated MLX entries get one native-format variant; bare Ollama registry names
// are enriched from the Ollama registry instead. A model absent from its source
// is left untouched so the offline catalog still renders.
// `usableBytes` makes the recommended quant fit this machine.
export async function enrichCatalogWithVariants(catalog, { backend, systemMemoryBytes = null, installedIds = [], timeoutMs = CATALOG_ENRICH_TIMEOUT_MS } = {}) {
  if (!isBackend(backend) || !Array.isArray(catalog)) return catalog
  const usableBytes = usableMemoryBytes(systemMemoryBytes)
  const work = Promise.allSettled(catalog.map(async (entry) => {
    if (entry.installable === false) return
    const repo = catalogRepoForBackend(backend, entry.id)
    if (!repo) {
      // Bare Ollama registry name (no HF repo) — discover quants from the Ollama
      // registry. LM Studio bare ids never reach here (catalogRepoForBackend
      // returns the repo for any `publisher/Repo`); a null repo there means a
      // malformed id, which has nothing to enrich.
      if (backend === 'ollama' && entry.format !== 'mlx') await applyOllamaRegistryVariants(entry, { usableBytes, installedIds })
      return
    }
    const model = await fetchRepoModel(repo)
    if (!model) return
    entry.repository = repo
    if (isGatedRepo(model)) entry.gated = true
    if (entry.format === 'mlx') {
      applyMlxVariant(entry, model, { backend, usableBytes, installedIds })
      return
    }
    // Seed the quant from the curator's id so the no-budget fallback anchors on it.
    if (entry.quant == null) entry.quant = quantFromInstallId(backend, entry.id)
    // Keep the curated entry's stable id (rewriteInstallId: false) — the playground
    // matches installed models on it; the UI installs the recommended variant.
    const applied = applyGgufVariants(entry, model, { backend, usableBytes, installedIds, rewriteInstallId: false })
    if (!applied) {
      const customFiles = customGgufFileChoices(model)
      if (customFiles.length) entry.customGgufFiles = customFiles
      return
    }
    entry.format = 'gguf'
    // Backfill the real size + native context window the curated list hard-codes.
    if (!Number.isFinite(entry.sizeBytes)) {
      const picked = pickGgufFile(model)
      if (Number.isFinite(picked?.size)) {
        entry.sizeBytes = picked.size
        entry.size = formatBytes(picked.size) || entry.size
      }
    }
    if (entry.contextLength == null) {
      const ctx = contextLengthOf(model)
      if (ctx != null) entry.contextLength = ctx
    }
  }))
  // Bound the wait so a slow/unreachable HF never stalls the (offline-capable)
  // catalog endpoint. Entries enrich in place, so whatever resolved within the
  // budget is already applied; the rest keep their hard-coded fields and their
  // probes keep running in the background to warm the repo cache for next time.
  if (timeoutMs > 0) {
    let timer
    const budget = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); timer.unref?.() })
    await Promise.race([work.finally(() => clearTimeout(timer)), budget])
  } else {
    await work
  }
  return catalog
}

export { applyMeasuredFit } from '../lib/huggingFace/measuredFit.js'
