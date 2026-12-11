#!/usr/bin/env python3
"""MiniMax Music 3 MLX sidecar using PortOS' STAGE/RESULT protocol."""

import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _runner_common import emit_result, heartbeat, resample_linear, to_stereo, write_pcm16_wav  # noqa: E402


TARGET_SAMPLE_RATE = 32000


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--revision", default="")
    parser.add_argument("--text", required=True)
    parser.add_argument("--lyrics", default="")
    parser.add_argument("--duration", type=float, required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--runtime-dir", default="")
    parser.add_argument("--steps", type=int, default=30)
    parser.add_argument("--seed", type=int, default=0)
    args = parser.parse_args()

    if args.runtime_dir:
        sys.path.insert(0, args.runtime_dir)

    import numpy as np
    from mlx_audio.music import load

    print("STAGE:load-model", file=sys.stderr, flush=True)
    with heartbeat("load-model"):
        model = load(args.model, revision=args.revision) if args.revision else load(args.model)
    print("STAGE:generate", file=sys.stderr, flush=True)
    requested_duration = float(max(1, min(300, args.duration)))
    chunks = []
    sample_rate = None
    with heartbeat("generate"):
        for result in model.generate(
            text=args.text,
            lyrics=args.lyrics,
            duration=requested_duration,
            steps=args.steps,
            seed=args.seed,
        ):
            result_rate = int(result.sample_rate)
            if sample_rate is None:
                sample_rate = result_rate
            elif result_rate != sample_rate:
                raise RuntimeError("MiniMax Music 3 MLX returned inconsistent sample rates")
            chunks.append(to_stereo(result.audio, np))

    if not chunks or sample_rate is None:
        raise RuntimeError("MiniMax Music 3 MLX produced no audio")

    audio = np.concatenate(chunks, axis=1)
    audio = resample_linear(audio, sample_rate, TARGET_SAMPLE_RATE, np)
    pcm = (np.clip(audio, -1, 1).T * 32767).astype(np.int16)
    os.makedirs(os.path.dirname(args.output) or ".", exist_ok=True)
    write_pcm16_wav(args.output, pcm, TARGET_SAMPLE_RATE, 2)
    emit_result({"durationSec": len(pcm) / TARGET_SAMPLE_RATE, "sampleRate": TARGET_SAMPLE_RATE})


if __name__ == "__main__":
    main()
