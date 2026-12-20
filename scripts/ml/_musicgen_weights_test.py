"""Read synthetic PyTorch ZIP checkpoints with the owned loader (no torch needed)."""
import io
import os
import pickle
import sys
import tempfile
import types
import unittest
import zipfile
from collections import OrderedDict
from contextlib import contextmanager
from unittest.mock import patch

try:
    import numpy as np
except ImportError:
    print("SKIP: numpy is not installed; the MusicGen weight reader needs it")
    sys.exit(0)

import _musicgen_weights as weights


def _fake(module, name, **attrs):
    return type(name, (), {"__module__": module, **attrs})


def _rebuild(*_args):
    raise AssertionError("only pickled by reference")


_rebuild.__module__, _rebuild.__qualname__, _rebuild.__name__ = "torch._utils", "_rebuild_tensor_v2", "_rebuild_tensor_v2"
STORAGES = {name: _fake("torch", name) for name in weights.STORAGE_DTYPES}


class Tensor:
    """A tensor description pickled the way `torch.save` does."""

    def __init__(self, storage, key, numel, offset, size, stride, location="cpu"):
        self.storage_ref = (storage, key, numel)
        self.args = (offset, size, stride)

    def __reduce__(self):
        storage, key, numel = self.storage_ref
        return (_rebuild, (Pickled(storage, key, numel), *self.args, False, OrderedDict()))


class Pickled:
    def __init__(self, storage, key, numel):
        self.pid = ("storage", STORAGES[storage], key, "cpu", numel)


class Evil:
    def __init__(self, func, arg):
        self.func, self.arg = func, arg

    def __reduce__(self):
        return (self.func, (self.arg,))


@contextmanager
def fake_torch_modules():
    torch = types.ModuleType("torch")
    utils = types.ModuleType("torch._utils")
    utils._rebuild_tensor_v2 = _rebuild
    for name, cls in STORAGES.items():
        setattr(torch, name, cls)
    torch._utils = utils
    with patch.dict(sys.modules, {"torch": torch, "torch._utils": utils}):
        yield


class _Pickler(pickle.Pickler):
    def persistent_id(self, obj):
        return obj.pid if isinstance(obj, Pickled) else None


def build_archive(path, state, blobs, prefix="state_dict", zip64=False, extra=None):
    with fake_torch_modules():
        buffer = io.BytesIO()
        _Pickler(buffer, protocol=2).dump(state)
    with zipfile.ZipFile(path, "w") as archive:
        with archive.open(f"{prefix}/data.pkl", "w", force_zip64=zip64) as f:
            f.write(buffer.getvalue())
        archive.writestr(f"{prefix}/byteorder", "little")
        for key, data in blobs.items():
            with archive.open(f"{prefix}/data/{key}", "w", force_zip64=zip64) as f:
                f.write(data)
        for name, data in (extra or {}).items():
            archive.writestr(name, data)


