/** Shape Hugging Face model metadata and apply selected GGUF, MLX and audio variants. */

import { localModelSafety } from '../localModelSafety.js'
import {
  siblingsOf,
  normalizeText,
  repoIdOf,
  tagsOf,
  publisherOf,
  classifyModel,
  displayName,
  extractParams,
  capabilitiesFor,
  licenseOf,
  scoreModel,
  installIdInstalled,
  pickGgufFile,
  installIdForBackend,
  inferAudioEngine,
  formatBytes,
  isInstalled,
  pickVariantForBudget,
  preferredQuantVariant,
  applyVariant,
  buildVariants,
  classifyFit,
} from './scoring.js';

// ---- MLX (Apple Silicon) ----------------------------------------------------
// MLX is Apple's native ML format. It ships sharded `.safetensors` + a config
// (no single GGUF). Live Hub discovery remains LM Studio-only: `lms get <repo>`
// understands an arbitrary result, whereas Ollama requires a supported local
// Safetensors import and a deliberate local model name. Curated Ollama imports
// are declared in localLlmCatalog.js instead of making every search result look
// one-click compatible.
// The Hub sends false, true, or the auto/manual access-review modes.
export const isGatedRepo = (model) => model?.gated === true || model?.gated === 'auto' || model?.gated === 'manual';
export const gatedModeOf = (model) => (
  model?.gated === 'manual' ? 'manual' : model?.gated === 'auto' ? 'auto' : null
);

const MLX_PUBLISHER = 'mlx-community'
const SAFETENSORS_RE = /\.safetensors$/i

function safetensorsFilesOf(model) {
  return siblingsOf(model)
    .map((s) => ({ name: normalizeText(s.rfilename || s.name), size: Number.isFinite(s.size) ? s.size : null }))
    .filter((file) => SAFETENSORS_RE.test(file.name))
}

// Sum the safetensors shards — an MLX repo's resident footprint ≈ the weight
// total (same overhead heuristic as GGUF; MEMORY_OVERHEAD covers the KV cache).
function sumSafetensorsBytes(model) {
  const total = safetensorsFilesOf(model).filter((file) => !file.name.includes('/')).reduce((sum, f) => sum + (f.size || 0), 0)
  return total > 0 ? total : null
}

// MLX quant from the repo-name suffix. mlx-community encodes the quant in the
// REPO name (one quant per repo), not per-file: `Qwen2.5-7B-Instruct-4bit`,
// `-8bit`, `-6bit`, `-3bit`, `-bf16`, `-fp16`, sometimes a trailing method tag
// (`-4bit-DWQ`). Null when unparseable (the bare repo still installs — LM Studio
// resolves it — but no quant label is shown).
function mlxQuantFromRepo(repoId) {
  const name = String(repoId).split('/').pop() || ''
  const m = name.match(/(?:^|[-_])(\d{1,2}bit|bf16|fp16|fp32|f16|f32)(?:[-_](?:dwq|hi|lo|mixed[a-z0-9_]*))?$/i)
  return m ? m[1].toLowerCase() : null
}

export function hasMlxSignal(model) {
  const repoId = repoIdOf(model)
  const hasSafetensors = siblingsOf(model).some((s) => SAFETENSORS_RE.test(normalizeText(s.rfilename || s.name)))
  return (tagsOf(model).includes('mlx') || repoId.toLowerCase().includes('mlx') || publisherOf(repoId) === MLX_PUBLISHER)
    && hasSafetensors
}

// Speculative-decoding drafter checkpoints (MTP heads, DFlash/DFlash2 block
// drafters) are auxiliary weights, not standalone chat models: the drafter for
// a 27B target is ~2B of sidecar that only produces text once an engine pairs
// it with that target. PortOS orchestrates Ollama and LM Studio and does not
// own that pairing, so installing one hands the user a model
// that cannot chat.
//
// `draft-model` / `drafter` is the publisher's own declaration that a repo is
// non-standalone, and it is the only signal precise enough for the GGUF long
// tail. Looser ones do not survive contact with real repos: an `mtp` or
// `speculative-decoding` TAG also sits on complete models that merely preserve
// their built-in MTP head (`unsloth/Qwen3.6-27B-MTP-GGUF`), so matching those
// would hide mainstream one-click installs — a worse failure than this one.
const DRAFTER_TAGS = new Set(['draft-model', 'drafter'])

