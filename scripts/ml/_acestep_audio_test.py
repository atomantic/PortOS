"""Parity of _acestep_audio.py with torchaudio 2.11.1.

Run by _acestep_audio.test.js, which needs an interpreter with torch. The
committed reference holds torchaudio's own results. To recapture it with an
interpreter that has torchaudio:
  python _acestep_audio_test.py --capture
"""

import json
import math
import os
import sys
import unittest

import torch

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import _acestep_audio  # noqa: E402

REFERENCE = os.path.join(HERE, "_acestep_audio_reference.json")
RATES = ((44100, 48000), (48000, 44100))
MEL_ARGS = (128, 44100, 0.0, 22050, 1025, "slaney", "slaney")
SAMPLES = 160
# torchaudio's float32 length rounding falls one sample short of the exact length here.
LONG_SAMPLES = 10_000_003


def waveform(rate):
    """A two-tone channel, and one with two impulses."""
    tones = [
        0.6 * math.sin(2 * math.pi * 440 * i / rate) + 0.3 * math.sin(2 * math.pi * 9000 * i / rate)
        for i in range(SAMPLES)
    ]
    impulses = [{0: 1.0, 77: -1.0}.get(i, 0.0) for i in range(SAMPLES)]
    return torch.tensor([tones, impulses], dtype=torch.float32)


def spectrogram():
    return torch.tensor(
        [[1.0, 0.5 + 0.5 * math.sin(i / 7)] for i in range(MEL_ARGS[4])], dtype=torch.float32
    )


def measure(transforms):
    """Everything compared with torchaudio, computed with `transforms`."""
    mel = transforms.MelScale(*MEL_ARGS)
    result = {
        "mel": {
            "buffers": {name: list(value.shape) for name, value in mel.state_dict().items()},
            "fb_every_64th_row": mel.fb[::64].tolist(),
            "forward": mel(spectrogram()).tolist(),
        },
    }
    for rates in RATES:
        resample = transforms.Resample(*rates)
        result["{}-{}".format(*rates)] = {
            "buffers": {name: list(value.shape) for name, value in resample.state_dict().items()},
            "kernel_every_32nd_row": resample.kernel[::32, 0].tolist(),
            "forward": resample(waveform(rates[0])).tolist(),
            "long_length": resample(torch.zeros(1, LONG_SAMPLES)).shape[-1],
        }
    return result


class ParityTest(unittest.TestCase):
    def assert_close(self, actual, expected):
        actual, expected = (torch.tensor(value, dtype=torch.float32) for value in (actual, expected))
        self.assertEqual(actual.shape, expected.shape)
        self.assertLess((actual - expected).abs().max().item(), 1e-6)

    def test_matches_torchaudio(self):
        with open(REFERENCE, encoding="utf-8") as handle:
            reference = json.load(handle)
        measured = measure(_acestep_audio)
        self.assertEqual(measured.keys(), reference.keys())
        for case, expected in reference.items():
            for name, value in expected.items():
                with self.subTest(case=case, value=name):
                    if name in ("buffers", "long_length"):
                        self.assertEqual(measured[case][name], value)
                    else:
                        self.assert_close(measured[case][name], value)

    def test_dtype_conversion_reaches_the_buffer_and_the_output(self):
        for dtype in (torch.float64, torch.bfloat16):
            resample = _acestep_audio.Resample(44100, 48000)
            self.assertIs(resample.kernel.dtype, torch.float32)
            resample = resample.to(dtype)
            self.assertIs(resample.kernel.dtype, dtype)
            self.assertIs(resample(waveform(44100).to(dtype)).dtype, dtype)

            mel = _acestep_audio.MelScale(*MEL_ARGS)
            self.assertIs(mel.fb.dtype, torch.float32)
            mel = mel.to(dtype)
            self.assertIs(mel(spectrogram().to(dtype)).dtype, dtype)

        # decode_overlap() passes the waveform's dtype to the constructor.
        self.assertIs(_acestep_audio.Resample(44100, 48000, dtype=torch.float64).kernel.dtype, torch.float64)

    def test_batch_dimensions_are_kept_and_equal_rates_pass_through(self):
        audio = waveform(44100)
        batched = _acestep_audio.Resample(44100, 48000)(audio[None])
        self.assertTrue(torch.equal(batched[0], _acestep_audio.Resample(44100, 48000)(audio)))
        same = _acestep_audio.Resample(44100, 44100)
        self.assertIs(same(audio), audio)
        self.assertEqual(list(same.state_dict()), [])

    def test_other_mel_settings_are_refused(self):
        with self.assertRaisesRegex(ValueError, "slaney"):
            _acestep_audio.MelScale(*MEL_ARGS[:5], None, "htk")


def capture():
    import torchaudio

    def compact(value):
        if isinstance(value, float):
            return float(f"{value:.9g}") or 0
        if isinstance(value, list):
            return [compact(item) for item in value]
        if isinstance(value, dict):
            return {key: compact(item) for key, item in value.items()}
        return value

    with open(REFERENCE, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(compact(measure(torchaudio.transforms)), handle, separators=(",", ":"))
        handle.write("\n")


if __name__ == "__main__":
    if sys.argv[1:] == ["--capture"]:
        capture()
    else:
        unittest.main()
