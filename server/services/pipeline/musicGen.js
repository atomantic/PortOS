/**
 * Local OSS music generation — generator-agnostic backend selector
 * (Pipeline Audio Phase 4c.2).
 *
 * The audio stage's `source: 'gen'` library entry renders text-conditioned
 * background music on-device: no network, no API key — the same "local OSS
 * first" posture as the Kokoro / Piper voice path in `audio.js`. Each backend
 * is a sibling Python sidecar behind one `generateMusic` contract:
 *
 *   - `musicgen`  — Meta's MusicGen via MLX (Apple Silicon). Bounded clips
 *     (≤30s; trained on 30s windows, degrades past that). First backend.
 *   - `audioldm2` — AudioLDM2 latent diffusion via HuggingFace `diffusers`.
 *     Long-form (well past 30s), torch on MPS/CUDA/CPU. Second backend.
 *   - `minimax-music3` — MiniMax Music 3 via CUDA Diffusers, up to five minutes.
 *   - `minimax-music3-mlx` — native MiniMax Music 3 on Apple Silicon via MLX,
 *     with selectable 8-bit and BF16 checkpoints.
 *
 * An ENGINES registry holds each backend's models, duration window, sidecar
 * script, venv resolver and install hint, so the route, UI and `generateMusic`
 * stay engine-agnostic — adding a third backend is one ENGINES entry plus its
 * Python sidecar, with the route contract unchanged.
 *
 * Runtime: each backend has an opt-in venv from
 * `INSTALL_<ENGINE>=1 bash scripts/setup-image-video.sh`. When it isn't set up,
 * `generateMusic` throws a 503 with that backend's install hint rather than a
 * bare spawn error — exactly like the FLUX.2 venv gate.
 *
 * Performance or memory profiles are not supported from metrics alone: the
 * full-length benchmark protocol in
 * `docs/features/music-renderer-benchmarks.md` requires an explicit listening
 * review after the technical checks pass.
 *
 * Output: a WAV written into the shared music library (PATHS.music) under a
 * `music-gen-<uuid>.wav` basename, so the picker treats a generated track
 * identically to an uploaded one.
 */

import { existsSync, statSync } from 'fs';
import { execFile } from '../../lib/childProcess.js';
import { platform as osPlatform, arch as osArch } from 'os';
import { isAppleSilicon } from '../../lib/platform.js';
import { promisify } from 'util';
import { unlink } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';
import { PATHS, ensureDir } from '../../lib/fileUtils.js';
import { hfChildEnv } from '../hfToken.js';
import { runSidecarProcess, parseSidecarResult } from '../../lib/sidecarProcess.js';
import {
  resolveMusicgenPython, MUSICGEN_RUNTIME_DIR, MUSICGEN_VENV_DEFAULT,
  resolveAudioldm2Python, AUDIOLDM2_RUNTIME_DIR, AUDIOLDM2_VENV_DEFAULT,
  resolveAcestepPython, ACESTEP_RUNTIME_DIR, ACESTEP_VENV_DEFAULT,
  resolveAcestep15Python, ACESTEP15_RUNTIME_DIR, ACESTEP15_VENV_DEFAULT,
  resolveMinimaxMusic3Python, MINIMAX_MUSIC3_RUNTIME_DIR, MINIMAX_MUSIC3_VENV_DEFAULT,
  resolveMinimaxMusic3MlxPython, MINIMAX_MUSIC3_MLX_RUNTIME_DIR, MINIMAX_MUSIC3_MLX_VENV_DEFAULT,
} from '../../lib/pythonSetup.js';
import { getCudaCapability } from '../../lib/cudaCapability.js';
import { inspectModelCache, isHfCommit } from '../../lib/hfCache.js';
import { ServerError } from '../../lib/errorHandler.js';
import { recommendMinimaxDurationSec } from '../../lib/musicDuration.js';
import { safeChildProcessOptions } from '../../lib/processEnv.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { promptAddition } from '../../lib/modelInput.js';
import { audioJobMode, GEMINI_WEB_MUSIC_ENGINE_ID } from '../../lib/generationModes.js';

const execFileAsync = promisify(execFile);

const __dirname = dirname(fileURLToPath(import.meta.url));
// The sidecar scripts live at the repo root — resolve module-relative so the
// paths are correct regardless of the server process's cwd.
const MUSICGEN_SCRIPT = join(__dirname, '../../../scripts/ml/generate_musicgen.py');
const AUDIOLDM2_SCRIPT = join(__dirname, '../../../scripts/ml/generate_audioldm2.py');
const ACESTEP_SCRIPT = join(__dirname, '../../../scripts/ml/generate_acestep.py');
const ACESTEP15_SCRIPT = join(__dirname, '../../../scripts/ml/generate_acestep15.py');
const MINIMAX_MUSIC3_SCRIPT = join(__dirname, '../../../scripts/ml/generate_minimax_music3.py');
const MINIMAX_MUSIC3_MLX_SCRIPT = join(__dirname, '../../../scripts/ml/generate_minimax_music3_mlx.py');
export const MUSIC_RENDERER_BENCHMARK_GUIDE = 'docs/features/music-renderer-benchmarks.md';
// Back-compat alias for the pre-multi-engine `buildMusicGenArgs` default.
const SIDECAR_SCRIPT = MUSICGEN_SCRIPT;

// MusicGen's practical clip-length window. It was trained on 30s windows and
// degrades past that; the floor keeps at least one decoder step. Exported as
// the module-level defaults for backward compatibility — `musicgen` is the
// default engine, so these mirror its ENGINES entry.
export const MIN_DURATION_SEC = 1;
export const MAX_DURATION_SEC = 30;

// MusicGen model tiers; medium is the default — a quality/speed balance that
// fits comfortably in unified memory. Kept as a small in-module constant rather
// than threaded through the image/video `media-models.json` registry, whose
// seed/merge/migration machinery doesn't apply to a one-shot audio generator.
export const MUSICGEN_MODELS = Object.freeze([
  { id: 'musicgen-small',  repo: 'facebook/musicgen-small',  name: 'MusicGen Small (~2 GB, fastest)', revision: '4c8334b02c6ec4e8664a91979669a501ec497792' },
  { id: 'musicgen-medium', repo: 'facebook/musicgen-medium', name: 'MusicGen Medium (~6 GB, balanced)', revision: 'd3bd7b00761b78ad7a8a05145ee31e7832e9916c' },
  { id: 'musicgen-large',  repo: 'facebook/musicgen-large',  name: 'MusicGen Large (~13 GB, best quality)', revision: '15ccdc92099879e47b6da12c350cdb71d4eab3ca' },
]);
export const DEFAULT_MUSICGEN_MODEL_ID = 'musicgen-medium';

