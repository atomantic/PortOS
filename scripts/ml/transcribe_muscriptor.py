#!/usr/bin/env python3
"""
PortOS MuScriptor runner — local audio → MIDI transcription.
Spawned by `server/services/audioMidiTranscription.js` for the Rounds
reference-audio workbench and the Music Video parsing system.

MuScriptor (https://github.com/muscriptor/muscriptor) is a multi-instrument
music-transcription model (small/medium/large variants, weights download from
HuggingFace on first use at the revisions the server passes). It installs as the
`muscriptor` pip package into an opt-in venv: `INSTALL_MUSCRIPTOR=1 bash scripts/setup-image-video.sh`
(see server/lib/pythonSetup.js resolveMuscriptorPython).

CLI contract (mirrors the generate_* audio sidecars):
  --audio <path>     input audio (the server converts unsupported containers)
  --output <path>    output .mid path
  --model <size>     small | medium | large (default medium)
  --revision <sha>   commit of the gated MuScriptor/muscriptor-<size> repo
  --beat-revision <sha>, --beat-sha256 <digest>
                     commit and expected digest of the beat_this checkpoint
  [--runtime-dir <dir>]  optional sys.path prepend for a vendored checkout

Progress protocol (mirrors the image/video/musicgen sidecars): STAGE:<name>
[:detail] lines on stderr drive the JS-side progress display; a final
`RESULT:<json>` line on stdout reports the written path, byte count and the
beat grid MuScriptor returned (`beatGrid`, JSON or null).
"""

import argparse
import functools
import hashlib
import math
import os
import re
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
          "Start the MIDI transcription again in PortOS to repair the runtime.",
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
            "Could not import muscriptor. Start the MIDI transcription again in "
            f"PortOS to repair the runtime (looked in: {runtime_dir or 'venv site-packages'})."
        ) from exc


_MODEL_FILES = ("config.json", "model.safetensors")
_BEAT_REPO = "MuScriptor/assets"
_BEAT_FILE = "beat_this-final0.ckpt"


def _model_repo(size):
    return f"MuScriptor/muscriptor-{size}"


def _weights_cached(size, revision, beat_revision):
    """True when every pinned file is already in the HF cache, so the JS side
    only shows "Downloading model weights…" when a download is about to happen."""
    from huggingface_hub import try_to_load_from_cache

    wanted = [(_model_repo(size), name, revision) for name in _MODEL_FILES]
    wanted.append((_BEAT_REPO, _BEAT_FILE, beat_revision))
    return all(isinstance(try_to_load_from_cache(repo, name, revision=rev), str)
               for repo, name, rev in wanted)


def _fetch_model(size, revision):
    """Local path of the pinned weights. muscriptor reads the architecture from
    the config.json beside them, so both come from the same snapshot. Uses the
    ambient HF token: the repo is gated."""
    from huggingface_hub import hf_hub_download

    paths = {name: hf_hub_download(repo_id=_model_repo(size), filename=name, revision=revision)
             for name in _MODEL_FILES}
    return Path(paths["model.safetensors"])


def _fetch_beat_checkpoint(revision, expected_sha256):
    """Local path of the digest-verified beat_this checkpoint, or None. A bad
    copy is removed: the HF cache never re-checks it, so it would fail forever."""
    from huggingface_hub import hf_hub_download

    # Public repo: token=False keeps the user's HF token out of the request.
    path = Path(hf_hub_download(repo_id=_BEAT_REPO, filename=_BEAT_FILE,
                                revision=revision, token=False))
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() == expected_sha256:
        return path
    path.resolve().unlink(missing_ok=True)  # the cache blob behind the snapshot link
    path.unlink(missing_ok=True)
    return None


def _use_beat_checkpoint(path):
    """Make muscriptor's tempo detection load the verified local file. Its
    default name, "final0", makes beat_this download unverified from a third
    party. `transcription_model` imports the function by name, so bind both."""
    from muscriptor import transcription_model
    from muscriptor.utils import beats

    pinned = functools.partial(beats.detect_grid, checkpoint=str(path))
    beats.detect_grid = pinned
    transcription_model.detect_grid = pinned


def _hex_of_length(length):
    def parse(value):
        if not re.fullmatch(f"[0-9a-f]{{{length}}}", value):
            raise argparse.ArgumentTypeError(f"expected {length} lowercase hex characters")
        return value
    return parse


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
    parser.add_argument("--revision", required=True, type=_hex_of_length(40),
                        help="Pinned commit of the model repo")
    parser.add_argument("--beat-revision", required=True, type=_hex_of_length(40),
                        help="Pinned commit of the beat checkpoint repo")
    parser.add_argument("--beat-sha256", required=True, type=_hex_of_length(64),
                        help="Expected SHA-256 of the beat checkpoint")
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
    cached = _weights_cached(args.model, args.revision, args.beat_revision)
    log_stage("load-model" if cached else "download-model", args.model)
    weights = _fetch_model(args.model, args.revision)
    beat_checkpoint = _fetch_beat_checkpoint(args.beat_revision, args.beat_sha256)
    if beat_checkpoint is None:
        print("ERROR: the downloaded beat-tracking checkpoint failed its SHA-256 check and was removed. "
              "Run the transcription again to download it once more.", file=sys.stderr, flush=True)
        return 1
    _use_beat_checkpoint(beat_checkpoint)
    model = TranscriptionModel.load_model(weights)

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
