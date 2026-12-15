/**
 * Video Gen — BYOV ("bring your own venv") runtime management.
 *
 * Single source of truth for every non-mlx_video video runtime's on-disk
 * location (venv python, helper script, repo dir) plus the install/ready/
 * fingerprint probes that GET /api/video-gen/status and the install routes
 * read. The render path in local.js imports the path constants it needs to
 * build a runtime's argv; everything here is self-contained (only lib helpers),
 * so it has no dependency back on local.js.
 */

import { spawn } from '../../lib/childProcess.js';
import { lstat, readFile, readdir, stat } from 'fs/promises';
import { pathExists } from '../../lib/fileCore.js';
import { dirname, join, relative } from 'path';
import { homedir, cpus, type as osType, release as osRelease } from 'os';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { safeChildProcessOptions, withoutServerSecretsEnv } from '../../lib/processEnv.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { LAST_FRAME_ANCHORED_RUNTIMES } from '../../lib/runners.js';

// Path to the dgrauet/ltx-2-mlx venv populated by `INSTALL_LTX2=1
// scripts/setup-image-video.sh`. Used when a model entry has
// `runtime: 'ltx2'`. The companion helper at scripts/ml/generate_ltx2.py
// imports `ltx_pipelines_mlx` from this venv and emits the same SSE
// progress protocol (STAGE:/STATUS:/DOWNLOAD:) as the mlx_video CLI.
export const LTX2_VENV_PYTHON = join(homedir(), '.portos', 'ltx-2-mlx', '.venv', 'bin', 'python3');
export const LTX2_HELPER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'generate_ltx2.py');
const LTX2_EXPECTED_REVISION = '1192051fd380e0501adb5f3c0e9a216e679cb123';

// LTX-2.5 MLX runtime — upstream dgrauet/ltx-2-mlx at a reviewed revision with
// native LTX-2.5 support (#20707). It replaced MrMoferFRAN's one-day community
// fork of 0.14.15, which predates upstream's attention-mask bias (#252),
// denoised-token guidance rescale (#249) and 2.5 spatial-upsampler (#244)
// fixes. Same helper script as `ltx2`, separate checkout so the 2.3 pin stays
// frozen. 6a25c29 is main after those fixes, with green CI.
export const LTX25_VENV_PYTHON = join(homedir(), '.portos', 'ltx-2.5-mlx', '.venv', 'bin', 'python3');
export const LTX25_REPO_DIR = join(homedir(), '.portos', 'ltx-2.5-mlx');
export const LTX25_EXPECTED_REVISION = '6a25c29131bb5a99720f1d3a668b5bd435188a00';
// Shim roots for a substituted prompt conditioner (lib/videoTextEncoders.js).
// Unlike the H3 sibling below — which composes a whole checkpoint root and
// replaces only `text_encoder/` — an ltx25 shim is a standalone Gemma 4
// checkpoint directory the runner points the pack's PromptEncoder at, so
// nothing here links back into the model snapshot. Deliberately OUTSIDE
// LTX25_REPO_DIR for the same reason: anything written inside the checkout
// would read as untracked in that pin verification.
export const LTX25_ENCODER_SHIM_DIR = join(homedir(), '.portos', 'ltx25-encoder-shims');

// Generative video upscale (#6511). A spatial-upscale pass fuses the LTX-2.5
// Pixel Spatial Upscaler IC-LoRA over a source clip, which is a different
// entry point from a text/image render — so it gets its own helper script per
// runtime rather than another mode flag on the generation script. Both runners
// have landed (#6512 MLX / #6513 CUDA) and share one argv contract
// (`scripts/ml/_upscale_contract.py`); per-backend verification status lives in
// `docs/features/video-generation.md` "Video upscale". An install with neither
// runtime's venv present still has no generative upscale, which is what gates
// the feature off per host.
export const LTX25_UPSCALE_HELPER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'upscale_ltx25.py');

// Wan 2.2 MLX runtime — pinned MLX-Gen checkout provisioned on demand.
export const WAN22_VENV_PYTHON = join(homedir(), '.portos', 'mlx-gen', '.venv', 'bin', 'python3');
export const WAN22_HELPER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'generate_wan22.py');
export const WAN22_REPO_DIR = join(homedir(), '.portos', 'mlx-gen');
export const WAN22_EXPECTED_REVISION = '2452f0c12edcc8886eebf15772205ce9c417a618';

// MiniMax H3 MLX runtime — PipeNetwork's Apple-Silicon port, provisioned only
// after the user selects Install in Video Gen. The model weights remain a
// separate, explicitly accepted/downloaded Hugging Face operation.
export const MINIMAX_H3_VENV_PYTHON = join(homedir(), '.portos', 'minimax-h3-mlx', '.venv', 'bin', 'python3');
export const MINIMAX_H3_HELPER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'generate_minimax_h3.py');
export const MINIMAX_H3_RUNTIME_PROBE_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'minimax_h3_runtime_probe.py');
export const MINIMAX_H3_LORA_PROBE_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'minimax_h3_lora_probe.py');
export const MINIMAX_H3_REPO_DIR = join(homedir(), '.portos', 'minimax-h3-mlx');
export const MINIMAX_H3_EXPECTED_REVISION = 'fcd9e9b79a1d6018d91ac477c0968de1fa067e49';
// Composed checkpoint roots for a substituted prompt conditioner
// (lib/videoTextEncoders.js). Each is a tree of symlinks into the upstream
// FL2VA snapshot with only `text_encoder/` replaced, so the pinned runtime's
// own `from_pretrained` loads it unmodified. Deliberately OUTSIDE
// MINIMAX_H3_REPO_DIR: anything written inside the checkout would show up as
// untracked in the pin verification that both /status and the render helper run.
export const MINIMAX_H3_ENCODER_SHIM_DIR = join(homedir(), '.portos', 'minimax-h3-encoder-shims');

// Reusable Qwen3-VL prompt embeddings (#5443). The MLX runner keys each entry
// on the prompt text plus the CONTENT digest of every conditioning image and
// holds the directory under its own byte ceiling, so this is a plain cache the
// user can delete at any time. Outside MINIMAX_H3_REPO_DIR for the same reason
// the shim roots are: a file written inside the checkout reads as untracked in
// the pin verification /status and the render helper both run.
export const MINIMAX_H3_PROMPT_EMBEDDING_CACHE_DIR = join(homedir(), '.portos', 'minimax-h3-prompt-embeddings');

// MiniMax H3 Ref2VA runtime — the signed mere.run release provides the native
// MLX implementation and stays separate from model weights. PortOS installs it
// into a user-owned directory so the in-app flow never needs sudo.
export const MERE_RUN_VERSION = '0.47.0';
export const MERE_RUN_DIR = join(homedir(), '.portos', 'mere-run');
export const MERE_RUN_BIN = join(MERE_RUN_DIR, 'mere.run');
export const MINIMAX_H3_REF2VA_HELPER_SCRIPT = join(PATHS.root, 'scripts', 'generate_minimax_h3_ref2va.js');

