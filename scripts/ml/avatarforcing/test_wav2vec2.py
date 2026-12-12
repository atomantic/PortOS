"""Differential tests for the owned Wav2Vec2 encoder that conditions AvatarForcing on speech.

The torch.nn oracle runs wherever PyTorch is installed. The Transformers parity
tests run only where `transformers` is importable (it is not in the shipped
AvatarForcing venv) and compare against the `Wav2Vec2Model` pipeline this module
replaced. Set AVATARFORCING_AUDIO_DIR to a verified `weights/audio` directory to
also compare against the real pinned checkpoint.
"""

import json
import os
import tempfile
import unittest
from math import ceil
from pathlib import Path

try:
    import torch
    from torch import nn
    from torch.nn import functional as F

    from motion import FRAMES_PER_SECOND, SAMPLE_RATE, audio_latents
    from tensor_file import write_arrays
    from wav2vec2 import EXPECTED_CONFIG, LAYERS, encode_wav2vec2_layers, load_wav2vec2, prepare_wav2vec2
except ImportError:
    torch = None

try:
    from transformers import Wav2Vec2Model
except ImportError:
    Wav2Vec2Model = None

ATOL = 1e-5
# Speech lengths in samples: 0.2 s (exact frame boundary at 640 samples/frame),
# one exact second, a length that needs replicate padding, and an odd length.
LENGTHS = (3200, 16_000, 5000, 7777)
REAL_AUDIO_DIR = os.environ.get("AVATARFORCING_AUDIO_DIR")


def synthetic_checkpoint(seed=7):
    """A deterministic random checkpoint in the pinned file's exact key layout and shapes."""
    generator = torch.Generator().manual_seed(seed)

    def randn(*shape, scale=0.02):
        return torch.randn(shape, generator=generator) * scale

    def norm(prefix, size):
        return {prefix + ".weight": 1 + randn(size, scale=0.1), prefix + ".bias": randn(size, scale=0.1)}

    def linear(prefix, out_size, in_size):
        return {prefix + ".weight": randn(out_size, in_size), prefix + ".bias": randn(out_size)}

    tensors = {"lm_head.weight": randn(32, 768), "lm_head.bias": randn(32)}
    channels = 1
    for index, kernel in enumerate(EXPECTED_CONFIG["conv_kernel"]):
        tensors[f"wav2vec2.feature_extractor.conv_layers.{index}.conv.weight"] = randn(
            512, channels, kernel, scale=(channels * kernel) ** -0.5)
        channels = 512
    tensors |= norm("wav2vec2.feature_extractor.conv_layers.0.layer_norm", 512)
    tensors |= norm("wav2vec2.feature_projection.layer_norm", 512)
    tensors |= linear("wav2vec2.feature_projection.projection", 768, 512)
    tensors |= {"wav2vec2.encoder.pos_conv_embed.conv.weight_g": 1 + randn(1, 1, 128, scale=0.5),
                "wav2vec2.encoder.pos_conv_embed.conv.weight_v": randn(768, 48, 128),
                "wav2vec2.encoder.pos_conv_embed.conv.bias": randn(768)}
    tensors |= norm("wav2vec2.encoder.layer_norm", 768)
    for index in range(LAYERS):
        prefix = f"wav2vec2.encoder.layers.{index}."
        for name in ("q_proj", "k_proj", "v_proj", "out_proj"):
            tensors |= linear(prefix + "attention." + name, 768, 768)
        tensors |= norm(prefix + "layer_norm", 768)
        tensors |= linear(prefix + "feed_forward.intermediate_dense", 3072, 768)
        tensors |= linear(prefix + "feed_forward.output_dense", 768, 3072)
        tensors |= norm(prefix + "final_layer_norm", 768)
    return tensors


def speech(length, seed=3):
    generator = torch.Generator().manual_seed(seed + length)
    time = torch.arange(length, dtype=torch.float32) / SAMPLE_RATE
    tone = torch.sin(2 * torch.pi * 220 * time) * (0.5 + 0.5 * torch.sin(2 * torch.pi * 3 * time))
    waveform = tone + 0.1 * torch.randn(length, generator=generator)
    return ((waveform - waveform.mean()) / waveform.std())[None]


def projection_weights(seed=11):
    generator = torch.Generator().manual_seed(seed)
    p = "audio_encoder.audio_projection."
    return {p + "0.weight": torch.randn((512, LAYERS * 768), generator=generator) * 0.01,
            p + "0.bias": torch.randn(512, generator=generator) * 0.01,
            p + "1.weight": torch.ones(512), p + "1.bias": torch.zeros(512)}


def frames_for(waveform):
    return ceil(waveform.shape[-1] * FRAMES_PER_SECOND / SAMPLE_RATE)


