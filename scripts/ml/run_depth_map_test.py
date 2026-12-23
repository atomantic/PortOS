"""Checks of run_depth_map.py's preprocessing, output encoding and CLI round trip.

Nothing here downloads a model: the end-to-end case swaps in a stand-in depth
model. Needs torch (and numpy, which torch's .numpy() uses); skips without them.
scripts/ml/run_depth_map.test.js runs it with a torch-capable interpreter when
one exists.
"""
import contextlib
import io
import json
import struct
import sys
import tempfile
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import run_depth_map  # noqa: E402

try:
    import numpy  # noqa: F401
    import torch
except ImportError:
    print("SKIP: torch and numpy are not installed in this interpreter")
    raise SystemExit(0)


def rgb_ramp(width, height):
    """Left-to-right brightness ramp as raw RGB bytes."""
    row = bytearray()
    for x in range(width):
        value = round(x / (width - 1) * 255)
        row += bytes((value, value, value))
    return bytes(row) * height


class StandInDepthModel:
    """Predicts 'depth' as the mean normalized brightness, so brighter = nearer."""

    @classmethod
    def from_pretrained(cls, path, **kwargs):
        assert kwargs == {"local_files_only": True}, kwargs
        return cls()

    def to(self, _device):
        return self

    def eval(self):
        return self

    def __call__(self, pixel_values):
        return types.SimpleNamespace(predicted_depth=pixel_values.mean(dim=1))


class PreprocessTests(unittest.TestCase):
    def test_normalizes_with_imagenet_stats(self):
        values = run_depth_map.to_pixel_values(bytes([255, 0, 128]) * 6, 3, 2, torch)
        self.assertEqual(tuple(values.shape), (1, 3, 2, 3))
        self.assertAlmostEqual(float(values[0, 0, 0, 0]), (1.0 - 0.485) / 0.229, places=4)
        self.assertAlmostEqual(float(values[0, 1, 1, 2]), (0.0 - 0.456) / 0.224, places=4)

    def test_rejects_a_buffer_of_the_wrong_size(self):
        with self.assertRaises(ValueError):
            run_depth_map.to_pixel_values(bytes(10), 3, 2, torch)


class EncodeTests(unittest.TestCase):
    def test_spans_the_full_range_with_near_white(self):
        predicted = torch.linspace(0, 1, 14).view(1, 1, 14).expand(1, 14, 14)
        data, low, high = run_depth_map.to_uint16_depth(predicted, 20, 10, torch)
        samples = struct.unpack(f"<{20 * 10}H", data)
        self.assertEqual(min(samples), 0)
        self.assertEqual(max(samples), 65535)
        self.assertLess(samples[0], samples[19])
        self.assertLess(low, high)

    def test_rejects_a_flat_prediction(self):
        with self.assertRaises(ValueError):
            run_depth_map.to_uint16_depth(torch.ones(1, 14, 14), 4, 4, torch)


class CliTests(unittest.TestCase):
    def test_writes_raw_depth_at_the_output_size_and_reports_it(self):
        fake = types.ModuleType("transformers")
        fake.DepthAnythingForDepthEstimation = StandInDepthModel
        saved = sys.modules.get("transformers")
        sys.modules["transformers"] = fake
        try:
            with tempfile.TemporaryDirectory() as tmp:
                source = Path(tmp) / "in.rgb"
                target = Path(tmp) / "out.u16"
                source.write_bytes(rgb_ramp(28, 14))
                stdout = io.StringIO()
                with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(io.StringIO()):
                    run_depth_map.main([
                        "--model-dir", tmp, "--input", str(source), "--input-width", "28", "--input-height", "14",
                        "--output", str(target), "--output-width", "40", "--output-height", "20", "--device", "cpu",
                    ])
                result = json.loads(stdout.getvalue().strip().splitlines()[-1][len("RESULT:"):])
                self.assertEqual((result["ok"], result["width"], result["height"], result["device"]), (True, 40, 20, "cpu"))
                samples = struct.unpack(f"<{40 * 20}H", target.read_bytes())
                self.assertLess(samples[0], samples[39])
        finally:
            if saved is None:
                sys.modules.pop("transformers", None)
            else:
                sys.modules["transformers"] = saved


if __name__ == "__main__":
    unittest.main()