// MiniMax H3 on CUDA — the diffusers `MiniMaxH3ModularPipeline` rather than a
// pinned source checkout, so this runtime is a plain pip venv with no revision
// to verify and no source package to keep clean.
//
// SHIPPED FOR WINDOWS AND LINUX. The venv is not win32-specific (which is why
// the interpreter is resolved by venv layout below rather than assumed), and
// since #4142 neither is the catalog: `getVideoModels()` selects `video.cuda`
// on every non-Darwin platform, so a Linux install sees this runtime's model
// row exactly as a Windows one does.
export const MINIMAX_H3_CUDA_REPO_DIR = join(homedir(), '.portos', 'minimax-h3-cuda');
export const MINIMAX_H3_CUDA_VENV_PYTHON = process.platform === 'win32'
  ? join(MINIMAX_H3_CUDA_REPO_DIR, '.venv', 'Scripts', 'python.exe')
  : join(MINIMAX_H3_CUDA_REPO_DIR, '.venv', 'bin', 'python3');
export const MINIMAX_H3_CUDA_HELPER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'generate_minimax_h3_cuda.py');
// Mirrors OFFLOAD_PROFILES in scripts/ml/generate_minimax_h3_cuda.py. Kept in sync
// by hand — the helper's argparse `choices=` is the enforcement, this list is
// what lets the server reject a bad `offloadProfile` before queueing a render.
export const MINIMAX_H3_CUDA_OFFLOAD_PROFILES = Object.freeze([
  'auto', 'bf16', 'int8-stream', 'int8-lean',
]);

// FastVideo MLX runtime — Hao AI Lab's FastVideo / FastMetal Apple Silicon framework.
export const FASTVIDEO_VENV_PYTHON = join(homedir(), '.portos', 'fastvideo', '.venv', 'bin', 'python3');
export const FASTVIDEO_HELPER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'generate_fastvideo.py');
export const FASTVIDEO_REPO_DIR = join(homedir(), '.portos', 'fastvideo');
// FastH3's two derived-artifact roots, declared here for the same reason the
// H3 shim and prompt-embedding roots above are: the server owns WHERE they
// live so it can name, report and reclaim them, and the helper owns only the
// layout underneath. Both are plain caches the user can delete at any time —
// but the converted DiT is multi-GB per (snapshot, format), so leaving PortOS
// with no name for it is what makes it unreclaimable.
// Pinned to the model-root registry (`lib/modelRoots.js`, id `fastvideo-mlx`) by
// `lib/modelRoots.test.js`; the registry is not imported here because it would join the boot closure.
export const FASTVIDEO_MLX_CHECKPOINT_DIR = join(homedir(), '.portos', 'fastvideo', 'mlx-checkpoints');
export const FASTVIDEO_PROMPT_CACHE_DIR = join(homedir(), '.portos', 'fastvideo', 'prompt-cache');

// LTX-2.5 on CUDA — the official Lightricks ltx-core / ltx-pipelines runtime.
export const LTX25_CUDA_REPO_DIR = join(homedir(), '.portos', 'ltx-2.5-cuda');
export const LTX25_CUDA_VENV_PYTHON = process.platform === 'win32'
  ? join(LTX25_CUDA_REPO_DIR, '.venv', 'Scripts', 'python.exe')
  : join(LTX25_CUDA_REPO_DIR, '.venv', 'bin', 'python3');
export const LTX25_CUDA_HELPER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'generate_ltx25_cuda.py');
export const LTX25_CUDA_UPSCALE_HELPER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'upscale_ltx25_cuda.py');

// Wan 2.2 TI2V 5B on CUDA — official Diffusers checkpoint.
export const WAN22_CUDA_REPO_DIR = join(homedir(), '.portos', 'wan2.2-cuda');
export const WAN22_CUDA_VENV_PYTHON = process.platform === 'win32'
  ? join(WAN22_CUDA_REPO_DIR, '.venv', 'Scripts', 'python.exe')
  : join(WAN22_CUDA_REPO_DIR, '.venv', 'bin', 'python3');
export const WAN22_CUDA_HELPER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'generate_wan22_cuda.py');

// Standalone runtime-fingerprint probe (scripts/ml/runtime_fingerprint.py). Run in
// each installed BYOV venv by resolveRuntimeFingerprint() to surface resolved
// package versions on GET /api/video-gen/status without running a render. Shares
// its fingerprint definition with the inline render-time emit (_runner_common).
const RUNTIME_FINGERPRINT_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'runtime_fingerprint.py');

// LTX and Wan have flat arm64 CPython 3.11 locks. FastVideo has a
// universal lock, so only pins active in the target venv count.
const mlxVideoCurrencyProbe = (profile, pythonVersionCheck = 'sys.version_info[:2] == (3, 11)') => ['-I', '-c', String.raw`import importlib.metadata as metadata
from pathlib import Path
import platform, re, sys

if platform.machine() != 'arm64'${pythonVersionCheck ? ` or not (${pythonVersionCheck})` : ''}:
    sys.exit(78)
pins = re.findall(r'^([a-z0-9-]+)==([^\s;]+)(?:[ \t]*;[ \t]*([^\\\r\n]+))?', Path(sys.argv[1]).read_text(encoding='utf-8'), re.M)
assert pins, 'empty runtime lock'
if any(marker for _, _, marker in pins):
    try:
        from packaging.markers import Marker
    except ModuleNotFoundError:
        sys.exit(78)
    pins = [(name, version, marker) for name, version, marker in pins
            if not marker or Marker(marker).evaluate()]
try:
    current = bool(pins) and all(metadata.version(name) == version for name, version, _ in pins)
except metadata.PackageNotFoundError:
    current = False
sys.exit(0 if current else 78)
`, join(PATHS.root, 'scripts', 'ml', 'requirements', `requirements-${profile}-mlx.lock.txt`)];