// AudioLDM2 model tiers; the base model is the default — long-form text-to-audio
// with the smallest weights. `audioldm2-large` and `-music` trade size for
// fidelity / music-specialization.
export const AUDIOLDM2_MODELS = Object.freeze([
  { id: 'audioldm2',       repo: 'cvssp/audioldm2',       name: 'AudioLDM2 Base (~3 GB, long-form)', revision: 'c8e7e189d324425c05c4c2f81214041ef4107983' },
  { id: 'audioldm2-large', repo: 'cvssp/audioldm2-large', name: 'AudioLDM2 Large (~7 GB, best quality)', revision: '4b0b875a9e0c5305dfc917da808584e50e1c7ed4' },
  { id: 'audioldm2-music', repo: 'cvssp/audioldm2-music', name: 'AudioLDM2 Music (~3 GB, music-tuned)', revision: '0019cb0bd4d314accff72aee1c3abd6f22929ba5' },
]);
export const DEFAULT_AUDIOLDM2_MODEL_ID = 'audioldm2';

// ACE-Step v1 loads the 3.5B foundation checkpoint from a pinned snapshot.
export const ACESTEP_MODELS = Object.freeze([
  { id: 'ace-step-v1-3.5b', repo: 'ACE-Step/ACE-Step-v1-3.5B', name: 'ACE-Step v1 3.5B (full song + vocals)', revision: '82cd0d7b6322bd28cd4e830fe675ddb6180ce36c' },
]);
export const DEFAULT_ACESTEP_MODEL_ID = 'ace-step-v1-3.5b';
// ACE-Step 1.5 stores its DiT (loaded via transformers `trust_remote_code=True`),
// VAE, text encoder, and LM in one HF repository, pinned to an immutable commit
// SHA so upstream edits cannot silently change executed Python code or weights.
// It is deliberately a separate engine: persisted v1 render metadata must
// continue to select v1's pip-based runtime instead of silently changing.
export const ACESTEP15_MODELS = Object.freeze([
  {
    id: 'ace-step-v1.5',
    repo: 'ACE-Step/Ace-Step1.5',
    revision: '19671f406d603126926c1b7e2adc169acbcade22',
    name: 'ACE-Step 1.5 (full song + vocals)',
  },
]);
export const DEFAULT_ACESTEP15_MODEL_ID = 'ace-step-v1.5';
// MiniMax Music 3 weights. The HF repo is ~57 GB, but `ModularPipeline`
// (what scripts/ml/generate_minimax_music3.py loads) reads only the seven
// components named in the repo's modular_model_index.json: condition_encoder,
// language_model, rvq_depth_decoder, scheduler, tokenizer, transformer,
// vocoder — about 29 GB. The rest is the sglang-omni serving path: a bundled
// 20 GB Qwen-7B captioner under qwen_7B/ plus the original-format
// flowmatching_vae.pth / dav.pth checkpoints. `downloadIgnore` keeps those off
// the user's disk; it is fnmatch (not glob), so `*` spans `/` as well.
export const MINIMAX_MUSIC3_MODELS = Object.freeze([
  {
    id: 'minimax-music3',
    repo: 'MiniMaxAI/MiniMax-Music3',
    revision: '1b525ccb685ae809f33027c51c351eeb5833cf72',
    name: 'MiniMax-Music3 (CUDA, up to 5 minutes)',
    downloadIgnore: Object.freeze(['qwen_7B/*', 'flowmatching_vae.pth', 'dav.pth', 'figures/*']),
    downloadSizeGb: 29,
  },
]);

// VRAM requirements belong to the execution profile, not the model name.
export const MUSIC_VRAM_READINESS = Object.freeze({
  SUFFICIENT: 'sufficient',
  INSUFFICIENT: 'insufficient',
  UNKNOWN_SIZE: 'unknown-size',
});
// Measured on an RTX 3090 (24 GB): a fixed-seed, production-shaped full-length
// render (default 60s ceiling, natural length 41s) passed the technical
// benchmark (scripts/ml/music_benchmark.py — clean WAV, negligible clipping, no
// truncation) with 18.3-18.7 GB peak reserved VRAM, plus a positive full-length
// listening review (issue #4359). `minVramGb` is set above the observed peak
// for desktop/driver headroom; only this card class has been validated, so
// `recommendedVramGb` matches it rather than claiming a lower comfortable tier.
export const MINIMAX_MUSIC3_VRAM_PROFILES = Object.freeze({
  'cuda-bf16-auto-experimental': Object.freeze({
    label: 'CUDA BF16 (automatic full-residency/offload placement)',
    minVramGb: 20,
    recommendedVramGb: 24,
  }),
});

// These are immutable HF revisions because a shipped model must not silently
// change underneath an existing install. The 8-bit conversion is the practical
// default for general Apple-Silicon installs (~14 GB); BF16 remains selectable
// as the larger unquantized reference (~29 GB) for high-memory systems.
export const MINIMAX_MUSIC3_MLX_MODELS = Object.freeze([
  {
    id: 'minimax-music3-mlx-8bit',
    repo: 'mlx-community/MiniMax-Music3-8bit',
    revision: '10aa4ca578d04c6f5256c1bc22fc8405a09602b5',
    downloadSizeGb: 14,
    name: 'MiniMax-Music3 MLX 8-bit (~14 GB, lower-memory default)',
  },
  {
    id: 'minimax-music3-mlx-bf16',
    repo: 'mlx-community/MiniMax-Music3-bf16',
    revision: '83a5f2d365673689df5c8f36e21e108751fd92ea',
    downloadSizeGb: 29,
    name: 'MiniMax-Music3 MLX BF16 (~29 GB, unquantized reference)',
  },
]);

