"""
Loads the pinned 4-bit FLUX.2-klein checkpoints (the Disty0 `SDNQ-4bit-dynamic`
repos), used for both their transformer and their Qwen3 text encoder.

`quantization_config.json` beside each model's weights names its quantized
linear layers and their format. Each stores a packed `weight`, a `scale` per
group of inputs and, in some repos, a low-rank `svd_up @ svd_down` correction:

  - `uint4`: two values per byte, low half first; `zero_point + value * scale`.
  - `int5`: eight values in five bytes; `(value - 16) * scale`.

A layer unpacks its weight on each call, so memory use stays at the 4-bit size.
Any other format or setting is refused.
"""

import importlib.util
import json
import sys
from pathlib import Path

import torch
from safetensors.torch import load_file

_UNSUPPORTED_SETTINGS = (
    "use_quantized_matmul", "use_quantized_matmul_conv", "quant_conv", "quant_embedding",
    "use_hadamard", "use_codebook", "use_codebook_scale",
)


def unpack_uint4(packed, shape):
    return torch.stack((packed & 15, packed >> 4), -1).reshape(shape)


def unpack_int5(packed, shape):
    """Bytes 0-4 hold values 0-4 in their low 5 bits. Values 5-7 keep their low
    3 bits at the top of bytes 0-2 and their high 2 bits in bytes 3 and 4."""
    low = packed[:, :3] >> 5
    return torch.cat((
        packed[:, :5] & 31,
        low[:, :2] | ((packed[:, 3:5] >> 2) & 24),
        (low[:, 2] | ((packed[:, 3] >> 3) & 16) | ((packed[:, 4] >> 4) & 8)).unsqueeze(-1),
    ), -1).reshape(shape)


def decode(weight, scale, zero_point, svd_up, svd_down):
    """The [out, in] float weight of one layer. Only `uint4` has a zero point.

    addcmul and addmm round once per step. Separate operators round bfloat16
    twice, which shifts about a third of the weights and changes the render."""
    grouped = (*scale.shape[:-1], -1)
    if zero_point is None:
        full = (unpack_int5(weight, grouped).to(scale.dtype) - 16) * scale
    else:
        full = torch.addcmul(zero_point, unpack_uint4(weight, grouped).to(scale.dtype), scale)
    full = full.flatten(1)
    return full if svd_up is None else torch.addmm(full, svd_up, svd_down)


def _warm_up(decoder, device):
    """Run both formats once, so a compiler that cannot work fails here."""
    scale = torch.ones(8, 2, 1, dtype=torch.bfloat16, device=device)
    decoder(torch.zeros(64, dtype=torch.uint8, device=device), scale, scale, None, None)
    decoder(torch.zeros(16, 5, dtype=torch.uint8, device=device), scale, None, None, None)


def decode_for(device):
    """`decode`, compiled where that helps: CUDA hosts whose lock has triton."""
    if device != "cuda" or importlib.util.find_spec("triton") is None:
        return decode
    compiled = torch.compile(decode, dynamic=True)
    try:
        _warm_up(compiled, device)
    except Exception as err:
        print(f"🔧 4-bit weights unpack uncompiled: {type(err).__name__}", file=sys.stderr)
        return decode
    return compiled