// Per-runtime metadata for "bring-your-own-venv" video runtimes — those that
// resolve their own Python interpreter inside buildArgs (so the legacy
// mlx_video `settings.imageGen.local.pythonPath` is irrelevant). Single
// source of truth: the BYOV_VIDEO_RUNTIMES Set + the /setup/runtime-* routes
// + the client install banner all derive from this map's keys.
//
// `importProbe` (or `probeArgs` for a dedicated script) is run by
// isByovRuntimeReady() to
// confirm the venv's *packages* are actually installed (not just the venv
// binary). A partial install (e.g. setup script aborted after `uv venv`
// before `uv pip install`) leaves the binary present but no torch — without
// this probe the UI would hide the install banner and renders would fail
// with a deep ImportError inside the runner script.
export const BYOV_RUNTIME_INFO = Object.freeze({
  minimax_h3_ref2va: {
    id: 'minimax_h3_ref2va',
    label: 'MiniMax H3 Ref2VA MLX',
    venvPython: MERE_RUN_BIN,
    repoDir: MERE_RUN_DIR,
    installEnvVar: 'INSTALL_MERERUN',
    cacheOnly: true,
    killProcessGroup: true,
    repoUrl: `https://github.com/sawfwair/mere-run/releases/tag/v${MERE_RUN_VERSION}`,
    installSourceLabel: `signed mere.run v${MERE_RUN_VERSION} release`,
    expectedVersion: MERE_RUN_VERSION,
    probeArgs: ['--version'],
    fingerprintProbeArgs: ['--version'],
    fingerprintVersionKey: 'mere.run',
    // The PortOS Hugging Face downloader must use its own Python helper and
    // saved token; mere.run is an executable, not a Python interpreter.
    hfDownloadPython: false,
  },
  minimax_h3: {
    id: 'minimax_h3',
    label: 'MiniMax H3 MLX',
    venvPython: MINIMAX_H3_VENV_PYTHON,
    repoDir: MINIMAX_H3_REPO_DIR,
    installEnvVar: 'INSTALL_MINIMAX_H3',
    // Cache-only: the runner never reaches the network, so the spawn site hands
    // it a bare env and strips any ambient HF credential rather than passing one
    // it neither needs nor may transmit. Absent means "the runner may fetch".
    cacheOnly: true,
    // The runner spawns children of its own (an ffmpeg mux, a git pin probe), so
    // cancelling has to signal the whole group or they outlive the render.
    killProcessGroup: true,
    repoUrl: 'https://github.com/PipeNetwork/minimax-h3-mlx',
    expectedRevision: MINIMAX_H3_EXPECTED_REVISION,
    // Source-only runtime: both status and the render helper verify this
    // package is clean so a modified/untracked module cannot shadow the pin.
    sourcePath: 'minimax_h3_mlx',
    pinEnvVar: 'MINIMAX_H3_PIN',
    // Setup defaults to 3.11 and can reuse a compatible pre-existing venv.
    currencyProbeArgs: mlxVideoCurrencyProbe('minimax-h3', null),
    // The port is source-only rather than pip-installed. The dedicated probe
    // registers only the source package namespace; it never prepends the whole
    // checkout, where an untracked root module could shadow a locked venv dep.
    // Deliberately WITHOUT the probe's --verify-seams flag: that flag asserts the
    // encoder seams generate_minimax_h3.py patches, and a moved seam breaks only
    // the keyframe / substituted-conditioner paths. Failing readiness over it
    // would set byovGateBlocked and disable Generate for text-only renders too —
    // the same trap minimax_h3_lora_probe.py is kept a separate probe to avoid.
    // Install / Repair passes the flag (scripts/setup-image-video.sh), which is
    // where a pin bump is actionable.
    probeArgs: [MINIMAX_H3_RUNTIME_PROBE_SCRIPT, MINIMAX_H3_REPO_DIR],
    // Separate, OPTIONAL capability probe: can PortOS apply LoRAs to this
    // checkout's quantized DiT at runtime? H3's shipped weights are 8-bit, so
    // the applicator must read logical layer dims from quantization metadata
    // and add deltas in the forward pass (fusing into packed-uint32 weights is
    // not possible). The probe exercises the local adapter against the pinned
    // runtime without loading the model. Absence of this key means "runtime can
    // never take LoRAs", which is the correct answer for wan22.
    loraProbeArgs: [MINIMAX_H3_LORA_PROBE_SCRIPT, MINIMAX_H3_REPO_DIR],
    fingerprintPackages: ['mlx', 'mlx-metal', 'mlx-vlm', 'transformers', 'huggingface-hub'],
  },
  minimax_h3_cuda: {
    id: 'minimax_h3_cuda',
    label: 'MiniMax H3 CUDA',
    venvPython: MINIMAX_H3_CUDA_VENV_PYTHON,
    repoDir: MINIMAX_H3_CUDA_REPO_DIR,
    installEnvVar: 'INSTALL_MINIMAX_H3_CUDA',
    // Cache-only: see minimax_h3 above. The Video Gen UI owns every download.
    cacheOnly: true,
    killProcessGroup: true,
    // Everything this runtime executes is an installed distribution, so there
    // is no `expectedRevision` / `sourcePath` clean-checkout probe to run: the
    // `==` set in scripts/ml/requirements/requirements-minimax-h3-cuda.txt is the pin. `repoUrl`
    // is therefore the integration's documentation rather than a clone source —
    // there is no checkout under repoDir, only the venv.
    repoUrl: 'https://huggingface.co/docs/diffusers/main/en/api/pipelines/minimax_h3',
    // Because `repoUrl` is documentation here, the install banner must not say
    // PortOS fetches the runtime "from" it — this names what is actually
    // installed. Optional: a runtime that clones its repoUrl leaves it unset and
    // the banner falls back to the URL, which is accurate for those.
    installSourceLabel: 'pinned PyPI wheels',
    // Three things must hold before a render is even attempted, and each fails
    // as an unusable install rather than as a bad render: diffusers must carry
    // the H3 modular integration (merged to main after v0.39.0 and released in
    // diffusers 0.40.0; the requirements file now pins 0.42.0),
    // torchao must be present
    // (int8 weight-only is the only way the 133 GB bf16 pair fits a consumer
    // card), and CUDA must actually be visible. A CPU-only torch is the trap
    // here: it installs cleanly on Windows, hides the setup banner, and then
    // renders a 33B model on the CPU.
    importProbe: 'import torch; from diffusers import MiniMaxH3Transformer3DModel; from diffusers.modular_pipelines.minimax_h3 import MiniMaxH3ImageReference; import torchao; assert torch.cuda.is_available(), "no CUDA device"',
    // Mirror scripts/ml/generate_minimax_h3_cuda.py's emit_runtime_fingerprint list.
    fingerprintPackages: ['torch', 'diffusers', 'transformers', 'torchao', 'accelerate', 'huggingface-hub'],
    loraProbeArgs: [join(PATHS.root, 'scripts', 'ml', 'minimax_h3_cuda_lora.py'), '--probe'],
  },
  ltx25_cuda: {
    id: 'ltx25_cuda',
    label: 'LTX-2.5 CUDA',
    venvPython: LTX25_CUDA_VENV_PYTHON,
    repoDir: LTX25_CUDA_REPO_DIR,
    installEnvVar: 'INSTALL_LTX25_CUDA',
    cacheOnly: true,
    killProcessGroup: true,
    repoUrl: 'https://github.com/Lightricks/LTX-2',
    installSourceLabel: 'official Lightricks ltx-core / ltx-pipelines packages',
    currencyProbeArgs: [join(PATHS.root, 'scripts', 'ml', 'ltx25_cuda_currency.py'), join(PATHS.root, 'scripts', 'ml', 'requirements', `requirements-ltx25-cuda-${process.platform === 'win32' ? 'windows' : 'linux'}.lock.txt`)],
    importProbe: 'import torch; import ltx_core, ltx_pipelines; from ltx_pipelines.distilled import DistilledPipeline; assert torch.cuda.is_available(), "no CUDA device"',
    fingerprintPackages: ['torch', 'ltx-core', 'ltx-pipelines', 'transformers', 'accelerate', 'huggingface-hub'],
  },
  wan22_cuda: {
    id: 'wan22_cuda',
    label: 'Wan 2.2 CUDA',
    venvPython: WAN22_CUDA_VENV_PYTHON,
    repoDir: WAN22_CUDA_REPO_DIR,
    installEnvVar: 'INSTALL_WAN22_CUDA',
    cacheOnly: true,
    killProcessGroup: true,
    repoUrl: 'https://huggingface.co/docs/diffusers/main/api/pipelines/wan',
    installSourceLabel: 'pinned Diffusers and CUDA PyTorch packages',
    currencyProbeArgs: ['-c', String.raw`import importlib.metadata as m, re, sys
from pathlib import Path
pins = re.findall(r'^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;\\]+)', Path(sys.argv[1]).read_text(encoding='utf-8'), re.M)
assert pins, 'empty runtime lock'
current = sys.version_info[:2] == (3, 11) and not (Path(sys.base_prefix) / 'conda-meta').is_dir()
try:
 current = current and all(m.version(name) == version for name, version in pins)
except m.PackageNotFoundError:
 current = False
# Repair syncs away retired video dependencies; the runner uses the host FFmpeg.
current = current and all(next(m.distributions(name=name), None) is None for name in ('av', 'imageio', 'imageio-ffmpeg'))
sys.exit(0 if current else 78)
`, join(PATHS.root, 'scripts', 'ml', 'requirements', `requirements-wan22-cuda-${process.platform === 'win32' ? 'windows' : 'linux'}.lock.txt`)],
    importProbe: 'import torch, hf_xet; from diffusers import AutoencoderKLWan, WanPipeline; assert torch.cuda.is_available(), "no CUDA device"',
    fingerprintPackages: ['torch', 'diffusers', 'transformers', 'accelerate', 'huggingface-hub', 'hf-xet'],
  },
  wan22: {
    id: 'wan22',
    label: 'Wan 2.2 MLX',
    venvPython: WAN22_VENV_PYTHON,
    repoDir: WAN22_REPO_DIR,
    installEnvVar: 'INSTALL_WAN22',
    killProcessGroup: true,
    repoUrl: 'https://github.com/lpalbou/mlx-gen',
    expectedRevision: WAN22_EXPECTED_REVISION,
    pinEnvVar: 'WAN22_PIN',
    currencyProbeArgs: mlxVideoCurrencyProbe('wan22'),
    importProbe: 'import mflux.models.wan.cli.wan_generate',
    // Mirror scripts/ml/generate_wan22.py's emit_runtime_fingerprint package list.
    fingerprintPackages: ['mlx-gen', 'mlx', 'mlx_metal', 'huggingface-hub'],
  },
  ltx2: {
    id: 'ltx2',
    label: 'LTX-2 MLX',
    venvPython: LTX2_VENV_PYTHON,
    repoDir: join(homedir(), '.portos', 'ltx-2-mlx'),
    installEnvVar: 'INSTALL_LTX2',
    repoUrl: 'https://github.com/dgrauet/ltx-2-mlx',
    expectedRevision: LTX2_EXPECTED_REVISION,
    pinEnvVar: 'LTX2_PIN',
    currencyProbeArgs: mlxVideoCurrencyProbe('ltx23'),
    // Matches the post-install check setup-image-video.sh runs after
    // `uv sync` (`import ltx_pipelines_mlx` is the canonical health signal
    // for this venv).
    importProbe: 'import ltx_pipelines_mlx',
    // Mirror scripts/ml/generate_ltx2.py's emit_runtime_fingerprint package list.
    fingerprintPackages: ['ltx_pipelines_mlx', 'ltx_core_mlx', 'mlx', 'mlx_metal'],
  },
  ltx25: {
    id: 'ltx25',
    label: 'LTX-2.5 MLX',
    venvPython: LTX25_VENV_PYTHON,
    repoDir: LTX25_REPO_DIR,
    installEnvVar: 'INSTALL_LTX25',
    repoUrl: 'https://github.com/dgrauet/ltx-2-mlx',
    expectedRevision: LTX25_EXPECTED_REVISION,
    pinEnvVar: 'LTX25_PIN',
    currencyProbeArgs: mlxVideoCurrencyProbe('ltx25'),
    importProbe: 'import ltx_pipelines_mlx',
    fingerprintPackages: ['ltx_pipelines_mlx', 'ltx_core_mlx', 'mlx', 'mlx_metal'],
    // The revision whose ancestral (SDE) Euler loop was READ and confirmed to
    // re-apply the conditioning mask after its renoise — the invariant an
    // image-to-video render depends on to keep frame one equal to the supplied
    // picture at every step, not only the last (#5422). This is deliberately a
    // literal rather than a reference to LTX25_EXPECTED_REVISION: bumping the
    // pin without re-reading that loop turns runtimes.test.js red, which is the
    // whole point. scripts/ml/generate_ltx2.py enforces the invariant against the
    // LIVE pin regardless, and refuses the render when it cannot.
    // At 6a25c29 the loop is `_ancestral_euler_denoising_loop` in
    // utils/samplers.py: after `step_fn(...)` injects noise it calls
    // `apply_denoise_mask(x_next, clean_latent, denoise_mask)` for video and
    // audio before casting back (read 2026-11-29, #20707).
    i2vAnchorVerifiedRevision: '6a25c29131bb5a99720f1d3a668b5bd435188a00',
  },
  fastvideo: {
    id: 'fastvideo',
    label: 'FastVideo MLX',
    venvPython: FASTVIDEO_VENV_PYTHON,
    repoDir: FASTVIDEO_REPO_DIR,
    installEnvVar: 'INSTALL_FASTVIDEO',
    killProcessGroup: true,
    repoUrl: 'https://github.com/hao-ai-lab/FastVideo',
    pinEnvVar: 'FASTVIDEO_PIN',
    expectedRevision: 'fa2d1324c60050cd65209c6aaeac470e7fb412f5',
    currencyProbeArgs: mlxVideoCurrencyProbe('fastvideo', 'sys.version_info[:2] >= (3, 11)'),
    importProbe: 'import fastvideo; import mlx.core',
    fingerprintPackages: ['fastvideo', 'mlx', 'mlx_metal', 'torch', 'transformers', 'huggingface-hub'],
  },
});