class MusicGenWeights(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = os.path.join(directory.name, "state_dict.bin")

    def read(self):
        return weights.read_state_dict(self.path, np)

    def best(self, **tensors):
        return OrderedDict(best_state=OrderedDict(tensors))

    def test_reads_every_scalar_dtype_including_zip64(self):
        cases = {
            "HalfStorage": np.arange(6, dtype="<f2"),
            "FloatStorage": np.arange(6, dtype="<f4") / 4,
            "DoubleStorage": np.arange(6, dtype="<f8") / 8,
            "LongStorage": np.arange(6, dtype="<i8") - 3,
            "IntStorage": np.arange(6, dtype="<i4") - 3,
            "ShortStorage": np.arange(6, dtype="<i2") - 3,
            "CharStorage": np.arange(6, dtype="i1") - 3,
            "ByteStorage": np.arange(6, dtype="u1"),
            "BoolStorage": np.array([1, 0, 1, 1, 0, 0], dtype="?"),
        }
        for zip64 in (False, True):
            with self.subTest(zip64=zip64):
                state = self.best(**{
                    name: Tensor(name, str(i), 6, 0, (2, 3), (3, 1)) for i, name in enumerate(cases)
                })
                build_archive(self.path, state, {str(i): a.tobytes() for i, a in enumerate(cases.values())}, zip64=zip64)
                arrays, bfloat16 = self.read()
                self.assertEqual(bfloat16, set())
                for name, expected in cases.items():
                    self.assertEqual(arrays[name].dtype, expected.dtype, name)
                    np.testing.assert_array_equal(arrays[name], expected.reshape(2, 3), name)

    def test_bfloat16_is_reported_as_raw_bits(self):
        bits = np.array([0x3F80, 0x4000, 0xC040], dtype="<u2")
        build_archive(self.path, self.best(w=Tensor("BFloat16Storage", "0", 3, 0, (3,), (1,))), {"0": bits.tobytes()})
        arrays, bfloat16 = self.read()
        self.assertEqual(bfloat16, {"w"})
        np.testing.assert_array_equal(arrays["w"], bits)

    def test_offsets_strides_and_shared_storage_views(self):
        base = np.arange(12, dtype="<f4")
        state = self.best(
            tail=Tensor("FloatStorage", "0", 12, 4, (2, 2), (2, 1)),
            transposed=Tensor("FloatStorage", "0", 12, 0, (3, 4), (1, 3)),
            strided=Tensor("FloatStorage", "0", 12, 1, (3,), (4,)),
            empty=Tensor("FloatStorage", "0", 12, 0, (0, 3), (3, 1)),
        )
        build_archive(self.path, state, {"0": base.tobytes()})
        arrays, _ = self.read()
        np.testing.assert_array_equal(arrays["tail"], base[4:8].reshape(2, 2))
        np.testing.assert_array_equal(arrays["transposed"], base.reshape(4, 3).T)
        np.testing.assert_array_equal(arrays["strided"], base[1::4])
        self.assertEqual(arrays["empty"].shape, (0, 3))
        self.assertTrue(arrays["transposed"].flags["C_CONTIGUOUS"])

    def test_a_missing_best_state_is_refused(self):
        build_archive(self.path, OrderedDict(other=OrderedDict()), {})
        with self.assertRaisesRegex(ValueError, "best_state"):
            self.read()

    def test_a_non_checkpoint_zip_is_refused(self):
        with zipfile.ZipFile(self.path, "w") as archive:
            archive.writestr("notes.txt", "hi")
        with self.assertRaisesRegex(ValueError, "data.pkl"):
            self.read()

    def test_disallowed_pickle_globals_are_refused_without_running_them(self):
        marker = os.path.join(os.path.dirname(self.path), "pwned")
        for func in (os.system, eval, __import__("subprocess").call):
            with self.subTest(func=func.__qualname__):
                arg = f"touch {marker}" if func is os.system else "1"
                build_archive(self.path, OrderedDict(best_state=Evil(func, arg)), {})
                with self.assertRaisesRegex(ValueError, "disallowed global"):
                    self.read()
                self.assertFalse(os.path.exists(marker))

    def test_unsafe_storage_keys_are_refused(self):
        for key in ("../escape", "0/../1", "a b", ""):
            with self.subTest(key=key):
                build_archive(
                    self.path, self.best(w=Tensor("FloatStorage", key, 1, 0, (1,), (1,))),
                    {}, extra={"escape": b"\0" * 4},
                )
                with self.assertRaisesRegex(ValueError, "unsafe storage key"):
                    self.read()

    def test_out_of_bounds_layouts_are_refused(self):
        blob = np.zeros(4, dtype="<f4").tobytes()
        cases = {
            "offset past end": ((1,), (1,), 4),
            "stride past end": ((3,), (2,), 0),
            "larger than storage": ((5,), (0,), 0),
            "negative offset": ((1,), (1,), -1),
            "negative stride": ((2,), (-1,), 1),
        }
        for label, (size, stride, offset) in cases.items():
            with self.subTest(label):
                build_archive(self.path, self.best(w=Tensor("FloatStorage", "0", 4, offset, size, stride)), {"0": blob})
                with self.assertRaisesRegex(ValueError, "layout|storage"):
                    self.read()

    def test_storage_shorter_than_declared_or_missing_is_refused(self):
        build_archive(self.path, self.best(w=Tensor("FloatStorage", "0", 4, 0, (4,), (1,))), {"0": b"\0" * 8})
        with self.assertRaisesRegex(ValueError, "smaller than its declared size"):
            self.read()
        build_archive(self.path, self.best(w=Tensor("FloatStorage", "0", 4, 0, (4,), (1,))), {})
        with self.assertRaisesRegex(ValueError, "missing the storage"):
            self.read()

    def test_a_big_endian_archive_is_refused(self):
        build_archive(self.path, self.best(), {})
        data = zipfile.ZipFile(self.path).read("state_dict/data.pkl")
        with zipfile.ZipFile(self.path, "w") as archive:
            archive.writestr("state_dict/data.pkl", data)
            archive.writestr("state_dict/byteorder", "big")
        with self.assertRaisesRegex(ValueError, "little-endian"):
            self.read()


if __name__ == "__main__":
    unittest.main()
