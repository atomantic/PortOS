"""Read a MusicGen `state_dict.bin` (a PyTorch ZIP checkpoint) without torch.

The MLX runtime's `MusicGen.from_pretrained` calls `torch.load(...)["best_state"]`
and converts every tensor straight to `mx.array`. Everything it needs from that
call is a ZIP archive holding `<prefix>/data.pkl` (a pickle of tensor
descriptors) plus one raw little-endian blob per storage at `<prefix>/data/<key>`.
This module reads that layout with stdlib `zipfile` (ZIP64 included), a strict
allowlisted `pickle.Unpickler` and NumPy.

A checkpoint is untrusted input, so the unpickler resolves exactly the globals a
saved state dict uses and raises `ValueError` for anything else. Storage keys,
offsets, sizes and strides are validated against the archive before any bytes
are interpreted.

Stdlib-only at import time: NumPy and MLX are imported inside the functions
that need them.
"""

import io
import pickle
import re
import zipfile
from collections import OrderedDict
from types import SimpleNamespace

# torch storage class name -> NumPy dtype string. BFloat16 has no NumPy dtype, so
# it is read as uint16 and reinterpreted by MLX in `load_best_state`.
STORAGE_DTYPES = {
    "HalfStorage": "<f2",
    "FloatStorage": "<f4",
    "DoubleStorage": "<f8",
    "BFloat16Storage": "<u2",
    "LongStorage": "<i8",
    "IntStorage": "<i4",
    "ShortStorage": "<i2",
    "CharStorage": "i1",
    "ByteStorage": "u1",
    "BoolStorage": "?",
}

_SIMPLE_KEY = re.compile(r"[0-9A-Za-z_]+")


def _tensor(storage, offset, size, stride, *_unused):
    """Stand in for `torch._utils._rebuild_tensor[_v2]`; the data is read later."""
    return SimpleNamespace(storage=storage, offset=offset, size=tuple(size), stride=tuple(stride))


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


class _CheckpointUnpickler(pickle.Unpickler):
    def find_class(self, module, name):
        if (module, name) == ("collections", "OrderedDict"):
            return OrderedDict
        if module == "torch._utils" and name in ("_rebuild_tensor", "_rebuild_tensor_v2"):
            return _tensor
        if module == "torch" and name in STORAGE_DTYPES:
            return SimpleNamespace(dtype=STORAGE_DTYPES[name], bfloat16=name == "BFloat16Storage")
        raise ValueError(f"MusicGen checkpoint references the disallowed global {module}.{name}")

    def persistent_load(self, pid):
        if not (isinstance(pid, tuple) and len(pid) == 5 and pid[0] == "storage"):
            raise ValueError("MusicGen checkpoint has an unsupported persistent id")
        _tag, storage_type, key, _location, numel = pid
        if not isinstance(storage_type, SimpleNamespace) or not hasattr(storage_type, "dtype"):
            raise ValueError("MusicGen checkpoint has a storage of an unsupported type")
        if not (isinstance(key, str) and _SIMPLE_KEY.fullmatch(key)):
            raise ValueError("MusicGen checkpoint has an unsafe storage key")
        if not _is_int(numel) or numel < 0:
            raise ValueError("MusicGen checkpoint has an invalid storage size")
        return SimpleNamespace(type=storage_type, key=key, numel=numel)


def _data_pickle_name(names):
    candidates = [n for n in names if n.count("/") == 1 and n.endswith("/data.pkl")]
    if len(candidates) != 1:
        raise ValueError("MusicGen checkpoint is not a PyTorch ZIP archive (expected one <prefix>/data.pkl)")
    return candidates[0]


def _read_storage(archive, prefix, storage, np):
    dtype = np.dtype(storage.type.dtype)
    name = f"{prefix}/data/{storage.key}"
    try:
        info = archive.getinfo(name)
    except KeyError:
        raise ValueError(f"MusicGen checkpoint is missing the storage {name}") from None
    if info.file_size < storage.numel * dtype.itemsize:
        raise ValueError(f"MusicGen checkpoint storage {name} is smaller than its declared size")
    data = archive.read(info)
    return np.frombuffer(data, dtype=dtype, count=storage.numel)


def _materialize(tensor, archive, prefix, cache, np):
    """Copy one tensor's elements out of its storage into a contiguous array."""
    size, stride, offset, storage = tensor.size, tensor.stride, tensor.offset, tensor.storage
    if not (len(size) == len(stride) and all(_is_int(v) and v >= 0 for v in size + stride)
            and _is_int(offset) and offset >= 0):
        raise ValueError("MusicGen checkpoint has an invalid tensor layout")
    count = 1
    for dim in size:
        count *= dim
    if count > storage.numel:
        raise ValueError("MusicGen checkpoint tensor is larger than its storage")
    if count and offset + sum((dim - 1) * step for dim, step in zip(size, stride)) >= storage.numel:
        raise ValueError("MusicGen checkpoint tensor reads past the end of its storage")
    if cache.get("key") != storage.key:
        cache["key"], cache["flat"] = storage.key, _read_storage(archive, prefix, storage, np)
    flat = cache["flat"]
    if not count:
        return np.empty(size, dtype=flat.dtype)
    view = np.lib.stride_tricks.as_strided(
        flat[offset:], shape=size, strides=[step * flat.itemsize for step in stride], writeable=False,
    )
    return np.ascontiguousarray(view)


def read_state_dict(path, np):
    """Return `(arrays, bfloat16_names)` for `state_dict.bin["best_state"]`.

    `arrays` maps each tensor name to a contiguous NumPy array; names listed in
    `bfloat16_names` hold raw bfloat16 bits as uint16.
    """
    with zipfile.ZipFile(path) as archive:
        pickle_name = _data_pickle_name(archive.namelist())
        prefix = pickle_name.rsplit("/", 1)[0]
        if f"{prefix}/byteorder" in archive.namelist() and archive.read(f"{prefix}/byteorder") != b"little":
            raise ValueError("MusicGen checkpoint is not little-endian")
        root = _CheckpointUnpickler(io.BytesIO(archive.read(pickle_name))).load()
        best = root.get("best_state") if isinstance(root, dict) else None
        if not isinstance(best, dict):
            raise ValueError("MusicGen checkpoint has no best_state")
        arrays, bfloat16, cache = {}, set(), {}
        for name, tensor in best.items():
            if not (isinstance(name, str) and isinstance(tensor, SimpleNamespace) and hasattr(tensor, "storage")):
                raise ValueError("MusicGen checkpoint best_state holds a non-tensor entry")
            arrays[name] = _materialize(tensor, archive, prefix, cache, np)
            if tensor.storage.type.bfloat16:
                bfloat16.add(name)
        return arrays, bfloat16


def load_best_state(path):
    """Return `state_dict.bin["best_state"]` as a dict of `mx.array`."""
    import mlx.core as mx
    import numpy as np

    arrays, bfloat16 = read_state_dict(path, np)
    return {
        name: mx.array(array).view(mx.bfloat16) if name in bfloat16 else mx.array(array)
        for name, array in arrays.items()
    }