export const BYOV_VIDEO_RUNTIMES = Object.freeze(new Set(Object.keys(BYOV_RUNTIME_INFO)));

// Only these BYOV runtimes drive MLX/Metal on macOS. Keep this execution fact
// here with the runtime registry, rather than teaching each spawn site which
// model names need the M5 GPU-watchdog mitigation.
export const BYOV_MLX_VIDEO_RUNTIMES = Object.freeze(new Set([
  'wan22', 'ltx2', 'ltx25', 'fastvideo', 'minimax_h3',
]));
export const runtimeUsesMlx = (runtime) => BYOV_MLX_VIDEO_RUNTIMES.has(runtime);

// Per-runtime EXECUTION facts, read off the registry rather than re-derived from
// a runtime id at the spawn site. Both are "key absent means off", the same
// convention `loraProbeArgs` / `expectedRevision` already use here — so the next
// cache-only or group-killed runtime is a line in the table above rather than an
// edit to the child-spawn path in local.js.
export const runtimeIsCacheOnly = (runtime) => BYOV_RUNTIME_INFO[runtime]?.cacheOnly === true;
export const runtimeNeedsProcessGroupKill = (runtime) => BYOV_RUNTIME_INFO[runtime]?.killProcessGroup === true;

// Does this model render through the legacy CUDA helper, `generate_win.py`?
// Despite its historical name, the diffusers script is portable CUDA Python and
// runs on Linux as well as Windows. Windows keeps its legacy fallback for any
// non-BYOV model; Linux reaches it only for an entry that explicitly declares
// `cuda_video`, so a Linux custom `mlx_video` entry cannot silently ignore its
// own repo. This replaces the bare win32 predicate that used to be spelled at
// three separate sites in local.js.
//
// Unlike H3 CUDA, the legacy helper accepts just the first conditioning image.
export const routesToWindowsHelper = (model) => (
  process.platform === 'win32'
    ? !BYOV_VIDEO_RUNTIMES.has(model?.runtime)
    : process.platform !== 'darwin' && model?.runtime === 'cuda_video'
);

