/** Score Hugging Face models and rank GGUF file variants for a local memory budget. */

// Compatibility for existing catalog consumers; new metadata callers use its owner.
import { ESTABLISHED_MODEL_PUBLISHERS, localModelSafety } from '../localModelSafety.js'
import { formatBytes as formatBytesRaw } from '../fileCore.js'
import { LOCAL_LLM_CATEGORIES } from '../localLlmCatalog.js'
import { quantFromGgufFilename } from '../localLlmDisk.js'

export const CATEGORY_IDS = new Set(LOCAL_LLM_CATEGORIES.map((c) => c.id))
// Default browse phrases used when the search box is empty (and as the seed when
// a category tag is clicked with no query). The Hub `search` param is AND-across
// the space-separated tokens against the model id, so a multi-word phrase like
// 'coding coder agentic code gguf' matches ZERO repos (no id contains all five) —
// the category tab then renders blank. Keep each phrase to a single category
// keyword + 'gguf' so the default browse reliably returns the top-downloaded
// matches for that category. The user's typed query overrides these entirely.
export const CATEGORY_SEARCH = {
  // General purpose is the broad "start here" lane. Chat & voice remains a
  // narrower workflow filter in the curated catalog, but the Hub has no
  // reliable tag for that distinction, so it uses the same instruct search.
  general: 'instruct gguf',
  chat: 'instruct gguf',
  reasoning: 'reasoning gguf',
  coding: 'coder gguf',
  security: 'security gguf',
  'security-uncensored': 'uncensored gguf',
  writing: 'fiction gguf',
  vision: 'vision gguf',
  // Audio is NOT a GGUF category — the search relaxes the GGUF filter for it
  // (see `searchHuggingFaceModels`) and these terms surface generation models.
  // Curated audio suggestions lead this list, so the live phrase can stay broad.
  audio: 'music audio text-to-music text-to-audio song generation',
  embedding: 'embedding gguf',
  // 'lightweight' means small param count. The Hub AND-matches the literal
  // substring '1b' against the model id, so this surfaces the genuinely tiny
  // '-1b-' models (gemma-3-1b, llama-3.2-1b); a name token like 'small' would
  // instead surface Mistral-Small-24B, which is the opposite of lightweight.
  lightweight: '1b gguf',
  multilingual: 'multilingual gguf'
}

// Map a Hugging Face audio repo onto the PortOS music engine that can actually
// run it (server/services/pipeline/musicGen.js). Returns null when no shipped
// engine matches — the model is still DISCOVERABLE (search + "Visit") but not
// installable, because no sidecar can render it. Kept as a local heuristic
// rather than importing engine internals: the engine *runtime* knowledge lives
// in musicGen.js; this is just a repo-name → engine-id classifier.
export function inferAudioEngine(haystack) {
  if (/ace-?step/.test(haystack)) return 'acestep'
  if (/musicgen/.test(haystack)) return 'musicgen'
  if (/audioldm/.test(haystack)) return 'audioldm2'
  return null
}

const QUANT_PRIORITY = [
  'UD-Q4_K_XL',
  'UD-Q4_K_M',
  'AD-Q4_K_M',
  'Q4_K_M',
  'Q4_K_S',
  'Q4_K',
  'IQ4_NL',
  'IQ4_XS',
  'UD-IQ4_XS',
  'Q4_0',
  'Q5_K_M',
  'Q5_K_S',
  'Q5_K',
  'UD-Q6_K',
  'Q6_K',
  'UD-Q8_K_XL',
  'Q8_0',
  'BF16',
  'F16'
]

// Weights → resident RAM multiplier (KV cache + runtime overhead). Mirrors the
// client's `recommendedRamGb` (~20% overhead) so the server's "does it fit"
// verdict and the UI's per-model RAM estimate agree.
const MEMORY_OVERHEAD = 1.2

