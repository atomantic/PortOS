"""Owned Wav2Vec2 encoder that turns speech into AvatarForcing's per-layer audio features."""

import json
from pathlib import Path

import torch
from torch.nn import functional as F

from tensor_file import read_arrays

# Architecture of the one SHA-256-pinned checkpoint (facebook/wav2vec2-base-960h,
# see weights.py). load_wav2vec2 refuses any config whose code path this module
# does not implement (layer-norm feature extractor, stable/pre-LN encoder, ...).
EXPECTED_CONFIG = {
    "model_type": "wav2vec2",
    "feat_extract_norm": "group",
    "do_stable_layer_norm": False,
    "conv_bias": False,
    "conv_dim": [512] * 7,
    "conv_kernel": [10, 3, 3, 3, 3, 2, 2],
    "conv_stride": [5, 2, 2, 2, 2, 2, 2],
    "feat_extract_activation": "gelu",
    "hidden_act": "gelu",
    "hidden_size": 768,
    "intermediate_size": 3072,
    "layer_norm_eps": 1e-5,
    "num_attention_heads": 12,
    "num_hidden_layers": 12,
    "num_conv_pos_embeddings": 128,
    "num_conv_pos_embedding_groups": 16,
}
STRIDES = EXPECTED_CONFIG["conv_stride"]
LAYERS = EXPECTED_CONFIG["num_hidden_layers"]
HEADS = EXPECTED_CONFIG["num_attention_heads"]
POSITION_GROUPS = EXPECTED_CONFIG["num_conv_pos_embedding_groups"]
POSITION_KERNEL = EXPECTED_CONFIG["num_conv_pos_embeddings"]
EPS = EXPECTED_CONFIG["layer_norm_eps"]
POSITION = "encoder.pos_conv_embed.conv."


def required_keys():
    keys = [f"feature_extractor.conv_layers.{index}.conv.weight" for index in range(len(STRIDES))]
    keys += ["feature_extractor.conv_layers.0.layer_norm." + name for name in ("weight", "bias")]
    for name in ("feature_projection.layer_norm", "feature_projection.projection", "encoder.layer_norm"):
        keys += [name + ".weight", name + ".bias"]
    keys += [POSITION + name for name in ("weight_g", "weight_v", "bias")]
    for index in range(LAYERS):
        for name in ("attention.q_proj", "attention.k_proj", "attention.v_proj", "attention.out_proj",
                     "layer_norm", "feed_forward.intermediate_dense", "feed_forward.output_dense",
                     "final_layer_norm"):
            keys += [f"encoder.layers.{index}.{name}.weight", f"encoder.layers.{index}.{name}.bias"]
    return keys


def prepare_wav2vec2(config, tensors, device):
    """Validate a checkpoint's config and tensors and fold them into inference weights."""
    mismatched = sorted(key for key, value in EXPECTED_CONFIG.items() if config.get(key) != value)
    if mismatched:
        raise ValueError("Unsupported Wav2Vec2 config: " + ", ".join(mismatched))
    # Checkpoints saved from Wav2Vec2ForCTC prefix the encoder with "wav2vec2."
    # and add an unused CTC lm_head; keep only the encoder tensors.
    tensors = {key.removeprefix("wav2vec2."): value for key, value in tensors.items()}
    keys = required_keys()
    missing = [key for key in keys if key not in tensors]
    if missing:
        raise ValueError(f"Wav2Vec2 checkpoint is missing {len(missing)} tensors, starting with {missing[0]}")
    weights = {key: tensors[key].to(device=device, dtype=torch.float32) for key in keys}
    # Fold the positional conv's weight norm (dim=2: each kernel tap k rescales
    # v[:, :, k] to norm g[k]) once, on the target device, with the aten op that
    # torch.nn.utils.parametrizations.weight_norm evaluates there. A hand-written
    # v * g / ||v|| differs by float32 rounding that 12 layers amplify past 1e-5.
    gain, direction = weights.pop(POSITION + "weight_g"), weights.pop(POSITION + "weight_v")
    weights[POSITION + "weight"] = torch._weight_norm(direction, gain, 2)
    return weights


def load_wav2vec2(audio_dir: Path, device: str) -> dict[str, torch.Tensor]:
    config = json.loads((audio_dir / "config.json").read_text())
    arrays = read_arrays(audio_dir / "model.safetensors")
    tensors = {key: torch.from_numpy(array) for key, array in arrays.items()}
    return prepare_wav2vec2(config, tensors, device)


def _dense(weights, name, values):
    return F.linear(values, weights[name + ".weight"], weights[name + ".bias"])


def _norm(weights, name, values):
    return F.layer_norm(values, (values.shape[-1],), weights[name + ".weight"], weights[name + ".bias"], EPS)


def encode_wav2vec2_layers(waveform: torch.Tensor, weights: dict[str, torch.Tensor], frames: int) -> torch.Tensor:
    """Return all encoder layer outputs for a (1, samples) waveform as (1, frames, 12 * 768).

    The convolutional features are resampled to `frames` (the 25 fps video clock)
    before the projection and Transformer encoder, as AvatarForcing was trained.
    """
    hidden = waveform[:, None]
    for index, stride in enumerate(STRIDES):
        prefix = f"feature_extractor.conv_layers.{index}."
        hidden = F.conv1d(hidden, weights[prefix + "conv.weight"], stride=stride)
        if index == 0:
            hidden = F.group_norm(hidden, hidden.shape[1], weights[prefix + "layer_norm.weight"],
                                  weights[prefix + "layer_norm.bias"], 1e-5)
        hidden = F.gelu(hidden)
    hidden = F.interpolate(hidden, size=frames, mode="linear", align_corners=True).transpose(1, 2)
    hidden = _dense(weights, "feature_projection.projection", _norm(weights, "feature_projection.layer_norm", hidden))
    # An even kernel with padding=kernel//2 yields one extra trailing step; drop it.
    position = F.conv1d(hidden.transpose(1, 2), weights[POSITION + "weight"], weights[POSITION + "bias"],
                        padding=POSITION_KERNEL // 2, groups=POSITION_GROUPS)[..., :-1]
    hidden = _norm(weights, "encoder.layer_norm", hidden + F.gelu(position).transpose(1, 2))
    layers = []
    for index in range(LAYERS):
        prefix = f"encoder.layers.{index}."
        q, k, v = [_dense(weights, prefix + "attention." + name, hidden).unflatten(-1, (HEADS, -1)).transpose(1, 2)
                   for name in ("q_proj", "k_proj", "v_proj")]
        attended = F.scaled_dot_product_attention(q, k, v).transpose(1, 2).flatten(2)
        hidden = _norm(weights, prefix + "layer_norm", hidden + _dense(weights, prefix + "attention.out_proj", attended))
        expanded = F.gelu(_dense(weights, prefix + "feed_forward.intermediate_dense", hidden))
        hidden = _norm(weights, prefix + "final_layer_norm",
                       hidden + _dense(weights, prefix + "feed_forward.output_dense", expanded))
        layers.append(hidden)
    return torch.stack(layers, dim=2).flatten(2)
