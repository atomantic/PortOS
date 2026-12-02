"""WAV framing and polyphase resampling with only the standard library and NumPy."""

import math
import struct
import wave
from pathlib import Path

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

PCM, IEEE_FLOAT, EXTENSIBLE = 1, 3, 0xFFFE
PCM_TYPES = {8: "u1", 16: "i2", 32: "i4", 64: "i8"}
FLOAT_TYPES = {32: "f4", 64: "f8"}
# Bytes 2..15 of every KSDATAFORMAT_SUBTYPE GUID; bytes 0..1 carry the classic format tag.
SUBTYPE_GUID_TAIL = b"\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71"
RIFF_ORDERS = {b"RIFF": "<", b"RF64": "<", b"RIFX": ">"}


def _format(body, order):
    if len(body) < 16:
        raise ValueError("WAV fmt chunk is truncated")
    tag, channels, rate, _, block_align, bits = struct.unpack_from(order + "HHIIHH", body)
    if tag == EXTENSIBLE:
        if len(body) < 40 or body[26:40] != SUBTYPE_GUID_TAIL:
            raise ValueError("Unsupported WAV extensible subformat")
        tag = struct.unpack_from(order + "H", body, 24)[0]
    if tag == PCM and (bits in PCM_TYPES or bits == 24) or tag == IEEE_FLOAT and bits in FLOAT_TYPES:
        if not channels or not rate or block_align != channels * bits // 8:
            raise ValueError("WAV fmt chunk is inconsistent")
        return tag, channels, rate, bits
    raise ValueError("Unsupported WAV encoding; expected 8/16/24/32/64-bit PCM or 32/64-bit float")


def read_wav(source):
    """Read a RIFF, RIFX or RF64 WAVE path or binary file object as (rate, samples shaped frames x channels).

    Samples keep the file's encoding the way scipy.io.wavfile does: uint8, int16, int32 (24-bit
    PCM left-justified into int32), int64, float32 or float64, in the file's byte order.
    """
    raw = source.read() if hasattr(source, "read") else Path(source).read_bytes()
    order = RIFF_ORDERS.get(raw[:4])
    if order is None or len(raw) < 12 or raw[8:12] != b"WAVE":
        raise ValueError("Expected a RIFF, RIFX or RF64 WAVE file")
    fmt, data_size, offset = None, None, 12
    while offset + 8 <= len(raw):
        chunk, size = struct.unpack_from(order + "4sI", raw, offset)
        if chunk == b"ds64" and size >= 16:
            # RF64 keeps the real 64-bit data length here and stores 0xFFFFFFFF in the data header.
            data_size = struct.unpack_from(order + "Q", raw, offset + 16)[0]
        elif chunk == b"data" and size == 0xFFFFFFFF and data_size is not None:
            size = data_size
        body = raw[offset + 8:offset + 8 + size]
        if chunk == b"fmt ":
            fmt = _format(body, order)
        elif chunk == b"data":
            if fmt is None:
                raise ValueError("WAV data chunk precedes its fmt chunk")
            return _decode(body, order, *fmt)
        offset += 8 + size + (size & 1)
    raise ValueError("WAV file has no data chunk")


def _decode(body, order, tag, channels, rate, bits):
    width = bits // 8
    # Streamed WAVs may declare a larger data chunk than was written; keep the whole frames present.
    body = body[:len(body) - len(body) % (width * channels)]
    if tag == IEEE_FLOAT:
        samples = np.frombuffer(body, order + FLOAT_TYPES[bits])
    elif bits == 24:
        # Left-justify each 3-byte sample into an int32 whose spare low byte is zero.
        packed = np.frombuffer(body, np.uint8).reshape(-1, 3)
        samples = np.zeros((len(packed), 4), np.uint8)
        samples[:, slice(1, 4) if order == "<" else slice(0, 3)] = packed
        samples = samples.view(order + "i4").reshape(-1)
    else:
        samples = np.frombuffer(body, order + PCM_TYPES[bits])
    return rate, samples.reshape(-1, channels)


def read_mono(source, duration, target_rate):
    """Read at most `duration` seconds of a WAV as mono float32 in [-1, 1] resampled to `target_rate`."""
    rate, data = read_wav(source)
    if not 8_000 <= rate <= 192_000 or not data.size or data.shape[0] < rate // 10:
        raise ValueError("Expected at least 100 ms of WAV audio at a supported sample rate")
    data = data[:int(rate * duration)]
    dtype = data.dtype
    if dtype == np.uint8:
        data = (data.astype(np.float32) - 128) / 128
    elif np.issubdtype(dtype, np.signedinteger):
        data = data.astype(np.float32) / -np.iinfo(dtype).min
    else:
        data = data.astype(np.float32)
    data = data.mean(axis=1)
    if not np.isfinite(data).all():
        raise ValueError("Audio contains invalid samples")
    return resample_poly(data, target_rate, rate)


def write_pcm16(path, rate, samples):
    """Write mono float samples in [-1, 1] as 16-bit little-endian PCM WAV."""
    with wave.open(str(path), "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(rate)
        output.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())


def resample_poly(data, up, down):
    """Match scipy.signal.resample_poly(data, up, down) for 1-D input with its default Kaiser(5.0) window.

    Output sample i sits at upsampled time i * down, filtered by a zero-phase low-pass FIR of
    2 * half_len + 1 taps. Each output only touches every up-th tap, so samples are evaluated per
    polyphase branch over strided views of the input instead of materializing the upsampled signal.
    """
    divisor = math.gcd(up, down)
    up, down = up // divisor, down // divisor
    data = np.asarray(data)
    if data.ndim != 1:
        raise ValueError("Expected one-dimensional audio")
    if up == down:
        return data.astype(np.float32)
    n_in = len(data)
    n_out = -(-n_in * up // down)
    max_rate = max(up, down)
    half_len = 10 * max_rate
    taps = 2 * half_len + 1
    kernel = np.sinc((np.arange(taps) - half_len) / max_rate) * np.kaiser(taps, 5.0)
    kernel *= up / kernel.sum()
    width = -(-taps // up)
    # branches[p, k] = kernel[p + (width - 1 - k) * up], so windows[q] @ branches[p] = sum_m x[q - m] * kernel[p + m * up].
    branches = np.zeros(width * up)
    branches[:taps] = kernel
    branches = branches.reshape(width, up).T[:, ::-1]
    times = np.arange(min(up, n_out)) * down + half_len
    last = ((n_out - 1) * down + half_len) // up
    padded = np.zeros(width - 1 + max(n_in, last + 1))
    padded[width - 1:width - 1 + n_in] = data
    windows = sliding_window_view(padded, width)
    output = np.empty(n_out)
    for start, time in enumerate(times):
        rows = windows[time // up::down][:len(range(start, n_out, up))]
        output[start::up] = rows @ branches[time % up]
    return output.astype(np.float32)
