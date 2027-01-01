"""The int8 FLUX.2 loader: the real pipeline path on tiny random models, its
refusals, LoRAs, and parity with the loader it replaced.

`flux2_int8_quanto_fixture.json` holds what optimum-quanto 0.2.7 (torch 2.15.0,
Apple M4 Pro) produced for `PARITY_LAYERS` before it was removed. To record it
again, install that release in a scratch venv and run, from this directory:

    import json, tempfile, torch
    from pathlib import Path
    from optimum.quanto import requantize
    from safetensors.torch import load_file
    import flux2_macos_int8_test as t

    recorded = {}
    for device in ("cpu", "mps"):
        with tempfile.TemporaryDirectory() as tmp:
            weights = t.write_parity_checkpoint(Path(tmp))
            state = load_file(weights)
            model = torch.nn.ModuleDict({
                name: torch.nn.Linear(inputs, outputs, bias=False, dtype=torch.bfloat16)
                for name, (outputs, inputs) in t.PARITY_LAYERS.items()})
            requantize(model, dict(state), json.loads((Path(tmp) / "quanto_qmap.json").read_text()),
                       device=torch.device(device))
            assert set(model.state_dict()) == set(state)  # requantize itself ignores mismatches
            recorded[device] = t.parity_outputs(model, device)
    Path("flux2_int8_quanto_fixture.json").write_text(json.dumps(recorded) + "\\n")

Needs torch, transformers, diffusers and accelerate; no network and no checkpoint.
The Hub download, tokenizer and pipeline are stand-ins.
"""
import contextlib
import io
import json
import math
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

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flux2_macos  # noqa: E402
import lora_utils  # noqa: E402
from flux2_quantized import load_int8  # noqa: E402
from lora_utils_test import HAS_FLUX2_LOKR, NEEDS_LOKR, Flux2Pipe, write_adapters  # noqa: E402

HERE = Path(__file__).resolve().parent
TRANSFORMER = "diffusion_pytorch_model.safetensors"
TEXT_ENCODER = "text_encoder/model.safetensors"
TO_Q = "transformer_blocks.0.attn.to_q"
# name -> (out_features, in_features). The checkpoint's layers are multiples of
# 32; "narrow" takes quanto's other CPU kernel, which needs no multiple of 4.
PARITY_LAYERS = {"wide": (32, 64), "narrow": (6, 10)}
# For bfloat16 on the CPU quanto called a private torch kernel that rounds only
# the product; the plain formula rounds each scaled weight first. The outputs
# differ by at most one bfloat16 step (8 mantissa bits).
CPU_TOLERANCE = 2**-7


