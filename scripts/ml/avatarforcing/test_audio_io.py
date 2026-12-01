"""WAV decoding, validation and resampling for the AvatarForcing audio path, with SciPy parity when available."""

import io
import struct
import tempfile
import unittest
import wave
from pathlib import Path

import numpy as np

from audio_io import read_mono, read_wav, resample_poly, write_pcm16

try:
    from scipy.io import wavfile
    from scipy.signal import resample_poly as scipy_resample_poly
except ImportError:
    wavfile = None

RATES = (8_000, 16_000, 22_050, 24_000, 44_100, 48_000)


GUID_TAIL = b"\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71"


def chunk(name, body, order="<"):
    return name + struct.pack(order + "I", len(body)) + body + b"\0" * (len(body) & 1)


def fmt(tag, channels, rate, bits, extensible=False, order="<", guid_tail=GUID_TAIL):
    align = channels * bits // 8
    body = struct.pack(order + "HHIIHH", 0xFFFE if extensible else tag, channels, rate, rate * align, align, bits)
    if extensible:
        body += struct.pack(order + "HHIH", 22, bits, 0, tag) + guid_tail
    return chunk(b"fmt ", body, order)


def wav_bytes(tag, channels, rate, bits, payload, *, before=(), extensible=False, data_size=None, order="<",
              guid_tail=GUID_TAIL):
    data = chunk(b"data", payload, order)
    if data_size is not None:
        data = b"data" + struct.pack(order + "I", data_size) + payload
    body = (b"WAVE" + b"".join(before) + fmt(tag, channels, rate, bits, extensible, order, guid_tail) + data)
    return (b"RIFF" if order == "<" else b"RIFX") + struct.pack(order + "I", len(body)) + body


def rf64_bytes(tag, channels, rate, bits, payload, trailer=b""):
    data = b"data" + struct.pack("<I", 0xFFFFFFFF) + payload + b"\0" * (len(payload) & 1)
    rest = fmt(tag, channels, rate, bits) + data + trailer
    ds64 = chunk(b"ds64", struct.pack("<QQQI", 4 + 36 + len(rest), len(payload), 0, 0))
    return b"RF64" + struct.pack("<I", 0xFFFFFFFF) + b"WAVE" + ds64 + rest


def signal(frames, channels, seed=7):
    return np.random.default_rng(seed).uniform(-0.9, 0.9, (frames, channels))


def encode(samples, dtype):
    if dtype == np.uint8:
        return np.round(samples * 127 + 128).astype(np.uint8)
    if np.issubdtype(dtype, np.integer):
        return np.round(samples * np.iinfo(dtype).max).astype(dtype)
    return samples.astype(dtype)


