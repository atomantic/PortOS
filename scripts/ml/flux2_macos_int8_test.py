"""Runs the real int8 loader on a tiny random Qwen3 text encoder (#28199).

Needs torch, transformers and optimum-quanto; no network and no checkpoint.
The Hub download, transformer, tokenizer and pipeline are stand-ins.
"""
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

import huggingface_hub
import torch
from optimum.quanto import freeze, qint8, quantization_map, quantize
from safetensors.torch import save_file
from transformers import AutoTokenizer, Qwen3Config, Qwen3ForCausalLM

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flux2_macos  # noqa: E402


def _write_checkpoint(root: Path, **config_extra) -> None:
    config = Qwen3Config(
        vocab_size=64, hidden_size=32, intermediate_size=64, num_hidden_layers=2,
        num_attention_heads=2, num_key_value_heads=1, head_dim=16, rope_theta=1_000_000,
        tie_word_embeddings=True, **config_extra,
    )
    source = Qwen3ForCausalLM(config).to(torch.bfloat16)
    quantize(source, weights=qint8)
    freeze(source)
    target = root / "text_encoder"
    config.save_pretrained(target)
    # safetensors refuses tied tensors that share storage, so clone each one.
    save_file({k: v.clone() for k, v in source.state_dict().items()}, target / "model.safetensors")
    (target / "quanto_qmap.json").write_text(json.dumps(quantization_map(source)))


class Flux2Int8TextEncoderDtype(unittest.TestCase):
    def _load(self, **config_extra):
        transformer = mock.MagicMock()
        shim = types.ModuleType("flux2_quantized")
        shim.QuantizedFlux2Transformer2DModel = mock.MagicMock(
            from_pretrained=mock.MagicMock(return_value=transformer))
        with tempfile.TemporaryDirectory() as tmp:
            _write_checkpoint(Path(tmp), **config_extra)
            with mock.patch.dict(sys.modules, {"flux2_quantized": shim}), \
                    mock.patch.object(huggingface_hub, "snapshot_download", return_value=tmp), \
                    mock.patch.object(AutoTokenizer, "from_pretrained"):
                pipe = flux2_macos.load_pipeline_int8(
                    "example/int8", "example/base", "cpu", torch.bfloat16, mock.MagicMock(__name__="FakePipeline"))
        return pipe.text_encoder

    def _assert_dtypes(self, encoder):
        self.assertEqual(encoder.model.rotary_emb.inv_freq.dtype, torch.float32)
        wrong = [n for n, p in encoder.named_parameters()
                 if p.is_floating_point() and p.dtype != torch.bfloat16]
        self.assertEqual(wrong, [])
        encoder(torch.arange(8)[None])

    def test_rotary_frequencies_stay_float32(self):
        # The pinned checkpoint's config declares its dtype.
        self._assert_dtypes(self._load(dtype="bfloat16"))

    def test_parameters_are_bfloat16_without_a_config_dtype(self):
        self._assert_dtypes(self._load())


if __name__ == "__main__":
    unittest.main()
