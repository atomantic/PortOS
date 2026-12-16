#!/usr/bin/env python3
"""
PortOS MuScriptor runner — local audio → MIDI transcription.
Spawned by `server/services/audioMidiTranscription.js` for the Rounds
reference-audio workbench and the Music Video parsing system.

MuScriptor (https://github.com/muscriptor/muscriptor) is a multi-instrument
music-transcription model (small/medium/large variants, weights auto-download
from HuggingFace on first use). It installs as the `muscriptor` pip package
into an opt-in venv: `INSTALL_MUSCRIPTOR=1 bash scripts/setup-image-video.sh`
(see server/lib/pythonSetup.js resolveMuscriptorPython).

CLI contract (mirrors the generate_* audio sidecars):
  --audio <path>     input audio (the server converts unsupported containers)
  --output <path>    output .mid path
  --model <size>     small | medium | large (default medium)
  [--runtime-dir <dir>]  optional sys.path prepend for a vendored checkout

Progress protocol (mirrors the image/video/musicgen sidecars): STAGE:<name>
[:detail] lines on stderr drive the JS-side progress display; a final
`RESULT:<json>` line on stdout reports the written path, byte count and the
beat grid MuScriptor returned (`beatGrid`, JSON or null).
"""

import argparse
import math
import os
import sys
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

# Share the canonical HuggingFace error → USER_ERROR: translation with the
# image/video runners. MuScriptor's weights live in a *gated* HF repo, so a
# first download without an accepted license raises GatedRepoError; the
# decorator walks the cause chain and emits a structured
# `USER_ERROR:gated_repo:<repo>` line (which the server classifies deep-linkably)
# instead of a raw traceback the JS side has to prose-match. `_runner_common`
# imports only stdlib at module load (torch/huggingface_hub are lazy), so this
# is safe from the muscriptor venv.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from _runner_common import emit_result, install_hf_error_handler, log_stage  # noqa: E402


def _check_runtime_version():
    profile = "mlx" if sys.platform == "darwin" else "cuda"
    pins = Path(__file__).parent / "requirements" / f"requirements-muscriptor-{profile}.txt"
    expected = next(line.split("==", 1)[1] for line in pins.read_text().splitlines()
                    if line.startswith("muscriptor=="))
    try:
        installed = version("muscriptor")
    except PackageNotFoundError:
        installed = "not installed"
    if installed == expected:
        return True
    print(f"ERROR: MuScriptor version mismatch (installed {installed}, expected {expected}). "
          "Run INSTALL_MUSCRIPTOR=1 bash scripts/setup-image-video.sh to repair the runtime, then retry.",
          file=sys.stderr, flush=True)
    return False


def _import_model_class(runtime_dir):
    """Resolve muscriptor's TranscriptionModel class.

    MuScriptor ships as a pip package, so we normally import it straight from
    the venv. `runtime_dir` is honored for parity with the other audio
    sidecars — a vendored checkout can be prepended to sys.path. Raising a
    clear ImportError lets the JS side surface "run the installer" rather than
    a bare traceback.
    """
    if runtime_dir and os.path.isdir(runtime_dir) and runtime_dir not in sys.path:
        sys.path.insert(0, runtime_dir)
    try:
        from muscriptor import TranscriptionModel  # type: ignore
        return TranscriptionModel
    except ImportError as exc:
        raise ImportError(
            "Could not import muscriptor. Run "
            "`INSTALL_MUSCRIPTOR=1 bash scripts/setup-image-video.sh` to build "
            f"the venv (looked in: {runtime_dir or 'venv site-packages'})."
        ) from exc


def _load_model(TranscriptionModel, size):
    """Load the requested model size, tolerating signature drift.

    The documented API is `TranscriptionModel.load_model()` accepting a size
    keyword ("small" | "medium" | "large", default "medium"). If a future
    release changes the positional signature, fall back to the library default
    rather than failing the whole transcription.
    """
    try:
        return TranscriptionModel.load_model(size)
    except TypeError:
        log_stage("load-model", "size arg rejected — falling back to default model")
        return TranscriptionModel.load_model()


# A materialized model snapshot is hundreds of MB; the config/tokenizer/vocab
# files HF downloads *alongside* the weights are collectively well under this.
# Requiring the snapshot's total materialized size to clear this floor is what
# distinguishes a fully-downloaded repo from an interrupted download that only
# got the small files in before dying — the latter must still read as
# not-cached so the weights finish under the "Downloading model…" toast.
_WEIGHTS_MIN_BYTES = 50 * 1024 * 1024