class ReadWavTest(unittest.TestCase):
    def test_decodes_each_pcm_and_float_width(self):
        stereo = signal(64, 2)
        for dtype, tag, bits in ((np.uint8, 1, 8), (np.int16, 1, 16), (np.int32, 1, 32), (np.int64, 1, 64),
                                 (np.float32, 3, 32), (np.float64, 3, 64)):
            samples = encode(stereo, dtype)
            with self.subTest(dtype=np.dtype(dtype).name):
                rate, decoded = read_wav(io.BytesIO(wav_bytes(tag, 2, 22_050, bits, samples.astype(
                    np.dtype(dtype).newbyteorder("<")).tobytes())))
                self.assertEqual(rate, 22_050)
                self.assertEqual(decoded.dtype, np.dtype(dtype))
                np.testing.assert_array_equal(decoded, samples)

    def test_left_justifies_24_bit_pcm_into_int32(self):
        values = np.array([0, 1, -1, 0x7FFFFF, -0x800000, 12345], dtype=np.int32)
        packed = b"".join(int(value).to_bytes(3, "little", signed=True) for value in values)
        _, decoded = read_wav(io.BytesIO(wav_bytes(1, 1, 16_000, 24, packed)))
        self.assertEqual(decoded.dtype, np.int32)
        np.testing.assert_array_equal(decoded[:, 0], values * 256)

    def test_reads_paths_extensible_headers_and_skips_padded_metadata_chunks(self):
        samples = encode(signal(9, 1), np.int16)
        before = (chunk(b"JUNK", b"odd"), chunk(b"LIST", b"INFOISFT\x05\x00\x00\x00test\x00"))
        raw = wav_bytes(1, 1, 24_000, 16, samples.tobytes(), before=before, extensible=True)
        with tempfile.TemporaryDirectory() as dirname:
            path = Path(dirname) / "clip.wav"
            path.write_bytes(raw + chunk(b"fact", b"\0\0\0\0"))
            rate, decoded = read_wav(path)
        self.assertEqual(rate, 24_000)
        np.testing.assert_array_equal(decoded, samples)

    def test_keeps_whole_frames_when_the_declared_data_size_overruns_the_file(self):
        samples = encode(signal(5, 2), np.int16)
        raw = wav_bytes(1, 2, 16_000, 16, samples.tobytes() + b"\x01", data_size=0xFFFFFFFF)
        np.testing.assert_array_equal(read_wav(io.BytesIO(raw))[1], samples)

    def test_reads_big_endian_rifx_in_file_byte_order(self):
        stereo = signal(16, 2)
        for dtype, tag, bits in ((np.int16, 1, 16), (np.int32, 1, 32), (np.float32, 3, 32), (np.float64, 3, 64)):
            samples = encode(stereo, dtype)
            with self.subTest(dtype=np.dtype(dtype).name):
                raw = wav_bytes(tag, 2, 16_000, bits, samples.astype(np.dtype(dtype).newbyteorder(">")).tobytes(),
                                order=">", extensible=True)
                np.testing.assert_array_equal(read_wav(io.BytesIO(raw))[1], samples)
        values = np.array([1, -1, 0x7FFFFF, -0x800000], dtype=np.int32)
        packed = b"".join(int(value).to_bytes(3, "big", signed=True) for value in values)
        _, decoded = read_wav(io.BytesIO(wav_bytes(1, 1, 16_000, 24, packed, order=">")))
        np.testing.assert_array_equal(decoded[:, 0], values * 256)

    def test_reads_rf64_data_length_from_ds64_and_ignores_trailing_chunks(self):
        samples = encode(signal(7, 1), np.int16)
        raw = rf64_bytes(1, 1, 48_000, 16, samples.tobytes(), trailer=chunk(b"LIST", b"INFO"))
        rate, decoded = read_wav(io.BytesIO(raw))
        self.assertEqual(rate, 48_000)
        np.testing.assert_array_equal(decoded, samples)

    def test_rejects_malformed_and_compressed_wavs(self):
        pcm = np.zeros(4, np.int16).tobytes()
        cases = {
            "not riff": b"RIFZ" + wav_bytes(1, 1, 16_000, 16, pcm)[4:],
            "non-pcm extensible guid": wav_bytes(1, 1, 16_000, 16, pcm, extensible=True, guid_tail=b"\1" * 14),
            "short extensible": b"RIFF\0\0\0\0WAVE" + chunk(b"fmt ", fmt(1, 1, 16_000, 16, True)[8:34])
            + chunk(b"data", pcm),
            "adpcm": wav_bytes(2, 1, 16_000, 16, pcm),
            "mu-law": wav_bytes(7, 1, 16_000, 8, pcm),
            "12-bit": wav_bytes(1, 1, 16_000, 12, pcm),
            "float16": wav_bytes(3, 1, 16_000, 16, pcm),
            "no channels": wav_bytes(1, 0, 16_000, 16, pcm),
            "data first": b"RIFF\0\0\0\0WAVE" + chunk(b"data", pcm) + fmt(1, 1, 16_000, 16),
            "no data": b"RIFF\0\0\0\0WAVE" + fmt(1, 1, 16_000, 16),
            "short fmt": b"RIFF\0\0\0\0WAVE" + chunk(b"fmt ", b"\1\0\1\0") + chunk(b"data", pcm),
            "bad align": b"RIFF\0\0\0\0WAVE" + chunk(b"fmt ", struct.pack("<HHIIHH", 1, 2, 16_000, 64_000, 2, 16))
            + chunk(b"data", pcm),
        }
        for name, raw in cases.items():
            with self.subTest(name), self.assertRaises(ValueError):
                read_wav(io.BytesIO(raw))


class ReadMonoTest(unittest.TestCase):
    def read(self, samples, rate=16_000, duration=16, tag=3, bits=32):
        return read_mono(io.BytesIO(wav_bytes(tag, samples.shape[1], rate, bits, samples.tobytes())), duration, 16_000)

    def test_normalizes_averages_channels_and_truncates_to_duration(self):
        stereo = np.zeros((3_200, 2), np.int16)
        stereo[:, 0], stereo[:, 1] = -32768, 16384
        mono = self.read(stereo, tag=1, bits=16, duration=0.15)
        self.assertEqual(mono.dtype, np.float32)
        self.assertEqual(len(mono), 2_400)
        np.testing.assert_allclose(mono, -0.25, atol=1e-6)
        wide = self.read(np.full((1_600, 1), -2**62, np.int64), tag=1, bits=64)
        np.testing.assert_allclose(wide, -0.5, atol=1e-6)
        silence = self.read(np.full((1_600, 1), 128, np.uint8), tag=1, bits=8)
        np.testing.assert_array_equal(silence, 0)

    def test_rejects_unsupported_rates_short_clips_and_nonfinite_samples(self):
        tone = np.zeros((20_000, 1), np.float32)
        for rate in (7_999, 192_001):
            with self.subTest(rate=rate), self.assertRaisesRegex(ValueError, "100 ms"):
                self.read(tone, rate=rate)
        with self.assertRaisesRegex(ValueError, "100 ms"):
            self.read(np.zeros((1_599, 1), np.float32))
        for bad in (np.nan, np.inf):
            clip = np.zeros((1_600, 2), np.float32)
            clip[800, 1] = bad
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "invalid samples"):
                self.read(clip)
        self.assertEqual(len(self.read(tone[:800], rate=8_000)), 1_600)