// The Gemini app's "Create music" tool offers a Length menu rather than seconds, so each
// choice is a model. Short measured 65 s (2026-12-01); Gemini decides the exact length.
export const GEMINI_WEB_MUSIC_MODELS = Object.freeze([
  { id: 'gemini-music-standard', name: 'Gemini Create music — Standard length', length: 'Standard' },
  { id: 'gemini-music-short', name: 'Gemini Create music — Short (about a minute)', length: 'Short' },
]);

/**
 * Backend registry. Each engine is fully described here so the route, UI and
 * `generateMusic` stay generator-agnostic. Fields:
 *   - `id`/`name`        — stable id (the contract stored on the request) + label
 *   - `models`/`defaultModelId` — selectable weights for this backend
 *   - duration window    — min/max/default seconds, clamped before spawn
 *   - `scriptPath`       — the Python sidecar
 *   - `runtimeDir`       — value for the sidecar's --runtime-dir flag
 *   - `resolvePython`    — () => venv interpreter path | null (readiness probe)
 *   - `healthProbe`      — python source proving the venv can actually run this
 *     backend. `resolvePython` only confirms the interpreter exists, and a
 *     failed/cancelled install leaves the interpreter with no packages — see
 *     isEngineHealthy below. Mirrors each engine's assertion in
 *     scripts/setup-image-video.sh; keep the two in sync.
 *   - `requiresPlatform` — hosts this backend can run on at all, when it is not
 *     portable. Absent means "anywhere". The installer already refuses on the
 *     wrong host, but without this the UI offers an Install button that exits 0
 *     having done nothing — see isEnginePlatformSupported below.
 *   - `venvDefault`/`installEnv` — install-hint pieces for the 503 message
 *   - `generate`         — renders through its own driver instead of a sidecar
 *   - `hosted`           — renders off this machine (no venv, sidecar or weights);
 *     its media-queue lane comes from `audioJobMode` (lib/generationModes.js), and
 *     `durationFixed` means the provider picks the length, so no duration is sent
 *   - `lyricsHeading`    — the engine takes ONE message: its lyric sheet follows the
 *     caption under this heading (composeMusicMessage), shown as additions
 */