// Runtimes whose FFLF *last* frame is a real conditioning anchor rather than an
// advisory hint: ltx2 runs a true keyframe-interpolation pipeline, and
// both MiniMax H3 runtimes pack both frames as fl2va conditioning rows (the
// anchoring is the checkpoint's, so the MLX and CUDA runners agree). Every other runtime
// conditions on a single frame and drops the other. Declared once here because
// three consumers must agree — buildArgs (which forwards it), the last-frame
// resize in local.js (wasted ffmpeg work otherwise), and the client's
// "last frame is advisory" note, which reads it off the model payload via
// `lastFrameAnchored`.
export { LAST_FRAME_ANCHORED_RUNTIMES };

export const modelAnchorsLastFrame = (model) => LAST_FRAME_ANCHORED_RUNTIMES.has(model?.runtime);

export async function isByovRuntimeInstalled(runtimeId) {
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!info) return false;
  return pathExists(info.venvPython);
}

// Each invalidation detaches both the cached verdicts and their flights.
const byovProbeStates = new Map();
export function invalidateByovReadyCache(runtimeId) {
  if (runtimeId) byovProbeStates.delete(runtimeId); else byovProbeStates.clear();
}

function statIfPresent(path) {
  return stat(path).catch((err) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return undefined;
    throw err;
  });
}

function fileStamp(entry) {
  return entry && [entry.ino, entry.size, entry.mtimeMs, entry.ctimeMs].join(':');
}

async function gitStateKey({ repoDir, sourcePath }) {
  const gitDir = join(repoDir, '.git');
  const head = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim();
  const oid = /^[a-f0-9]{40}$/;
  let ref;
  let packed;
  if (!oid.test(head)) {
    const name = /^ref: (refs\/[-\w./]+)$/.exec(head)?.[1];
    if (!name || name.includes('..') || name.endsWith('/')) return null;
    ref = await readFile(join(gitDir, name), 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    });
    if (ref === undefined) packed = await statIfPresent(join(gitDir, 'packed-refs'));
    if (ref === undefined ? !packed : !oid.test(ref.trim())) return null;
  }

  const gitFiles = await Promise.all(
    ['HEAD', 'index', 'config', 'info/exclude'].map((name) => statIfPresent(join(gitDir, name))),
  );
  if (!sourcePath) return [head, ref, fileStamp(packed), gitFiles.map(fileStamp)];

  // Git metadata misses unstaged edits and new modules. Observe only the
  // package covered by the existing scoped git status check.
  const root = join(repoDir, sourcePath);
  const files = await readdir(root, { recursive: true, withFileTypes: true });
  const paths = files.map((entry) => join(entry.parentPath, entry.name)).sort();
  const tree = [];
  for (let start = 0; start < paths.length; start += 64) {
    tree.push(...await Promise.all(paths.slice(start, start + 64).map(async (path) => (
      [relative(root, path), fileStamp(await lstat(path))]
    ))));
  }
  const [rootStamp, ignore] = await Promise.all([lstat(root), statIfPresent(join(repoDir, '.gitignore'))]);
  return [head, ref, fileStamp(packed), gitFiles.map(fileStamp), fileStamp(rootStamp), fileStamp(ignore), tree];
}

async function observeCurrencyState(info) {
  try {
    const python = await stat(info.venvPython);
    if (info.expectedVersion) return fileStamp(python);
    const venvDir = dirname(dirname(info.venvPython));
    const posixLib = join(venvDir, 'lib');
    const versions = await statIfPresent(posixLib) ? await readdir(posixLib) : [];
    const paths = [
      join(venvDir, 'pyvenv.cfg'),
      join(venvDir, 'Lib', 'site-packages'),
      ...versions.sort().map((name) => join(posixLib, name, 'site-packages')),
    ];
    const lockPath = info.currencyProbeArgs?.at(-1);
    const [lock, git, ...venv] = await Promise.all([
      lockPath && stat(lockPath),
      info.expectedRevision && gitStateKey(info),
      ...paths.map(statIfPresent),
    ]);
    if (git === null) return null;
    return JSON.stringify([fileStamp(python), fileStamp(lock), git, venv.map(fileStamp)]);
  } catch {
    // Unobservable layouts still run the real probes without caching.
    return null;
  }
}

function getByovProbeState(runtimeId) {
  let state = byovProbeStates.get(runtimeId);
  if (!state) {
    state = { currentFlight: createSingleFlight(), readyFlight: createSingleFlight() };
    byovProbeStates.set(runtimeId, state);
  }
  return state;
}

async function checkByovCurrency(info, state) {
  return state.currentFlight.run(info.id, async () => {
    if (!await pathExists(info.venvPython)) {
      state.currency = undefined;
      state.readyKey = undefined;
      return { current: false };
    }
    const key = await observeCurrencyState(info);
    if (key !== null && state.currency?.key === key) return state.currency;

    // Any observed change must invalidate readiness, even when currency fails.
    state.readyKey = undefined;
    const previous = state.currency;
    state.currency = undefined;

    if (info.expectedRevision && !await isByovRuntimeSourceCurrent(info)) return { current: false };
    let stale = false;
    let current = true;
    if (info.currencyProbeArgs) {
      current = await runVenvProbe(info.venvPython, info.currencyProbeArgs, `${info.id} locked dependencies`, {
        staleExitCode: 78,
        onStale: () => {
          stale = true;
          return previous?.current !== false;
        },
      });
    } else if (info.expectedVersion) {
      current = await isByovRuntimeVersionCurrent(info);
    }

    const verdict = { key, current };
    // Do not cache a verdict across a mutation or use a superseded positive
    // verdict to start a readiness probe.
    if (key !== null && key !== await observeCurrencyState(info)) return { current: false };
    if (key !== null && (current || stale)) state.currency = verdict;
    return verdict;
  });
}

export async function checkByovRuntimeReadiness(runtimeId, shouldProbe = () => true) {
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!info) return { current: false, packagesReady: false };
  const state = getByovProbeState(runtimeId);
  const { current, key } = await checkByovCurrency(info, state);
  if (byovProbeStates.get(runtimeId) !== state) return { current: false, packagesReady: false };
  if (!current || !shouldProbe()) return { current, packagesReady: false };

  // The pinned executable's --version check also establishes readiness.
  if (info.expectedVersion) return { current, packagesReady: true };
  const packagesReady = await state.readyFlight.run(key, async () => {
    if (key !== null && state.readyKey === key) return true;
    const ready = await runVenvProbe(
      info.venvPython, info.probeArgs || ['-c', info.importProbe], `${runtimeId} readiness`,
    );
    if (key !== null && key !== await observeCurrencyState(info)) return false;
    if (byovProbeStates.get(runtimeId) !== state) return false;
    if (ready && key !== null) state.readyKey = key;
    return ready;
  });
  return { current, packagesReady };
}

export async function isByovRuntimeReady(runtimeId) {
  return (await checkByovRuntimeReadiness(runtimeId)).packagesReady;
}

// How much probe stderr to retain. The probes emit single diagnostic lines, so
// a few KB is generous; an unbounded buffer on a child that wedges mid-spew is
// its own failure mode. The TAIL is what we keep — Python prints the exception
// last, under whatever traceback preceded it.
const VENV_PROBE_STDERR_LIMIT = 4096;