export function hasDrafterTag(model) {
  return tagsOf(model).some((tag) => DRAFTER_TAGS.has(tag))
}

// The MLX branch additionally matches the repo NAME. That space is curated
// (mlx-community and Apple-Silicon republishers), where a `-MTP-`/`-DFlash-`
// suffix reliably marks a sidecar — unlike the GGUF long tail above. `dflash`
// joins the pre-existing `mtp`/`drafter` tokens because DFlash drafters ship as
// MLX safetensors too (`jfan/Qwen3.8-27B-heretic-dflash`), and `\d*` covers the
// DFlash2 generation. `dspark` is the same sidecar class from DeepSeek's
// drafter family — `mlx-community/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-DSpark-bf16`
// declares `mlx` + `dspark` + `speculative-decoding` but no `draft-model` tag, so
// the tag predicate alone would offer a 30B target's drafter as a one-click
// install.
const MLX_DRAFTER_NAME_RE = /(?:^|[/_-])(?:mtp|dflash\d*|dspark|drafter)(?:[/_\-.]|$)/i

export function isMlxDrafter(model) {
  return hasDrafterTag(model) || MLX_DRAFTER_NAME_RE.test(repoIdOf(model))
}

// Build an MLX search result. Same shape as a GGUF result with `format: 'mlx'`,
// a single variant (the repo's quant), and the LM Studio bare-repo install id.
// Sizes/variant fit are backfilled in enrichWithSizes from `?blobs=true`.
export function toMlxResult(model, requestedCategory, installedIds) {
  const repoId = repoIdOf(model)
  if (!repoId || !repoId.includes('/')) return null
  const category = classifyModel(model, requestedCategory)
  const quant = mlxQuantFromRepo(repoId)
  const result = {
    id: repoId, // `lms get <repo>` — the repo IS the quant for mlx-community
    key: repoId,
    name: displayName(repoId),
    category,
    params: extractParams(repoId) || 'MLX',
    size: quant ? quant.toUpperCase() : 'MLX',
    family: repoId.split('/').pop().split(/[-_]/)[0]?.toLowerCase() || 'huggingface',
    description: model?.cardData?.summary || model?.cardData?.description
      || 'Apple MLX model — installs via LM Studio on Apple Silicon.',
    capabilities: capabilitiesFor(model, category),
    installed: false,
    source: 'huggingface',
    format: 'mlx',
    ...localModelSafety(repoId, tagsOf(model)),
    repository: repoId,
    gated: isGatedRepo(model),
    gatedMode: gatedModeOf(model),
    publisher: publisherOf(repoId),
    downloads: Number(model?.downloads || 0),
    likes: Number(model?.likes || 0),
    sizeBytes: null,
    contextLength: null,
    createdAt: model?.createdAt || model?.created_at || null,
    updatedAt: model?.lastModified || model?.last_modified || model?.updatedAt || null,
    license: licenseOf(model),
    quant,
    score: scoreModel(model, category, null),
    installable: true
  }
  result.installed = installIdInstalled('lmstudio', repoId, installedIds)
  return result
}