export const ENGINES = Object.freeze({
  musicgen: {
    id: 'musicgen',
    name: 'MusicGen (MLX)',
    models: MUSICGEN_MODELS,
    defaultModelId: DEFAULT_MUSICGEN_MODEL_ID,
    minDurationSec: 1,
    maxDurationSec: 30,
    defaultDurationSec: 12,
    scriptPath: MUSICGEN_SCRIPT,
    runtimeDir: MUSICGEN_RUNTIME_DIR,
    resolvePython: resolveMusicgenPython,
    venvDefault: MUSICGEN_VENV_DEFAULT,
    installEnv: 'INSTALL_MUSICGEN',
    // MLX is Apple-Silicon only, and the implementation lives in the
    // ml-explore/mlx-examples clone rather than a pip package — there is no
    // Windows/Linux path at all. Mirrors the is_macos guard in
    // scripts/setup-image-video.sh's INSTALL_MUSICGEN block.
    requiresPlatform: { platform: 'darwin', arch: 'arm64', label: 'macOS on Apple Silicon (MLX)' },
    // Mirrors the setup script's MusicGen assertion — the class lives in the
    // mlx-examples clone, so the probe re-creates the sidecar's sys.path insert.
    healthProbe: 'import sys; sys.path.insert(0, r"' + MUSICGEN_RUNTIME_DIR + '"); import torch; from musicgen import MusicGen',
    // The MLX loader also supports user-selected MusicGen repos.
    customModels: true,
    supportsModelRevision: true,
  },
  audioldm2: {
    id: 'audioldm2',
    name: 'AudioLDM2 (diffusers)',
    models: AUDIOLDM2_MODELS,
    defaultModelId: DEFAULT_AUDIOLDM2_MODEL_ID,
    minDurationSec: 1,
    maxDurationSec: 120,
    defaultDurationSec: 20,
    scriptPath: AUDIOLDM2_SCRIPT,
    runtimeDir: AUDIOLDM2_RUNTIME_DIR,
    resolvePython: resolveAudioldm2Python,
    venvDefault: AUDIOLDM2_VENV_DEFAULT,
    installEnv: 'INSTALL_AUDIOLDM2',
    healthProbe: 'import torch; from diffusers import AudioLDM2Pipeline',
    // `--model <repo>` → AudioLDM2Pipeline.from_pretrained: any HF AudioLDM2
    // checkpoint works, so user-installed models are usable.
    customModels: true,
    supportsModelRevision: true,
  },
  acestep: {
    id: 'acestep',
    name: 'ACE-Step (full song + vocals)',
    models: ACESTEP_MODELS,
    defaultModelId: DEFAULT_ACESTEP_MODEL_ID,
    minDurationSec: 1,
    maxDurationSec: 240,
    defaultDurationSec: 60,
    scriptPath: ACESTEP_SCRIPT,
    runtimeDir: ACESTEP_RUNTIME_DIR,
    resolvePython: resolveAcestepPython,
    venvDefault: ACESTEP_VENV_DEFAULT,
    installEnv: 'INSTALL_ACESTEP',
    healthProbe: 'import torch; from acestep.pipeline_ace_step import ACEStepPipeline',
    // ACE-Step is lyric-aware: the route/UI may send `lyrics`, threaded into the
    // sidecar as --lyrics. The other engines ignore lyrics (the flag gates UI).
    lyrics: true,
    // The ACE-Step v1 runtime expects the fixed foundation checkpoint layout.
    customModels: false,
    supportsModelRevision: true,
  },
  acestep15: {
    id: 'acestep15',
    name: 'ACE-Step 1.5 (full song + vocals)',
    models: ACESTEP15_MODELS,
    defaultModelId: DEFAULT_ACESTEP15_MODEL_ID,
    minDurationSec: 1,
    // The vendor supports much longer compositions, but retain the established
    // studio window until a user-facing duration expansion is separately tested.
    maxDurationSec: 240,
    defaultDurationSec: 60,
    scriptPath: ACESTEP15_SCRIPT,
    runtimeDir: ACESTEP15_RUNTIME_DIR,
    resolvePython: resolveAcestep15Python,
    venvDefault: ACESTEP15_VENV_DEFAULT,
    installEnv: 'INSTALL_ACESTEP15',
    // ACE-Step 1.5's handler imports the fixed snapshot's custom
    // modeling_acestep_v15_turbo.py via transformers AutoModel trust_remote_code.
    // Probe the generation import path too (acestep.inference), not just the
    // handler — a venv missing that submodule would otherwise report healthy
    // and fail generation with a bare ImportError instead of the actionable
    // "runtime not found" 503.
    healthProbe: 'import torch; from transformers import AutoModel; from acestep.handler import AceStepHandler; from acestep.inference import GenerationConfig, GenerationParams, generate_music',
    lyrics: true,
    // Keep the sidecar's required instrumental marker visible in the preview.
    instrumentalLyrics: '[Instrumental]',
    customModels: false,
    fixedModelInstall: true,
    supportsModelRevision: true,
  },
  'minimax-music3': {
    id: 'minimax-music3',
    name: 'MiniMax-Music3 (CUDA only)',
    models: MINIMAX_MUSIC3_MODELS,
    defaultModelId: 'minimax-music3',
    minDurationSec: 1,
    maxDurationSec: 300,
    defaultDurationSec: 60,
    scriptPath: MINIMAX_MUSIC3_SCRIPT,
    runtimeDir: MINIMAX_MUSIC3_RUNTIME_DIR,
    resolvePython: resolveMinimaxMusic3Python,
    venvDefault: MINIMAX_MUSIC3_VENV_DEFAULT,
    installEnv: 'INSTALL_MINIMAX_MUSIC3',
    healthProbe: 'import torch; from diffusers import ModularPipeline',
    lyrics: true,
    // This checkpoint REJECTS empty lyrics — its tokenize step raises
    // "`lyrics` must be a non-empty string" before generation starts, so an
    // instrumental prompt cannot simply omit them. The model card's contract is
    // a structure-tag-only lyric sheet, and `[Instrumental]` is one of its
    // documented section tags. Engines without this field (ACE-Step) accept an
    // empty string and render an instrumental themselves.
    //
    // The sheet is built per-render rather than fixed, because `audio_duration`
    // is only a CEILING for this engine — see buildMinimaxInstrumentalLyrics.
    instrumentalLyrics: buildMinimaxInstrumentalLyrics,
    // Guarantee a closing section on the sheet (see ensureClosingSection) so the
    // model resolves its ending instead of cutting off mid-phrase at an
    // arbitrary time. Applied to both MiniMax Music 3 variants below (not
    // ACE-Step) — MiniMax is the one whose resolution point is an end-token
    // the user's draft may not cue.
    ensureOutro: true,
    // Auto mode sizes that ceiling from lyric words/sections and leaves room
    // for an ending. MiniMax may still stop earlier by design.
    autoDuration: true,
    customModels: false,
    fixedModelInstall: true,
    supportsModelRevision: true,
    cudaRequired: true,
    executionProfile: 'cuda-bf16-auto-experimental',
    vramProfiles: MINIMAX_MUSIC3_VRAM_PROFILES,
    benchmarkGuide: MUSIC_RENDERER_BENCHMARK_GUIDE,
    requiresFullLengthListening: false,
  },
  'minimax-music3-mlx': {
    id: 'minimax-music3-mlx',
    name: 'MiniMax-Music3 (MLX, Apple Silicon)',
    models: MINIMAX_MUSIC3_MLX_MODELS,
    defaultModelId: 'minimax-music3-mlx-8bit',
    minDurationSec: 1,
    maxDurationSec: 300,
    defaultDurationSec: 60,
    scriptPath: MINIMAX_MUSIC3_MLX_SCRIPT,
    runtimeDir: MINIMAX_MUSIC3_MLX_RUNTIME_DIR,
    resolvePython: resolveMinimaxMusic3MlxPython,
    venvDefault: MINIMAX_MUSIC3_MLX_VENV_DEFAULT,
    installEnv: 'INSTALL_MINIMAX_MUSIC3_MLX',
    healthProbe: 'import mlx; from mlx_audio.music import load',
    lyrics: true,
    instrumentalLyrics: buildMinimaxInstrumentalLyrics,
    ensureOutro: true,
    autoDuration: true,
    customModels: false,
    fixedModelInstall: true,
    supportsModelRevision: true,
    requiresPlatform: {
      platform: 'darwin',
      arch: 'arm64',
      label: 'macOS on Apple Silicon (MLX)',
    },
  },
  // Google's music model through the Gemini web app in the signed-in PortOS Browser,
  // like the Gemini Omni video lane. Each track counts against that Google account's
  // plan; only the render can tell whether the browser is signed in.
  [GEMINI_WEB_MUSIC_ENGINE_ID]: {
    id: GEMINI_WEB_MUSIC_ENGINE_ID,
    name: 'Gemini app (web, Google account)',
    models: GEMINI_WEB_MUSIC_MODELS,
    defaultModelId: 'gemini-music-standard',
    minDurationSec: 1,
    // Gemini picks the length, so this window is only the ceiling callers compare a film
    // against; a shorter track simply ends early under it.
    maxDurationSec: 300,
    defaultDurationSec: 60,
    resolvePython: () => null,
    hosted: audioJobMode(GEMINI_WEB_MUSIC_ENGINE_ID) !== undefined,
    generate: ({ model, ...request }) => import('../audioGen/geminiWebMusic.js')
      .then(({ generateMusicOnGeminiWeb }) => generateMusicOnGeminiWeb({ ...request, length: model.length })),
    durationFixed: true,
    lyrics: true,
    lyricsHeading: 'Lyrics:',
    customModels: false,
  },
});

export const DEFAULT_ENGINE_ID = 'musicgen';

// Own-key lookup into ENGINES: request-supplied ids such as "constructor" or
// "__proto__" must read as unknown, never resolve to an Object.prototype member.
export function findEngine(engineId) {
  return typeof engineId === 'string' && Object.hasOwn(ENGINES, engineId) ? ENGINES[engineId] : null;
}

// Resolve a requested engine id to its registry entry, falling back to the
// default engine for unknown/absent ids (the route validates against the known
// set, but generateMusic can be called directly).
export function getEngine(engineId) {
  return findEngine(engineId) || ENGINES[DEFAULT_ENGINE_ID];
}

