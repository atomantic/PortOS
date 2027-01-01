"""sdnq_weights.py against sdnq's recorded output, and its refusal paths.

`sdnq_weights_fixture.json` holds what the previous sdnq-backed loader (sdnq
0.2.9, diffusers 0.42.1, transformers 5.22.2, torch 2.15.0) produced on an
Apple Silicon CPU for the checkpoints `write_checkpoint` builds. They use the
pinned repos' tensor layout, and their values come from Python's own PRNG, so
both loaders read the same files. Needs torch, diffusers, transformers,
accelerate and safetensors; no sdnq, no downloads, no network.
"""
import contextlib
import io
import json
import platform
import random
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import huggingface_hub
import torch
from accelerate import init_empty_weights
from diffusers import Flux2Transformer2DModel
from safetensors.torch import load_file, save_file
from transformers import AutoTokenizer, Qwen3Config, Qwen3ForCausalLM

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import flux2_macos  # noqa: E402
import lora_utils  # noqa: E402
import sdnq_weights  # noqa: E402

TO_Q = "transformer_blocks.0.attn.to_q"
TO_K = "transformer_blocks.0.attn.to_k"
# The layers stored as int5; every other quantized layer is uint4.
INT5 = {TO_K, "single_transformer_blocks.0.attn.to_qkv_mlp_proj", "model.layers.1.mlp.down_proj"}
# The settings both pinned repos share, except a group size and SVD rank that suit
# these small layers.
QUANTIZATION = {
    "quant_method": "sdnq", "weights_dtype": "uint4", "group_size": 16, "svd_rank": 4, "svd_steps": 32,
    "use_svd": False, "quant_conv": False, "use_quantized_matmul": False, "use_quantized_matmul_conv": False,
    "quantized_matmul_dtype": None, "dequantize_fp32": False, "is_integer": True, "is_training": False,
    "use_dynamic_quantization": True, "use_static_quantization": True, "use_stochastic_rounding": False,
    "use_grad_ckpt": True, "dynamic_loss_threshold": 0.01, "add_skip_keys": False, "non_blocking": False,
    "quantization_device": None, "return_device": None, "sdnq_version": "0.1.4",
    "modules_to_not_convert": [
        "lm_head", "x_embedder", "context_embedder", "norm_out", "proj_out", "time_guidance_embed",
        "double_stream_modulation_img", "double_stream_modulation_txt", "single_stream_modulation",
    ],
}


def small_transformer():
    return Flux2Transformer2DModel(
        in_channels=16, num_layers=1, num_single_layers=1, attention_head_dim=32, num_attention_heads=2,
        joint_attention_dim=32, timestep_guidance_channels=32, mlp_ratio=3.0, axes_dims_rope=(8, 8, 8, 8),
        guidance_embeds=False,
    )


def small_text_encoder(tied):
    # Like the pinned repos: the 4B text encoder ties its output layer, the 9B does not.
    return Qwen3ForCausalLM(Qwen3Config(
        vocab_size=64, hidden_size=32, intermediate_size=64, num_hidden_layers=2, num_attention_heads=2,
        num_key_value_heads=1, head_dim=16, rope_theta=1_000_000, tie_word_embeddings=tied, dtype="bfloat16",
    ))


