// Curated cross-backend catalog of popular local LLMs.
//
// Curated cross-backend (Ollama↔LM Studio) local-LLM catalog + install-id mapping for the migrate
// flow. Pure.
//
// PortOS supports two local-LLM backends — Ollama (content-addressed blob
// store) and LM Studio (plain GGUF files). Their model identifiers differ
// (`llama3.2` vs `lmstudio-community/Llama-3.2-3B-Instruct-GGUF`). The GGUF
// weights themselves ARE portable; only the on-disk layout differs, so the
// migrate flow copies the weights across locally when it can (see
// `localLlmDisk.js`) and re-pulls the equivalent only when it can't. This
// catalog is the mapping table that makes both the in-UI install picker and
// the migrate re-pull fallback work without guessing: each entry carries the
// canonical id for whichever backend(s) ship a well-known build of that model.
//
// This module is pure (no I/O, no network) so it can be unit-tested and
// imported anywhere. The installed-state overlay is applied by the caller
// (server/services/localLlm.js) which knows what's actually on disk.

import { localModelSafety } from './localModelSafety.js';
import { hardwareRequirementsForLocalLlm } from './systemCapabilities.js';

import { BACKENDS, INKLING_OLLAMA_SHARED_TAGS, LOCAL_LLM_CATALOG, RETIRED_MODEL_MAPPINGS } from './localLlmCatalogData.js';
export { BACKENDS, LOCAL_LLM_CATALOG, LOCAL_LLM_CATEGORIES, RETIRED_MODEL_MAPPINGS } from './localLlmCatalogData.js';

export const isBackend = (b) => BACKENDS.includes(b);

// Strip only the implicit `:latest` tag (`llama3.2:latest` → `llama3.2`) and
// lowercase. Meaningful tags (`gpt-oss:20b`, `qwen2.5:7b`) are preserved so a
// `7b` build can't normalize onto — and be mistaken for — a `20b` catalog entry.
const normalizeOllamaId = (id) =>
  String(id || '').trim().toLowerCase().replace(/:latest$/, '');

// Reduce an LM Studio / HuggingFace id to a comparable stem:
// `lmstudio-community/Llama-3.2-3B-Instruct-GGUF` → `llama-3.2-3b-instruct`.
const normalizeLmStudioId = (id) => String(id || '')
  .split('/').pop()
  .trim()
  .toLowerCase()
  .replace(/[-.]gguf$/i, '');

/**
 * Reduce an install id to the stem this backend compares by. Exported because
 * matching "is this pulled model that catalog entry?" must use the SAME
 * normalization the catalog itself does; a second, looser copy is how a 7b
 * build gets mistaken for a 20b entry.
 */
export const normalizeBackendModelId = (backend, id) =>
  backend === 'ollama' ? normalizeOllamaId(id) : normalizeLmStudioId(id);

const normalizeFor = normalizeBackendModelId;

const matchesOllamaAliasIdentity = (entry, installed) => installed && Object.entries(entry.ollamaAliasIdentity)
  .every(([key, value]) => installed[key] === value);

/**
 * Every install id one catalog entry is recognized by on `backend` — the
 * current one plus the aliases a publisher retired. Family-level benchmark
 * lookups can include shared tags; installed builds require runtime metadata.
 */
export const entryIdsForBackend = (entry, backend, { installed, includeSharedTags = false } = {}) => [
  entry[backend],
  ...(Array.isArray(entry[`${backend}Aliases`]) ? entry[`${backend}Aliases`] : []),
  ...(backend === 'ollama' && entry.ollamaSharedTags && (includeSharedTags || matchesOllamaAliasIdentity(entry, installed))
    ? entry.ollamaSharedTags : [])
].filter(Boolean);

const entryMatchesBackendId = (entry, backend, normalizedId, options) =>
  entryIdsForBackend(entry, backend, options).some((id) => normalizeFor(backend, id) === normalizedId);

export const isInklingSharedOllamaTag = (id) => INKLING_OLLAMA_SHARED_TAGS.includes(normalizeOllamaId(id));

const SIZE_UNIT_BYTES = { KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };

/** Parse a catalog `size` string ('4.9 GB', '301 MB') to bytes; 0 if unparseable. */
const parseCatalogSizeBytes = (size) => {
  const match = /^([\d.]+)\s*(KB|MB|GB|TB)$/i.exec(String(size || '').trim());
  if (!match) return 0;
  return Math.round(Number(match[1]) * SIZE_UNIT_BYTES[match[2].toUpperCase()]);
};

/**
 * Bytes for a curated catalog entry's advertised download size, resolved by
 * the backend-specific install id (matched the same alias-aware way
 * `getOllamaImportSpec`/`getCatalog` match ids). 0 for an unrecognized id or
 * an entry whose `size` string doesn't parse — the disk preflight already
 * treats 0 as "unknown, never refuse," so a miss here fails open rather than
 * blocking an install PortOS just can't size.
 */
export function catalogSizeBytes(backend, modelId) {
  if (!isBackend(backend)) return 0;
  const normalizedId = normalizeFor(backend, modelId);
  const entry = LOCAL_LLM_CATALOG.find((candidate) => (
    candidate[backend] && entryMatchesBackendId(candidate, backend, normalizedId)
  ));
  return entry ? parseCatalogSizeBytes(entry.size) : 0;
}

/**
 * Return the trusted local-Safetensors import recipe for a curated Ollama id.
 * Unknown/free-text ids return null and continue through the normal pull path.
 */
export function getOllamaImportSpec(modelId) {
  const normalizedId = normalizeOllamaId(modelId);
  const entry = LOCAL_LLM_CATALOG.find((candidate) => (
    candidate.ollamaImport && entryMatchesBackendId(candidate, 'ollama', normalizedId)
  ));
  return entry ? { modelId: entry.ollama, ...entry.ollamaImport } : null;
}

// Keep candidates in catalog order so normalized collisions resolve exactly
// as getCatalog(...).find did. Shared Ollama tags require runtime identity.
const installedCatalogIndex = new Map(BACKENDS.map((backend) => {
  const byId = new Map();
  for (const entry of LOCAL_LLM_CATALOG) {
    if (!entry[backend]) continue;
    const directIds = new Set(entryIdsForBackend(entry, backend).map((id) => normalizeFor(backend, id)));
    const sharedIds = backend === 'ollama' ? entry.ollamaSharedTags ?? [] : [];
    const ids = new Set([...directIds, ...sharedIds.map(normalizeOllamaId)]);
    for (const id of ids) {
      const candidates = byId.get(id) ?? [];
      candidates.push({ entry, shared: !directIds.has(id) });
      byId.set(id, candidates);
    }
  }
  return [backend, byId];
}));

