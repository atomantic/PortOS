"""
Loads the pinned int8 FLUX.2-klein checkpoint (aydin99/FLUX.2-klein-4B-int8),
used for both its transformer and its Qwen3 text encoder.

The checkpoint is in optimum-quanto's weight-only qint8 layout. A
`quanto_qmap.json` beside each single weights file names the quantized linear
layers. Each stores `<name>.weight._data` (int8, [out, in]) and
`<name>.weight._scale` (bfloat16, [out, 1]), plus activation scales that
weight-only quantization never reads. Anything else is refused.
"""

import json
from pathlib import Path

import torch
from safetensors.torch import load_file

_INT8 = {"weights": "qint8", "activations": "none"}


class Int8Linear(torch.nn.Linear):
    """A bias-free linear layer holding an int8 weight and one scale per output
    row. It stays a `torch.nn.Linear` so LoRAs attach to it (lora_utils.py)."""

    def __init__(self, in_features, out_features):
        torch.nn.Module.__init__(self)  # Linear.__init__ would allocate a float weight
        self.in_features, self.out_features = in_features, out_features
        self.register_buffer("weight", torch.empty(out_features, in_features, dtype=torch.int8, device="meta"))
        self.register_buffer("weight_scale", torch.empty(out_features, 1, dtype=torch.bfloat16, device="meta"))
        self.register_parameter("bias", None)

    def forward(self, x):
        scale = self.weight_scale
        return torch.nn.functional.linear(x.to(scale.dtype), scale * self.weight)

    def dequantize(self):
        """The same layer with a float weight, for code that rewrites weights."""
        layer = torch.nn.Linear(self.in_features, self.out_features, bias=False, device="meta")
        layer.weight = torch.nn.Parameter(self.weight_scale * self.weight, requires_grad=False)
        return layer


def load_int8(model, weights_path, dtype):
    """Fill `model`, built on the meta device, from an int8 checkpoint file.

    Every tensor must match: a missing, extra or wrongly shaped one raises and
    names it. Floating tensors other than the int8 scales are cast to `dtype`.
    """
    weights_path = Path(weights_path)
    index = weights_path.with_name(f"{weights_path.name}.index.json")
    if index.exists():
        raise ValueError(f"{index.name}: sharded int8 checkpoints are not supported")
    qmap = json.loads(weights_path.with_name("quanto_qmap.json").read_text(encoding="utf-8"))
    state = load_file(weights_path)

    layers = dict(model.named_modules())
    scales = set()
    for name, config in qmap.items():
        if config != _INT8:
            raise ValueError(f"{name}: unsupported quantization {config}; only weight-only qint8 loads")
        layer = layers.get(name)
        if not isinstance(layer, torch.nn.Linear):
            raise ValueError(f"{name}: the quantization map names a linear layer the model does not have")
        if layer.bias is not None or f"{name}.bias._data" in state:
            raise ValueError(f"{name}.bias: a quantized layer with a bias is not supported")
        for stored, loaded in (("weight._data", "weight"), ("weight._scale", "weight_scale")):
            # A tensor already under the loaded name would pass the strict load unread or unquantized.
            if f"{name}.{loaded}" in state:
                raise ValueError(f"{name}.{loaded}: unexpected tensor on a quantized layer")
            if f"{name}.{stored}" in state:
                state[f"{name}.{loaded}"] = state.pop(f"{name}.{stored}")
        weight = state.get(f"{name}.weight")
        if weight is not None and weight.dtype != torch.int8:
            raise ValueError(f"{name}.weight._data: expected int8, got {weight.dtype}")
        scales.add(f"{name}.weight_scale")
        state.pop(f"{name}.input_scale", None)
        state.pop(f"{name}.output_scale", None)
        # A new module also unties a tied head (Qwen3's lm_head), which the checkpoint stores itself.
        model.set_submodule(name, Int8Linear(layer.in_features, layer.out_features))

    state = {
        key: value.to(dtype) if value.is_floating_point() and key not in scales else value
        for key, value in state.items()
    }
    model.load_state_dict(state, strict=True, assign=True)
    return model.eval()
