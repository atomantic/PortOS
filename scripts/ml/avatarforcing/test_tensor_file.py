"""Check the owned tensor codec and optionally compare it with Safetensors."""

import importlib
import json
import os
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

from tensor_file import array_shapes, read_arrays, write_arrays
from weights import ARTIFACTS, verify


def tensor_entry(dtype="U8", shape=None, offsets=None):
    return {"dtype": dtype, "shape": [2] if shape is None else shape,
            "data_offsets": [0, 2] if offsets is None else offsets}


def packed_header(header, data=b"", length=None):
    return struct.pack("<Q", len(header) if length is None else length) + header + data


def packed_file(header, data=b""):
    return packed_header(json.dumps(header).encode("utf-8"), data)


MALFORMED = {
    "header past end": packed_header(b"{}", length=3),
    "header over limit": packed_header(b"{}", length=100_000_001),
    "non-object header": packed_file([]),
    "overlap": packed_file({"a": tensor_entry(), "b": tensor_entry()}, b"ab"),
    "gap": packed_file({"a": tensor_entry(offsets=[1, 3])}, b"_ab"),
    "size mismatch": packed_file({"a": tensor_entry(shape=[1])}, b"ab"),
    "unknown dtype": packed_file({"a": tensor_entry(dtype="UNKNOWN")}, b"ab"),
    "trailing bytes": packed_file({"a": tensor_entry()}, b"abc"),
    "negative dimension": packed_file({"a": tensor_entry(shape=[-2])}, b"ab"),
    "boolean dimension": packed_file({"a": tensor_entry(shape=[True, 2])}, b"ab"),
    "invalid metadata": packed_file({"__metadata__": {"example": 1}}),
}


def fixture_arrays():
    arrays = {
        dtype: np.arange(12).astype(dtype).reshape(3, 4)[:, ::2]
        for dtype in ("float64", "float32", "float16", "int64", "int32", "int16", "int8", "uint8", "bool")
    }
    arrays["empty"] = np.empty((2, 0, 3), dtype=np.float32)
    arrays["scalar"] = np.array(-12, dtype=np.int16)
    return arrays


class TensorFileTests(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.file = Path(workspace.name) / "weights.safetensors"

    def assert_arrays_equal(self, expected, actual):
        self.assertEqual(set(expected), set(actual))
        for name, tensor in expected.items():
            with self.subTest(tensor=name):
                self.assertEqual(tensor.dtype, actual[name].dtype)
                self.assertEqual(tensor.shape, actual[name].shape)
                self.assertEqual(tensor.tobytes(), actual[name].tobytes())

    def reference_numpy(self):
        try:
            return importlib.import_module("safetensors.numpy")
        except ModuleNotFoundError as exc:
            if exc.name != "safetensors":
                raise
            self.skipTest("optional Safetensors reference package unavailable")

    def test_round_trip(self):
        expected = fixture_arrays()
        metadata = {"source": "synthetic", "label": "café"}
        write_arrays(expected, self.file, metadata=metadata)
        self.assert_arrays_equal(expected, read_arrays(self.file))
        self.assertEqual(array_shapes(self.file), {name: tensor.shape for name, tensor in expected.items()})
        with self.file.open("rb") as stream:
            (size,) = struct.unpack("<Q", stream.read(8))
            self.assertEqual(size % 8, 0)
            header = json.loads(stream.read(size))
            self.assertEqual(header.pop("__metadata__"), metadata)
            self.assertEqual(list(header), sorted(expected))

    def test_reads_hand_built_file_and_returns_writable_views(self):
        header = {
            "u8": tensor_entry(shape=[3], offsets=[12, 15]),
            "float": tensor_entry("F32", shape=[3], offsets=[0, 12]),
        }
        self.file.write_bytes(packed_file(header, struct.pack("<3f3B", -0.5, 1.25, 101.0, 0, 128, 255)))
        actual = read_arrays(self.file)
        self.assert_arrays_equal({"float": np.array([-0.5, 1.25, 101], dtype="<f4"),
                                  "u8": np.array([0, 128, 255], dtype="u1")}, actual)
        actual["u8"][0] = 42
        self.assertEqual(actual["u8"][0], 42)

    def test_writer_normalizes_big_endian_arrays(self):
        supplied = np.array([258, -3], dtype=">i2")
        write_arrays({"values": supplied}, self.file)
        self.assert_arrays_equal({"values": supplied.astype("<i2")}, read_arrays(self.file))

    def test_rejects_malformed_files_for_reads_and_inventory(self):
        for name, data in {**MALFORMED, "missing prefix": b"", "duplicate entry": packed_header(
            b'{"a":{"dtype":"U8","shape":[0],"data_offsets":[0,0]},'
            b'"a":{"dtype":"U8","shape":[0],"data_offsets":[0,0]}}',
        )}.items():
            self.file.write_bytes(data)
            for function in (read_arrays, array_shapes):
                with self.subTest(case=name, reader=function.__name__), self.assertRaises(ValueError):
                    function(self.file)

    def test_enforces_header_limit_when_the_header_fits_in_the_file(self):
        self.file.write_bytes(packed_header(b"{}" + b" " * 63))
        with patch("tensor_file._MAX_HEADER_BYTES", 64):
            with self.assertRaisesRegex(ValueError, "Invalid tensor header length"):
                array_shapes(self.file)

    def test_reference_package_interoperability(self):
        reference = self.reference_numpy()
        expected = fixture_arrays()
        metadata = {"source": "synthetic"}
        reference.save_file({name: np.asarray(array, order="C") for name, array in expected.items()},
                            self.file, metadata=metadata)
        self.assert_arrays_equal(expected, read_arrays(self.file))
        write_arrays(expected, self.file, metadata=metadata)
        self.assert_arrays_equal(expected, reference.load_file(self.file))

    def test_reference_package_rejects_malformed_files(self):
        reference = self.reference_numpy()
        reference_error = importlib.import_module("safetensors").SafetensorError
        for name, data in MALFORMED.items():
            self.file.write_bytes(data)
            with self.subTest(case=name), self.assertRaises(reference_error):
                reference.load_file(self.file)

    def test_reference_audio_checkpoint(self):
        audio_dir = os.environ.get("AVATARFORCING_AUDIO_DIR")
        if not audio_dir:
            self.skipTest("AVATARFORCING_AUDIO_DIR is unset")
        reference = self.reference_numpy()
        path = Path(audio_dir) / "model.safetensors"
        verify(path, next(artifact for artifact in ARTIFACTS if artifact.destination == "audio/model.safetensors"))
        self.assert_arrays_equal(reference.load_file(path), read_arrays(path))


if __name__ == "__main__":
    unittest.main()