// Collapse captured probe stderr to one log line. An empty capture reports
// itself explicitly rather than shortening the message: "the probe failed and
// said nothing" must not read like "the probe was never run".
const summarizeProbeStderr = (stderr) => stderr.replace(/\s+/g, ' ').trim() || '(no stderr output)';

// Spawn one boolean probe in a BYOV venv. Bounded (30s SIGKILL) so a wedged
// import can't pin a request open; any spawn/exit/timeout failure is `false`.
//
// stderr is piped and echoed on every negative outcome because it is the only
// channel these probes have: they name the exact import or seam that broke.
// The resolve contract stays a boolean — the reason goes to the log, not the
// return value. stdout stays ignored deliberately: nothing reads it, and an
// unread pipe can fill and block the child.
//
// Two negative outcomes, deliberately different icons: a non-zero exit is the
// probe ANSWERING — for the LoRA probe, "the runtime plus adapter cannot apply"
// is the documented normal verdict (see scripts/ml/minimax_h3_lora_probe.py),
// cached as a legitimate `false` — while a spawn error or timeout means it
// never answered at all. Calling the first one a failure cries wolf on every
// healthy install with an incompatible runtime.
//
// `label` names the runtime and which probe ran, so a status request that fans
// out over several runtimes produces attributable lines. It must never carry a
// filesystem path — venv paths embed the OS username.
function runVenvProbe(venvPython, args, label, { unsupportedExitCode, staleExitCode, onStale } = {}) {
  return new Promise((resolve) => {
    let stderr = '';
    let settled = false;
    let timer = null;
    const finish = (ok, icon, outcome, { routine = false, quiet = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ok && !quiet) {
        const log = routine ? console.log : console.error;
        log(`${icon} ${label} probe ${outcome}: ${summarizeProbeStderr(stderr)}`);
      }
      resolve(ok);
    };
    const child = spawn(venvPython, args, safeChildProcessOptions({
      env: withoutServerSecretsEnv(process.env),
      stdio: ['ignore', 'ignore', 'pipe'],
    }));
    // Decode as text on the stream, so a multi-byte character split across two
    // chunks survives rather than becoming U+FFFD. Slice per chunk, not once at
    // the end: that is what bounds the buffer.
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-VENV_PROBE_STDERR_LIMIT); });
    // These handlers run outside the request lifecycle, where a throw would
    // take the process down. Nothing in them can throw today, and nothing that
    // can may be added without its own guard.
    //
    // The timeout settles on the kill rather than waiting for `close`: the 30s
    // ceiling on the caller is the whole point of the timer, and stderr is
    // drained as it arrives, so what we hold is already everything the child
    // flushed.
    timer = setTimeout(() => {
      if (!child.killed) child.kill('SIGKILL');
      finish(false, '❌', 'timed out after 30s');
    }, 30000);
    child.on('close', (code, signal) => {
      if (staleExitCode !== undefined && code === staleExitCode && !signal) {
        // A timed-out probe already settled; its late exit is not a verdict.
        const report = !settled && (onStale?.() ?? true);
        finish(false, '🔄', 'needs a dependency upgrade', { routine: true, quiet: !report });
      } else if (unsupportedExitCode !== undefined && code === unsupportedExitCode && !signal) {
        finish(false, '🚫', 'does not support this capability', { routine: true });
      } else {
        finish(code === 0, '⚠️', signal ? `was killed by ${signal}` : `exited ${code}`);
      }
    });
    // Node's spawn-error message interpolates the full interpreter path, which
    // embeds the OS username — the code alone says what went wrong.
    child.on('error', (err) => finish(false, '❌', `could not be spawned (${err?.code || 'unknown error'})`));
  });
}

// Probed LoRA-capability verdicts per runtime. Booleans only — a missing entry
// is "never probed", which is deliberately NOT the same as a probed `false`:
// the sync accessor below must tell "we don't know yet" from "we asked and this
// runner can't". Both outcomes are cached once resolved (a checkout can't grow a
// LoRA applicator without a reinstall, and the install route invalidates); the
// concurrent-probe coalescing lives in the single-flight, not in this Map.
const loraCapabilityCache = new Map();
const loraProbeFlight = createSingleFlight();
export function invalidateByovLoraCapabilityCache(runtimeId) {
  if (runtimeId) a2vLoraStageCache.delete(runtimeId); else a2vLoraStageCache.clear();
  if (runtimeId) loraCapabilityCache.delete(runtimeId); else loraCapabilityCache.clear();
}

// Authoritative (async) answer: may this runtime take user LoRAs? Runtimes with
// no `loraProbeArgs` can never take them. An installed-but-unprobed runtime runs
// the probe once; the result is cached for the life of the process. An
// uninstalled runtime is NOT cached, matching isByovRuntimeReady's policy that
// negatives stay re-checkable so a finished install reflects immediately.
export async function resolveByovRuntimeLoraCapable(runtimeId) {
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!info?.loraProbeArgs) return false;
  const cached = loraCapabilityCache.get(runtimeId);
  if (cached !== undefined) return cached;
  return loraProbeFlight.run(runtimeId, async () => {
    if (!await pathExists(info.venvPython)) return false;
    const capable = await runVenvProbe(info.venvPython, info.loraProbeArgs, `${runtimeId} LoRA-capability`);
    loraCapabilityCache.set(runtimeId, capable);
    return capable;
  });
}

// A profile request verifies the sampler seams independently of the optional
// user-LoRA capability. No model weights or network access enter this probe.
export async function resolveMiniMaxH3MlxSpeedCapable(profileId) {
  if (!await pathExists(MINIMAX_H3_VENV_PYTHON) || !await isByovRuntimeCurrent('minimax_h3')) return false;
  return runVenvProbe(MINIMAX_H3_VENV_PYTHON, [
    join(PATHS.root, 'scripts', 'ml', profileId === 'pika-h3-flex-mlx-6step' ? '_minimax_h3_mlx_flex.py' : '_minimax_h3_mlx_lightx2v.py'), '--probe',
    MINIMAX_H3_REPO_DIR, MINIMAX_H3_EXPECTED_REVISION,
  ], 'MiniMax H3 MLX LightX2V');
}

// Sync read of the same fact, for the sync paths that decorate model payloads
// (decorateVideoModel in local.js). Only a probed verdict counts — an unprobed
// runtime reads as "not capable", so the gate fails CLOSED and the UI never
// offers a LoRA control the render would then refuse. Warms the cache in the
// background so the next read reflects the truth; every path that REJECTS on
// this awaits resolveByovRuntimeLoraCapable() first, so it never decides on a
// cold read.
export function byovRuntimeLoraCapable(runtimeId) {
  const cached = loraCapabilityCache.get(runtimeId);
  if (cached !== undefined) return cached;
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (info?.loraProbeArgs) {
    resolveByovRuntimeLoraCapable(runtimeId).catch(() => {});
  }
  return false;
}

