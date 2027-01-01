"""lora_utils.py against peft's recorded output, and its refusal paths.

`lora_utils_peft_fixture.json` holds what the previous peft-backed loader
(`load_lora_weights` + `set_adapters`; peft 0.21.2, diffusers 0.42.1, torch
2.15.0) produced on CPU for `PARITY_CASES`. Every weight and input is a small
integer, so the expected output is exact on any CPU. Needs torch, diffusers and
safetensors; no peft, no downloads, no network.
"""
import contextlib
import io
import json
import math
import tempfile
import unittest
from pathlib import Path

import torch
from diffusers.loaders import Flux2LoraLoaderMixin, ZImageLoraLoaderMixin, lora_conversion_utils
from safetensors.torch import save_file
from torch import nn

import lora_utils

HERE = Path(__file__).resolve().parent
# An installed image runtime can lag the lock; diffusers gained FLUX.2 LoKr
# conversion in the locked release.
HAS_FLUX2_LOKR = hasattr(lora_conversion_utils, "_convert_non_diffusers_flux2_lokr_to_diffusers")
NEEDS_LOKR = "diffusers without FLUX.2 LoKr conversion"

Q = "transformer_blocks.0.attn.to_q"
K = "transformer_blocks.0.attn.to_k"
OUT = "transformer_blocks.0.attn.to_out.0"
FF = "transformer_blocks.0.ff.linear_in"
SINGLE_OUT = "single_transformer_blocks.0.attn.to_out"
# module path -> (in_features, out_features)
LAYERS = {
    Q: (6, 6),
    K: (6, 6),
    "transformer_blocks.0.attn.to_v": (6, 6),
    OUT: (6, 6),
    FF: (6, 12),
    SINGLE_OUT: (12, 6),
}