// Usable RAM for a model after reserving headroom for the OS, the GGUF KV cache
// growth, and other resident apps. On unified-memory Macs this same pool also
// backs the GPU, so we reserve generously: max(8 GB, 20% of total). Returns null
// when the caller didn't supply a system-memory figure — that disables the
// RAM-aware default pick and leaves the QUANT_PRIORITY default untouched.
export function usableMemoryBytes(systemMemoryBytes) {
  if (!Number.isFinite(systemMemoryBytes) || systemMemoryBytes <= 0) return null
  const reserve = Math.max(8 * 1024 ** 3, systemMemoryBytes * 0.2)
  return Math.max(0, systemMemoryBytes - reserve)
}

function estimatedResidentBytes(sizeBytes) {
  return Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes * MEMORY_OVERHEAD : null
}

// How comfortably a quant's estimated resident footprint fits the usable budget.
// 'unknown' when either the file size or the machine's memory is unavailable.
export function classifyFit(sizeBytes, usableBytes) {
  const resident = estimatedResidentBytes(sizeBytes)
  // null usableBytes = no system-memory data → 'unknown'. A real but tiny budget
  // (0 on a machine at/below the reserved headroom) is NOT unknown — every model
  // is 'too-large' there, which is exactly what the user should see.
  if (resident == null || usableBytes == null || !Number.isFinite(usableBytes)) return 'unknown'
  if (resident > usableBytes) return 'too-large'
  if (resident > usableBytes * 0.6) return 'tight'
  return 'comfortable'
}

export const normalizeText = (value) => String(value || '').trim()
// A Hub repo id as typed: one `owner/name`, no spaces or extra path segments.
export const REPO_ID_RE = /^[\w.-]+\/[\w.-]+$/

// Ollama installed ids are full `hf.co/<repo>:<quant>` strings — lowercase and
// drop a `:latest` tag for comparison. (LM Studio matching goes through
// lmStudioParts instead, which is quant-aware.)
function normalizeOllamaInstalled(id) {
  return normalizeText(id).toLowerCase().replace(/:latest$/, '')
}

export function repoIdOf(model) {
  return normalizeText(model?.modelId || model?.id || model?.name)
}

export function publisherOf(repoId) {
  return repoId.split('/')[0]?.toLowerCase() || ''
}

export function tagsOf(model) {
  return Array.isArray(model?.tags) ? model.tags.map((tag) => String(tag).toLowerCase()) : []
}

export function siblingsOf(model) {
  return Array.isArray(model?.siblings) ? model.siblings : []
}

// Projectors, adapter/LoRA and separately named drafter GGUFs are not
// standalone model quants — they ship alongside a model and the runtime loads
// them automatically. They must never be offered as an installable variant or
// chosen as the RAM-aware default (a projector is small, so on a tight box the
// "largest that fits" picker would otherwise land on it). Excluded here so both
// the variant list and pickGgufFile's default skip them.
const AUX_GGUF_RE = /(?:^|[/_.-])(?:mmproj|projector|lora|adapter)(?:[/_.-]|$)|(?:^|\/)(?:mtp|dspark|dflash\d*|draft)(?:[/_.-]|$)/i

function ggufFilesOf(model) {
  return siblingsOf(model)
    .map((s) => ({ name: normalizeText(s.rfilename || s.name), size: Number.isFinite(s.size) ? s.size : null }))
    .filter((file) => /\.gguf$/i.test(file.name) && !AUX_GGUF_RE.test(file.name))
}

export function hasGgufSignal(model) {
  const repoId = repoIdOf(model).toLowerCase()
  const tags = tagsOf(model)
  const knownGguf = siblingsOf(model).some(s => /\.gguf$/i.test(normalizeText(s.rfilename || s.name)))
  return knownGguf ? ggufFilesOf(model).length > 0 : repoId.includes('gguf') || tags.includes('gguf')
}

// Custom file names do not imply an Ollama/LM Studio quant tag. Expose those
// names and sizes as file references instead of guessing unsupported install IDs.
export function customGgufFileChoices(model) {
  const files = ggufFilesOf(model)
  if (!files.length || files.some(file => quantFromGgufFilename(file.name))) return []
  return files.map(({ name, size }) => ({ name, sizeBytes: size, size: formatBytes(size) }))
}