// Resolve every probe-gated runtime's LoRA verdict up front, so a caller that
// then reads the SYNC accessor above gets a probed answer instead of its
// fail-closed default. Exists because that default is indistinguishable from a
// real "no" once it is serialized into a payload: a model list built on a cold
// cache tells the client the runtime cannot take LoRAs, and the background warm
// that follows corrects the server without correcting the client, which fetched
// that list once. The user then sees "this runtime did not pass the probe" for
// the life of the page on an install where the probe passes.
//
// Cheap enough to await on a request path: the probe is a bare MLX import with
// no model load (tens of ms), and an INSTALLED runtime's verdict caches either
// way for the life of the process — so this is one spawn per server start, not
// the per-request python probe that /model-context exists to avoid. Its worst
// case is runVenvProbe's 30s SIGKILL ceiling, paid once by whichever request
// warms a wedged interpreter. Runtimes that declare no `loraProbeArgs`, and
// installed-but-absent venvs, are answered without a child at all — resolve
// short-circuits on both before it reaches the probe.
export async function warmByovLoraCapabilities() {
  // No `loraProbeArgs` filter here: resolve owns that predicate and returns
  // early on it, so re-encoding the gate would only give it a second home.
  // `.catch` because this runs on a request path where a future throw must not
  // take the whole model-list response down with it — the values are discarded.
  await Promise.all(Object.keys(BYOV_RUNTIME_INFO)
    .map(async (runtimeId) => {
      await resolveByovRuntimeLoraCapable(runtimeId).catch(() => {});
      await resolveA2vLoraStageCapable(runtimeId).catch(() => {});
    }));
}

// Single user-facing reason a video model can't take LoRAs. Lives here, beside
// the capability data it reads, so the enqueue gate (prepareParams) and the
// render gate (local.js buildArgs) can't drift into telling the user two
// different stories — and so a future probe-gated runtime adds one branch, not
// two more copies of a paragraph.
export function videoLoraUnsupportedError(model, modelId) {
  if (model?.runtime === 'minimax_h3') {
    return new ServerError(
      `The installed MiniMax H3 runtime cannot apply LoRAs. Model "${modelId}" has a quantized DiT, so PortOS needs its quantization-aware render-time adapter to pass the runtime capability probe. Repair the H3 runtime from Video Gen, then retry.`,
      { status: 400, code: 'MINIMAX_H3_LORA_UNSUPPORTED' },
    );
  }
  if (model?.runtime === 'minimax_h3_cuda') {
    // Do NOT fall through to the LTX-2 suggestion below: those are macOS/MLX
    // entries, and this runtime only appears in the Windows catalog, so the
    // advice would name models the user cannot select.
    return new ServerError(
      `The installed MiniMax H3 CUDA runtime cannot apply split Diffusers LoRAs. Repair the H3 CUDA runtime in Video Gen to install the pinned scheduler and quantization-aware adapter support, then retry model "${modelId}".`,
      { status: 400, code: 'MINIMAX_H3_LORA_UNSUPPORTED' },
    );
  }
  return new ServerError(
    `LoRAs aren't supported on this model. Model "${modelId}" runs on "${model?.runtime || 'mlx_video'}" — use an LTX-2.x model (dgrauet ltx2, or the bf16 Unified Beta).`,
    { status: 400, code: 'LORAS_REQUIRE_LTX2' },
  );
}

// Resolve a checkout's exact revision without trusting a mutable tag/branch.
// A stale source revision, executable version or dependency lock makes the UI
// offer Repair / Upgrade; nothing runs at boot.
export function isPinnedSourceStatusClean(stdout, expectedRevision) {
  const lines = String(stdout).split(/\r?\n/).filter(Boolean);
  const oid = lines.find((line) => line.startsWith('# branch.oid '))?.slice('# branch.oid '.length);
  return oid === expectedRevision && lines.every((line) => line.startsWith('# '));
}

export async function isByovRuntimeCurrent(runtimeId) {
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!(info?.expectedRevision || info?.expectedVersion || info?.currencyProbeArgs)) return true;
  const state = getByovProbeState(runtimeId);
  const { current } = await checkByovCurrency(info, state);
  return byovProbeStates.get(runtimeId) === state && current;
}

function isByovRuntimeVersionCurrent(info) {
  return new Promise((resolve) => {
    let stdout = '';
    const child = spawn(info.venvPython, ['--version'], safeChildProcessOptions({
      env: withoutServerSecretsEnv(process.env),
      stdio: ['ignore', 'pipe', 'ignore'],
    }));
    const timer = setTimeout(() => { if (!child.killed) child.kill('SIGKILL'); resolve(false); }, 10000);
    timer.unref?.();
    child.stdout.on('data', (chunk) => { if (stdout.length < 128) stdout += chunk.toString(); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 && stdout.trim() === info.expectedVersion);
    });
    child.on('error', () => { clearTimeout(timer); resolve(false); });
  });
}

// Cap git status/rev-parse stdout at 64 KiB and fail closed if exceeded so
// long branch headers never truncate dirty entries into a clean pass.
const GIT_STATUS_STDOUT_CAP = 64 * 1024;

async function isByovRuntimeSourceCurrent(info) {
  if (!await pathExists(join(info.repoDir, '.git'))) return false;
  return new Promise((resolve) => {
    let stdout = '';
    let truncated = false;
    const args = info.sourcePath
      ? ['--no-optional-locks', '-C', info.repoDir, 'status', '--porcelain=v2', '--branch', '--untracked-files=all', '--', info.sourcePath]
      : ['-C', info.repoDir, 'rev-parse', 'HEAD'];
    const child = spawn('git', args, safeChildProcessOptions({
      env: withoutServerSecretsEnv(process.env),
      stdio: ['ignore', 'pipe', 'ignore'],
    }));
    const timer = setTimeout(() => { if (!child.killed) child.kill('SIGKILL'); resolve(false); }, 10000);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      if (truncated) return;
      const text = chunk.toString();
      if (stdout.length + text.length > GIT_STATUS_STDOUT_CAP) {
        truncated = true;
        return;
      }
      stdout += text;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (truncated) return resolve(false);
      const current = info.sourcePath
        ? isPinnedSourceStatusClean(stdout, info.expectedRevision)
        : stdout.trim() === info.expectedRevision;
      resolve(code === 0 && current);
    });
    child.on('error', () => { clearTimeout(timer); resolve(false); });
  });
}

// Throws the same shape the per-runtime buildArgs used to throw inline — a
// 500 with a stable runtime-specific code the route layer and tests already
// match against. Keep `runtimeId.toUpperCase()` so every runtime retains its
// stable, specific error code.
export async function assertByovRuntimeInstalled(runtimeId) {
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!info) return;
  if (await pathExists(info.venvPython)) return;
  throw new ServerError(
    `${info.label} runtime is not installed. Install or repair it from Video Gen's model setup panel.`,
    { status: 500, code: `${runtimeId.toUpperCase()}_VENV_MISSING` },
  );
}

// Cache runtime fingerprints per BYOV runtime for the life of the process.
// An entry holds EITHER a resolved fingerprint object (success — stable until a
// reinstall) OR the in-flight Promise while a probe runs, so overlapping
// /status calls await one shared probe instead of spawning a stampede of python
// children. Errors (timeout / spawn-fail / unparseable) are NOT cached — the
// entry is dropped on failure so a freshly finished install reflects on the
// next /status. invalidate on (re)install.
const fingerprintCache = new Map();
export function invalidateRuntimeFingerprintCache(runtimeId) {
  if (runtimeId) fingerprintCache.delete(runtimeId); else fingerprintCache.clear();
}