def nn_reference(tensors, waveform, frames):
    """Rebuild the encoder from stock torch.nn modules, independently of wav2vec2.py."""
    tensors = {key.removeprefix("wav2vec2."): value for key, value in tensors.items()}
    hidden = waveform[:, None]
    channels = 1
    for index, (kernel, stride) in enumerate(zip(EXPECTED_CONFIG["conv_kernel"], EXPECTED_CONFIG["conv_stride"])):
        prefix = f"feature_extractor.conv_layers.{index}."
        conv = nn.Conv1d(channels, 512, kernel, stride=stride, bias=False)
        conv.weight.copy_(tensors[prefix + "conv.weight"])
        hidden = conv(hidden)
        if index == 0:
            group = nn.GroupNorm(512, 512)
            group.weight.copy_(tensors[prefix + "layer_norm.weight"])
            group.bias.copy_(tensors[prefix + "layer_norm.bias"])
            hidden = group(hidden)
        hidden = F.gelu(hidden)
        channels = 512
    hidden = F.interpolate(hidden, size=frames, mode="linear", align_corners=True).transpose(1, 2)

    def layer_norm(prefix, size):
        module = nn.LayerNorm(size, eps=1e-5)
        module.weight.copy_(tensors[prefix + ".weight"])
        module.bias.copy_(tensors[prefix + ".bias"])
        return module

    projection = nn.Linear(512, 768)
    projection.weight.copy_(tensors["feature_projection.projection.weight"])
    projection.bias.copy_(tensors["feature_projection.projection.bias"])
    hidden = projection(layer_norm("feature_projection.layer_norm", 512)(hidden))
    position = nn.utils.parametrizations.weight_norm(nn.Conv1d(768, 768, 128, padding=64, groups=16), dim=2)
    position.parametrizations.weight.original0.copy_(tensors["encoder.pos_conv_embed.conv.weight_g"])
    position.parametrizations.weight.original1.copy_(tensors["encoder.pos_conv_embed.conv.weight_v"])
    position.bias.copy_(tensors["encoder.pos_conv_embed.conv.bias"])
    embedded = F.gelu(position(hidden.transpose(1, 2))[..., :-1]).transpose(1, 2)
    hidden = layer_norm("encoder.layer_norm", 768)(hidden + embedded)
    layers = []
    for index in range(LAYERS):
        prefix = f"encoder.layers.{index}."
        block = nn.TransformerEncoderLayer(768, 12, 3072, dropout=0.0, activation="gelu",
                                           layer_norm_eps=1e-5, batch_first=True, norm_first=False).eval()
        attention = block.self_attn
        attention.in_proj_weight.copy_(torch.cat([tensors[f"{prefix}attention.{n}_proj.weight"] for n in "qkv"]))
        attention.in_proj_bias.copy_(torch.cat([tensors[f"{prefix}attention.{n}_proj.bias"] for n in "qkv"]))
        attention.out_proj.weight.copy_(tensors[prefix + "attention.out_proj.weight"])
        attention.out_proj.bias.copy_(tensors[prefix + "attention.out_proj.bias"])
        for module, name in ((block.linear1, "feed_forward.intermediate_dense"),
                             (block.linear2, "feed_forward.output_dense"),
                             (block.norm1, "layer_norm"), (block.norm2, "final_layer_norm")):
            module.weight.copy_(tensors[prefix + name + ".weight"])
            module.bias.copy_(tensors[prefix + name + ".bias"])
        hidden = block(hidden)
        layers.append(hidden)
    return torch.stack(layers, dim=2).flatten(2)