export function pickGgufFile(model) {
  const files = ggufFilesOf(model)
  if (files.length === 0) return null
  const ranked = files
    .map((file) => {
      const quant = quantFromGgufFilename(file.name)
      const priority = quant ? QUANT_PRIORITY.findIndex((q) => q.toLowerCase() === quant.toLowerCase()) : -1
      return { ...file, quant, priority: priority === -1 ? 999 : priority }
    })
    .sort((a, b) => a.priority - b.priority || (a.size || Number.MAX_SAFE_INTEGER) - (b.size || Number.MAX_SAFE_INTEGER))
  const picked = ranked[0]
  // A repo whose builds all use a non-standard scheme (`…-AVQ2.gguf`) parses to no
  // quant, so the install id is the bare repo and the BACKEND decides which build
  // to pull. With several such files the pick above is arbitrary (all tie at 999,
  // so size-ascending wins) — advertising its size would promise "8.4 GB · fits
  // comfortably" for an install that may fetch a much larger build. Drop the size
  // so the card reports an unknown fit instead. A single-GGUF repo is unambiguous.
  return !picked.quant && ranked.length > 1 ? { ...picked, size: null } : picked
}

// Delegates formatting to the shared fileUtils.formatBytes, but returns `null`
// (not the shared helper's "0 B") for unknown/zero sizes so callers can fall
// back to a quant/label string via `formatBytes(x) || fallback`.
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return null
  return formatBytesRaw(bytes)
}

export function extractParams(repoId) {
  const match = repoId.match(/(\d+(?:\.\d+)?)\s*b(?:[-_ ]?a(\d+)b)?/i)
  if (!match) return null
  return match[2] ? `${match[1]}B / ${match[2]}B active` : `${match[1]}B`
}

// Detect an audio/music GENERATION model from its pipeline tag / tags / repo.
// Anchored on Hugging Face pipeline-tag tokens (hyphenated) and known generator
// families so a chat model that merely mentions "audio" isn't miscategorised in
// the auto-classify ('all') path.
const AUDIO_RE = /(text-to-audio|text-to-music|text-to-speech|audio-to-audio|automatic-speech-recognition|musicgen|audioldm|stable-audio|ace-?step|magenta|\bbark\b|\bxtts\b)/

// Does this model actually look like an audio/music model? The audio category
// relaxes the GGUF filter, so without this predicate a non-audio query (e.g.
// "llama") would return unrelated models that `toResult` then mislabels as audio
// (requestedCategory short-circuits classifyModel). This keeps the Audio & Music
// results constrained to genuine audio models while still not requiring GGUF.
export function hasAudioSignal(model) {
  const haystack = `${repoIdOf(model)} ${tagsOf(model).join(' ')} ${model?.pipeline_tag || ''}`.toLowerCase()
  return AUDIO_RE.test(haystack)
}

export function classifyModel(model, requestedCategory) {
  if (localModelSafety(repoIdOf(model), tagsOf(model)).reducedSafeguards) return 'security-uncensored'
  if (CATEGORY_IDS.has(requestedCategory) && !['all', 'security-uncensored'].includes(requestedCategory)) return requestedCategory
  const haystack = `${repoIdOf(model)} ${(tagsOf(model) || []).join(' ')} ${model?.pipeline_tag || ''}`.toLowerCase()
  if (AUDIO_RE.test(haystack)) return 'audio'
  if (/(embed|sentence-transformers|feature-extraction)/.test(haystack)) return 'embedding'
  if (/(vision|vl|llava|image-text|multimodal|mmproj)/.test(haystack)) return 'vision'
  if (/(code|coder|coding|devstral|starcoder|deepseek-coder|repo)/.test(haystack)) return 'coding'
  if (/(reason|thinking|r1|qwq)/.test(haystack)) return 'reasoning'
  if (/(1b|2b|3b|4b|small|mini|tiny|smol)/.test(haystack)) return 'lightweight'
  if (/(multilingual|qwen|aya|bloom|command-r)/.test(haystack)) return 'multilingual'
  return 'general'
}