class SdnqLinear(torch.nn.Linear):
    """A bias-free linear layer holding a packed 4-bit or 5-bit weight. It stays
    a `torch.nn.Linear` so LoRAs attach to it (lora_utils.py)."""

    def __init__(self, in_features, out_features, number_format, groups, svd_rank, decoder):
        torch.nn.Module.__init__(self)  # Linear.__init__ would allocate a float weight
        self.in_features, self.out_features, self.decoder = in_features, out_features, decoder
        values = in_features * out_features
        packed = (values // 2,) if number_format == "uint4" else (values // 8, 5)
        shapes = {
            "scale": (out_features, groups, 1),
            "zero_point": (out_features, groups, 1) if number_format == "uint4" else None,
            "svd_up": (out_features, svd_rank) if svd_rank else None,
            "svd_down": (svd_rank, in_features) if svd_rank else None,
        }
        self.register_buffer("weight", torch.empty(packed, dtype=torch.uint8, device="meta"))
        for name, shape in shapes.items():
            self.register_buffer(name, shape and torch.empty(shape, dtype=torch.bfloat16, device="meta"))
        self.register_parameter("bias", None)

    def _float_weight(self):
        return self.decoder(self.weight, self.scale, self.zero_point, self.svd_up, self.svd_down)

    def forward(self, x):
        return torch.nn.functional.linear(x, self._float_weight().to(x.dtype))

    def dequantize(self):
        """The same layer with a float weight, for code that rewrites weights."""
        layer = torch.nn.Linear(self.in_features, self.out_features, bias=False, device="meta")
        layer.weight = torch.nn.Parameter(self._float_weight(), requires_grad=False)
        return layer


def _read_formats(folder):
    """({layer name: number format}, SVD rank or 0) from the quantization config."""
    config = json.loads((folder / "quantization_config.json").read_text(encoding="utf-8"))
    enabled = [setting for setting in _UNSUPPORTED_SETTINGS if config.get(setting)]
    if enabled:
        raise ValueError(f"{folder.name}: unsupported 4-bit checkpoint setting {', '.join(enabled)}")
    for name, settings in (config.get("modules_quant_config") or {}).items():
        raise ValueError(f"{name}: unsupported settings for one layer {settings}")
    formats = {
        name.removesuffix(".weight"): number_format
        for number_format, names in config["modules_dtype_dict"].items() for name in names
    }
    return formats, config["svd_rank"] if config["use_svd"] else 0


def load_sdnq(model, folder, dtype, decoder=decode):
    """Fill `model`, built on the meta device, from a 4-bit checkpoint folder.

    Every tensor must match: a missing, extra or wrongly shaped one raises and
    names it. Everything but the packed weights is cast to `dtype`, which is
    then the precision the weights unpack to.
    """
    folder = Path(folder)
    formats, svd_rank = _read_formats(folder)
    state = {}
    for path in sorted(folder.glob("*.safetensors")):
        state.update(load_file(path))

    layers = dict(model.named_modules())
    for name, number_format in formats.items():
        if number_format not in ("uint4", "int5"):
            raise ValueError(f"{name}: unsupported number format {number_format}; only uint4 and int5 load")
        layer = layers.get(name)
        if not isinstance(layer, torch.nn.Linear):
            raise ValueError(f"{name}: the quantization config names a linear layer the model does not have")
        if layer.bias is not None:
            raise ValueError(f"{name}.bias: a quantized layer with a bias is not supported")
        weight, scale = (state.get(f"{name}.{part}") for part in ("weight", "scale"))
        if weight is None or scale is None:
            raise ValueError(f"{name}: the checkpoint has no {'weight' if weight is None else 'scale'} for this layer")
        if weight.dtype != torch.uint8:
            raise ValueError(f"{name}.weight: expected packed uint8 values, got {weight.dtype}")
        # The group size varies between layers and is recorded only in this shape.
        groups = scale.shape[1] if scale.ndim == 3 else 0
        if not groups or layer.in_features % groups:
            raise ValueError(f"{name}.scale: shape {tuple(scale.shape)} does not divide {layer.in_features} inputs")
        model.set_submodule(
            name, SdnqLinear(layer.in_features, layer.out_features, number_format, groups, svd_rank, decoder))

    state = {key: value.to(dtype) if value.is_floating_point() else value for key, value in state.items()}
    # A tied output layer is not stored; it shares the embedding's weight.
    tied = getattr(model.config, "tie_word_embeddings", False)
    if tied and "model.embed_tokens.weight" in state:
        state["lm_head.weight"] = state["model.embed_tokens.weight"]
    model.load_state_dict(state, strict=True, assign=True)
    if tied:
        model.tie_weights()
    return model.eval()
