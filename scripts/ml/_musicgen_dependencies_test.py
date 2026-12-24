"""Drive the MusicGen CLI through stub loaders and record every checkpoint fetch."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import Mock, patch

import generate_musicgen
from _musicgen_dependencies import PINNED_DEPENDENCIES


PRIMARY = "example/model"
REVISION = "a" * 40
ALIAS = "t5-base"
T5 = PINNED_DEPENDENCIES[ALIAS]["repo"]
T5_REVISION = PINNED_DEPENDENCIES[ALIAS]["revision"]
ENCODEC = "mlx-community/encodec-32khz-float32"
ENCODEC_REVISION = PINNED_DEPENDENCIES[ENCODEC]["revision"]
SNAPSHOT_FILES = ("config.json", "model.safetensors", "spiece.model", "tokenizer.json")


class ReachedGenerate(Exception):
    """Stop once every loader has run, before inference or writing audio."""


class StubHub:
    def __init__(self, root, cached=(), failing=(), partial=()):
        self.root = Path(tempfile.mkdtemp(dir=root))
        self.cached, self.failing, self.partial = cached, failing, partial
        self.fetches, self.patterns = [], {}

    def path(self, repo):
        return str(self.root / repo.replace("/", "--"))

    def snapshot_download(self, repo_id, revision=None, allow_patterns=None, local_files_only=False):
        self.fetches.append((repo_id, revision, local_files_only))
        self.patterns[repo_id] = allow_patterns
        if repo_id in self.failing:
            raise OSError("network\nunreachable")
        if local_files_only and repo_id not in self.cached:
            raise FileNotFoundError(repo_id)
        folder = Path(self.path(repo_id))
        folder.mkdir(exist_ok=True)
        for name in SNAPSHOT_FILES:
            if not (repo_id in self.partial and name == "model.safetensors"):
                (folder / name).touch()
        (folder / "config.json").write_text(json.dumps({"text_encoder": {}, "audio_encoder": {}, "decoder": {}}))
        return str(folder)


def stub_runtime(hub, text_encoder=ALIAS, audio_encoder=ENCODEC):
    """Mirror the upstream call sites: each loader takes a directory or fetches by name."""
    runtime = ModuleType("stub_musicgen_runtime")
    t5_runtime = ModuleType("stub_t5_runtime")
    loads = []

    def load(kind, name):
        loads.append((kind, name if os.path.isdir(name) else hub.snapshot_download(repo_id=name)))

    class Tokenizer:
        def __init__(self, config, name):
            load("tokenizer", name)

    class T5Model:
        @classmethod
        def from_pretrained(cls, name):
            load("t5", name)
            return object(), t5_runtime.Tokenizer(None, ALIAS)

    class EncodecModel:
        @classmethod
        def from_pretrained(cls, name):
            load("encodec", name)

    class MusicGen:
        """Mirror upstream: sanitize the checkpoint, construct, then load the weights."""
        loaded = []

        @staticmethod
        def sanitize(weights):
            return {f"sanitized.{key}": value for key, value in weights.items()}

        def __init__(self, config):
            self.config = config
            runtime.T5.from_pretrained(text_encoder)
            runtime.EncodecModel.from_pretrained(audio_encoder)
            self.generate = Mock(side_effect=ReachedGenerate)

        def load_weights(self, items):
            MusicGen.loaded.append(items)

    T5Model.__module__ = t5_runtime.__name__
    MusicGen.__module__ = runtime.__name__
    runtime.T5, runtime.EncodecModel, runtime.MusicGen = T5Model, EncodecModel, MusicGen
    t5_runtime.Tokenizer = Tokenizer
    return runtime, t5_runtime, loads


class MusicGenDependencies(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = directory.name
        self.checkpoints = []

    def read_weights(self, path):
        self.checkpoints.append(str(path))
        return {"decoder.weight": object()}

    def run_cli(self, hub, runtime, t5_runtime, revision=REVISION):
        argv = ["generate_musicgen", "--model", PRIMARY, "--text", "ambient music", "--output", "unused.wav"]
        if revision:
            argv.extend(["--revision", revision])
        modules = {
            "huggingface_hub": SimpleNamespace(snapshot_download=hub.snapshot_download),
            runtime.__name__: runtime,
            t5_runtime.__name__: t5_runtime,
        }
        originals = (runtime.T5, runtime.EncodecModel, getattr(t5_runtime, "Tokenizer", None))
        try:
            with patch.dict(sys.modules, modules), patch.object(sys, "argv", argv), \
                 patch.object(generate_musicgen, "_import_musicgen", return_value=runtime.MusicGen), \
                 patch.object(generate_musicgen, "load_best_state", side_effect=self.read_weights):
                generate_musicgen.main()
        finally:
            self.assertEqual(
                (runtime.T5, runtime.EncodecModel, getattr(t5_runtime, "Tokenizer", None)), originals,
            )

    def test_a_shipped_model_loads_every_checkpoint_from_a_pinned_snapshot(self):
        hub = StubHub(self.root)
        runtime, t5_runtime, loads = stub_runtime(hub)
        with self.assertRaises(ReachedGenerate):
            self.run_cli(hub, runtime, t5_runtime)
        self.assertEqual(hub.fetches, [
            (PRIMARY, REVISION, False),
            (ALIAS, T5_REVISION, True),
            (T5, T5_REVISION, False),
            (ENCODEC, ENCODEC_REVISION, False),
        ])
        for _repo, revision, _local in hub.fetches:
            self.assertRegex(revision, r"^[0-9a-f]{40}$")
        self.assertEqual(hub.patterns[PRIMARY], ["*.json", "state_dict.bin"])
        self.assertEqual(self.checkpoints, [os.path.join(hub.path(PRIMARY), "state_dict.bin")])
        self.assertEqual(loads, [
            ("t5", hub.path(T5)),
            ("tokenizer", hub.path(T5)),
            ("encodec", hub.path(ENCODEC)),
        ])

    def test_the_checkpoint_loads_sanitized_before_the_model_takes_the_weights(self):
        hub = StubHub(self.root)
        runtime, t5_runtime, _loads = stub_runtime(hub)
        runtime.MusicGen.loaded.clear()
        with self.assertRaises(ReachedGenerate):
            self.run_cli(hub, runtime, t5_runtime)
        self.assertEqual([[key for key, _ in items] for items in runtime.MusicGen.loaded], [["sanitized.decoder.weight"]])

    def test_t5_cached_under_the_legacy_alias_is_reused_only_when_complete(self):
        for partial, source in (((), ALIAS), ((ALIAS,), T5)):
            with self.subTest(partial=partial):
                hub = StubHub(self.root, cached=(ALIAS,), partial=partial)
                runtime, t5_runtime, loads = stub_runtime(hub)
                with self.assertRaises(ReachedGenerate):
                    self.run_cli(hub, runtime, t5_runtime)
                self.assertEqual(any(repo == T5 for repo, _, _ in hub.fetches), source == T5)
                self.assertIn(("t5", hub.path(source)), loads)
                self.assertIn(("tokenizer", hub.path(source)), loads)

    def test_a_failed_or_incomplete_fetch_names_the_dependency(self):
        for options, expected in (
            ({"failing": (ENCODEC,)}, f"{ENCODEC}@{ENCODEC_REVISION}: network unreachable"),
            ({"partial": (T5,)}, f"{T5}@{T5_REVISION}: the cached snapshot lacks model.safetensors"),
        ):
            with self.subTest(expected=expected):
                hub = StubHub(self.root, **options)
                runtime, t5_runtime, _loads = stub_runtime(hub)
                with self.assertRaises(RuntimeError) as raised:
                    self.run_cli(hub, runtime, t5_runtime)
                self.assertIn(expected, str(raised.exception))
                self.assertTrue(all(revision for _, revision, _ in hub.fetches))

    def test_an_unmapped_dependency_fails_without_fetching_it(self):
        for option, name in (("text_encoder", "t5-large"), ("audio_encoder", "mlx-community/encodec-other")):
            with self.subTest(name=name):
                hub = StubHub(self.root)
                runtime, t5_runtime, _loads = stub_runtime(hub, **{option: name})
                with self.assertRaisesRegex(RuntimeError, f"{name}.*no pinned revision"):
                    self.run_cli(hub, runtime, t5_runtime)
                self.assertNotIn(name, [repo for repo, _, _ in hub.fetches])

    def test_a_runtime_without_the_pinned_loaders_is_refused(self):
        hub = StubHub(self.root)
        runtime, t5_runtime, loads = stub_runtime(hub)
        del t5_runtime.Tokenizer
        with self.assertRaisesRegex(RuntimeError, "Music → Generate → Render.*Install runtime"):
            self.run_cli(hub, runtime, t5_runtime)
        self.assertEqual(loads, [])

    def test_a_custom_model_keeps_the_runtime_resolution(self):
        hub = StubHub(self.root)
        runtime, t5_runtime, _loads = stub_runtime(hub, text_encoder="t5-large")
        with self.assertRaises(ReachedGenerate):
            self.run_cli(hub, runtime, t5_runtime, revision=None)
        self.assertEqual(
            hub.fetches, [(repo, None, False) for repo in (PRIMARY, "t5-large", ALIAS, ENCODEC)],
        )


if __name__ == "__main__":
    unittest.main()