def ints(*shape, seed):
    """Deterministic integers in [-2, 2]."""
    index = torch.arange(math.prod(shape))
    return ((index * 7 + index // 5 + seed * 3) % 5 - 2).to(torch.float32).reshape(shape)


def toy_transformer(dtype=torch.float32, base=nn.Module):
    """Linear layers under diffusers' FLUX.2 names. `base` lets the fixture
    recorder add diffusers' PeftAdapterMixin."""
    root = base()
    for seed, (name, (in_features, out_features)) in enumerate(LAYERS.items()):
        *path, leaf = name.split(".")
        parent = root
        for part in path:
            if part not in parent._modules:
                parent.add_module(part, nn.Module())
            parent = parent._modules[part]
        layer = nn.Linear(in_features, out_features)
        layer.weight.data = ints(out_features, in_features, seed=seed)
        layer.bias.data = ints(out_features, seed=seed + 1)
        parent.add_module(leaf, layer)
    return root.to(dtype).eval()


def forward(transformer):
    dtype = next(transformer.parameters()).dtype
    x = ints(2, 12, seed=11).to(dtype)
    with torch.inference_mode():
        return torch.cat(
            [transformer.get_submodule(name)(x[:, :size[0]]) for name, size in LAYERS.items()], dim=1
        )


class _Pipe:
    hf_device_map = None

    def __init__(self, transformer):
        self.transformer = transformer
        self.components = {"transformer": transformer}


class Flux2Pipe(_Pipe, Flux2LoraLoaderMixin):
    pass


class ZImagePipe(_Pipe, ZImageLoraLoaderMixin):
    pass


def lora(targets, rank, seed=0, prefix="transformer.", bias=False, scale_a=1.0):
    weights = {}
    for i, name in enumerate(targets):
        in_features, out_features = LAYERS[name]
        weights[f"{prefix}{name}.lora_A.weight"] = ints(rank, in_features, seed=seed + i) * scale_a
        weights[f"{prefix}{name}.lora_B.weight"] = ints(out_features, rank, seed=seed + i + 2)
        if bias:
            weights[f"{prefix}{name}.lora_B.bias"] = ints(out_features, seed=seed + i + 4)
    return weights


def kohya_with_alpha():
    """Kohya FLUX.2 names; the fused qkv pair splits into to_q, to_k and to_v."""
    weights = {}
    for key, in_features, out_features, alpha in (
        ("lora_unet_double_blocks_0_img_attn_qkv", 6, 18, 6.0),
        ("lora_unet_double_blocks_0_img_attn_proj", 6, 6, 1.5),
    ):
        weights[f"{key}.lora_down.weight"] = ints(3, in_features, seed=5)
        weights[f"{key}.lora_up.weight"] = ints(out_features, 3, seed=6)
        weights[f"{key}.alpha"] = torch.tensor(alpha)
    return weights


def zimage_with_alpha():
    weights = lora([Q, FF], rank=2, seed=3, prefix="diffusion_model.")
    for name in (Q, FF):
        weights[f"diffusion_model.{name}.alpha"] = torch.tensor(1.0)
    return weights


def lokr_bfl():
    """BFL-named LoKr: one full pair and one with a decomposed, alpha-scaled w2."""
    mlp = "diffusion_model.double_blocks.0.img_mlp.0"
    proj = "diffusion_model.double_blocks.0.img_attn.proj"
    return {
        f"{mlp}.lokr_w1": ints(2, 2, seed=1),
        f"{mlp}.lokr_w2": ints(6, 3, seed=2),
        f"{proj}.lokr_w1": ints(2, 2, seed=3),
        f"{proj}.lokr_w2_a": ints(3, 1, seed=4),
        f"{proj}.lokr_w2_b": ints(1, 3, seed=5),
        f"{proj}.alpha": torch.tensor(0.5),
    }


def adapter_metadata(**values):
    config = {f"transformer.{key}": value for key, value in values.items()}
    config["transformer.target_modules"] = [Q, K]
    return {"format": "pt", "lora_adapter_metadata": json.dumps(config)}


def metadata_alpha():
    weights = {**lora([Q], rank=3, seed=1), **lora([K], rank=2, seed=2)}
    metadata = adapter_metadata(r=2, lora_alpha=5, rank_pattern={Q: 3}, alpha_pattern={Q: 9})
    return weights, metadata


def metadata_rslora():
    return lora([Q, K], rank=4, seed=4), adapter_metadata(r=4, lora_alpha=3, use_rslora=True)


# name -> (pipeline class, base dtype, [(adapter builder, scale), ...])
PARITY_CASES = {
    "one adapter": (Flux2Pipe, torch.float32, [(lambda: lora([Q, FF, SINGLE_OUT], rank=2), 0.8)]),
    "two adapters, different ranks and scales, kohya .alpha keys": (
        Flux2Pipe, torch.float32, [(lambda: lora([Q, K, OUT], rank=2, seed=1), 0.7), (kohya_with_alpha, 1.3)],
    ),
    "Z-Image .alpha keys": (ZImagePipe, torch.float32, [(zimage_with_alpha, 0.9)]),
    "metadata alpha, rank_pattern and alpha_pattern": (Flux2Pipe, torch.float32, [(metadata_alpha, 0.6)]),
    "metadata rsLoRA": (Flux2Pipe, torch.float32, [(metadata_rslora, 0.9)]),
    "lora_B bias": (Flux2Pipe, torch.float32, [(lambda: lora([Q, K], rank=2, bias=True), 0.7)]),
    "scale zero": (Flux2Pipe, torch.float32, [(lambda: lora([Q, FF], rank=2), 0.0)]),
    "bfloat16 base casts a float32 adapter": (
        Flux2Pipe, torch.bfloat16, [(lambda: lora([Q, OUT], rank=2, scale_a=1 + 2**-10), 0.7)],
    ),
    "LoKr": (Flux2Pipe, torch.float32, [(lokr_bfl, 0.7)]),
}


def write_adapters(directory, adapters):
    """Write each builder's adapter to a safetensors file; returns paths, scales."""
    paths = []
    for i, (build, _scale) in enumerate(adapters):
        built = build()
        weights, metadata = built if isinstance(built, tuple) else (built, None)
        path = Path(directory) / f"adapter-{i}.safetensors"
        save_file({k: v.contiguous() for k, v in weights.items()}, str(path), metadata=metadata)
        paths.append(str(path))
    return paths, [str(scale) for _build, scale in adapters]


def run(adapters, pipe_class=Flux2Pipe, dtype=torch.float32, apply=lora_utils.apply_loras, transformer=None):
    """Apply the adapters to a toy pipeline; returns (output, transformer, stderr)."""
    transformer = transformer if transformer is not None else toy_transformer(dtype)
    log = io.StringIO()
    with tempfile.TemporaryDirectory() as directory, contextlib.redirect_stderr(log):
        paths, scales = write_adapters(directory, adapters)
        apply(pipe_class(transformer), paths, scales)
    return forward(transformer), transformer, log.getvalue()


def attached(transformer):
    """Every hook and adapter buffer the loader left on the model."""
    return [
        name for name, module in transformer.named_modules()
        if module._forward_hooks or any(buffer.startswith("portos_") for buffer in module._buffers)
    ]


BASE = forward(toy_transformer())


class PeftParity(unittest.TestCase):
    def test_reproduces_peft_exactly(self):
        recorded = json.loads((HERE / "lora_utils_peft_fixture.json").read_text())
        self.assertEqual(sorted(recorded), sorted(PARITY_CASES))
        for name, (pipe_class, dtype, adapters) in PARITY_CASES.items():
            with self.subTest(name):
                if name == "LoKr" and not HAS_FLUX2_LOKR:
                    self.skipTest(NEEDS_LOKR)
                output, transformer, log = run(adapters, pipe_class, dtype)
                self.assertNotIn("LoRA load failed", log)
                self.assertTrue(attached(transformer))
                self.assertEqual(output.dtype, dtype)
                expected = torch.tensor(recorded[name], dtype=dtype)
                self.assertTrue(torch.equal(output, expected), f"{(output - expected).abs().max()}")
                if all(scale for _build, scale in adapters):
                    self.assertFalse(torch.equal(output, forward(toy_transformer(dtype))))


class Refusals(unittest.TestCase):
    def assert_rejected(self, build, reason):
        output, transformer, log = run([(build, 1.0)])
        self.assertIn("LoRA load failed for adapter-0.safetensors", log)
        self.assertIn(reason, log)
        self.assertEqual(attached(transformer), [])
        self.assertTrue(torch.equal(output, BASE))

    def test_no_matching_target(self):
        def elsewhere():
            return {k.replace("transformer_blocks.0", "transformer_blocks.9"): v
                    for k, v in lora([Q, K], rank=2).items()}

        self.assert_rejected(elsewhere, "none of the 2 target module(s) exist")

    def test_partly_matching_adapter_applies_the_rest(self):
        def partly():
            weights = lora([Q], rank=2)
            weights.update({k.replace("blocks.0", "blocks.9"): v for k, v in lora([K], rank=2).items()})
            return weights

        output, transformer, log = run([(partly, 1.0)])
        self.assertIn("1 of 2 LoRA target(s) are not in this model", log)
        self.assertEqual(attached(transformer), [Q])
        self.assertTrue(torch.equal(output, run([(lambda: lora([Q], rank=2), 1.0)])[0]))

    def test_shape_mismatch_rejects_the_whole_adapter(self):
        def mismatched():
            # The bad layer is Q, which loads after the good K: a loader that
            # attached as it went would leave K behind.
            weights = lora([K, Q], rank=2)
            weights[f"transformer.{Q}.lora_A.weight"] = torch.ones(2, 7)  # 7 inputs on a 6-input layer
            return weights

        self.assert_rejected(mismatched, f"{Q} shape mismatch")

        good = (lambda: lora([OUT], rank=2), 1.0)
        output, transformer, log = run([(mismatched, 1.0), good])
        self.assertIn("LoRA load failed for adapter-0.safetensors", log)
        self.assertEqual(attached(transformer), [OUT])
        self.assertTrue(torch.equal(output, run([good])[0]))

    def test_metadata_rank_mismatch(self):
        self.assert_rejected(lambda: (lora([Q], rank=3), adapter_metadata(r=2, lora_alpha=2)), "shape mismatch")

    def test_dora_magnitude_vector(self):
        def dora():
            return {**lora([Q], rank=2), f"transformer.{Q}.lora_magnitude_vector": torch.ones(1, 6)}

        self.assert_rejected(dora, "unsupported adapter key")

    def test_adapter_without_transformer_keys(self):
        self.assert_rejected(lambda: lora([Q], rank=2, prefix="text_encoder."), "no transformer LoRA keys")

    def test_text_encoder_keys_are_ignored(self):
        def mixed():
            return {**lora([Q], rank=2), **lora([K], rank=2, prefix="text_encoder.")}

        output, transformer, log = run([(mixed, 1.0)])
        self.assertIn("ignoring 2 text-encoder / non-transformer LoRA key(s)", log)
        self.assertEqual(attached(transformer), [Q])

    def test_pipeline_without_lora_support(self):
        log = io.StringIO()
        with contextlib.redirect_stderr(log):
            lora_utils.apply_loras(object(), ["example.safetensors"], ["1.0"])
        self.assertIn("skipping 1 LoRA(s)", log.getvalue())


class Attachment(unittest.TestCase):
    def test_mflux_double_block_to_out_is_remapped(self):
        def mflux():
            return {k.replace(".to_out.0.", ".to_out."): v
                    for k, v in lora([OUT, SINGLE_OUT], rank=2).items()}

        output, transformer, log = run([(mflux, 1.0)])
        self.assertIn("remapped 2 double-block to_out key(s)", log)
        self.assertEqual(attached(transformer), [OUT, SINGLE_OUT])
        self.assertTrue(torch.equal(output, run([(lambda: lora([OUT, SINGLE_OUT], rank=2), 1.0)])[0]))

    def test_tensors_follow_the_module_and_stay_out_of_its_state_dict(self):
        keys = set(toy_transformer().state_dict())
        adapters = [(lambda: lora([Q, K], rank=2), 0.5)]
        output, transformer, _log = run(adapters)
        self.assertEqual(set(transformer.state_dict()), keys)
        transformer.to(torch.float64)
        self.assertEqual(transformer.get_submodule(Q).portos_lora_0_0.dtype, torch.float64)
        self.assertTrue(torch.equal(forward(transformer), output.double()))

    @unittest.skipUnless(HAS_FLUX2_LOKR, NEEDS_LOKR)
    def test_fused_qkv_lokr_fuses_the_projections(self):
        from diffusers import Flux2Transformer2DModel

        torch.manual_seed(0)
        transformer = Flux2Transformer2DModel(
            in_channels=4, num_layers=1, num_single_layers=1, attention_head_dim=8,
            num_attention_heads=2, joint_attention_dim=16, axes_dims_rope=(2, 2, 2, 2),
        ).eval()
        qkv = "diffusion_model.double_blocks.0.img_attn.qkv"
        weights = {f"{qkv}.lokr_w1": torch.ones(3, 1), f"{qkv}.lokr_w2": torch.ones(16, 16)}
        log = io.StringIO()
        with tempfile.TemporaryDirectory() as directory, contextlib.redirect_stderr(log):
            paths, scales = write_adapters(directory, [(lambda: weights, 1.0)])
            lora_utils.apply_loras(Flux2Pipe(transformer), paths, scales)
        self.assertNotIn("LoRA load failed", log.getvalue())
        self.assertEqual(attached(transformer), ["transformer_blocks.0.attn.to_qkv"])


if __name__ == "__main__":
    unittest.main()