// Look up a model within a specific engine. Returns null for unknown ids so the
// caller can fall back to the engine's default.
export function getEngineModel(engineId, modelId) {
  const engine = getEngine(engineId);
  return engine.models.find((m) => m.id === modelId) || null;
}

// Hugging Face resolves repository names case-insensitively.
export function findShippedMusicModelByRepo(engine, repo) {
  const normalized = repo.toLowerCase();
  return engine.models.find((model) => model.repo?.toLowerCase() === normalized) || null;
}

// Whether this host can run a backend at all. An engine with no
// `requiresPlatform` is portable and always supported. Distinct from every other
// readiness signal: the others describe something the user can fix by
// installing, this one never becomes true here. Without it the UI offers an
// Install button that runs the setup script, hits its own platform guard, prints
// "Skipping.", and exits 0 — reported back as "installer exited 0 but the engine
// is still not available", which reads like a broken install rather than an
// unsupported host.
export function isEnginePlatformSupported(engineId) {
  const { requiresPlatform } = getEngine(engineId);
  if (!requiresPlatform) return true;
  if (requiresPlatform.platform && osPlatform() !== requiresPlatform.platform) return false;
  // arch 'arm64' means Apple Silicon hardware. Node under Rosetta reports
  // x64; isAppleSilicon() is the same probe the installer uses.
  if (requiresPlatform.arch === 'arm64') return isAppleSilicon({ platform: osPlatform(), arch: osArch() });
  if (requiresPlatform.arch && osArch() !== requiresPlatform.arch) return false;
  return true;
}

// Human-readable requirement for the UI's "unavailable on this host" copy, or
// null for a portable engine.
export function enginePlatformLabel(engineId) {
  return getEngine(engineId).requiresPlatform?.label || null;
}

/**
 * Resolve a VRAM contract without collapsing an unreadable measurement into
 * zero. Keeping this pure makes the three readiness states testable without a
 * CUDA host and lets callers use the exact same comparison at every boundary.
 */
export function resolveVramReadiness({ cudaStatus, maxVramGb, minVramGb } = {}) {
  if (!Number.isFinite(minVramGb) || cudaStatus !== 'available' || !Number.isFinite(maxVramGb)) {
    return MUSIC_VRAM_READINESS.UNKNOWN_SIZE;
  }
  return maxVramGb >= minVramGb
    ? MUSIC_VRAM_READINESS.SUFFICIENT
    : MUSIC_VRAM_READINESS.INSUFFICIENT;
}

/**
 * Resolve the selected engine's execution-profile requirement against the
 * largest CUDA card reported by cudaCapability. Portable engines are
 * sufficient by definition; CUDA engines with no measured profile remain
 * unknown-size and are fail-closed by install/generation callers.
 */
export function resolveEngineVramReadiness(engineId, cuda = {}) {
  const engine = getEngine(engineId);
  const profile = engine.vramProfiles?.[engine.executionProfile] || null;
  const state = engine.cudaRequired
    ? resolveVramReadiness({
      cudaStatus: cuda.status,
      maxVramGb: cuda.maxVramGb,
      minVramGb: profile?.minVramGb,
    })
    : MUSIC_VRAM_READINESS.SUFFICIENT;
  return {
    state,
    executionProfile: engine.executionProfile || null,
    profileLabel: profile?.label || null,
    minVramGb: profile?.minVramGb ?? null,
    recommendedVramGb: profile?.recommendedVramGb ?? null,
    maxVramGb: Number.isFinite(cuda.maxVramGb) ? cuda.maxVramGb : null,
  };
}

export function formatEngineVramReadinessMessage(engineId, readiness, action = 'run') {
  const engine = getEngine(engineId);
  if (readiness?.state === MUSIC_VRAM_READINESS.INSUFFICIENT) {
    return `${engine.name} requires at least ${readiness.minVramGb} GB of VRAM for the ${readiness.profileLabel || 'selected'} profile; this host reports ${readiness.maxVramGb} GB.`;
  }
  if (readiness?.state === MUSIC_VRAM_READINESS.UNKNOWN_SIZE) {
    return `${engine.name} cannot be ${action} because the GPU VRAM requirement has not been measured for the ${readiness.profileLabel || 'selected'} execution profile.`;
  }
  return null;
}

// Whether a backend's venv interpreter exists. Cheap (an existsSync behind the
// resolver's cache) but NOT sufficient for a readiness verdict — a failed
// install leaves the interpreter with no packages, and this still says yes.
// Prefer `isEngineHealthy` for anything that gates install/generate UI; this
// stays as the synchronous "is there a venv at all" primitive.
export function isEngineReady(engineId) {
  const engine = getEngine(engineId);
  return engine.hosted === true || engine.resolvePython() !== null;
}

// Whether a backend's venv can actually RUN — not just whether its interpreter
// file exists. An install that dies partway (pip resolve failure, a killed
// child, a lost network) leaves `venv-<engine>/…/python` behind with none of the
// packages, and `isEngineReady` reports that corpse as provisioned forever: the
// install endpoint then short-circuits with "already installed", the UI hides
// the install affordance, and the engine can never be repaired from the app.
// Same failure `isFlux2VenvHealthy` exists to prevent for the FLUX.2 venv.
//
// Cached per engine because the probe spawns a Python process. `refresh: true`
// forces a re-probe — the install path passes it so a venv that broke after the
// last check is re-examined instead of trusting a stale `true`.
const engineHealthCache = new Map();

export async function isEngineHealthy(engineId, { refresh = false } = {}) {
  const engine = getEngine(engineId);
  // A host that can never run this backend is never healthy, and probing it
  // would spawn a python that cannot exist.
  if (!isEnginePlatformSupported(engine.id)) return false;
  if (engine.hosted) return true;
  if (refresh) engineHealthCache.delete(engine.id);
  else if (engineHealthCache.has(engine.id)) return engineHealthCache.get(engine.id);

  const python = engine.resolvePython();
  if (!python) {
    engineHealthCache.set(engine.id, false);
    return false;
  }
  // No declared probe → fall back to the interpreter-exists verdict rather than
  // guessing an import and reporting a working engine as broken.
  if (!engine.healthProbe) {
    engineHealthCache.set(engine.id, true);
    return true;
  }
  const healthy = await execFileAsync(python, ['-c', engine.healthProbe], safeChildProcessOptions({
    timeout: 60_000,
  })).then(() => true).catch(() => false);
  engineHealthCache.set(engine.id, healthy);
  return healthy;
}