def _weights_cached(size):
    """True when this size's weights appear fully downloaded in the HF hub cache.

    `TranscriptionModel.load_model()` auto-downloads the weights from the gated
    `MuScriptor/muscriptor-<size>` repo on first use, then loads a cached copy on
    every run after — but from the caller's side both look like the same opaque
    `load-model` stage that can sit for minutes on the first (download) call. We
    peek at the hub cache first so the JS side can show a distinct, honest
    "Downloading model weights…" phase (with a toast) only when a download is
    actually about to happen, instead of an unexplained multi-minute spinner.

    "Cached" requires a repo cache dir mentioning `muscriptor-<size>` whose
    `snapshots/` tree holds at least `_WEIGHTS_MIN_BYTES` of materialized data —
    not merely one non-empty file. HF creates each snapshot symlink as its blob
    finishes, so a download interrupted after the small config files but before
    the weights blob would otherwise false-positive as cached and hide the very
    download this feature exists to surface; the size floor requires the weights
    blob itself to be present. The repo-dir match is fuzzy (case-insensitive,
    substring) so a minor org/name-casing drift from the assumed
    `models--MuScriptor--muscriptor-<size>` still resolves.

    Heuristic and best-effort: the only cost of a wrong guess is a mislabeled
    stage, never a failed transcription. When the cache genuinely can't be
    located — a true first run, or a cache layout this can't recognize — it
    returns False and the caller emits `download-model`: exactly right for the
    first-run case (the common one), and at worst a spurious "Downloading…"
    label + toast on a cached load in the unlikely event the layout diverged.
    """
    hub_cache = (
        os.environ.get("HF_HUB_CACHE")
        or os.environ.get("HUGGINGFACE_HUB_CACHE")  # legacy var huggingface_hub still honors
        or (os.path.join(os.environ["HF_HOME"], "hub") if os.environ.get("HF_HOME") else None)
        or os.path.expanduser("~/.cache/huggingface/hub")
    )
    if not os.path.isdir(hub_cache):
        return False
    needle = f"muscriptor-{size}".lower()
    for entry in os.listdir(hub_cache):
        low = entry.lower()
        if not low.startswith("models--") or needle not in low:
            continue
        snapshots = os.path.join(hub_cache, entry, "snapshots")
        if not os.path.isdir(snapshots):
            continue
        total = 0
        for root, _dirs, files in os.walk(snapshots):
            for name in files:
                try:
                    # getsize follows the snapshot symlink to the real blob.
                    total += os.path.getsize(os.path.join(root, name))
                except OSError:
                    continue
                if total >= _WEIGHTS_MIN_BYTES:
                    return True
    return False


# Bound the beat grid echoed in RESULT: a long song has a few thousand beats.
_BEAT_GRID_MAX_VALUES = 20000


def _beat_grid_payload(grid):
    """MuScriptor's beat grid as plain JSON (numbers, lists and string-keyed
    dicts; tensors and arrays via tolist), or None when it is absent, empty,
    too large or of an unknown shape. Non-finite numbers are dropped so the
    RESULT line stays valid JSON."""
    budget = [_BEAT_GRID_MAX_VALUES]

    def convert(value, depth):
        if depth > 4 or value is None:
            return None
        if hasattr(value, "detach"):
            value = value.detach().cpu()
        if hasattr(value, "tolist"):
            value = value.tolist()
        if isinstance(value, bool):
            return None
        if isinstance(value, (int, float)):
            budget[0] -= 1
            if budget[0] < 0:
                raise OverflowError("beat grid too large")
            return float(value) if math.isfinite(value) else None
        if isinstance(value, dict):
            out = {str(k): convert(v, depth + 1) for k, v in value.items()}
            out = {k: v for k, v in out.items() if v is not None}
            return out or None
        if isinstance(value, (list, tuple)):
            out = [item for item in (convert(v, depth + 1) for v in value) if item is not None]
            return out or None
        return None

    try:
        return convert(grid, 0)
    except Exception:  # an unexpected grid shape never fails a finished transcription
        return None


@install_hf_error_handler
def main():
    if sys.argv[1:] == ["--check-runtime"]:
        return 0 if _check_runtime_version() else 1

    parser = argparse.ArgumentParser(description="PortOS MuScriptor runner (audio → MIDI)")
    parser.add_argument("--audio", required=True, help="Input audio path")
    parser.add_argument("--output", required=True, help="Output .mid path")
    parser.add_argument("--model", default="medium",
                        choices=["small", "medium", "large"],
                        help="MuScriptor model size (weights auto-download on first use)")
    parser.add_argument("--runtime-dir", default=os.environ.get("PORTOS_MUSCRIPTOR_RUNTIME_DIR", ""),
                        help="Optional dir prepended to sys.path before importing muscriptor")
    args = parser.parse_args()

    if not os.path.isfile(args.audio):
        print(f"ERROR: audio file not found: {args.audio}", file=sys.stderr, flush=True)
        return 2

    log_stage("import-runtime")
    if not args.runtime_dir and not _check_runtime_version():
        return 1
    TranscriptionModel = _import_model_class(args.runtime_dir)

    import soundfile
    try:
        soundfile.info(args.audio)
    except soundfile.LibsndfileError:
        # Ask the server to decode with its managed FFmpeg process. Probe before
        # loading weights so fallback never repeats model loading or inference.
        print("AUDIO_DECODE_REQUIRED", flush=True)
        return 1

    # First use downloads the weights (minutes); every run after loads the
    # cached copy (seconds). Emit a distinct `download-model` stage for the
    # former so the UI can say "Downloading…" + toast, rather than an opaque
    # multi-minute "Loading model…".
    log_stage("download-model" if not _weights_cached(args.model) else "load-model", args.model)
    model = _load_model(TranscriptionModel, args.model)

    log_stage("transcribe", os.path.basename(args.audio))
    midi_bytes, beat_grid = model.transcribe_and_postprocess(args.audio)
    if not midi_bytes:
        print("ERROR: muscriptor returned no MIDI data", file=sys.stderr, flush=True)
        return 1

    log_stage("write-midi")
    out_dir = os.path.dirname(os.path.abspath(args.output))
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    with open(args.output, "wb") as fh:
        fh.write(midi_bytes)

    result = {
        "output": args.output,
        "model": args.model,
        "bytes": len(midi_bytes),
        "beatGrid": _beat_grid_payload(beat_grid),
    }
    emit_result(result)
    log_stage("done")
    return 0


if __name__ == "__main__":
    sys.exit(main())