export function capabilitiesFor(model, category) {
  const tags = tagsOf(model)
  const caps = new Set()
  // Audio generators don't "chat" — they render audio, so they get only the
  // `audio` capability badge (no chat/tools).
  if (category === 'audio') return ['audio']
  if (category !== 'embedding') caps.add('chat')
  if (category === 'coding') caps.add('code')
  if (category === 'reasoning') caps.add('reasoning')
  if (category === 'vision') caps.add('vision')
  if (category === 'embedding') caps.add('embeddings')
  if (tags.includes('tools') || tags.includes('tool-calling') || /tool/i.test(repoIdOf(model))) caps.add('tools')
  return [...caps]
}

export function licenseOf(model) {
  const cardLicense = normalizeText(model?.cardData?.license || model?.license)
  if (cardLicense) return cardLicense
  const tag = tagsOf(model).find((t) => t.startsWith('license:'))
  return tag ? tag.replace(/^license:/, '') : null
}

export function scoreModel(model, category, file) {
  const repoId = repoIdOf(model)
  const publisher = publisherOf(repoId)
  const tags = tagsOf(model)
  const downloads = Number(model?.downloads || 0)
  const likes = Number(model?.likes || 0)
  const updatedAt = Date.parse(model?.lastModified || model?.last_modified || model?.updatedAt || '')
  const daysOld = Number.isFinite(updatedAt) ? (Date.now() - updatedAt) / 86_400_000 : null
  const categoryText = `${repoId} ${tags.join(' ')} ${model?.pipeline_tag || ''}`.toLowerCase()

  let score = 0
  // Downloads and recency are the two factors the user cares about most, so they
  // dominate the blend. Downloads: a heavier log weight (a 1M-download model beats
  // a trusted-publisher 1K-download one). Recency: graduated, not a single 180-day
  // step — a model updated this week clearly outranks one from months/years ago,
  // and a stale model is actively demoted. (The Hub query already sorts by
  // downloads; this re-asserts both factors after the trust/format bonuses.)
  score += Math.log10(downloads + 1) * 18
  score += Math.log10(likes + 1) * 8
  if (daysOld != null) {
    if (daysOld <= 14) score += 26
    else if (daysOld <= 45) score += 20
    else if (daysOld <= 120) score += 12
    else if (daysOld <= 270) score += 5
    else if (daysOld <= 540) score -= 4
    else score -= 14
  }
  if (ESTABLISHED_MODEL_PUBLISHERS.has(publisher)) score += 22
  if (file) score += 18
  if (/gguf/i.test(repoId) || tags.includes('gguf')) score += 10
  if (category !== 'general' && CATEGORY_SEARCH[category]?.split(/\s+/).some((term) => categoryText.includes(term))) score += 12
  if (licenseOf(model)) score += 4
  if (/(uncensored|abliterated|nsfw)/i.test(repoId)) score -= 12
  return Math.round(score)
}

export function displayName(repoId) {
  return repoId.split('/').pop().replace(/[-_]?gguf$/i, '').replace(/[-_]+/g, ' ').trim() || repoId
}

// Backend-specific pull/download id for a chosen quant.
//   ollama   → `hf.co/<repo>:<quant>` (Ollama resolves a single-file GGUF; it
//              CANNOT pull multi-part shards — see ollama/ollama#5245)
//   lmstudio → `<repo>@<quant>` (the `lms get <repo>@<quant>` syntax)
// A null quant falls back to the bare repo so the backend picks its own default.
function variantInstallId(backend, repoId, quant) {
  if (backend === 'lmstudio') return quant ? `${repoId}@${quant}` : repoId
  return `hf.co/${repoId}${quant ? `:${quant}` : ''}`
}

export function installIdForBackend(backend, repoId, file) {
  // The default result keeps LM Studio's bare-repo id (LM Studio resolves a
  // recommended quant itself); the quant only enters the id when a specific
  // variant is selected or the RAM-aware default re-pick applies one.
  if (backend === 'lmstudio') return repoId
  return variantInstallId('ollama', repoId, file?.quant)
}

