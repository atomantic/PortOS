"""Local MRT3 worker. Each stdin frame produces one base64 PCM line."""
import argparse
import base64
import json
import os
import sys
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--revision")
    args = parser.parse_args()
    if args.revision:
        from huggingface_hub import snapshot_download
        snapshot_download(
            "google/magenta-realtime-3", revision=args.revision,
            local_dir=Path(os.environ["MAGENTA_HOME"]) / "magenta-rt-v3",
            allow_patterns=["models/mrt3_base/*", "resources/*"], token=False,
        )

    import numpy as np
    from magenta_rt import MagentaRTA2AMlxfn, audio

    model = MagentaRTA2AMlxfn(size="mrt3_base", temperature=1.0, top_k=30,
                              cfg_scales={"musiccoca": 1.4, "audio": 0.6, "role": 3.6})
    if args.revision:
        model.embed_style("bass", use_mapper=True)
        return
    settings = json.loads(sys.stdin.readline())
    style = model.embed_style(settings["style"], use_mapper=True)
    # Compile the encoder and decoder before opening the live input. Discard
    # the warm-up state so silence does not become part of the performance.
    silent = audio.Waveform(np.zeros((3840, 2), dtype=np.float32), 48000)
    model.generate(silent, style=style, role=settings["role"], state=None)
    state = None
    print("ready", flush=True)
    for line in sys.stdin:
        pcm = np.frombuffer(base64.b64decode(line.strip(), validate=True), dtype="<i2")
        stereo = np.repeat((pcm.astype(np.float32) / 32768)[:, None], 2, axis=1)
        out, state = model.generate(audio.Waveform(stereo, 48000), style=style,
                                    role=settings["role"], state=state)
        samples = (np.clip(out.samples, -1, 1) * 32767).astype("<i2")
        print(base64.b64encode(samples.tobytes()).decode("ascii"), flush=True)


if __name__ == "__main__":
    main()