def transformers_audio_latents(model, waveform, weights):
    """The Wav2Vec2Model pipeline motion.audio_latents used before this module replaced it.

    Returns the padded waveform, the stacked layer features and the projected latents.
    """
    frames = ceil(waveform.shape[-1] * FRAMES_PER_SECOND / SAMPLE_RATE)
    length = frames * (SAMPLE_RATE // FRAMES_PER_SECOND)
    if length > waveform.shape[-1]:
        waveform = F.pad(waveform[:, None], (0, length - waveform.shape[-1]), mode="replicate")[:, 0]
    extracted = model.feature_extractor(waveform)
    extracted = F.interpolate(extracted, size=frames, mode="linear", align_corners=True).transpose(1, 2)
    encoded, _ = model.feature_projection(extracted)
    layers = []

    def capture(_module, _args, output):
        layers.append(output[0] if isinstance(output, tuple) else output)

    hooks = [layer.register_forward_hook(capture) for layer in model.encoder.layers]
    try:
        model.encoder(encoded)
    finally:
        for hook in hooks:
            hook.remove()
    features = torch.stack(layers, dim=2).flatten(2)
    p = "audio_encoder.audio_projection."
    projected = F.linear(features, weights[p + "0.weight"], weights[p + "0.bias"])
    latents = F.silu(F.layer_norm(projected, (projected.shape[-1],), weights[p + "1.weight"], weights[p + "1.bias"]))
    return waveform, features, latents


def max_error(left, right):
    return (left - right).abs().max().item()


@unittest.skipIf(torch is None, "PyTorch is not installed")
class Wav2Vec2LoadingTest(unittest.TestCase):
    def test_refuses_configs_this_module_does_not_implement(self):
        tensors = synthetic_checkpoint()
        for key, value in (("feat_extract_norm", "layer"), ("do_stable_layer_norm", True),
                           ("num_hidden_layers", 24), ("hidden_act", "relu")):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, key):
                prepare_wav2vec2(EXPECTED_CONFIG | {key: value}, tensors, "cpu")

    def test_refuses_a_checkpoint_missing_encoder_tensors(self):
        tensors = synthetic_checkpoint()
        del tensors["wav2vec2.encoder.layers.11.final_layer_norm.bias"]
        with self.assertRaisesRegex(ValueError, "missing 1 tensors"):
            prepare_wav2vec2(EXPECTED_CONFIG, tensors, "cpu")

    def test_loads_encoder_tensors_and_folds_the_positional_weight_norm(self):
        tensors = synthetic_checkpoint()
        with tempfile.TemporaryDirectory() as dirname:
            root = Path(dirname)
            (root / "config.json").write_text(json.dumps(EXPECTED_CONFIG | {"vocab_size": 32}))
            write_arrays({key: value.numpy() for key, value in tensors.items()}, root / "model.safetensors")
            weights = load_wav2vec2(root, "cpu")
        self.assertFalse(any(key.startswith(("lm_head.", "wav2vec2.")) for key in weights))
        self.assertTrue(all(value.dtype == torch.float32 for value in weights.values()))
        conv = nn.utils.parametrizations.weight_norm(nn.Conv1d(768, 768, 128, groups=16), dim=2)
        with torch.no_grad():
            conv.parametrizations.weight.original0.copy_(tensors["wav2vec2.encoder.pos_conv_embed.conv.weight_g"])
            conv.parametrizations.weight.original1.copy_(tensors["wav2vec2.encoder.pos_conv_embed.conv.weight_v"])
            self.assertTrue(torch.equal(weights["encoder.pos_conv_embed.conv.weight"], conv.weight))


@unittest.skipIf(torch is None, "PyTorch is not installed")
class Wav2Vec2EncoderTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tensors = synthetic_checkpoint()
        cls.weights = prepare_wav2vec2(EXPECTED_CONFIG, cls.tensors, "cpu")

    def setUp(self):
        # Entered here rather than as a method decorator, which would be
        # evaluated at import and break discovery where PyTorch is absent.
        self.enterContext(torch.inference_mode())

    def test_matches_a_stock_torch_nn_encoder(self):
        for length in (3200, 5120, 16_000):
            waveform = speech(length)
            frames = frames_for(waveform)
            with self.subTest(length=length):
                owned = encode_wav2vec2_layers(waveform, self.weights, frames)
                self.assertEqual(tuple(owned.shape), (1, frames, LAYERS * 768))
                self.assertLessEqual(max_error(owned, nn_reference(self.tensors, waveform, frames)), ATOL)

    def test_audio_latents_cover_every_video_frame_of_unaligned_speech(self):
        latents = audio_latents(self.weights, speech(5000), projection_weights())
        self.assertEqual(tuple(latents.shape), (1, 8, 512))
        self.assertTrue(latents.isfinite().all().item())


@unittest.skipIf(torch is None or Wav2Vec2Model is None, "PyTorch with Transformers is not installed")
class Wav2Vec2TransformersParityTest(unittest.TestCase):
    def assert_parity(self, audio_dir):
        model = Wav2Vec2Model.from_pretrained(audio_dir, local_files_only=True, trust_remote_code=False,
                                              use_safetensors=True).eval()
        weights = load_wav2vec2(audio_dir, "cpu")
        projection = projection_weights()
        waveforms = [speech(length) for length in LENGTHS] + [torch.zeros((1, 32_000))]
        with torch.inference_mode():
            for waveform in waveforms:
                with self.subTest(samples=waveform.shape[-1], silent=not waveform.any().item()):
                    padded, features, latents = transformers_audio_latents(model, waveform, projection)
                    owned = encode_wav2vec2_layers(padded, weights, features.shape[1])
                    self.assertEqual(owned.shape, features.shape)
                    self.assertLessEqual(max_error(owned, features), ATOL)
                    self.assertLessEqual(max_error(audio_latents(weights, waveform, projection), latents), ATOL)

    def test_matches_wav2vec2_model_on_a_synthetic_checkpoint(self):
        with tempfile.TemporaryDirectory() as dirname:
            root = Path(dirname)
            (root / "config.json").write_text(json.dumps(EXPECTED_CONFIG | {"architectures": ["Wav2Vec2ForCTC"],
                                                                              "vocab_size": 32}))
            tensors = synthetic_checkpoint()
            write_arrays({key: value.numpy() for key, value in tensors.items()}, root / "model.safetensors")
            self.assert_parity(root)

    @unittest.skipUnless(REAL_AUDIO_DIR, "AVATARFORCING_AUDIO_DIR is not set")
    def test_matches_wav2vec2_model_on_the_pinned_checkpoint(self):
        self.assert_parity(Path(REAL_AUDIO_DIR))


if __name__ == "__main__":
    unittest.main()