// Every installable GGUF quant in a repo, deduped by quant (multi-part shards
// summed), sorted by size DESC (≈ fidelity DESC) so the picker lists the
// highest-quality build first. Files whose quant can't be parsed are skipped —
// they have no `:quant`/`@quant` tag a backend can pull. `usableBytes` annotates
// each variant with a fit verdict for the UI (null → 'unknown').
// Collapse a multi-part shard filename to a key shared by its set
// (`…-00001-of-00002.gguf` → `…-of-00002`); standalone files key to themselves.
// Only files with the same key are one installable unit whose sizes sum.
function shardSetKey(filename) {
  const m = normalizeText(filename).match(/^(.*)-\d{5}-of-(\d{5})\.gguf$/i)
  return m ? `${m[1]}-of-${m[2]}` : filename
}

// A shard-set key (from a `…-NNNNN-of-MMMMM.gguf` file) ends in `-of-MMMMM` with
// no `.gguf` suffix; a standalone key is the full filename (`.gguf` and all). So
// the trailing `-of-#####` (anchored, no extension) is unambiguous.
function isShardedKey(key) {
  return /-of-\d{5}$/i.test(key)
}

// Why Ollama can't install a sharded quant — surfaced on the variant so the UI
// can disable Install with an actionable reason instead of letting the user hit
// Ollama's raw 400. LM Studio loads sharded GGUFs natively, so it's unaffected.
const OLLAMA_SHARDED_REASON =
  'Ollama cannot install multi-part (sharded) GGUFs (ollama/ollama#5245). ' +
  'Pick a smaller single-file quant, or install this build on LM Studio.'

export function buildVariants(model, backend, usableBytes) {
  const repoId = repoIdOf(model)
  // quant → (shard-set/standalone key → summed size). Backends install by quant
  // tag (`:Q4_K_M` / `@Q4_K_M`), so one variant per quant — but the size is the
  // largest single installable unit, not the sum across unrelated same-quant
  // files (two standalone Q4_K_M builds must not read as one double-size variant).
  const groups = new Map()
  for (const file of ggufFilesOf(model)) {
    const quant = quantFromGgufFilename(file.name)
    if (!quant) continue
    const units = groups.get(quant) || new Map()
    const key = shardSetKey(file.name)
    units.set(key, (units.get(key) || 0) + (Number.isFinite(file.size) ? file.size : 0))
    groups.set(quant, units)
  }
  return [...groups.entries()]
    .map(([quant, units]) => {
      // The installable unit is the largest shard-set/standalone group; whether
      // THAT unit is sharded decides Ollama-compatibility (a quant may have both
      // a sharded build and a standalone one — the standalone wins on size ties
      // only if larger, but the unit we'd actually pull is the one we measure).
      let chosenKey = null
      let largestUnit = 0
      for (const [key, size] of units) {
        if (size >= largestUnit) { largestUnit = size; chosenKey = key }
      }
      const sizeBytes = largestUnit > 0 ? largestUnit : null
      // A quant tag can resolve to a sharded build even when an equally sized
      // alternative standalone file exists in another folder. Do not promise an
      // Ollama install for the ambiguous tag.
      const sharded = chosenKey ? isShardedKey(chosenKey) || (backend === 'ollama' && [...units.keys()].some(isShardedKey)) : false
      const variant = {
        quant,
        format: 'gguf',
        installId: variantInstallId(backend, repoId, quant),
        sizeBytes,
        size: formatBytes(sizeBytes) || quant,
        fit: classifyFit(sizeBytes, usableBytes),
        sharded
      }
      // Ollama can't pull shards; mark the variant so the picker disables Install
      // and the RAM-aware default skips it. LM Studio handles shards, so no flag.
      if (sharded && backend === 'ollama') {
        variant.unsupported = 'sharded'
        variant.unsupportedReason = OLLAMA_SHARDED_REASON
      }
      return variant
    })
    .sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0))
}

