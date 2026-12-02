"""Pin the secondary Hugging Face checkpoints a shipped MusicGen render loads.

The MLX runtime (ml-explore/mlx-examples at `MLX_EXAMPLES_PIN` in
`scripts/setup-image-video.sh`) fetches three things on its own, none with a
revision: `MusicGen` calls `T5.from_pretrained(<text encoder name>)` and
`EncodecModel.from_pretrained("mlx-community/<audio encoder>-float32")`, and the
T5 loader then builds `Tokenizer(config, "t5-base")`, which calls
`AutoTokenizer.from_pretrained`. All three accept a local directory, so
`pinned_dependencies` hands each one a snapshot of an immutable commit.

Every shipped variant (small, medium, large) names `t5-base` and
`facebook/encodec_32khz` in its pinned `config.json`. A config naming anything
else fails here instead of falling back to a default revision. User-installed
custom checkpoints never enter this module.

Re-check the three upstream call sites when moving `MLX_EXAMPLES_PIN`, and the
dependency names when moving a shipped MusicGen revision.

Stdlib-only at import time: `huggingface_hub` is imported at the fetch.
"""

import os
import sys
from contextlib import contextmanager
from functools import lru_cache
from types import SimpleNamespace

# Keyed by the name the runtime requests. `required` lists the files the loaders
# read, because an interrupted download leaves a partial snapshot that the Hub
# client can still return.
#
# `t5-base` is the Hub's legacy alias for google-t5/t5-base. Fetch through the
# canonical id: a Xet download of the alias at a commit answers 404. Renders made
# before the pin cached under the alias, so that cache is checked first.
PINNED_DEPENDENCIES = {
    "t5-base": {
        "repo": "google-t5/t5-base",
        "revision": "a9723ea7f1b39c1eae772870f3b547bf6ef7e6c1",
        "required": ("config.json", "model.safetensors", "spiece.model", "tokenizer.json"),
    },
    "mlx-community/encodec-32khz-float32": {
        "repo": "mlx-community/encodec-32khz-float32",
        "revision": "547190d14e488ee9a985dddf9a190c3ed1d0f543",
        "required": ("config.json", "model.safetensors"),
    },
}

# The subset both upstream loaders request.
ALLOW_PATTERNS = ("*.json", "*.safetensors", "*.model")


def _missing_files(snapshot, required):
    return [name for name in required if not os.path.isfile(os.path.join(snapshot, name))]


def fetch_pinned_dependency(name):
    """Return a local snapshot of `name` at its pinned commit, fetching if needed."""
    pin = PINNED_DEPENDENCIES.get(name)
    if pin is None:
        raise RuntimeError(
            f"MusicGen requested the dependency {name!r}, which has no pinned revision. "
            "Record its commit in PINNED_DEPENDENCIES in scripts/ml/_musicgen_dependencies.py."
        )
    repo, revision, required = pin["repo"], pin["revision"], pin["required"]
    failure = f"Could not fetch the pinned MusicGen dependency {repo}@{revision}"
    try:
        from huggingface_hub import snapshot_download

        request = {"revision": revision, "allow_patterns": list(ALLOW_PATTERNS)}
        if repo != name:
            try:
                cached = snapshot_download(repo_id=name, local_files_only=True, **request)
            except Exception:  # Not cached under the alias; fetch the canonical repo.
                cached = None
            if cached and not _missing_files(cached, required):
                return cached
        snapshot = snapshot_download(repo_id=repo, **request)
    except Exception as exc:
        # The JS caller surfaces only the stderr tail, so keep this on one line.
        reason = " ".join(str(exc).split())
        raise RuntimeError(f"{failure}: {reason}") from exc
    missing = _missing_files(snapshot, required)
    if missing:
        raise RuntimeError(
            f"{failure}: the cached snapshot lacks {', '.join(missing)}. "
            "Check the network connection and render again."
        )
    return snapshot


@contextmanager
def pinned_dependencies(music_gen):
    """Route the runtime's T5, tokenizer and EnCodec loads to pinned snapshots.

    `music_gen` is the imported MLX `MusicGen` class. Only the names its module
    (and the T5 module) look up are swapped, and they are restored on exit.
    """
    runtime = sys.modules[music_gen.__module__]
    t5 = getattr(runtime, "T5", None)
    encodec = getattr(runtime, "EncodecModel", None)
    t5_runtime = sys.modules.get(getattr(t5, "__module__", None))
    tokenizer = getattr(t5_runtime, "Tokenizer", None)
    if t5 is None or encodec is None or tokenizer is None:
        raise RuntimeError(
            "The MusicGen runtime no longer matches the loader PortOS pins. Run "
            "`INSTALL_MUSICGEN=1 bash scripts/setup-image-video.sh` with MLX_EXAMPLES_PIN unset."
        )

    # The T5 weights and tokenizer share one snapshot, resolved once.
    fetch = lru_cache(maxsize=None)(fetch_pinned_dependency)

    def load_t5(name):
        return t5.from_pretrained(fetch(name))

    def load_tokenizer(config, name):
        return tokenizer(config, fetch(name))

    def load_encodec(name):
        return encodec.from_pretrained(fetch(name))

    runtime.T5 = SimpleNamespace(from_pretrained=load_t5)
    runtime.EncodecModel = SimpleNamespace(from_pretrained=load_encodec)
    t5_runtime.Tokenizer = load_tokenizer
    try:
        yield
    finally:
        runtime.T5 = t5
        runtime.EncodecModel = encodec
        t5_runtime.Tokenizer = tokenizer