def pattern(count, step, modulus, seed):
    """Deterministic integers in [0, modulus), independent of any torch RNG."""
    return (torch.arange(count) * step + torch.arange(count) // 7 + seed * 11) % modulus


def write_parity_checkpoint(directory):
    state = {}
    for seed, (name, (outputs, inputs)) in enumerate(PARITY_LAYERS.items()):
        data = pattern(outputs * inputs, 37, 255, seed) - 127
        state[f"{name}.weight._data"] = data.to(torch.int8).reshape(outputs, inputs)
        state[f"{name}.weight._scale"] = ((pattern(outputs, 13, 29, seed) + 1) / 4096).to(torch.bfloat16)[:, None]
        state[f"{name}.input_scale"] = torch.ones((), dtype=torch.bfloat16)
        state[f"{name}.output_scale"] = torch.ones((), dtype=torch.bfloat16)
    return save_checkpoint(directory, "weights.safetensors", state,
                           {name: {"weights": "qint8", "activations": "none"} for name in PARITY_LAYERS})


def parity_outputs(model, device):
    outputs = {}
    for name, (_, inputs) in PARITY_LAYERS.items():
        x = (pattern(2 * inputs, 7919, 1009, 3) / 256 - 2).to(torch.bfloat16).reshape(1, 2, inputs)
        with torch.inference_mode():
            outputs[name] = model[name](x.to(device)).float().flatten().tolist()
    return outputs


def save_checkpoint(directory, weights_name, state, qmap):
    directory.mkdir(parents=True, exist_ok=True)
    save_file(state, directory / weights_name)
    (directory / "quanto_qmap.json").write_text(json.dumps(qmap))
    return directory / weights_name


def write_int8(model, directory, weights_name):
    """Save `model` the way the pinned checkpoint is stored (every linear weight
    as int8 rows with a bfloat16 scale, under optimum-quanto's names), then give
    `model` the weights that checkpoint stands for, as the expected result."""
    state = {name: tensor.clone() for name, tensor in model.state_dict().items()}
    qmap = {}
    for name, layer in model.named_modules():
        if not isinstance(layer, torch.nn.Linear):
            continue
        weight = state.pop(f"{name}.weight").float()
        scale = (weight.abs().amax(dim=1, keepdim=True) / 127).to(torch.bfloat16)
        data = (weight / scale.float()).round().clamp(-127, 127).to(torch.int8)
        state[f"{name}.weight._data"] = data
        state[f"{name}.weight._scale"] = scale
        state[f"{name}.input_scale"] = torch.ones((), dtype=torch.bfloat16)
        state[f"{name}.output_scale"] = torch.ones((), dtype=torch.bfloat16)
        qmap[name] = {"weights": "qint8", "activations": "none"}
        layer.weight = torch.nn.Parameter(scale * data)
    save_checkpoint(directory, weights_name, state, qmap)


def write_checkpoint(root, **encoder_config):
    """A whole tiny checkpoint. Returns the float models it should load as."""
    torch.manual_seed(0)
    transformer = Flux2Transformer2DModel(
        in_channels=4, num_layers=1, num_single_layers=1, attention_head_dim=8,
        num_attention_heads=2, joint_attention_dim=16, timestep_guidance_channels=8,
        axes_dims_rope=(2, 2, 2, 2), guidance_embeds=False,
    ).to(torch.bfloat16).eval()
    transformer.save_config(root)
    write_int8(transformer, root, TRANSFORMER)

    config = Qwen3Config(
        vocab_size=64, hidden_size=32, intermediate_size=64, num_hidden_layers=2,
        num_attention_heads=2, num_key_value_heads=1, head_dim=16, rope_theta=1_000_000,
        tie_word_embeddings=True, **encoder_config,
    )
    encoder = Qwen3ForCausalLM(config).to(torch.bfloat16).eval()
    config.save_pretrained(root / "text_encoder")
    write_int8(encoder, root / "text_encoder", "model.safetensors")
    return transformer, encoder


def load_pipeline(root, dtype=torch.bfloat16):
    with mock.patch.object(huggingface_hub, "snapshot_download", return_value=str(root)), \
            mock.patch.object(AutoTokenizer, "from_pretrained"):
        return flux2_macos.load_pipeline_int8(
            "example/int8", "example/base", "cpu", dtype, mock.MagicMock(__name__="FakePipeline"))


def denoise(transformer, dtype=torch.bfloat16):
    generator = torch.Generator().manual_seed(1)
    ids = torch.cartesian_prod(*[torch.arange(n) for n in (1, 2, 2, 1)]).float()
    with torch.inference_mode():
        return transformer(
            hidden_states=torch.randn(1, 4, 4, generator=generator).to(dtype),
            encoder_hidden_states=torch.randn(1, 3, 16, generator=generator).to(dtype),
            timestep=torch.tensor([0.5], dtype=dtype), img_ids=ids, txt_ids=ids[:3], return_dict=False,
        )[0]


def encode(encoder):
    with torch.inference_mode():
        return encoder(torch.arange(8)[None]).logits


class LoadedPipeline(unittest.TestCase):
    def load(self, torch_dtype=torch.bfloat16, **encoder_config):
        with tempfile.TemporaryDirectory() as tmp:
            expected = write_checkpoint(Path(tmp), **encoder_config)
            pipe = load_pipeline(Path(tmp), torch_dtype)
        return pipe, expected

    def assert_bfloat16_encoder(self, encoder):
        self.assertEqual(encoder.model.rotary_emb.inv_freq.dtype, torch.float32)
        wrong = [n for n, p in encoder.named_parameters()
                 if p.is_floating_point() and p.dtype != torch.bfloat16]
        self.assertEqual(wrong, [])

    def test_both_models_compute_the_stored_weights(self):
        pipe, (transformer, encoder) = self.load(dtype="bfloat16")  # the pinned config declares its dtype
        self.assert_bfloat16_encoder(pipe.text_encoder)
        self.assertEqual(pipe.transformer.x_embedder.weight.dtype, torch.int8)
        self.assertTrue(torch.equal(denoise(pipe.transformer), denoise(transformer)))
        # The checkpoint ties the embeddings in its config but stores its own int8 head.
        encoder.model.rotary_emb.inv_freq = pipe.text_encoder.model.rotary_emb.inv_freq
        self.assertTrue(torch.equal(encode(pipe.text_encoder), encode(encoder)))

    def test_parameters_are_bfloat16_without_a_config_dtype(self):
        pipe, _ = self.load()
        self.assert_bfloat16_encoder(pipe.text_encoder)

    def test_float32_for_the_cpu_path(self):
        pipe, _ = self.load(torch_dtype=torch.float32)
        self.assertEqual(denoise(pipe.transformer, torch.float32).dtype, torch.float32)
        encode(pipe.text_encoder)


class Refusals(unittest.TestCase):
    def assert_refused(self, named, weights=TRANSFORMER, tensors=None, qmap=None, extra_file=None):
        """Damage one part of a good checkpoint; loading must fail naming it."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_checkpoint(root)
            path = root / weights
            if tensors:
                state = load_file(path)
                tensors(state)
                save_file(state, path)
            if qmap:
                map_path = path.with_name("quanto_qmap.json")
                content = json.loads(map_path.read_text())
                qmap(content)
                map_path.write_text(json.dumps(content))
            if extra_file:
                (root / extra_file).write_text("{}")
            with self.assertRaises((RuntimeError, ValueError)) as caught:
                load_pipeline(root)
        self.assertIn(named, str(caught.exception))

    def test_missing_tensor(self):
        self.assert_refused('Missing key(s) in state_dict: "x_embedder.weight"',
                            tensors=lambda state: state.pop("x_embedder.weight._data"))
        self.assert_refused('"model.norm.weight"', weights=TEXT_ENCODER,
                            tensors=lambda state: state.pop("model.norm.weight"))

    def test_extra_tensor(self):
        self.assert_refused('Unexpected key(s) in state_dict: "bogus.weight"',
                            tensors=lambda state: state.update({"bogus.weight": torch.zeros(1)}))
        # Under the loaded name of a quantized weight, beside or instead of the int8 one.
        self.assert_refused("x_embedder.weight: unexpected tensor",
                            tensors=lambda state: state.update({"x_embedder.weight": torch.zeros(16, 4)}))

    def test_wrong_shape(self):
        self.assert_refused("size mismatch for x_embedder.weight_scale", tensors=lambda state: state.update(
            {"x_embedder.weight._scale": torch.ones((), dtype=torch.bfloat16)}))

    def test_weight_that_is_not_int8(self):
        self.assert_refused("x_embedder.weight._data", tensors=lambda state: state.update(
            {"x_embedder.weight._data": state["x_embedder.weight._data"].float()}))

    def test_unknown_quantization_type(self):
        for key, value in (("weights", "qint4"), ("activations", "qint8")):
            with self.subTest(key):
                self.assert_refused("x_embedder: unsupported quantization",
                                    qmap=lambda content: content["x_embedder"].update({key: value}))

    def test_quantized_layer_the_model_lacks(self):
        self.assert_refused("bogus: ", qmap=lambda content: content.update(
            {"bogus": {"weights": "qint8", "activations": "none"}}))

    def test_quantized_bias(self):
        self.assert_refused("x_embedder.bias", tensors=lambda state: state.update(
            {"x_embedder.bias._data": torch.zeros(16, dtype=torch.int8)}))

    def test_sharded_index(self):
        for weights in (TRANSFORMER, TEXT_ENCODER):
            with self.subTest(weights):
                self.assert_refused(f"{Path(weights).name}.index.json", weights=weights,
                                    extra_file=f"{weights}.index.json")


class Loras(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.float_transformer, _ = write_checkpoint(self.directory)
        self.transformer = load_pipeline(self.directory).transformer

    def apply(self, transformer, weights, scale):
        log = io.StringIO()
        with contextlib.redirect_stderr(log):
            paths, scales = write_adapters(self.directory, [(lambda: weights, scale)])
            lora_utils.apply_loras(Flux2Pipe(transformer), paths, scales)
        self.assertNotIn("LoRA load failed", log.getvalue())

    def test_lora_runs_in_the_compute_dtype_of_an_int8_layer(self):
        layer = self.transformer.get_submodule(TO_Q)
        down = (torch.arange(32).reshape(2, 16) / 7).float()  # not exact in bfloat16
        up = (torch.arange(32).reshape(16, 2) / 9).float()
        x = (torch.arange(16).reshape(1, 16) / 11).to(torch.bfloat16)
        base = layer(x)
        self.apply(self.transformer, {f"transformer.{TO_Q}.lora_A.weight": down,
                                      f"transformer.{TO_Q}.lora_B.weight": up}, 0.5)
        self.assertEqual({b.dtype for n, b in layer.named_buffers() if n.startswith("portos_")}, {torch.bfloat16})
        delta = x @ down.to(torch.bfloat16).T @ up.to(torch.bfloat16).T
        self.assertTrue(torch.equal(layer(x), base + delta * 0.5))

    @unittest.skipUnless(HAS_FLUX2_LOKR, NEEDS_LOKR)
    def test_fused_qkv_lokr_expands_the_int8_projections_first(self):
        qkv = "diffusion_model.double_blocks.0.img_attn.qkv"
        weights = {f"{qkv}.lokr_w1": torch.ones(3, 1), f"{qkv}.lokr_w2": torch.eye(16) / math.sqrt(16)}
        self.apply(self.transformer, weights, 0.5)
        self.apply(self.float_transformer, weights, 0.5)
        fused = self.transformer.get_submodule("transformer_blocks.0.attn.to_qkv")
        self.assertTrue(fused.weight.is_floating_point())
        self.assertTrue(torch.equal(denoise(self.transformer), denoise(self.float_transformer)))


class QuantoParity(unittest.TestCase):
    def outputs(self, device):
        with tempfile.TemporaryDirectory() as tmp:
            weights = write_parity_checkpoint(Path(tmp))
            with init_empty_weights():
                model = torch.nn.ModuleDict({
                    name: torch.nn.Linear(inputs, outputs, bias=False)
                    for name, (outputs, inputs) in PARITY_LAYERS.items()})
            load_int8(model, weights, torch.bfloat16)
        return parity_outputs(model.to(device), device)

    def recorded(self, device):
        return json.loads((HERE / "flux2_int8_quanto_fixture.json").read_text())[device]

    def test_cpu_is_within_tolerance(self):
        recorded = self.recorded("cpu")
        for name, values in self.outputs("cpu").items():
            with self.subTest(name):
                torch.testing.assert_close(
                    torch.tensor(values), torch.tensor(recorded[name]), rtol=CPU_TOLERANCE, atol=CPU_TOLERANCE)

    @unittest.skipUnless(torch.backends.mps.is_available(), "needs Apple Silicon")
    def test_mps_is_exact(self):
        self.assertEqual(self.outputs("mps"), self.recorded("mps"))


if __name__ == "__main__":
    unittest.main()
