"""Read and write little-endian Safetensors weights for the offline avatar worker."""

import json
import math
import os
import struct
import sys

import numpy as np


_HEADER_LENGTH = struct.Struct("<Q")
_MAX_HEADER_BYTES = 100_000_000
_MAX_DIMENSION = np.iinfo(np.intp).max
_DTYPES = {name: np.dtype(code) for name, code in {
    "F64": "<f8", "F32": "<f4", "F16": "<f2", "I64": "<i8", "I32": "<i4",
    "I16": "<i2", "I8": "i1", "U8": "u1", "BOOL": "?",
}.items()}
_DTYPE_NAMES = {dtype: name for name, dtype in _DTYPES.items()}
_METADATA = "__metadata__"


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate key in tensor header")
        result[key] = value
    return result


def _validate_metadata(metadata):
    if not isinstance(metadata, dict) or any(
        not isinstance(key, str) or not isinstance(value, str) for key, value in metadata.items()
    ):
        raise ValueError("Tensor metadata must map strings to strings")


def _read_header(stream):
    if sys.byteorder != "little":
        raise ValueError("AvatarForcing requires a little-endian host")
    file_size = os.fstat(stream.fileno()).st_size
    prefix = stream.read(_HEADER_LENGTH.size)
    if len(prefix) != _HEADER_LENGTH.size:
        raise ValueError("Missing tensor header length")
    (header_length,) = _HEADER_LENGTH.unpack(prefix)
    data_size = file_size - _HEADER_LENGTH.size - header_length
    if header_length > _MAX_HEADER_BYTES or data_size < 0:
        raise ValueError("Invalid tensor header length")
    raw = stream.read(header_length)
    if len(raw) != header_length or not raw.startswith(b"{"):
        raise ValueError("Expected a tensor header object")
    try:
        header = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)
    except (UnicodeError, RecursionError) as exc:
        raise ValueError("Invalid tensor header JSON") from exc
    if _METADATA in header:
        _validate_metadata(header.pop(_METADATA))

    tensors = {}
    for name, entry in header.items():
        if not isinstance(entry, dict) or entry.keys() != {"dtype", "shape", "data_offsets"}:
            raise ValueError("Invalid tensor entry")
        dtype_name, shape, offsets = entry["dtype"], entry["shape"], entry["data_offsets"]
        if not isinstance(dtype_name, str) or dtype_name not in _DTYPES:
            raise ValueError(f"Unsupported tensor dtype: {dtype_name!r}")
        dtype = _DTYPES[dtype_name]
        if not isinstance(shape, list) or len(shape) > 64 or any(
            type(dim) is not int or not 0 <= dim <= _MAX_DIMENSION for dim in shape
        ):
            raise ValueError("Invalid tensor shape")
        # Even an empty array needs representable contiguous strides in NumPy.
        if math.prod(max(1, dim) for dim in shape) * dtype.itemsize > _MAX_DIMENSION:
            raise ValueError("Tensor shape is too large")
        if not isinstance(offsets, list) or len(offsets) != 2 or any(
            type(offset) is not int or not 0 <= offset <= data_size for offset in offsets
        ):
            raise ValueError("Invalid tensor offsets")
        begin, end = offsets
        if end - begin != math.prod(shape) * dtype.itemsize:
            raise ValueError("Tensor range does not match its shape")
        tensors[name] = (dtype, tuple(shape), begin, end)

    cursor = 0
    # Empty tensors may occur at the same offset as the next populated tensor.
    for _, _, begin, end in sorted(tensors.values(), key=lambda tensor: tensor[2:]):
        if begin != cursor:
            raise ValueError("Tensor ranges must tile the data buffer")
        cursor = end
    if cursor != data_size:
        raise ValueError("Unexpected bytes after tensor data")
    return tensors, data_size


def array_shapes(path) -> dict[str, tuple[int, ...]]:
    with open(path, "rb") as stream:
        tensors, _ = _read_header(stream)
    return {name: shape for name, (_, shape, _, _) in tensors.items()}


def read_arrays(path) -> dict[str, np.ndarray]:
    with open(path, "rb") as stream:
        tensors, data_size = _read_header(stream)
        # A single writable buffer lets torch.from_numpy share the weight bytes.
        data = bytearray(data_size)
        if stream.readinto(data) != data_size or stream.read(1):
            raise ValueError("Tensor data size changed while reading")
    return {
        name: np.frombuffer(data, dtype=dtype, count=(end - begin) // dtype.itemsize, offset=begin).reshape(shape)
        for name, (dtype, shape, begin, end) in tensors.items()
    }


def write_arrays(arrays, path, metadata=None):
    header = {}
    if metadata is not None:
        _validate_metadata(metadata)
        header[_METADATA] = metadata
    if any(not isinstance(name, str) or name == _METADATA for name in arrays):
        raise ValueError("Invalid tensor name")

    contiguous = []
    offset = 0
    for name in sorted(arrays):
        array = np.asarray(arrays[name])
        dtype = array.dtype.newbyteorder("<")
        if dtype not in _DTYPE_NAMES:
            raise ValueError(f"Unsupported tensor dtype: {array.dtype}")
        array = np.asarray(array, dtype=dtype, order="C")
        end = offset + array.nbytes
        header[name] = {"dtype": _DTYPE_NAMES[dtype], "shape": array.shape, "data_offsets": [offset, end]}
        contiguous.append(array)
        offset = end

    raw = json.dumps(header, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    raw += b" " * (-len(raw) % _HEADER_LENGTH.size)
    if len(raw) > _MAX_HEADER_BYTES:
        raise ValueError("Invalid tensor header length")
    with open(path, "wb") as stream:
        stream.write(_HEADER_LENGTH.pack(len(raw)))
        stream.write(raw)
        for array in contiguous:
            # Empty arrays can have zeros in their shape, which prevents memoryview.cast.
            if array.nbytes:
                stream.write(memoryview(array).cast("B"))
