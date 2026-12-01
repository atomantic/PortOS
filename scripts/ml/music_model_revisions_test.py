"""Exercise each sidecar's CLI up to its model-loading boundary."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import generate_acestep
import generate_audioldm2
import generate_musicgen


REPO = "example/model"
REVISION = "a" * 40


class ReachedModelLoad(Exception):
    """Stop at the model loader, before inference or writing any audio."""


class MusicModelRevisions(unittest.TestCase):
    def run_cli(self, runner, revision):
        argv = [runner.__name__, "--model", REPO, "--text", "ambient music", "--output", "unused.wav"]
        if revision:
            argv.extend(["--revision", revision])
        with patch.object(sys, "argv", argv):
            runner.main()

    def test_musicgen_loads_the_pinned_local_snapshot(self):
        snapshot = Mock(return_value="example/pinned-snapshot")
        load = Mock(side_effect=ReachedModelLoad)
        with patch.dict(sys.modules, {"huggingface_hub": SimpleNamespace(snapshot_download=snapshot)}), \
             patch.object(generate_musicgen, "_import_musicgen", return_value=SimpleNamespace(from_pretrained=load)):
            with self.assertRaises(ReachedModelLoad):
                self.run_cli(generate_musicgen, REVISION)
            snapshot.assert_called_once_with(
                repo_id=REPO, revision=REVISION, allow_patterns=["*.json", "state_dict.bin"],
            )
            load.assert_called_once_with(snapshot.return_value)

            snapshot.reset_mock()
            load.reset_mock()
            with self.assertRaises(ReachedModelLoad):
                self.run_cli(generate_musicgen, None)
            snapshot.assert_not_called()
            load.assert_called_once_with(REPO)

    def test_audioldm2_forwards_the_revision_to_diffusers(self):
        torch = SimpleNamespace(float32=object())
        for revision in (REVISION, None):
            with self.subTest(revision=revision):
                load = Mock(side_effect=ReachedModelLoad)
                with patch.dict(sys.modules, {"torch": torch}), \
                     patch.multiple(
                         generate_audioldm2,
                         _import_pipeline=Mock(return_value=SimpleNamespace(from_pretrained=load)),
                         _pick_device=Mock(return_value="cpu"),
                     ), self.assertRaises(ReachedModelLoad):
                    self.run_cli(generate_audioldm2, revision)
                options = {"revision": revision} if revision else {}
                load.assert_called_once_with(REPO, torch_dtype=torch.float32, **options)

    def test_acestep_prefers_an_override_then_a_pin_then_upstream_defaults(self):
        with tempfile.TemporaryDirectory() as snapshot_path:
            for component in ("music_dcae_f8c8", "music_vocoder", "ace_step_transformer", "umt5-base"):
                Path(snapshot_path, component).mkdir()
            for override, revision, expected in (
                ("", REVISION, snapshot_path),
                ("example/local-checkpoints", REVISION, "example/local-checkpoints"),
                ("", None, None),
            ):
                with self.subTest(override=override, revision=revision):
                    snapshot = Mock(return_value=snapshot_path)
                    load = Mock(side_effect=ReachedModelLoad)
                    with patch.dict(sys.modules, {"huggingface_hub": SimpleNamespace(snapshot_download=snapshot)}), \
                         patch.dict(os.environ, {"PORTOS_ACESTEP_CHECKPOINT_DIR": override}), \
                         patch.multiple(
                             generate_acestep,
                             _import_pipeline=Mock(return_value=load),
                             _pick_device_id=Mock(return_value=(0, True)),
                         ), self.assertRaises(ReachedModelLoad):
                        self.run_cli(generate_acestep, revision)
                    if override or not revision:
                        snapshot.assert_not_called()
                    else:
                        snapshot.assert_called_once_with(repo_id=REPO, revision=REVISION)
                    self.assertEqual(load.call_args.kwargs["checkpoint_dir"], expected)

    def test_acestep_rejects_an_incomplete_pin_before_upstream_can_fall_back(self):
        with tempfile.TemporaryDirectory() as snapshot_path:
            snapshot = Mock(return_value=snapshot_path)
            load = Mock()
            with patch.dict(sys.modules, {"huggingface_hub": SimpleNamespace(snapshot_download=snapshot)}), \
                 patch.dict(os.environ, {"PORTOS_ACESTEP_CHECKPOINT_DIR": ""}), \
                 patch.multiple(
                     generate_acestep,
                     _import_pipeline=Mock(return_value=load),
                     _pick_device_id=Mock(return_value=(0, True)),
                 ), self.assertRaisesRegex(RuntimeError, "Pinned ACE-Step snapshot is missing"):
                self.run_cli(generate_acestep, REVISION)
            load.assert_not_called()


if __name__ == "__main__":
    unittest.main()