class WritePcm16Test(unittest.TestCase):
    def test_writes_clipped_mono_16_bit_pcm(self):
        with tempfile.TemporaryDirectory() as dirname:
            path = Path(dirname) / "out.wav"
            write_pcm16(path, 16_000, np.array([0, 0.5, -0.5, 2, -2], np.float32))
            with wave.open(str(path), "rb") as clip:
                self.assertEqual((clip.getnchannels(), clip.getsampwidth(), clip.getframerate()), (1, 2, 16_000))
                pcm = np.frombuffer(clip.readframes(5), "<i2")
            np.testing.assert_array_equal(pcm, [0, 16383, -16383, 32767, -32767])
            np.testing.assert_array_equal(read_wav(path)[1][:, 0], pcm)


class ResamplePolyTest(unittest.TestCase):
    def test_output_length_is_the_ceiling_of_the_rate_ratio(self):
        for rate in RATES + (11_025, 8_001):
            for frames in (rate // 10, rate // 10 + 1, rate // 3 + 7):
                with self.subTest(rate=rate, frames=frames):
                    self.assertEqual(len(resample_poly(np.zeros(frames), 16_000, rate)),
                                     -(-frames * 16_000 // rate))

    def test_equal_rates_pass_samples_through_as_float32(self):
        data = signal(321, 1)[:, 0]
        result = resample_poly(data, 160, 160)
        self.assertEqual(result.dtype, np.float32)
        np.testing.assert_array_equal(result, data.astype(np.float32))

    def test_preserves_in_band_tone_amplitude_and_timing(self):
        for rate in RATES:
            seconds = np.arange(rate) / rate
            with self.subTest(rate=rate):
                result = resample_poly(np.sin(2 * np.pi * 440 * seconds), 16_000, rate)
                expected = np.sin(2 * np.pi * 440 * np.arange(len(result)) / 16_000)
                np.testing.assert_allclose(result[2_000:-2_000], expected[2_000:-2_000], atol=2e-3)

    def test_rejects_multichannel_input(self):
        with self.assertRaises(ValueError):
            resample_poly(np.zeros((10, 2)), 2, 3)


@unittest.skipIf(wavfile is None, "SciPy is not installed")
class ScipyParityTest(unittest.TestCase):
    def test_resampling_matches_scipy(self):
        for rate in RATES + (11_025, 32_000, 96_000, 192_000, 8_001):
            data = signal(rate // 2 + 13, 1, seed=rate)[:, 0].astype(np.float32)
            with self.subTest(rate=rate):
                expected = scipy_resample_poly(data, 16_000, rate)
                actual = resample_poly(data, 16_000, rate)
                self.assertEqual(actual.shape, expected.shape)
                self.assertLessEqual(float(np.abs(actual - expected).max()), 1e-5)

    def test_decoding_matches_scipy_for_paths_and_file_objects(self):
        with tempfile.TemporaryDirectory() as dirname:
            for rate in RATES:
                for channels in (1, 2):
                    for dtype in (np.uint8, np.int16, np.int32, np.int64, np.float32):
                        path = Path(dirname) / "clip.wav"
                        wavfile.write(path, rate, encode(signal(rate // 5, channels), dtype).squeeze())
                        expected_rate, expected = wavfile.read(path)
                        with self.subTest(rate=rate, channels=channels, dtype=np.dtype(dtype).name):
                            for source in (path, io.BytesIO(path.read_bytes())):
                                actual_rate, actual = read_wav(source)
                                self.assertEqual((actual_rate, actual.dtype), (expected_rate, expected.dtype))
                                np.testing.assert_array_equal(actual, expected.reshape(len(expected), -1))

    def test_rifx_and_rf64_decoding_matches_scipy(self):
        samples = encode(signal(32, 2), np.int16)
        for raw in (wav_bytes(1, 2, 22_050, 16, samples.astype(">i2").tobytes(), order=">"),
                    rf64_bytes(1, 2, 22_050, 16, samples.tobytes())):
            with self.subTest(magic=raw[:4]):
                expected_rate, expected = wavfile.read(io.BytesIO(raw))
                actual_rate, actual = read_wav(io.BytesIO(raw))
                self.assertEqual(actual_rate, expected_rate)
                np.testing.assert_array_equal(actual, expected)

    def test_read_mono_matches_the_previous_scipy_pipeline(self):
        stereo = encode(signal(44_100, 2), np.int16)
        raw = wav_bytes(1, 2, 44_100, 16, stereo.tobytes())
        rate, data = wavfile.read(io.BytesIO(raw))
        expected = scipy_resample_poly((data.astype(np.float32) / 32768).mean(axis=1), 160, 441)
        actual = read_mono(io.BytesIO(raw), 16, 16_000)
        self.assertEqual(actual.shape, expected.shape)
        self.assertLessEqual(float(np.abs(actual - expected).max()), 1e-5)


if __name__ == "__main__":
    unittest.main()