// Drop a cached health verdict (or all of them). Called after an install so the
// next readiness check re-probes the freshly-built venv.
export function invalidateEngineHealth(engineId = null) {
  if (engineId) engineHealthCache.delete(engineId);
  else engineHealthCache.clear();
}

// Clamp a requested duration into an engine's usable window. Non-finite input
// falls back to that engine's default rather than throwing — the route
// validates shape, this guards the math. `engineId` defaults to the module's
// default engine so the back-compat signature `clampDuration(seconds)` keeps
// the original MusicGen window.
export function clampDuration(durationSec, engineId = DEFAULT_ENGINE_ID) {
  const engine = getEngine(engineId);
  const n = Number(durationSec);
  if (!Number.isFinite(n)) return engine.defaultDurationSec;
  return Math.max(engine.minDurationSec, Math.min(engine.maxDurationSec, n));
}

// Section tags for a MiniMax Music 3 instrumental body, cycled to pad the sheet
// out. Restricted to the tags the model card documents, and to the ones that
// don't imply a vocal line ([verse]/[chorus] would) — an instrumental render
// should not coax the model into singing.
const MINIMAX_INSTRUMENTAL_BODY = Object.freeze(['instrumental', 'bridge', 'instrumental', 'solo']);
// Roughly how much audio one body section buys. Deliberately pessimistic:
// `audio_duration` still truncates hard at the requested length, so an
// over-provisioned sheet costs nothing while an under-provisioned one is the
// bug this exists to fix.
const MINIMAX_SEC_PER_SECTION = 20;
const MINIMAX_MAX_BODY_SECTIONS = 12;

/**
 * Build MiniMax Music 3's structure-tag lyric sheet for an instrumental render,
 * sized to the requested duration.
 *
 * MiniMax Music 3 treats `audio_duration` as an UPPER BOUND, not a target: its
 * global LLM emits `<|audio_end|>` whenever it decides the piece is finished
 * and the autoregressive loop breaks there (see the diffusers
 * `MiniMaxMusic3AutoregressiveStep` — "The language model may stop earlier").
 * What actually paces the song is the lyric sheet's section tags. A one-tag
 * sheet is one section long, so a 60s request came back at 25s. Giving
 * the model a section count proportionate to the ask is the only lever the
 * architecture exposes — and per the model card, tags are "generative control
 * rather than strict symbolic guarantees", so this raises the expected length
 * without promising it.
 */
export function buildMinimaxInstrumentalLyrics(durationSec) {
  const seconds = clampDuration(durationSec, 'minimax-music3');
  // The intro and outro carry their own runtime, so only the remainder needs
  // body sections. At least one body section always survives the floor.
  const bodyCount = Math.min(
    MINIMAX_MAX_BODY_SECTIONS,
    Math.max(1, Math.ceil((seconds - MINIMAX_SEC_PER_SECTION) / MINIMAX_SEC_PER_SECTION)),
  );
  const body = Array.from({ length: bodyCount }, (_, i) => MINIMAX_INSTRUMENTAL_BODY[i % MINIMAX_INSTRUMENTAL_BODY.length]);
  return ['intro', ...body, 'outro'].map((tag) => `[${tag}]`).join('\n');
}

// A section tag alone on (or leading) a line, matching the same detection the
// duration heuristic uses (`analyzeMusicLyrics`).
const MINIMAX_LEADING_TAG = /^\[([^\]\r\n]+)\]/;
// A closing cue, case-insensitive and word-bounded, so `[outro]` and `[outro
// fade]` count but `[outroduction]` does not — identical to the
// `hasOutro` signal in server/lib/musicDuration.js.
const MINIMAX_OUTRO_TAG = /^outro\b/i;

/**
 * Guarantee a closing section on a MiniMax Music 3 lyric sheet.
 *
 * MiniMax resolves its ending wherever the global LLM emits an end token (its
 * autoregressive loop breaks there — "the language model may stop earlier"), and
 * the only pacing lever is the sheet's section tags. A sheet whose last section
 * is a verse/chorus/bridge gives the model no cue for "this is where the song
 * ends", so it can resolve mid-phrase at an arbitrary time — the "renders end
 * abruptly, no conclusion" report. Appending an explicit `[outro]` hands the
 * model a closing structure without touching any section the user wrote.
 *
 * Idempotent: a sheet whose LAST section already carries an outro tag is returned
 * unchanged, so the instrumental fallback (which already closes with `[outro]`)
 * is untouched and a user's own closing `[outro]` is never duplicated.
 */
export function ensureClosingSection(lyrics) {
  const text = typeof lyrics === 'string' ? lyrics : '';
  const lastTag = text
    .split(/\r?\n/)
    .map((raw) => MINIMAX_LEADING_TAG.exec(raw.trim()))
    .filter(Boolean)
    .at(-1);
  if (lastTag && MINIMAX_OUTRO_TAG.test(lastTag[1].trim())) return text;
  return text ? `${text}\n[outro]` : '[outro]';
}

/** Resolve the same duration ceiling for preview, lyric composition and render. */
function resolveMusicDuration({ engine: engineId = DEFAULT_ENGINE_ID, lyrics, durationSec, durationMode }) {
  const engine = getEngine(engineId);
  return durationMode === 'auto' && engine.autoDuration
    ? recommendMinimaxDurationSec(lyrics, {
      minDurationSec: engine.defaultDurationSec,
      maxDurationSec: engine.maxDurationSec,
    })
    : durationSec ?? engine.defaultDurationSec;
}