// The Hugging Face repo backing a curated install id, or null for a bare Ollama
// registry name. LM Studio curated ids ARE HF repos (`publisher/Repo-GGUF`);
// Ollama ids are HF-backed only when prefixed `hf.co/`. Bare Ollama names
// (`llama3.2`, `gemma3:4b`) pull from Ollama's own registry.
export function catalogRepoForBackend(backend, id) {
  const raw = String(id || '');
  if (backend === 'lmstudio') {
    const hfUrl = raw.match(/^https?:\/\/(?:www\.)?huggingface\.co\/([^/?#]+\/[^/?#]+)/i);
    return hfUrl?.[1] || (raw.includes('/') ? raw.split('@')[0] : null);
  }
  const m = raw.match(/^hf\.co\/(.+)$/i);
  return m ? m[1].split(':')[0] : null;
}

function isGatedForBackend(entry, backend) {
  if (entry.gated !== true) return false;
  if (!entry[backend]) return true;
  const targetRepo = catalogRepoForBackend(backend, entry[backend])
    || (backend === 'ollama' ? entry.ollamaImport?.repo || null : null);
  if (!targetRepo) return false;
  return !entry.repository || targetRepo.toLowerCase() === entry.repository.toLowerCase();
}

function projectCatalogEntry(entry, backend, installedBuild, installedShared) {
  const recommendedFor = Array.isArray(entry.recommendedFor) && entry.recommendedFor.length
    ? [...entry.recommendedFor]
    : [entry.category];
  return {
    ...localModelSafety(entry.repository || entry.lmstudio || entry[backend]),
    id: entry[backend] || entry.repository,
    ...(entry.referenceOnly && !entry[backend] ? { installable: false } : {}),
    ...(entry.managedRuntime ? { managedRuntime: entry.managedRuntime } : {}),
    key: entry.key,
    name: entry.name,
    category: entry.category,
    recommendedFor,
    featured: entry.featured ? { ...entry.featured } : null,
    params: entry.params,
    size: entry.size,
    family: entry.family,
    description: entry.description,
    note: entry.note || null,
    repository: entry.repository || null,
    gated: isGatedForBackend(entry, backend),
    gatedMode: null,
    capabilities: entry.capabilities,
    format: entry.format || null,
    hardwareRequirements: hardwareRequirementsForLocalLlm(entry),
    // Native context window (tokens), when it's a documented spec; null otherwise.
    contextLength: Number.isFinite(entry.context) ? entry.context : null,
    installed: Boolean(installedBuild || installedShared),
    ...(installedShared ? { installedId: installedShared.id } : {})
  };
}

/** Project the first catalog match for a single installed id or model record. */
export function findCatalogEntryForInstalledModel(backend, model) {
  const byId = installedCatalogIndex.get(backend);
  if (!byId) return undefined;
  const installed = typeof model === 'string' ? { id: model } : model;
  const candidates = byId.get(normalizeFor(backend, installed.id));
  const match = candidates?.find(({ entry, shared }) => !shared || matchesOllamaAliasIdentity(entry, installed));
  if (!match) return undefined;
  return projectCatalogEntry(match.entry, backend, !match.shared, match.shared ? installed : undefined);
}

/**
 * Return the catalog projected onto a single backend: only entries that ship
 * a known build for `backend`, plus explicit non-installable research references
 * when `includeReferences` is enabled, and models another PortOS-managed runtime serves (`managedRuntime`)
 * when `includeManagedRuntimes` is.
 * Installable entries surface the backend-specific install id as `id`. Pure — pass installed ids or records to overlay an `installed` flag.
 *
 * @param {string} backend - 'ollama' | 'lmstudio'
 * @param {Array<string|{id: string, format?: string, family?: string}>} [installedModels] - installed models on that backend
 * @param {{ appleSilicon?: boolean, includeResearchCandidates?: boolean, includeReferences?: boolean, includeManagedRuntimes?: boolean }} [options] - host capabilities and visibility flags
 * @returns {Array<{ id, key, name, category, recommendedFor, featured, params, size, family, description, note, repository, gated, gatedMode, capabilities, format, hardwareRequirements, contextLength, installed }>}
 */
export function getCatalog(backend, installedModels = [], { appleSilicon, includeResearchCandidates = false, includeReferences = false, includeManagedRuntimes = false } = {}) {
  if (!isBackend(backend)) return [];
  const installedById = new Map(installedModels.map((model) => {
    const installed = typeof model === 'string' ? { id: model } : model;
    return [normalizeFor(backend, installed.id), installed];
  }));
  return LOCAL_LLM_CATALOG
    .filter((entry) => (entry[backend] || (includeReferences && entry.referenceOnly) || (includeManagedRuntimes && entry.managedRuntime)) && (!entry.appleSiliconOnly || appleSilicon !== false))
    .map((entry) => {
      const installedBuild = entryIdsForBackend(entry, backend)
        .map((id) => installedById.get(normalizeFor(backend, id))).find(Boolean);
      const installedShared = backend === 'ollama' && !installedBuild && entry.ollamaSharedTags
        ?.map((id) => installedById.get(normalizeOllamaId(id)))
        .find((model) => matchesOllamaAliasIdentity(entry, model));
      const projected = projectCatalogEntry(entry, backend, installedBuild, installedShared);
      return { entry, projected };
    })
    .filter(({ entry, projected }) => (
      includeResearchCandidates
      || (includeReferences && projected.installable === false)
      || !entry.recommendationBackends
      || entry.recommendationBackends.includes(backend)
      || projected.installed
    ))
    .map(({ projected }) => projected);
}

/**
 * Filter the per-backend catalog by a free-text query against name, id,
 * family, category, and description. Empty query returns recommended entries; a query also finds retained research candidates.
 */
export function searchCatalog(backend, query, installedIds = [], options = {}) {
  const q = String(query || '').trim().toLowerCase();
  const all = getCatalog(backend, installedIds, { ...options, includeResearchCandidates: Boolean(q) });
  if (!q) return all;
  return all.filter((m) =>
    m.name.toLowerCase().includes(q) ||
    m.id.toLowerCase().includes(q) ||
    m.category.toLowerCase().includes(q) ||
    m.recommendedFor.some((category) => category.toLowerCase().includes(q)) ||
    m.family.toLowerCase().includes(q) ||
    m.capabilities.some((capability) => capability.toLowerCase().includes(q)) ||
    m.description.toLowerCase().includes(q));
}

/**
 * Map an installed model id on `fromBackend` to the equivalent install id on
 * `toBackend`, used by the migrate flow.
 *
 * Returns `{ targetId, exact }`:
 * - `exact: true`  — a curated (or retired-but-still-mapped) catalog entry
 *   matched and the target build is known.
 * - `exact: false` — best-effort derived name (only when the target is Ollama,
 *   which can pull bare model names); `targetId` is null when no reasonable
 *   guess exists (e.g. mapping an unknown model TO LM Studio needs a HF repo).
 */
export function mapModelToBackend(fromBackend, modelId, toBackend, installed) {
  if (!isBackend(fromBackend) || !isBackend(toBackend) || fromBackend === toBackend) {
    return { targetId: null, exact: false };
  }
  const fromNorm = normalizeFor(fromBackend, modelId);
  // Suggested models first, then models retired from the picker — an install
  // that predates a catalog refresh still migrates exactly.
  const entry = [...LOCAL_LLM_CATALOG, ...RETIRED_MODEL_MAPPINGS].find(
    (e) => entryMatchesBackendId(e, fromBackend, fromNorm, { installed })
  );
  if (entry && entry[toBackend]) {
    return { targetId: entry[toBackend], exact: true };
  }
  // A known catalog entry without a build on the target backend is not an
  // unknown model: do not turn a native-format id (for example an MLX repo)
  // into a misleading best-effort Ollama stem.
  if (entry) return { targetId: null, exact: false };

  // No catalog match. Ollama can pull bare model names, so derive a stem and
  // try it best-effort. There's no safe way to guess a HuggingFace repo for
  // LM Studio, so bail with null and let the caller report the skip.
  if (toBackend === 'ollama') {
    const stem = fromBackend === 'lmstudio'
      ? normalizeLmStudioId(modelId).replace(/-instruct.*$/i, '').replace(/-\d+b.*$/i, '')
      : normalizeOllamaId(modelId);
    return { targetId: stem || null, exact: false };
  }
  return { targetId: null, exact: false };
}

const BARE_HF_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:@[^/\s]+)?$/;
const LMS_ARTIFACT_NOT_FOUND_RE = /failed to resolve artifact|artifact does not exist/i;

/**
 * Normalize an `lms get` model argument: `hf.co/<repo>` becomes a full
 * `https://huggingface.co/<repo>` URL (required by `lms get`). Bare
 * `<owner>/<repo>[@<quant>]` slugs stay as-is on the first attempt so LM Studio
 * Hub staff-pick names keep working, and fall back via `lmStudioHfFallbackTarget`
 * when `lms get` rejects them as an unknown Hub artifact.
 */
export function normalizeLmStudioGetTarget(modelId) {
  const trimmed = String(modelId || '').trim();
  return /^hf\.co\//i.test(trimmed) ? `https://huggingface.co/${trimmed.slice('hf.co/'.length)}` : trimmed;
}

/**
 * When `lms get` rejects a bare `<owner>/<repo>[@<quant>]` as an unknown Hub
 * artifact, return the full Hugging Face URL to retry with (or `null` when
 * retrying would not apply).
 */
export function lmStudioHfFallbackTarget(target, errorText) {
  const normalized = normalizeLmStudioGetTarget(target);
  if (!BARE_HF_REPO_RE.test(normalized)) return null;
  if (!LMS_ARTIFACT_NOT_FOUND_RE.test(String(errorText || ''))) return null;
  return `https://huggingface.co/${normalized}`;
}
