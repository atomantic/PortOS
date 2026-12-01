#!/usr/bin/env python3
"""Cache-only Wan 2.2 TI2V 5B text-to-video runner for NVIDIA CUDA."""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _checkpoint_index_guard import validate_checkpoint_indexes  # noqa: E402
from _runner_common import emit_runtime_fingerprint, establish_process_group, heartbeat  # noqa: E402


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-repo", required=True)
    parser.add_argument("--model-revision", required=True)
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--negative-prompt", default="")
    parser.add_argument("--width", type=int, required=True)
    parser.add_argument("--height", type=int, required=True)
    parser.add_argument("--num-frames", type=int, required=True)
    parser.add_argument("--fps", type=float, required=True)
    parser.add_argument("--steps", type=int, required=True)
    parser.add_argument("--guidance", type=float, required=True)
    parser.add_argument("--seed", type=int, required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    return parser.parse_args()


def validate_args(args: argparse.Namespace) -> None:
    if args.width % 16 or args.height % 16:
        raise SystemExit("Wan 2.2 width and height must be divisible by 16.")
    if args.num_frames < 5 or (args.num_frames - 1) % 4:
        raise SystemExit("Wan 2.2 frame count must satisfy 4n+1.")
    if args.steps < 1:
        raise SystemExit("Wan 2.2 steps must be positive.")


def encode_video(frames, output: Path, fps: float, ffmpeg: str) -> None:
    import numpy as np
    from PIL import Image

    def rgb24(frame):
        if isinstance(frame, Image.Image):
            return np.asarray(frame.convert("RGB"))
        if np.issubdtype(frame.dtype, np.floating):
            frame = (frame * 255).astype(np.uint8)
        return np.ascontiguousarray(frame, dtype=np.uint8)

    if len(frames) == 0:
        raise ValueError("Wan 2.2 produced no frames to encode.")
    first_frame = rgb24(frames[0])
    height, width, _ = first_frame.shape
    command = [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", f"{width}x{height}",
        "-framerate", str(fps), "-i", "pipe:0", "-c:v", "libx264",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(output),
    ]
    # A file lets FFmpeg report errors without blocking the RGB pipe on stderr.
    with tempfile.TemporaryFile() as stderr, subprocess.Popen(command, stdin=subprocess.PIPE, stderr=stderr) as proc:
        try:
            with proc.stdin as stream:
                for index, frame in enumerate(frames):
                    rgb = rgb24(frame) if index else first_frame
                    if rgb.shape != (height, width, 3):
                        raise ValueError("Wan 2.2 frames must have matching RGB dimensions.")
                    stream.write(rgb.tobytes())
        except BrokenPipeError:
            if proc.wait() == 0:
                raise
        if proc.wait() != 0:
            stderr.seek(0)
            detail = stderr.read().decode(errors="replace").strip()
            raise RuntimeError(f"Wan 2.2 FFmpeg exited with status {proc.returncode}: {detail}")


def main() -> None:
    establish_process_group()
    os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
    args = parse_args()
    validate_args(args)
    from huggingface_hub import snapshot_download
    log("STAGE:resolve-cache")
    try:
        snapshot = snapshot_download(repo_id=args.model_repo, revision=args.model_revision, local_files_only=True)
    except Exception as exc:
        raise RuntimeError("The pinned Wan 2.2 snapshot is incomplete. Use Download or Repair in Video Gen.") from exc
    # Validate checkpoint shard paths before diffusers delegates loading to
    # accelerate, including snapshots cached by older runtime versions.
    validate_checkpoint_indexes(Path(snapshot))
    import torch
    from diffusers import AutoencoderKLWan, WanPipeline
    if not torch.cuda.is_available():
        raise RuntimeError("Wan 2.2 CUDA needs a visible NVIDIA device. Repair the runtime in Video Gen.")
    emit_runtime_fingerprint("wan22_cuda", ["torch", "diffusers", "transformers", "accelerate", "huggingface-hub", "hf-xet"])
    log("STATUS:Loading Wan 2.2 TI2V 5B with component CPU offload")
    log("STAGE:load-pipeline")
    with heartbeat("wan22-cuda-load"):
        vae = AutoencoderKLWan.from_pretrained(snapshot, subfolder="vae", torch_dtype=torch.float32, local_files_only=True)
        pipe = WanPipeline.from_pretrained(snapshot, vae=vae, torch_dtype=torch.bfloat16, local_files_only=True)
        # Each component fits independently on a 24 GB card (the largest is
        # the ~20 GB transformer). Model-level offload moves each component
        # once; sequential offload moved every layer every step and made a
        # 3090 needlessly slow without lowering the peak that matters here.
        pipe.enable_model_cpu_offload()
        pipe.vae.enable_tiling()
    generator = torch.Generator(device="cpu").manual_seed(args.seed)
    log("STAGE:inference")
    with heartbeat("wan22-cuda-inference"):
        frames = pipe(prompt=args.prompt, negative_prompt=args.negative_prompt or None, height=args.height, width=args.width, num_frames=args.num_frames, num_inference_steps=args.steps, guidance_scale=args.guidance, generator=generator).frames[0]
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    log("STAGE:mux")
    encode_video(frames, output, args.fps, args.ffmpeg)
    if not output.is_file():
        raise RuntimeError(f"Wan 2.2 completed but did not write {output}.")
    log(f"STATUS:Wan 2.2 saved {output.name} ({len(frames)} frames)")


if __name__ == "__main__":
    main()
