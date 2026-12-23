"""Estimate a relative depth map for one concept image with Depth Anything V2 Small.

Spawned by `server/services/imageGen/depthMap.js` inside the dedicated offline
depth venv. Node decodes and resizes the image (no Pillow here), so the input is
raw interleaved RGB uint8 at the model's input size, and the output is raw
little-endian uint16 at the source image's size: min-max normalized relative
inverse depth, NEAR = 65535.

Wire protocol: STAGE lines on stderr, one RESULT:<json> line on stdout.
"""

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _runner_common import emit_result, log_stage, pick_device  # noqa: E402

IMAGENET_MEAN = (0.485, 0.456, 0.406)
IMAGENET_STD = (0.229, 0.224, 0.225)


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--input", required=True, help="raw RGB uint8 at the model input size")
    parser.add_argument("--input-width", type=int, required=True)
    parser.add_argument("--input-height", type=int, required=True)
    parser.add_argument("--output", required=True, help="raw uint16 LE written at the output size")
    parser.add_argument("--output-width", type=int, required=True)
    parser.add_argument("--output-height", type=int, required=True)
    parser.add_argument("--device", default="auto")
    return parser.parse_args(argv)


def to_pixel_values(raw: bytes, width: int, height: int, torch):
    """Raw RGB bytes -> (1, 3, H, W) float32 normalized with the checkpoint's ImageNet stats."""
    expected = width * height * 3
    if len(raw) != expected:
        raise ValueError(f"input holds {len(raw)} bytes, expected {expected} for {width}x{height} RGB")
    pixels = torch.frombuffer(bytearray(raw), dtype=torch.uint8).reshape(height, width, 3)
    pixels = pixels.permute(2, 0, 1).float().div_(255.0)
    mean = torch.tensor(IMAGENET_MEAN).view(3, 1, 1)
    std = torch.tensor(IMAGENET_STD).view(3, 1, 1)
    return ((pixels - mean) / std).unsqueeze(0)


def to_uint16_depth(predicted, width: int, height: int, torch):
    """(1, h, w) predicted inverse depth -> uint16 LE bytes at width x height, near = 65535."""
    resized = torch.nn.functional.interpolate(
        predicted.unsqueeze(1).float(), size=(height, width), mode="bicubic", align_corners=False,
    )[0, 0]
    low, high = float(resized.min()), float(resized.max())
    if not high > low:
        raise ValueError("the model returned a flat depth map")
    scaled = ((resized - low) / (high - low)).clamp_(0.0, 1.0).mul_(65535.0).round_()
    return scaled.cpu().numpy().astype("<u2").tobytes(), low, high


def main(argv=None):
    args = parse_args(argv)
    log_stage("loading")
    import torch
    from transformers import DepthAnythingForDepthEstimation

    device = pick_device(args.device)
    model = DepthAnythingForDepthEstimation.from_pretrained(args.model_dir, local_files_only=True)
    model.to(device)
    model.eval()

    log_stage("estimating")
    pixel_values = to_pixel_values(Path(args.input).read_bytes(), args.input_width, args.input_height, torch)
    with torch.inference_mode():
        predicted = model(pixel_values=pixel_values.to(device)).predicted_depth
    data, low, high = to_uint16_depth(predicted.cpu(), args.output_width, args.output_height, torch)
    Path(args.output).write_bytes(data)
    emit_result({"ok": True, "width": args.output_width, "height": args.output_height, "device": device, "rawMin": low, "rawMax": high})


if __name__ == "__main__":
    main()
