"""Contract for _acestep_shims.py and the runner that installs it.

Run by _acestep_shims.test.js. The omitted packages are hidden from the import
system, so a developer venv that has them behaves like the Apple Silicon lock.
The Normalize and audio transform tests need torch and skip without it.
"""

import builtins
import contextlib
import importlib.util
import io
import logging
import os
import sys
import tempfile
import unittest
import wave
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import _acestep_shims  # noqa: E402
import generate_acestep  # noqa: E402

OMITTED = ("spacy", "librosa", "torchaudio", "torchvision", "loguru")

# The upstream import statements at ACESTEP_PIN, in modules of a fake `acestep`.
FAKE_ACESTEP = {
    "__init__.py": "",
    "pipeline_ace_step.py": (
        "from loguru import logger\n"
        "import torchaudio\n"
        "import torchvision.transforms as transforms\n"
        "from .music_log_mel import MelScale\n"
        "import librosa\n"
        "from spacy.lang.ar import Arabic\n"
        "from spacy.lang.en import English\n"
        "from spacy.lang.es import Spanish\n"
        "from spacy.lang.ja import Japanese\n"
        "from spacy.lang.zh import Chinese\n"
        "resample = torchaudio.transforms.Resample\n"
        "load_audio = torchaudio.load\n"
        "class ACEStepPipeline: pass\n"
    ),
    "music_log_mel.py": "from torchaudio.transforms import MelScale\n",
}


def forget(*names):
    for loaded in list(sys.modules):
        if loaded.split(".")[0] in names:
            del sys.modules[loaded]