/** Exact lyric-side input, shared by the studio preview, snapshot and sidecar. */
export function composeMusicLyrics(input) {
  const engine = getEngine(input.engine);
  if (!engine.lyrics) return {};
  const provided = typeof input.lyrics === 'string' ? input.lyrics : '';
  const seconds = clampDuration(resolveMusicDuration(input), engine.id);
  const fallback = typeof engine.instrumentalLyrics === 'function'
    ? engine.instrumentalLyrics(seconds)
    : (engine.instrumentalLyrics || '');
  // A whitespace-only authored input remains intact; the required section
  // sheet is appended as an inspectable addition instead of replacing it.
  const fallbackAddition = !provided.trim() && fallback
    ? promptAddition('instrumental-sections', 'Instrumental sections', fallback)
    : null;
  const sheet = fallbackAddition ? `${provided}${provided ? '\n' : ''}${fallbackAddition.text}` : provided;
  const closed = engine.ensureOutro ? ensureClosingSection(sheet) : sheet;
  const outroAddition = closed !== sheet
    ? promptAddition('closing-section', 'Closing section', '[outro]')
    : null;
  // A hosted engine takes one message, so its lyric sheet follows the caption under a heading.
  const headingAddition = engine.lyricsHeading && closed.trim()
    ? promptAddition('lyrics-heading', 'Lyrics heading', engine.lyricsHeading)
    : null;
  return {
    sentLyrics: headingAddition ? `${headingAddition.text}\n${closed}` : closed,
    lyricAdditions: [headingAddition, fallbackAddition, outroAddition].filter(Boolean),
  };
}

/**
 * The exact text a one-message engine (`lyricsHeading`) receives: the caption, then the
 * lyric sheet. Every other engine takes the two as separate inputs.
 */
export function composeMusicMessage(sentPrompt, sentLyrics) {
  return sentLyrics ? `${sentPrompt}\n\n${sentLyrics}` : sentPrompt;
}

/**
 * The render record shared by the studio preview and the queued render, so "Show full
 * prompt" shows what the engine received. For a one-message engine the sent prompt is
 * the whole message, with the lyric sheet as its own addition.
 */
export function musicInputRecord(engineId, promptRecord, lyricRecord) {
  const engine = getEngine(engineId);
  if (!engine.lyricsHeading || !lyricRecord.sentLyrics) return { ...promptRecord, ...lyricRecord };
  return {
    ...promptRecord,
    ...lyricRecord,
    sentPrompt: composeMusicMessage(promptRecord.sentPrompt, lyricRecord.sentLyrics),
    promptAdditions: [...(promptRecord.promptAdditions || []), promptAddition('lyric-sheet', 'Lyric sheet', lyricRecord.sentLyrics)].filter(Boolean),
  };
}

/**
 * Build the `{ bin, args }` for a backend's sidecar. Pure — unit-tested without
 * spawning Python. All sidecars share the same base flag contract
 * (`--model/--text/--duration/--output/--runtime-dir`), so one builder serves
 * every engine; `engineId` selects the duration window + script + runtime dir.
 * Engines with immutable shipped snapshots can opt into `--revision` so the
 * Python loader and the local cache inspect the same HF commit.
 * Lyric-aware engines (`engine.lyrics`, e.g. ACE-Step) additionally get
 * `--lyrics`; non-lyric engines never receive the flag (their sidecars don't
 * define it), so a stray lyrics arg can't break a MusicGen/AudioLDM2 spawn.
 */
export function buildSidecarArgs({ engineId = DEFAULT_ENGINE_ID, pythonPath, scriptPath, runtimeDir, repo, revision, prompt, lyrics, durationSec, outputPath }) {
  const engine = getEngine(engineId);
  const seconds = clampDuration(durationSec, engine.id);
  const args = [
    scriptPath ?? engine.scriptPath,
    '--model', repo,
    ...(engine.supportsModelRevision && revision ? ['--revision', revision] : []),
    // Preserve the caption shown in the server's prompt preview.
    '--text', prompt,
    '--duration', String(seconds),
    '--output', outputPath,
    '--runtime-dir', runtimeDir ?? engine.runtimeDir,
  ];
  if (engine.lyrics) {
    args.push('--lyrics', composeMusicLyrics({ engine: engine.id, lyrics, durationSec: seconds }).sentLyrics);
  }
  return { bin: pythonPath, args };
}

/**
 * Back-compat wrapper: build the MusicGen sidecar argv. Pre-existing callers
 * and tests use this name; it forwards to the engine-agnostic builder pinned to
 * the `musicgen` engine.
 */
export function buildMusicGenArgs({ pythonPath, scriptPath = SIDECAR_SCRIPT, runtimeDir = MUSICGEN_RUNTIME_DIR, repo, prompt, durationSec, outputPath }) {
  return buildSidecarArgs({ engineId: 'musicgen', pythonPath, scriptPath, runtimeDir, repo, prompt, durationSec, outputPath });
}

/**
 * Generate a background-music track and land it in the shared music library.
 * Returns `{ filename, durationSec, modelId, model, engine }`. Throws a
 * ServerError (503) when the selected backend's venv isn't provisioned, or
 * (500) when the sidecar exits non-zero / produces no result.
 *
 * `engine` selects the backend (`musicgen` | `audioldm2` | `acestep` |
 * `acestep15` | `minimax-music3` | `minimax-music3-mlx` | `gemini-web`); unknown
 * ids fall back to the default. `modelId` is resolved within that engine's
 * registry. `lyrics` is forwarded only to lyric-aware engines; other engines
 * ignore it. `signal` (optional AbortSignal) SIGTERMs the child — wired
 * through so a cancel button can abort a long render. `onActivity` (optional)
 * fires once per `STAGE:` line the sidecar emits — the media-job queue's
 * generic idle watchdog resets its timer off it via the audio job-kind
 * adapter (server/services/audioGen/local.js), the same way the image/video
 * sidecars' stderr lines do, so a slow first-run model download doesn't trip a
 * flat timeout. Callers outside the queue (the Pipeline Audio routes) omit it.
 * An engine with its own `generate` (the hosted Gemini engine) renders there
 * and honors `instrumentalOnly` with the provider's own vocals control.
 * All callers honor maintenance admission; already-admitted work may continue.
 */
export async function generateMusic(options = {}) {
  return maintenance.run('music-render', options.engine || DEFAULT_ENGINE_ID,
    () => generateMusicAdmitted(options), { continuation: true });
}

