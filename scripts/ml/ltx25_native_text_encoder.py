"""Load pinned MLX Gemma 4 text-only weights into the upstream LTX tower.

The LTX pack's connector and projection remain untouched. Only safetensors
and tokenizer/config data from the allowlisted snapshot are consumed.
"""
import json
from dataclasses import asdict
from pathlib import Path


def install(shim_dir: Path) -> None:
    import mlx.core as mx
    import mlx.nn as nn
    from ltx_core_mlx.text_encoders.gemma.encoders.gemma4_encoder import Gemma4TextEncoder
    from ltx_core_mlx.text_encoders.gemma.gemma4 import Gemma4TextModel
    from ltx_core_mlx.text_encoders.gemma.gemma4_config import Gemma4TextConfig
    from transformers import AutoTokenizer
    from ltx_pipelines_mlx.utils.blocks import PromptEncoder, select_text_encoder

    def load(self, model_dir):
        stock = json.loads((Path(model_dir) / "text_encoder_config.json").read_text())
        raw = json.loads((shim_dir / "config.json").read_text())
        if raw.get("model_type") not in ("gemma4", "gemma4_unified"):
            raise ValueError("Unsupported substitute text encoder architecture")
        raw["model_type"] = "gemma4_unified"
        config = Gemma4TextConfig.from_text_encoder_config(raw)
        expected = Gemma4TextConfig.from_text_encoder_config(stock)
        if {k: v for k, v in asdict(config).items() if k != "gemma_version"} != {
            k: v for k, v in asdict(expected).items() if k != "gemma_version"
        }:
            raise ValueError("Substitute text encoder geometry differs from the LTX pack")
        index = json.loads((shim_dir / "model.safetensors.index.json").read_text())["weight_map"]
        weights = {}
        for shard in sorted(set(index.values())):
            if Path(shard).name != shard or not shard.endswith(".safetensors"):
                raise ValueError("Invalid substitute weight shard")
            loaded = mx.load(str(shim_dir / shard))
            if set(loaded) != {key for key, filename in index.items() if filename == shard}:
                raise ValueError("Substitute weight index does not match shard")
            for key, value in loaded.items():
                if key.startswith("language_model.model."):
                    weights[key.removeprefix("language_model.model.")] = value
                elif not key.startswith(("embed_audio.", "embed_vision.", "vision_embedder.")):
                    raise ValueError(f"Unexpected substitute tensor {key}")

        tower = Gemma4TextModel(config)
        quant = raw["quantization"]

        def quantized(path, module):
            if path + ".scales" not in weights:
                return False
            spec = quant.get("language_model.model." + path, quant)
            group, bits, mode = spec["group_size"], spec["bits"], spec.get("mode", "affine")
            if group not in (32, 64) or bits not in (4, 8) or mode != "affine":
                raise ValueError(f"Unsupported quantization at {path}")
            rows, cols = module.weight.shape
            if (weights[path + ".weight"].shape != (rows, cols * bits // 32)
                or weights[path + ".scales"].shape != (rows, cols // group)
                or weights[path + ".biases"].shape != (rows, cols // group)):
                raise ValueError(f"Invalid packed dimensions at {path}")
            return {"group_size": group, "bits": bits, "mode": mode}

        nn.quantize(tower, class_predicate=quantized)
        tower.load_weights(list(weights.items()), strict=True)
        tokenizer = AutoTokenizer.from_pretrained(str(shim_dir), trust_remote_code=False, local_files_only=True)
        self._tokenizer = tokenizer
        self._tower = tower

    original = PromptEncoder.load

    def guarded_load(self):
        if select_text_encoder(self.model_dir) != "gemma4":
            raise RuntimeError("A substituted text encoder requires an LTX-2.5 Gemma 4 pack")
        return original(self)

    PromptEncoder.load = guarded_load
    Gemma4TextEncoder.load = load