// Max bytes of probe stdout to buffer — the fingerprint JSON is a few hundred
// bytes; cap it so a misbehaving venv that spews warnings to stdout can't bloat
// the Node heap. A truncated payload simply fails to parse → { error }.
const FINGERPRINT_STDOUT_CAP = 64 * 1024;

// Run the standalone probe in one installed BYOV venv → its fingerprint object
// ({ runtime, versions, chip, os, python }) or { error } on any failure.
// Best-effort and bounded (15s SIGKILL) so a wedged venv can't hang /status.
async function probeRuntimeFingerprint(runtimeId) {
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!info || !await pathExists(info.venvPython)) return null;
  // A resolved object OR an in-flight Promise both short-circuit here; only a
  // missing/dropped entry (undefined) triggers a fresh probe.
  const cached = fingerprintCache.get(runtimeId);
  if (cached !== undefined) return cached;
  const inFlight = (async () => {
    const result = await new Promise((resolve) => {
      let out = '';
      const child = spawn(
        info.venvPython,
        info.fingerprintProbeArgs
          || [RUNTIME_FINGERPRINT_SCRIPT, runtimeId, ...(info.fingerprintPackages || [])],
        safeChildProcessOptions({ env: withoutServerSecretsEnv(process.env), stdio: ['ignore', 'pipe', 'ignore'] }),
      );
      const timer = setTimeout(() => { if (!child.killed) child.kill('SIGKILL'); resolve({ error: 'timeout' }); }, 15000);
      timer.unref?.();
      child.stdout.on('data', (c) => { if (out.length < FINGERPRINT_STDOUT_CAP) out += c.toString(); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) return resolve({ error: `exit ${code}` });
        const lastLine = out.trim().split('\n').filter(Boolean).pop() || '';
        if (info.fingerprintProbeArgs) {
          return resolve({
            runtime: runtimeId,
            versions: { [info.fingerprintVersionKey || runtimeId]: lastLine },
            ...hostRuntimeFingerprint(),
          });
        }
        // The Python probe prints exactly one JSON line; take the last non-empty
        // line defensively in case a venv import prints a stray warning.
        try { resolve(JSON.parse(lastLine)); } catch { resolve({ error: 'unparseable' }); }
      });
      child.on('error', () => { clearTimeout(timer); resolve({ error: 'spawn-failed' }); });
    });
    // Keep successful results cached; drop the in-flight entry on failure so the
    // next request re-probes (don't cache errors).
    if (result && !result.error) fingerprintCache.set(runtimeId, result);
    else fingerprintCache.delete(runtimeId);
    return result;
  })();
  fingerprintCache.set(runtimeId, inFlight);
  return inFlight;
}

// Reuse needs current evidence, rather than the status page's process-lifetime
// observation. Missing/unverified runtime evidence leaves reactive recovery intact.
export async function currentMetalProfileFingerprint(runtimeId) {
  if (!BYOV_RUNTIME_INFO[runtimeId]?.expectedRevision || !await isByovRuntimeCurrent(runtimeId)) return null;
  invalidateRuntimeFingerprintCache(runtimeId);
  const fingerprint = await probeRuntimeFingerprint(runtimeId);
  return fingerprint?.error ? null : fingerprint;
}

// Host runtime fingerprint computed in Node — cheap, always present (no python).
// chip/os/arch are useful even before any BYOV runtime is installed.
export function hostRuntimeFingerprint() {
  return {
    chip: cpus()?.[0]?.model || 'unknown',
    os: `${osType()} ${osRelease()}`,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
  };
}

// Full runtime block for GET /api/video-gen/status: the Node-side host info plus
// per-installed-BYOV-runtime resolved package versions. Surfaces "what am I
// running" so a garbled-output bug report carries the exact numerical stack
// without running a render (#1325).
//
// NON-BLOCKING: /status is the page-load probe that populates the models list +
// install/runtime gates, so it must never wait on a python fingerprint probe (a
// cold or wedged venv could otherwise stall the whole Video Gen page for up to
// the 15s probe timeout). We therefore return host info immediately plus only
// the fingerprints already resolved in cache, and kick off a background warm for
// any uncached installed runtime so its versions appear on the next /status.
export async function resolveRuntimeFingerprint() {
  const runtimes = {};
  for (const id of Object.keys(BYOV_RUNTIME_INFO)) {
    if (!await isByovRuntimeInstalled(id)) continue;
    const cached = fingerprintCache.get(id);
    if (cached && typeof cached.then !== 'function') {
      // A resolved fingerprint object (never an error — errors aren't cached).
      runtimes[id] = cached;
    } else if (cached === undefined) {
      // Not cached and not already in flight — warm it in the background; the
      // result lands in the cache for a subsequent /status. Fire-and-forget.
      probeRuntimeFingerprint(id).catch(() => {});
    }
    // An in-flight Promise means a warm is already running — skip (don't await).
  }
  return { host: hostRuntimeFingerprint(), runtimes };
}

/**
 * Single runtime fingerprint to quote in a crash/failure report. Prefers the
 * fingerprint the dead child itself emitted (`RUNTIME:` line → `job.runtime`) —
 * that's the exact venv that just crashed. Falls back to the /status probe's
 * already-resolved entry for this render's runtime, then to host-only info, so
 * even the bare `mlx_video.generate_av` path (which emits no `RUNTIME:` line)
 * still names the chip + OS build.
 *
 * Non-blocking and non-throwing by construction: resolveRuntimeFingerprint()
 * returns only cached runtime entries (warming the rest in the background), so a
 * cold or wedged venv can never stall a failure message.
 *
 * @param {object} [ctx]
 * @param {object|null} [ctx.emitted] - fingerprint the child emitted (job.runtime)
 * @param {string|null} [ctx.runtimeId] - BYOV runtime id of the model being rendered
 * @returns {Promise<object|null>}
 */
export async function pickDeathFingerprint({ emitted = null, runtimeId = null } = {}) {
  if (emitted && typeof emitted === 'object') return emitted;
  const block = await resolveRuntimeFingerprint().catch(() => null);
  if (!block) return null;
  return (runtimeId && block.runtimes?.[runtimeId]) || block.host || null;
}

// This capability is separate from ordinary user LoRAs: only inspected A2V
// stage seams may change their strength mid-render. No weights are loaded.
const a2vLoraStageCache = new Map();
const a2vLoraStageFlight = createSingleFlight();
export const a2vLoraStageCapable = (runtimeId) => a2vLoraStageCache.get(runtimeId) === true;
export async function resolveA2vLoraStageCapable(runtimeId, { fresh = false } = {}) {
  if (!['ltx2', 'ltx25'].includes(runtimeId)) return false;
  const cached = a2vLoraStageCache.get(runtimeId);
  if (!fresh && cached !== undefined) return cached;
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!await pathExists(info.venvPython)) return false;
  return a2vLoraStageFlight.run(runtimeId, async () => {
    const capable = await runVenvProbe(info.venvPython,
      [join(PATHS.root, 'scripts', 'ml', 'ltx_a2v_lora_probe.py')], `${runtimeId} A2V stage LoRA capability`, { unsupportedExitCode: 2 });
    a2vLoraStageCache.set(runtimeId, capable);
    return capable;
  });
}