async function generateMusicAdmitted({ prompt, lyrics, engine: engineId = DEFAULT_ENGINE_ID, durationSec, durationMode, modelId, repo, provenance, instrumentalOnly = false, stuckRetries, signal, onActivity, onProgress }) {
  const text = prompt || '';
  if (!text.trim()) {
    throw new ServerError('prompt is required', { status: 400, code: 'PIPELINE_MUSIC_EMPTY_PROMPT' });
  }
  const engine = getEngine(engineId);
  const shippedModel = getEngineModel(engine.id, modelId) || getEngineModel(engine.id, engine.defaultModelId);
  if (engine.generate) {
    const result = await engine.generate({
      prompt: composeMusicMessage(text, composeMusicLyrics({ engine: engine.id, lyrics }).sentLyrics),
      model: shippedModel, instrumentalOnly, stuckRetries, signal, onActivity, onProgress,
    });
    return { ...result, modelId: shippedModel.id, model: shippedModel.name, engine: engine.id, ...(provenance ? { provenance } : {}) };
  }
  // Older user-model records can reference a shipped repo under a custom ID.
  // Keep the selected ID for render metadata and use the shipped pin for loading.
  const shippedRepoModel = repo && engine.customModels ? findShippedMusicModelByRepo(engine, repo) : null;
  const model = repo
    ? { id: modelId || repo, repo: shippedRepoModel?.repo ?? repo, name: modelId || repo, revision: shippedRepoModel?.revision }
    : shippedModel;
  const customModel = repo && engine.customModels && !shippedRepoModel;
  if (engine.supportsModelRevision && !customModel && !isHfCommit(model?.revision)) {
    throw new ServerError(`${engine.name} requires a pinned Hugging Face commit revision.`, {
      status: 400, code: 'PIPELINE_MUSIC_MODEL_UNPINNED',
    });
  }
  const resolvedDuration = resolveMusicDuration({ engine: engine.id, lyrics, durationSec, durationMode });
  const pythonPath = engine.resolvePython();
  if (engine.cudaRequired) {
    const cuda = await getCudaCapability();
    if (cuda.status !== 'available') {
      throw new ServerError(
        cuda.status === 'unknown' ? 'CUDA availability could not be determined.' : `${engine.name} requires an NVIDIA CUDA GPU.`,
        { status: 503, code: 'PIPELINE_MUSIC_CUDA_REQUIRED' },
      );
    }
    const vram = resolveEngineVramReadiness(engine.id, cuda);
    if (vram.state !== MUSIC_VRAM_READINESS.SUFFICIENT) {
      throw new ServerError(formatEngineVramReadinessMessage(engine.id, vram), {
        status: 503,
        code: vram.state === MUSIC_VRAM_READINESS.INSUFFICIENT
          ? 'PIPELINE_MUSIC_VRAM_INSUFFICIENT'
          : 'PIPELINE_MUSIC_VRAM_UNKNOWN',
      });
    }
  }
  if (engine.fixedModelInstall) {
    const cache = await inspectModelCache(model.repo, { revision: model.revision }).catch(() => ({ cached: false }));
    if (!cache.cached) {
      throw new ServerError(`${engine.name} model weights are not installed. Install them from Music before generating.`, {
        status: 503, code: 'PIPELINE_MUSIC_MODEL_MISSING',
      });
    }
  }
  // Health, not just "the interpreter file is there". A venv left half-built by
  // a failed install passes the path check and then dies inside the sidecar with
  // a raw ImportError traceback; this turns that into the actionable 503 the
  // module contract promises. Subsumes the old `!pythonPath` guard — a missing
  // interpreter is unhealthy by definition, and is answered without a spawn. The
  // verdict is cached, so this costs one spawn per engine per process.
  if (!await isEngineHealthy(engine.id)) {
    throw new ServerError(
      `${engine.name} runtime not found. Run \`${engine.installEnv}=1 bash scripts/setup-image-video.sh\` to bootstrap it (expected venv at ${engine.venvDefault}).`,
      { status: 503, code: 'PIPELINE_MUSIC_RUNTIME_MISSING' },
    );
  }

  await ensureDir(PATHS.music);
  const filename = `music-gen-${randomUUID()}.wav`;
  const outputPath = join(PATHS.music, filename);
  const { bin, args } = buildSidecarArgs({ engineId: engine.id, pythonPath, repo: model.repo, revision: model.revision, prompt: text, lyrics, durationSec: resolvedDuration, outputPath });

  console.log(`🎼 Generating music [${engine.id}/${model.id}] ${clampDuration(resolvedDuration, engine.id)}s`);
  // The default backends use ungated HF weights (facebook/* and cvssp/*), so a
  // token isn't required — but pass it through when the user has one set so the
  // first download doesn't hit anonymous HF rate limits.
  const env = await hfChildEnv();
  // STAGE: lines are echoed to pm2 logs so a stuck first-run model download is
  // visible, and fire onActivity so the media-job queue's idle watchdog resets
  // (see the doc block above).
  const result = await runSidecarProcess({
    bin, args, env, signal,
    onStage: (stage, detail, raw) => {
      console.log(`🎼 ${engine.id} ${raw}`);
      onActivity?.();
    },
  });
  // A clean exit isn't enough — the sidecar could exit 0 yet write nothing (or
  // a truncated file) if the runtime changes shape. Require both a parsed
  // RESULT line AND a non-empty file on disk before we persist the library
  // pointer; otherwise unlink the partial and fail, so the audio stage never
  // attaches a dangling/empty track.
  const parsed = result.ok ? parseSidecarResult(result.stdout) : null;
  const wroteFile = existsSync(outputPath) && statSync(outputPath).size > 0;
  const executionProfile = typeof parsed?.executionProfile === 'string'
    ? parsed.executionProfile
    : null;
  if (!result.ok || !parsed || !wroteFile) {
    await unlink(outputPath).catch(error => { if (error.code !== 'ENOENT') maintenance.markCurrentUnsettled(); });
    const reason = !result.ok ? result.reason : (!wroteFile ? 'sidecar wrote no audio' : 'sidecar returned no result');
    throw new ServerError(`Music generation failed: ${reason}`, {
      status: 500, code: 'PIPELINE_MUSIC_GEN_FAILED',
    });
  }
  return {
    filename,
    durationSec: Number.isFinite(parsed.durationSec) ? parsed.durationSec : clampDuration(resolvedDuration, engine.id),
    modelId: model.id,
    model: model.name,
    engine: engine.id,
    ...(executionProfile ? { executionProfile } : {}),
    ...(provenance ? { provenance } : {}),
  };
}
