"""WAV framing and polyphase resampling with only the standard library and NumPy."""

import math
import struct
import wave
from pathlib import Path

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

PCM, IEEE_FLOAT, EXTENSIBLE = 1, 3, 0xFFFE
PCM_TYPES = {8: np.uint8, 16: np.dtype("<i2"), 32: np.dtype("<i4")}
FLOAT_TYPES = {32: np.dtype("<f4"), 64: np.dtype("<f8")}


def _format(body):
    if len(body) < 16:
        raise ValueError("WAV fmt chunk is truncated")
    tag, channels, rate, _, block_align, bits = struct.unpack_from("<HHIIHH", body)
    if tag == EXTENSIBLE:
        # WAVEFORMATEXTENSIBLE stores the real format tag in the first two bytes of its subformat GUID.
        if len(body) < 26:
            raise ValueError("WAV extensible fmt chunk is truncated")
        tag = struct.unpack_from("<H", body, 24)[0]
    if tag == PCM and (bits in PCM_TYPES or bits == 24) or tag == IEEE_FLOAT and bits in FLOAT_TYPES:
        if not channels or not rate or block_align != channels * bits // 8:
            raise ValueError("WAV fmt chunk is inconsistent")
        return tag, channels, rate, bits
    raise ValueError("Unsupported WAV encoding; expected 8/16/24/32-bit PCM or 32/64-bit float")


def read_wav(source):
    """Read a RIFF/WAVE path or binary file object as (rate, samples shaped frames x channels).

    Samples keep the file's encoding the way scipy.io.wavfile does: uint8, int16, int32 (24-bit
    PCM left-justified into int32), float32 or float64.
    """
    raw = source.read() if hasattr(source, "read") else Path(source).read_bytes()
    if len(raw) < 12 or raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        raise ValueError("Expected a little-endian RIFF/WAVE file")
    fmt, offset = None, 12
    while offset + 8 <= len(raw):
        chunk, size = struct.unpack_from("<4sI", raw, offset)
        body = raw[offset + 8:offset + 8 + size]
        if chunk == b"fmt ":
            fmt = _format(body)
        elif chunk == b"data":
            if fmt is None:
                raise ValueError("WAV data chunk precedes its fmt chunk")
            return _decode(body, *fmt)
        offset += 8 + size + (size & 1)
    raise ValueError("WAV file has no data chunk")


def _decode(body, tag, channels, rate, bits):
    width = bits // 8
    # Streamed WAVs may declare a larger data chunk than was written; keep the whole frames present.
    body = body[:len(body) - len(body) % (width * channels)]
    if tag == IEEE_FLOAT:
        samples = np.frombuffer(body, FLOAT_TYPES[bits])
    elif bits == 24:
        packed = np.frombuffer(body, np.uint8).reshape(-1, 3)
        samples = np.zeros((len(packed), 4), np.uint8)
        samples[:, 1:] = packed
        samples = samples.view("<i4").reshape(-1)
    else:
        samples = np.frombuffer(body, PCM_TYPES[bits])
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