class ShimTest(unittest.TestCase):
    def setUp(self):
        forget("acestep", *OMITTED)
        self.root = tempfile.TemporaryDirectory()
        self.addCleanup(self.root.cleanup)
        self.write("acestep", FAKE_ACESTEP)
        self.addCleanup(setattr, builtins, "__import__", builtins.__import__)
        self.addCleanup(forget, "acestep", *OMITTED)
        patcher = mock.patch.object(sys, "path", [self.root.name, *sys.path])
        patcher.start()
        self.addCleanup(patcher.stop)

    def write(self, package, files):
        directory = os.path.join(self.root.name, package)
        os.makedirs(directory)
        for name, source in files.items():
            with open(os.path.join(directory, name), "w", encoding="utf-8") as handle:
                handle.write(source)

    def hide(self, *names):
        real_find_spec = importlib.util.find_spec
        patcher = mock.patch.object(
            importlib.util, "find_spec",
            lambda name, *args: None if name in names else real_find_spec(name, *args),
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_runner_imports_the_pipeline_without_the_omitted_packages(self):
        self.hide(*OMITTED)
        generate_acestep._import_pipeline("")
        upstream = sys.modules["acestep.pipeline_ace_step"]
        with self.assertRaisesRegex(RuntimeError, "spacy is not installed"):
            upstream.English()
        with self.assertRaisesRegex(RuntimeError, "torchaudio is not installed"):
            upstream.load_audio("input.wav")
        # Nothing reaches sys.modules, so availability probes still say absent.
        for name in OMITTED:
            self.assertNotIn(name, sys.modules)
            self.assertIsNone(importlib.util.find_spec(name))

    def test_runner_saves_the_render_without_torchaudio(self):
        self.hide(*OMITTED)
        generate_acestep._import_pipeline("")
        self.assertIs(sys.modules["acestep.pipeline_ace_step"].torchaudio.save, generate_acestep._save_wav)

    @unittest.skipUnless(importlib.util.find_spec("numpy"), "numpy is not installed")
    def test_save_writes_clipped_interleaved_pcm(self):
        import numpy as np

        audio = mock.Mock(numpy=lambda: np.array([[0.0, 0.5, 2.0], [1.0, -0.5, -2.0]], dtype=np.float32))
        path = os.path.join(self.root.name, "render.wav")
        # The keyword arguments upstream's save_wav_file passes.
        generate_acestep._save_wav(path, audio, sample_rate=48000, format="wav", backend="soundfile")
        with wave.open(path, "rb") as wav:
            self.assertEqual((wav.getnchannels(), wav.getsampwidth(), wav.getframerate()), (2, 2, 48000))
            samples = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").tolist()
        self.assertEqual(samples, [0, 32767, 16383, -16383, 32767, -32767])

    def test_only_acestep_modules_receive_the_stand_ins(self):
        self.hide("librosa")
        self.write("librosa_user", {"__init__.py": "import librosa\n"})
        _acestep_shims.install_acestep_shims()
        with mock.patch.dict(sys.modules, {"librosa": None}), self.assertRaises(ImportError):
            __import__("librosa_user")

    def test_installed_packages_are_not_replaced(self):
        for name in OMITTED:
            self.write(name, {"__init__.py": ""})
        self.write("librosa_probe", {"__init__.py": ""})
        real_import = builtins.__import__
        _acestep_shims.install_acestep_shims()
        self.assertIs(builtins.__import__, real_import)

        # One absent package must not cause its installed neighbours to be replaced.
        self.hide("loguru")
        _acestep_shims.install_acestep_shims()
        module = builtins.__import__("librosa", {"__name__": "acestep.x"})
        self.assertIs(module, sys.modules["librosa"])

    def test_installing_twice_wraps_once(self):
        self.hide(*OMITTED)
        _acestep_shims.install_acestep_shims()
        wrapped = builtins.__import__
        _acestep_shims.install_acestep_shims()
        self.assertIs(builtins.__import__, wrapped)

    def test_logger_formats_braces_only_when_given_arguments(self):
        log = logging.getLogger("acestep")
        stream = io.StringIO()
        with mock.patch.object(log, "handlers", []), contextlib.redirect_stderr(stream):
            logger = _acestep_shims._loguru().logger
            logger.info("flowedit {} to {high}", 2, high=5)
            logger.info("literal {braces} {0}")
            logger.warning({"a": 1})
        lines = [line.split(" | ", 1)[1] for line in stream.getvalue().splitlines()]
        self.assertEqual(lines, [
            "INFO     | acestep - flowedit 2 to 5",
            "INFO     | acestep - literal {braces} {0}",
            "WARNING  | acestep - {'a': 1}",
        ])

    @unittest.skipUnless(importlib.util.find_spec("torch"), "torch is not installed")
    def test_acestep_modules_receive_the_owned_audio_transforms(self):
        import _acestep_audio

        self.hide(*OMITTED)
        generate_acestep._import_pipeline("")
        upstream = sys.modules["acestep.pipeline_ace_step"]
        self.assertIsInstance(upstream.resample(44100, 48000), _acestep_audio.Resample)
        mel = upstream.MelScale(128, 44100, 0.0, 22050, 1025, "slaney", "slaney")
        self.assertIsInstance(mel, _acestep_audio.MelScale)

    @unittest.skipUnless(importlib.util.find_spec("torch"), "torch is not installed")
    def test_normalize_matches_torchvision_arithmetic(self):
        import torch

        transforms = _acestep_shims._torchvision().transforms
        mels = torch.rand(2, 2, 4, 5)
        original = mels.clone()
        composed = transforms.Compose([transforms.Normalize(0.5, 0.5)])
        self.assertTrue(torch.equal(composed(mels), (original - 0.5) / 0.5))
        self.assertTrue(torch.equal(mels, original))

        per_channel = transforms.Normalize([0.25, 0.5], [0.5, 2.0])(mels)
        self.assertTrue(torch.equal(per_channel[:, 0], (original[:, 0] - 0.25) / 0.5))
        self.assertTrue(torch.equal(per_channel[:, 1], (original[:, 1] - 0.5) / 2.0))

        transforms.Normalize(0.5, 0.5, inplace=True)(mels)
        self.assertTrue(torch.equal(mels, (original - 0.5) / 0.5))

        with self.assertRaises(TypeError):
            composed(torch.zeros(1, 2, 2, dtype=torch.int64))
        with self.assertRaises(ValueError):
            composed(torch.zeros(2, 2))
        with self.assertRaises(ValueError):
            transforms.Normalize(0.5, 0.0)(original)


if __name__ == "__main__":
    unittest.main()