// RAM is an eligibility estimate, not a throughput or accuracy ranking.
// Default to a balanced quant among the known fitting choices; honor a
// curator's explicit quant when it fits. Keep higher-precision alternatives
// visible for deliberate quality testing. If none fit, surface the smallest
// with its too-large warning. Unknown sizes retain the existing fallback.
export function pickVariantForBudget(variants, usableBytes, preferredQuant) {
  const sized = variants.filter((v) => Number.isFinite(v.sizeBytes) && v.sizeBytes > 0)
  if (sized.length === 0) return null
  const fitting = sized.filter((v) => estimatedResidentBytes(v.sizeBytes) <= usableBytes)
  if (fitting.length === 0) return sized[sized.length - 1]
  const preferred = fitting.find((v) => preferredQuant && v.quant?.toLowerCase() === preferredQuant.toLowerCase())
  return preferred || preferredQuantVariant(fitting)
}

// The QUANT_PRIORITY-preferred variant — the sensible default when no RAM budget
// applies and no curator-chosen quant matches (e.g. a curated LM Studio entry
// whose blobs come back without sizes). Picks a balanced Q4-ish build rather than
// the size-desc `variants[0]`, which (sizeless ⇒ stable sort ⇒ HF file order)
// could wrongly default a small machine to a BF16/Q8 build.
export function preferredQuantVariant(variants) {
  const rank = (q) => {
    const i = QUANT_PRIORITY.findIndex((p) => p.toLowerCase() === String(q).toLowerCase())
    return i === -1 ? QUANT_PRIORITY.length : i
  }
  return [...variants].sort((a, b) => rank(a.quant) - rank(b.quant))[0]
}

// Promote a chosen variant onto the result's primary fields so the default card
// reflects it (quant/size/installed). `rewriteInstallId` controls whether the
// result's `id` becomes the variant's install id: true for live HF results (their
// id IS the install id), false for curated entries — those keep their stable
// catalog id (other consumers, e.g. the playground, match installed models on it),
// and the UI selects the recommended variant via its `recommended` flag instead.
// Only overwrite the size when the variant actually has one — otherwise keep the
// result's existing size (a curated hard-coded estimate) rather than a bare label.
export function applyVariant(result, variant, rewriteInstallId) {
  if (rewriteInstallId) result.id = variant.installId
  result.quant = variant.quant
  result.installed = variant.installed
  if (Number.isFinite(variant.sizeBytes)) {
    result.sizeBytes = variant.sizeBytes
    result.size = variant.size
  }
}

// Parse an LM Studio identifier into its repo base + quant for quant-aware
// install matching. Installed ids arrive as `<id>@<quant>` (the route appends
// LM Studio's reported quantization) and variant ids as `<repo>@<quant>`; both
// reduce to the last path segment minus the `-gguf` suffix.
export function lmStudioParts(id) {
  const raw = normalizeText(id).toLowerCase().replace(/:latest$/, '')
  const seg = raw.split('/').pop()
  const at = seg.indexOf('@')
  const base = (at >= 0 ? seg.slice(0, at) : seg).replace(/[-.]gguf$/i, '')
  const quant = at >= 0 ? seg.slice(at + 1) : ''
  return { base, quant }
}

// Is a specific backend install id present among the installed ids? Ollama tracks
// each `hf.co/<repo>:<quant>` as its own model, so the match is quant-precise.
// LM Studio matches on the repo base plus a quant match — but repo-level fallback
// applies when EITHER side lacks a quant: an installed entry without one (LM Studio
// reported no `quantization`) OR a target without one. The target-side fallback is
// what an MLX repo needs — its install id is the bare repo (the quant is baked into
// the repo name, e.g. `mlx-community/Foo-4bit`), so it must still match an installed
// `mlx-community/Foo-4bit@4bit`. GGUF variants always carry a quant, so this never
// loosens per-quant GGUF matching; it only adds the missing repo-level case.
export function installIdInstalled(backend, installId, installedIds) {
  if (backend === 'ollama') {
    const target = normalizeOllamaInstalled(installId)
    return installedIds.some((id) => normalizeOllamaInstalled(id) === target)
  }
  const v = lmStudioParts(installId)
  return installedIds.some((id) => {
    const e = lmStudioParts(id)
    return e.base === v.base && (e.quant === '' || v.quant === '' || e.quant === v.quant)
  })
}

export function isInstalled(backend, result, installedIds) {
  return installIdInstalled(backend, result.id, installedIds)
}