export function toResult(model, backend, requestedCategory, installedIds, installedAudioRepos, engineHostsCustomRepo) {
  const repoId = repoIdOf(model)
  if (!repoId || !repoId.includes('/')) return null
  const category = classifyModel(model, requestedCategory)
  const isAudio = category === 'audio'
  // Audio generators are not GGUF — skip the GGUF file picker entirely so a
  // non-GGUF repo doesn't surface a bogus "GGUF" size or an `hf.co/...:quant`
  // Ollama install id it can never honour.
  const file = isAudio ? null : pickGgufFile(model)
  const score = scoreModel(model, category, file)
  // For audio the `id` is just the repo id (the React key + the value the audio
  // installer routes to the music registry); for GGUF chat models it's the
  // backend-specific pull/download id.
  const id = isAudio ? repoId : installIdForBackend(backend, repoId, file)
  const audioEngine = isAudio
    ? inferAudioEngine(`${repoId} ${tagsOf(model).join(' ')} ${model?.pipeline_tag || ''}`.toLowerCase())
    : null
  const result = {
    id,
    key: repoId,
    name: displayName(repoId),
    category,
    params: extractParams(repoId) || (isAudio ? 'Audio' : 'HF'),
    size: formatBytes(file?.size) || (isAudio ? 'HF model' : (file?.quant || 'GGUF')),
    family: repoId.split('/').pop().split(/[-_]/)[0]?.toLowerCase() || 'huggingface',
    description: model?.cardData?.summary || model?.cardData?.description
      || (isAudio ? 'Community Hugging Face audio model.' : 'Community Hugging Face GGUF model.'),
    capabilities: capabilitiesFor(model, category),
    installed: false,
    source: 'huggingface',
    // Format discriminator for the UI badge: GGUF chat models vs. (separately
    // queried) MLX. Audio repos are neither, so they stay null.
    format: isAudio ? null : 'gguf',
    ...localModelSafety(repoId, tagsOf(model)),
    repository: repoId,
    gated: isGatedRepo(model),
    gatedMode: gatedModeOf(model),
    publisher: publisherOf(repoId),
    downloads: Number(model?.downloads || 0),
    likes: Number(model?.likes || 0),
    sizeBytes: Number.isFinite(file?.size) ? file.size : null,
    // Native context window (tokens). The search endpoint omits the GGUF
    // metadata block, so this is backfilled from the per-repo `?blobs=true`
    // record in enrichWithSizes; stays null for audio repos (no `gguf` field).
    contextLength: null,
    createdAt: model?.createdAt || model?.created_at || null,
    updatedAt: model?.lastModified || model?.last_modified || model?.updatedAt || null,
    license: licenseOf(model),
    quant: file?.quant || null,
    score
  }
  if (isAudio) {
    // Engine the model maps to (or null) + whether the installer can host it.
    // A null engine or a fixed-checkpoint engine (ACE-Step) is Visit-only.
    result.engine = audioEngine
    result.installable = Boolean(audioEngine) && engineHostsCustomRepo(audioEngine)
    result.installed = installedAudioRepos.has(repoId.toLowerCase())
  } else {
    result.installable = true
    result.installed = isInstalled(backend, result, installedIds)
  }
  return result
}

// Total resident size of an audio repo's weight files — audio generators ship
// `.safetensors`/`.ckpt`/`.bin` weights rather than a single GGUF, so the quant
// picker doesn't apply; sum the weight siblings instead.
const WEIGHT_FILE_RE = /\.(safetensors|ckpt|bin|pt|pth|onnx|gguf)$/i
export function sumWeightBytes(model) {
  const total = siblingsOf(model)
    .filter((s) => WEIGHT_FILE_RE.test(normalizeText(s.rfilename || s.name)))
    .reduce((sum, s) => sum + (Number.isFinite(s.size) ? s.size : 0), 0)
  return total > 0 ? total : null
}

// Native context window (tokens) for a GGUF repo. HF surfaces it under
// `gguf.context_length` on the per-repo record (the search listing omits the
// whole `gguf` block). Returns null for non-GGUF/audio repos or when absent.
export function contextLengthOf(model) {
  const n = Number(model?.gguf?.context_length)
  return Number.isFinite(n) && n > 0 ? n : null
}

