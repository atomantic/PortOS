#!/usr/bin/env python3
"""Run generate_ltx2.py's built options through the pinned LTX-2.5 runtime's real guards.

Signature binding alone accepts options the pipeline then refuses: upstream
ltx-2-mlx validates combinations inside `generate_and_save` (for example
`_check_teacache_supported`, which raises on TeaCache for an LTX-2.5 pack,
#20716). This probe drives the real bridge `main()` against a placeholder
LTX-2.5 pack — config files and EMPTY weight files only — and lets each
pipeline's real `generate_and_save` / `extend_from_video` run until the first
step that would need weights (a prompt encode or a weight-file read). Every
argument and compatibility guard upstream runs before that point executes for
real; reaching it prints `GUARDS-PASSED`.

Usage (from the LTX-2.5 venv):
    python ltx25_guard_probe.py --check-pin <revision>
    python ltx25_guard_probe.py <workdir> <generate_ltx2 args...>

`--check-pin` exits 0 only when the imported runtime is a clean checkout at
<revision>, so a test never asserts upstream guards against a different pin.
No network, no weights, no model download.
"""
from __future__ import annotations

import functools
import json
import os
import runpy
import subprocess
import sys
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
RUNNER = HERE / "generate_ltx2.py"

# Weight file names the shipped dgrauet/ltx-2.5-mlx-q8 pack carries; empty
# files are enough for every existence check that precedes a weight read.
PACK_WEIGHTS = (
    "audio_vae", "connector", "ltx-2.5-22b-distilled-lora-450-bf16", "spatial_upscaler_x2_v1_0",
    "temporal_upscaler_x2_v1_0", "text_encoder", "transformer-dev", "transformer-distilled",
    "vae_decoder_av", "vae_decoder_conv", "vae_encoder_av", "vae_encoder_conv", "vocoder",
)


def check_pin(revision: str) -> int:
    import ltx_pipelines_mlx

    source = Path(ltx_pipelines_mlx.__file__).resolve().parent
    env = {**os.environ, "GIT_OPTIONAL_LOCKS": "0"}
    try:
        root = subprocess.check_output(["git", "-C", str(source), "rev-parse", "--show-toplevel"],
                                       text=True, stderr=subprocess.DEVNULL, env=env).strip()
        head = subprocess.check_output(["git", "-C", root, "rev-parse", "HEAD"],
                                       text=True, stderr=subprocess.DEVNULL, env=env).strip()
        dirty = subprocess.check_output(["git", "-C", root, "status", "--porcelain", "--",
                                         "packages/ltx-pipelines-mlx", "packages/ltx-core-mlx"],
                                        text=True, stderr=subprocess.DEVNULL, env=env).strip()
    except (OSError, subprocess.SubprocessError):
        return 1
    return 0 if head == revision and not dirty else 1


def build_fixtures(workdir: Path) -> None:
    """A placeholder LTX-2.5 pack plus tiny conditioning media."""
    pack = workdir / "pack"
    pack.mkdir(parents=True, exist_ok=True)
    for name in PACK_WEIGHTS:
        (pack / f"{name}.safetensors").write_bytes(b"")
    # `ff_bias: false` is what upstream's is_ltx25_pack() reads.
    (pack / "embedded_config.json").write_text(json.dumps({"transformer": {"ff_bias": False}}))
    (pack / "text_encoder_config.json").write_text("{}")
    from PIL import Image

    Image.new("RGB", (256, 160), (200, 30, 30)).save(workdir / "a.png")
    Image.new("RGB", (256, 160), (30, 30, 200)).save(workdir / "b.png")
    with wave.open(str(workdir / "s.wav"), "wb") as audio:
        audio.setnchannels(2)
        audio.setsampwidth(2)
        audio.setframerate(48000)
        audio.writeframes(b"\0\0\0\0" * 48000 * 3)


class ReachedWeights(BaseException):
    """The render got past every pre-weight guard."""


def run(workdir: Path, argv: list[str]) -> None:
    build_fixtures(workdir)
    sys.argv = [str(RUNNER), "--model", str(workdir / "pack"), "--output", str(workdir / "out.mp4"), *argv]
    sys.path.insert(0, str(HERE))
    os.chdir(workdir)

    import mlx.core as mx
    import ltx_pipelines_mlx as pkg
    import ltx_pipelines_mlx._base as base
    from ltx_pipelines_mlx.utils import blocks

    def stop(*_args, **_kwargs):
        raise ReachedWeights()

    mx.load = stop
    blocks.PromptEncoder.encode = stop
    blocks.PromptEncoder.__call__ = stop
    for name in ("_encode_text", "_encode_text_with_negative", "_load_text_encoder"):
        if hasattr(base.BasePipeline, name):
            setattr(base.BasePipeline, name, stop)

    def passed(cls_name: str, method: str, kwargs: dict) -> None:
        shown = {k: v for k, v in kwargs.items()
                 if k in ("enable_teacache", "teacache_thresh", "refine_audio", "stage1_steps", "cfg_scale")}
        print(f"GUARDS-PASSED {cls_name}.{method} {json.dumps(shown, default=str)}", file=sys.stderr, flush=True)
        os._exit(0)

    def wrap(cls, method: str) -> None:
        original = getattr(cls, method)

        @functools.wraps(original)
        def call(self, *args, **kwargs):
            try:
                return original(self, *args, **kwargs)
            except ReachedWeights:
                passed(cls.__name__, method, kwargs)

        setattr(cls, method, call)

    for name in ("TI2VidOneStagePipeline", "TI2VidTwoStagesPipeline", "A2VidPipelineTwoStage", "ICLoraPipeline"):
        wrap(getattr(pkg, name), "generate_and_save")
    wrap(pkg.RetakePipeline, "extend_from_video")
    runpy.run_path(str(RUNNER), run_name="__main__")
    raise SystemExit("probe finished without reaching a pipeline call")


if __name__ == "__main__":
    if sys.argv[1:2] == ["--check-pin"]:
        raise SystemExit(check_pin(sys.argv[2]))
    run(Path(sys.argv[1]), sys.argv[2:])