def write_checkpoint(folder, model, svd):
    """Save `model`'s shapes, with PRNG values, as a 4-bit checkpoint folder."""
    rng = random.Random(28201)

    def floats(*shape, low=-0.25, high=0.25):
        count = torch.Size(shape).numel()
        return torch.tensor([rng.uniform(low, high) for _ in range(count)]).reshape(shape).to(torch.bfloat16)

    def packed(*shape):
        return torch.frombuffer(bytearray(rng.randbytes(torch.Size(shape).numel())), dtype=torch.uint8).reshape(shape)

    state, formats = {}, {"uint4": [], "int5": []}
    for name, value in model.state_dict().items():
        layer = name.removesuffix(".weight")
        if name == "lm_head.weight" and model.config.tie_word_embeddings:
            continue
        if not any(part in name for part in (".attn.", ".ff", "_proj")) or "norm" in name:
            state[name] = floats(*value.shape)
            continue
        out_features, in_features = value.shape
        groups = in_features // QUANTIZATION["group_size"]
        state[f"{layer}.scale"] = floats(out_features, groups, 1, low=0.005, high=0.02)
        if layer in INT5:
            formats["int5"].append(name)
            state[name] = packed(value.numel() // 8, 5)
        else:
            formats["uint4"].append(name)
            state[name] = packed(value.numel() // 2)
            state[f"{layer}.zero_point"] = floats(out_features, groups, 1, low=-0.15, high=-0.05)
        if svd:
            state[f"{layer}.svd_up"] = floats(out_features, 4)
            state[f"{layer}.svd_down"] = floats(4, in_features)

    settings = {**QUANTIZATION, "use_svd": svd, "modules_dtype_dict": formats}
    is_encoder = isinstance(model, Qwen3ForCausalLM)
    config = model.config.to_diff_dict() if is_encoder else {"_class_name": type(model).__name__, **model.config}
    folder.mkdir(parents=True)
    (folder / "config.json").write_text(json.dumps({**config, "quantization_config": settings}))
    (folder / "quantization_config.json").write_text(json.dumps(settings))
    weights = "model.safetensors" if is_encoder else "diffusion_pytorch_model.safetensors"
    save_file(state, folder / weights, metadata={"format": "pt"})
    return folder / weights


def transformer_output(model):
    dtype = model.x_embedder.weight.dtype
    rng = random.Random(7)
    hidden = torch.tensor([[[rng.uniform(-1, 1) for _ in range(16)] for _ in range(4)]], dtype=dtype)
    prompt = torch.tensor([[[rng.uniform(-1, 1) for _ in range(32)] for _ in range(3)]], dtype=dtype)
    with torch.inference_mode():
        return model(
            hidden_states=hidden, encoder_hidden_states=prompt, timestep=torch.tensor([0.5], dtype=dtype),
            img_ids=torch.tensor([[[0, y, x, 0] for y in range(2) for x in range(2)]]),
            txt_ids=torch.tensor([[[0, 0, 0, i] for i in range(3)]]), guidance=None, return_dict=False,
        )[0].flatten()


def text_encoder_output(model):
    with torch.inference_mode():
        result = model(torch.arange(3, 11)[None], output_hidden_states=True)
    # The pipeline reads hidden states; the logits also cover the output layer.
    return torch.cat([result.hidden_states[1].flatten(), result.logits[0, -1]])


# name -> (build the model, build its output, uses an SVD correction, load dtype)
PARITY_CASES = {
    "transformer": (small_transformer, transformer_output, False, torch.bfloat16),
    "transformer with SVD": (small_transformer, transformer_output, True, torch.bfloat16),
    "text encoder, tied": (lambda: small_text_encoder(True), text_encoder_output, False, torch.bfloat16),
    "text encoder with SVD": (lambda: small_text_encoder(False), text_encoder_output, True, torch.bfloat16),
    # The runner loads in float32 on a host with no GPU.
    "transformer with SVD, float32": (small_transformer, transformer_output, True, torch.float32),
}


def load(folder, build, dtype=torch.bfloat16):
    """A meta-device model filled from `folder`."""
    with init_empty_weights():
        model = build()
    return sdnq_weights.load_sdnq(model, folder, dtype)


def pack_int5(values):
    """Eight 5-bit values in five bytes, written from the format's description."""
    v = [int(value) for value in values]
    return [
        v[0] | (v[5] & 7) << 5,
        v[1] | (v[6] & 7) << 5,
        v[2] | (v[7] & 7) << 5,
        v[3] | (v[5] >> 3) << 5 | (v[7] >> 4) << 7,
        v[4] | (v[6] >> 3) << 5 | (v[7] >> 3 & 1) << 7,
    ]


class Unpacking(unittest.TestCase):
    def test_every_uint4_byte_holds_two_values_low_half_first(self):
        unpacked = sdnq_weights.unpack_uint4(torch.arange(256, dtype=torch.uint8), (256, 2))
        self.assertEqual(unpacked.tolist(), [[byte % 16, byte // 16] for byte in range(256)])

    def test_every_int5_value_in_all_eight_positions(self):
        # The neighbours hold the complement, so a stray bit from one shows up.
        rows = [[value if i == position else 31 - value for i in range(8)]
                for position in range(8) for value in range(32)]
        packed = torch.tensor([pack_int5(row) for row in rows], dtype=torch.uint8)
        self.assertEqual(sdnq_weights.unpack_int5(packed, (256, 8)).tolist(), rows)


class RecordedParity(unittest.TestCase):
    def test_output_matches_sdnq(self):
        recorded = json.loads((HERE / "sdnq_weights_fixture.json").read_text())
        self.assertEqual(set(recorded), set(PARITY_CASES))
        for name, (build, run, svd, dtype) in PARITY_CASES.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as tmp:
                write_checkpoint(Path(tmp) / "model", build(), svd)
                output = run(load(Path(tmp) / "model", build, dtype)).float()
                expected = torch.tensor(recorded[name])
                # Matrix kernels round differently on other CPUs, and in float32
                # also between torch releases.
                slack = 0.05 if platform.machine() != "arm64" else 0 if dtype == torch.bfloat16 else 1e-4
                torch.testing.assert_close(output, expected, rtol=0, atol=slack)


class Refusals(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name) / "transformer"
        self.weights = write_checkpoint(self.folder, small_transformer(), svd=True)

    def _edit_state(self, **changes):
        state = load_file(self.weights)
        # load_file maps the file, so copy before overwriting it.
        state = {key: value.clone() for key, value in state.items()}
        for key, value in changes.items():
            if value is None:
                del state[key]
            else:
                state[key] = value
        save_file(state, self.weights)

    def _edit_config(self, **changes):
        path = self.folder / "quantization_config.json"
        path.write_text(json.dumps({**json.loads(path.read_text()), **changes}))

    def _refuses(self, *parts, build=small_transformer):
        with self.assertRaises((ValueError, RuntimeError)) as caught:
            load(self.folder, build)
        for part in parts:
            self.assertIn(part, str(caught.exception))

    def test_missing_tensors(self):
        for key in (f"{TO_Q}.weight", f"{TO_Q}.scale", f"{TO_Q}.zero_point", f"{TO_Q}.svd_down", "proj_out.weight"):
            with self.subTest(key):
                self.setUp()
                self._edit_state(**{key: None})
                self._refuses(key.rsplit(".", 1)[0])

    def test_wrong_shapes(self):
        wrong = {
            f"{TO_Q}.weight": torch.zeros(64, dtype=torch.uint8),
            f"{TO_K}.weight": torch.zeros(64, 4, dtype=torch.uint8),
            f"{TO_Q}.scale": torch.ones(64, 3, 1, dtype=torch.bfloat16),
            f"{TO_Q}.zero_point": torch.ones(64, 1, 1, dtype=torch.bfloat16),
            f"{TO_Q}.svd_up": torch.ones(64, 2, dtype=torch.bfloat16),
            "proj_out.weight": torch.ones(2, 2, dtype=torch.bfloat16),
        }
        for key, value in wrong.items():
            with self.subTest(key):
                self.setUp()
                self._edit_state(**{key: value})
                self._refuses(key.rsplit(".", 1)[0])

    def test_wrong_weight_dtype(self):
        self._edit_state(**{f"{TO_Q}.weight": torch.zeros(64 * 64 // 2, dtype=torch.int8)})
        self._refuses(TO_Q, "int8")

    def test_an_extra_tensor(self):
        self._edit_state(**{f"{TO_Q}.hadamard": torch.ones(1)})
        self._refuses(f"{TO_Q}.hadamard")

    def test_a_bias_on_a_quantized_layer(self):
        def build_with_bias():
            model = small_transformer()
            model.set_submodule(TO_Q, torch.nn.Linear(64, 64, bias=True))
            return model

        self._refuses(f"{TO_Q}.bias", build=build_with_bias)
        self._edit_state(**{f"{TO_Q}.bias": torch.ones(64)})
        self._refuses(f"{TO_Q}.bias")

    def test_an_unsupported_format(self):
        self._edit_config(modules_dtype_dict={"uint4": [], "int8": [f"{TO_Q}.weight"]})
        self._refuses(TO_Q, "int8")

    def test_a_layer_that_is_not_linear(self):
        self._edit_config(modules_dtype_dict={"uint4": ["pos_embed.weight"]})
        self._refuses("pos_embed")

    def test_unsupported_settings(self):
        for setting in ("use_quantized_matmul", "quant_conv", "use_hadamard"):
            with self.subTest(setting):
                self._edit_config(**{setting: True})
                self._refuses(setting)
                self._edit_config(**{setting: False})

    def test_settings_for_one_layer(self):
        self._edit_config(modules_quant_config={TO_Q: {"use_hadamard": True}})
        self._refuses(TO_Q, "use_hadamard")


class _Pipe:
    hf_device_map = None


def lora_pipe(transformer):
    from diffusers.loaders import Flux2LoraLoaderMixin
    pipe = type("Flux2Pipe", (_Pipe, Flux2LoraLoaderMixin), {})()
    pipe.transformer = transformer
    pipe.components = {"transformer": transformer}
    return pipe


class Loras(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        write_checkpoint(self.root / "transformer", small_transformer(), svd=True)
        self.transformer = load(self.root / "transformer", small_transformer)

    def _apply(self, weights):
        save_file(weights, self.root / "adapter.safetensors")
        log = io.StringIO()
        with contextlib.redirect_stderr(log):
            lora_utils.apply_loras(lora_pipe(self.transformer), [str(self.root / "adapter.safetensors")], ["0.5"])
        self.assertIn("active LoRA adapters", log.getvalue())

    def test_a_lora_adds_its_delta(self):
        x = torch.ones(1, 64, dtype=torch.bfloat16)
        down, up = torch.full((2, 64), 0.125), torch.full((64, 2), 2.0)
        for name in (TO_Q, TO_K):  # one uint4 and one int5 layer
            base = self.transformer.get_submodule(name)(x)
            self._apply({f"transformer.{name}.lora_A.weight": down, f"transformer.{name}.lora_B.weight": up})
            adapted = self.transformer.get_submodule(name)(x)
            self.assertEqual(adapted.dtype, torch.bfloat16)
            torch.testing.assert_close(adapted, base + 16, rtol=0, atol=0)

    def test_a_lokr_on_fused_projections_unpacks_the_weights_it_fuses(self):
        attention = self.transformer.transformer_blocks[0].attn
        x = torch.ones(1, 64, dtype=torch.bfloat16)
        separate = torch.cat([attention.to_q(x), attention.to_k(x), attention.to_v(x)], dim=-1)
        pipe, name = lora_pipe(self.transformer), "transformer_blocks.0.attn.to_qkv"
        modules = {name: {"lokr_w1": torch.zeros(3, 1), "lokr_w2": torch.zeros(64, 64)}}
        lora_utils._fuse_lokr_targets(pipe.transformer, modules, {})
        torch.testing.assert_close(attention.to_qkv(x), separate)


class PipelineLoading(unittest.TestCase):
    """The runner's loader on a small snapshot; the download and pipeline are stand-ins."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        write_checkpoint(Path(tmp.name) / "transformer", small_transformer(), svd=False)
        write_checkpoint(Path(tmp.name) / "text_encoder", small_text_encoder(True), svd=False)
        self.pipeline_cls = mock.MagicMock(__name__="FakePipeline")
        # A venv that no longer has sdnq must still load, so make any import of it fail.
        with mock.patch.object(huggingface_hub, "snapshot_download", return_value=tmp.name) as self.download, \
                mock.patch.object(AutoTokenizer, "from_pretrained"), mock.patch.dict(sys.modules, {"sdnq": None}), \
                contextlib.redirect_stderr(io.StringIO()):
            flux2_macos.load_pipeline_sdnq(
                "example/4bit", "example/base", "cpu", torch.bfloat16, self.pipeline_cls, revision="0" * 40)
        self.parts = self.pipeline_cls.from_pretrained.call_args.kwargs

    def test_downloads_the_pinned_revision_once_and_assembles_from_it(self):
        self.download.assert_called_once_with("example/4bit", revision="0" * 40)
        self.assertEqual(self.pipeline_cls.from_pretrained.call_args.args, (self.download.return_value,))

    def test_loads_both_models_without_sdnq(self):
        self.assertEqual(transformer_output(self.parts["transformer"]).dtype, torch.bfloat16)
        self.assertTrue(text_encoder_output(self.parts["text_encoder"]).isfinite().all())

    def test_a_tied_output_layer_shares_the_embedding(self):
        # Two parameters would put the embedding in GPU memory twice.
        encoder = self.parts["text_encoder"]
        self.assertIs(encoder.lm_head.weight, encoder.model.embed_tokens.weight)

    def test_keeps_the_rotary_frequencies_in_float32(self):
        encoder = self.parts["text_encoder"]
        self.assertEqual(encoder.model.rotary_emb.inv_freq.dtype, torch.float32)
        self.assertEqual({p.dtype for p in encoder.parameters()}, {torch.bfloat16})


class CompiledDecode(unittest.TestCase):
    def _select(self, device, triton=True, warm_up=None):
        compiled = mock.Mock(side_effect=sdnq_weights.decode)
        spec = object() if triton else None
        with mock.patch.object(torch, "compile", return_value=compiled) as compile_, \
                mock.patch.object(sdnq_weights.importlib.util, "find_spec", return_value=spec), \
                mock.patch.object(sdnq_weights, "_warm_up", side_effect=warm_up), \
                contextlib.redirect_stderr(io.StringIO()):
            return sdnq_weights.decode_for(device), compiled, compile_

    def test_compiles_on_cuda_with_triton(self):
        chosen, compiled, _ = self._select("cuda")
        self.assertIs(chosen, compiled)

    def test_stays_plain_elsewhere(self):
        for device, triton in (("mps", True), ("cpu", True), ("cuda", False)):
            with self.subTest(device=device, triton=triton):
                chosen, _, compile_ = self._select(device, triton)
                self.assertIs(chosen, sdnq_weights.decode)
                compile_.assert_not_called()

    def test_falls_back_when_the_warm_up_fails(self):
        chosen, _, _ = self._select("cuda", warm_up=RuntimeError("no compiler"))
        self.assertIs(chosen, sdnq_weights.decode)


if __name__ == "__main__":
    unittest.main()