// Build the per-quant GGUF variant list onto `result` from a fetched repo record
// and mark the RAM-aware (or QUANT_PRIORITY) default. Shared by the live HF search
// and the curated-catalog enrichment so both cards behave the same. Returns true
// when variants were applied, false when the repo has no parseable GGUF quant
// (e.g. an MLX-only repo) so the caller can leave it as-is.
//
// `rewriteInstallId`: live HF results adopt the chosen variant's id as their own
// (their id IS the install id); curated entries keep their stable catalog id (so
// other consumers — the playground — still match installed models on it) and the
// UI picks the chosen variant via its `recommended` flag.
// Pick the default variant, flag it `recommended`, and promote it onto `result` —
// the shared tail of every variant path (GGUF files + Ollama registry tags), which
// differ only in how they build the size-desc `variants` list and set `installed`.
// Prefer the fitting, balanced or curator-pinned pick; otherwise preserve the
// existing quant or fall back to the QUANT_PRIORITY-preferred variant.
// `usableBytes != null` (not truthiness): 0 is a real budget on a tiny machine —
// pick the smallest (all flagged too-large) rather than falling through as if
// memory were unknown.
export function applyChosenVariant(result, variants, { usableBytes, rewriteInstallId }) {
  // The default must be something the backend can actually install — never land
  // the RAM-aware/QUANT_PRIORITY pick on an Ollama-unsupported (sharded) variant.
  // Pick from the installable subset; only if EVERY variant is unsupported (a
  // repo that ships nothing but shards) fall back to the full list so the card
  // still has a coherent default (Install stays disabled per-variant downstream).
  const installable = variants.filter((v) => !v.unsupported)
  const pool = installable.length > 0 ? installable : variants
  const chosen = (usableBytes != null ? pickVariantForBudget(pool, usableBytes, rewriteInstallId ? null : result.quant) : null)
    || pool.find((v) => v.quant && v.quant === result.quant)
    || preferredQuantVariant(pool)
  // Flag by identity (robust whether or not the id is rewritten) so the controlled
  // <select> and the recommended marker always agree on the chosen variant.
  for (const v of variants) v.recommended = v === chosen
  applyVariant(result, chosen, rewriteInstallId)
  result.variants = variants
}

export function applyGgufVariants(result, model, { backend, usableBytes, installedIds, rewriteInstallId = true }) {
  const variants = buildVariants(model, backend, usableBytes)
  if (variants.length === 0) return false
  // Per-quant installed state — Ollama tracks each quant separately, so the card
  // must gate Install on the *selected* variant, not one repo-wide flag.
  for (const v of variants) v.installed = installIdInstalled(backend, v.installId, installedIds)
  applyChosenVariant(result, variants, { usableBytes, rewriteInstallId })
  return true
}

// MLX repos encode one quantization in the repository name and ship sharded
// safetensors rather than a per-file GGUF picker. Keep the single-variant shape
// shared by live Hugging Face results and curated catalog entries so both paths
// use the same size, fit, and installed-state contract.
export function applyMlxVariant(result, model, { backend, usableBytes, installedIds }) {
  const bytes = sumSafetensorsBytes(model)
  if (Number.isFinite(bytes)) {
    result.sizeBytes = bytes
    result.size = formatBytes(bytes) || result.size
  }
  const quant = result.quant || mlxQuantFromRepo(result.repository || result.id)
  if (result.quant == null && quant) result.quant = quant
  const variant = {
    quant: quant || 'mlx',
    format: 'mlx',
    installId: result.id, // bare repo — the repo name encodes the MLX quant
    sizeBytes: Number.isFinite(result.sizeBytes) ? result.sizeBytes : null,
    size: formatBytes(result.sizeBytes) || result.size || (quant ? quant.toUpperCase() : 'MLX'),
    fit: classifyFit(result.sizeBytes, usableBytes),
    installed: installIdInstalled(backend, result.id, installedIds),
    recommended: true
  }
  result.format = 'mlx'
  result.variants = [variant]
  result.installed = variant.installed
}
