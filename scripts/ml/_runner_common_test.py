#!/usr/bin/env python3
"""Standalone tests for _runner_common.py pure helpers (no pytest, no torch).

Run: ./data/python/venv/bin/python scripts/ml/_runner_common_test.py
(or any python3 — the helpers under test defer the torch/PIL imports).
Exits non-zero on first failure.
"""
import array
import contextlib
import io
import os
import sys
import tempfile
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

# ✅/❌ are cp1252-unencodable on a Windows console, which would abort the run
# before the first result printed — these runners are used on CUDA/Windows too.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _runner_common as runner_common  # noqa: E402
from _runner_common import (  # noqa: E402
    apply_memory_optimizations,
    choose_cuda_pipeline_placement,
    empty_device_cache,
    set_vae_tiling,
    _VAE_TILING_MIN_PIXELS,
)

FAILS = []


def check(name, cond):
    print(("✅" if cond else "❌") + " " + name)
    if not cond:
        FAILS.append(name)


class _PipeRecorder:
    """Modern pipeline: exposes the pipe-level tiling toggles and the slicing
    knobs, records every call. `vae=None` so the pipe-level path wins."""

    vae = None

    def __init__(self):
        self.calls = []

    def enable_attention_slicing(self):
        self.calls.append("attention_slicing")

    def enable_vae_slicing(self):
        self.calls.append("vae_slicing")

    def enable_vae_tiling(self):
        self.calls.append("enable_vae_tiling")

    def disable_vae_tiling(self):
        self.calls.append("disable_vae_tiling")


class _Vae:
    def __init__(self, calls):
        self._calls = calls

    def enable_tiling(self):
        self._calls.append("vae.enable_tiling")

    def disable_tiling(self):
        self._calls.append("vae.disable_tiling")


class _VaeSurfaceRecorder:
    """Older pipeline: no pipe-level tiling toggles, only the VAE's own — so
    apply_memory_optimizations must fall back to vae.enable/disable_tiling."""

    def __init__(self):
        self.calls = []
        self.vae = _Vae(self.calls)

    def enable_attention_slicing(self):
        self.calls.append("attention_slicing")

    def enable_vae_slicing(self):
        self.calls.append("vae_slicing")


class _BareRecorder:
    """Pipeline with no tiling surface at all (and no vae) — must not crash."""

    vae = None

    def __init__(self):
        self.calls = []

    def enable_attention_slicing(self):
        self.calls.append("attention_slicing")

    def enable_vae_slicing(self):
        self.calls.append("vae_slicing")


# --- slicing is always applied regardless of size ---------------------------
p = _PipeRecorder()
apply_memory_optimizations(p, width=576, height=1024)
check("attention slicing always applied", "attention_slicing" in p.calls)
check("vae slicing always applied", "vae_slicing" in p.calls)

# --- small render (the z-image 576×1024 bug case) → tiling OFF ---------------
p = _PipeRecorder()
apply_memory_optimizations(p, width=576, height=1024)
check("576×1024 does NOT enable tiling", "enable_vae_tiling" not in p.calls)
check("576×1024 explicitly disables tiling", "disable_vae_tiling" in p.calls)

# largest native-runner preset (Qwen experimental) stays untiled
p = _PipeRecorder()
apply_memory_optimizations(p, width=1328, height=2048)
check("1328×2048 (largest preset) does NOT enable tiling", "enable_vae_tiling" not in p.calls)

# --- large render → tiling ON ------------------------------------------------
p = _PipeRecorder()
apply_memory_optimizations(p, width=3840, height=3840)
check("3840×3840 enables tiling", "enable_vae_tiling" in p.calls)
check("3840×3840 does NOT disable tiling", "disable_vae_tiling" not in p.calls)
check("  ...and 3840×3840 is over the area floor", 3840 * 3840 > _VAE_TILING_MIN_PIXELS)

# just under vs just over the area floor
p = _PipeRecorder()
apply_memory_optimizations(p, width=2560, height=2560)  # == floor, not over
check("area == floor does NOT enable tiling", "enable_vae_tiling" not in p.calls)

# --- back-compat: no dims → tiling stays ON (old behavior) -------------------
p = _PipeRecorder()
apply_memory_optimizations(p)
check("no width/height → tiling stays ON (back-compat)", "enable_vae_tiling" in p.calls)

# --- older vae-level toggle path (no pipe-level enable_vae_tiling) -----------
p = _VaeSurfaceRecorder()
apply_memory_optimizations(p, width=576, height=1024)
check("vae-surface small render disables via vae.disable_tiling", "vae.disable_tiling" in p.calls)
check("vae-surface small render does NOT enable via vae.enable_tiling", "vae.enable_tiling" not in p.calls)

p = _VaeSurfaceRecorder()
apply_memory_optimizations(p, width=3840, height=3840)
check("vae-surface large render enables via vae.enable_tiling", "vae.enable_tiling" in p.calls)

# --- pipeline with no tiling surface at all → no crash -----------------------
p = _BareRecorder()
apply_memory_optimizations(p, width=576, height=1024)
check("no tiling surface → slicing still applied, no crash", p.calls == ["attention_slicing", "vae_slicing"])

# --- set_vae_tiling directly (shared by the i2i paths) -----------------------
p = _PipeRecorder()
set_vae_tiling(p, False)
check("set_vae_tiling(False) prefers pipe-level disable", p.calls == ["disable_vae_tiling"])
p = _PipeRecorder()
set_vae_tiling(p, True)
check("set_vae_tiling(True) prefers pipe-level enable", p.calls == ["enable_vae_tiling"])
p = _VaeSurfaceRecorder()
set_vae_tiling(p, False)
check("set_vae_tiling(False) falls back to vae.disable_tiling", p.calls == ["vae.disable_tiling"])
p = _BareRecorder()
set_vae_tiling(p, False)
check("set_vae_tiling on bare pipe is a no-op (no crash)", p.calls == [])


# --- shared live-VRAM placement decision ------------------------------------
class _FakeCudaMemory:
    def __init__(self, free_gb, total_gb):
        self.free_gb = free_gb
        self.total_gb = total_gb

    def mem_get_info(self):
        gb = 1024 ** 3
        return self.free_gb * gb, self.total_gb * gb


class _PlacementTorch:
    def __init__(self, free_gb, total_gb):
        self.cuda = _FakeCudaMemory(free_gb, total_gb)


_original_weight_bytes = runner_common._pipeline_weight_bytes
runner_common._pipeline_weight_bytes = lambda _pipe: 20 * 1024 ** 3
try:
    os.environ.pop("PORTOS_TEST_OFFLOAD", None)
    _fits = choose_cuda_pipeline_placement(
        object(), _PlacementTorch(24, 24), override_env="PORTOS_TEST_OFFLOAD",
        offload_vram_fraction=None, log_label="test",
    )
    check("placement keeps full CUDA when weights plus reserve fit", not _fits["use_offload"])

    _low_free = choose_cuda_pipeline_placement(
        object(), _PlacementTorch(22, 24), override_env="PORTOS_TEST_OFFLOAD",
        offload_vram_fraction=None, log_label="test",
    )
    check("placement offloads when live free VRAM lacks the reserve", _low_free["use_offload"])

    os.environ["PORTOS_TEST_OFFLOAD"] = "0"
    _forced_full = choose_cuda_pipeline_placement(
        object(), _PlacementTorch(8, 24), override_env="PORTOS_TEST_OFFLOAD",
        offload_vram_fraction=None, log_label="test",
    )
    check("pipeline-specific override can force full CUDA", not _forced_full["use_offload"])
finally:
    os.environ.pop("PORTOS_TEST_OFFLOAD", None)
    runner_common._pipeline_weight_bytes = _original_weight_bytes


# --- empty_device_cache: dispatches on the RESOLVED device, not on capability -
# `empty_device_cache` defers its `import torch`, so a stub in sys.modules is
# enough to observe the dispatch without needing real torch (or a GPU).


class _FakeBackend:
    def __init__(self):
        self.emptied = self.synced = 0

    def empty_cache(self):
        self.emptied += 1

    def synchronize(self):
        self.synced += 1


class _FakeTorch:
    def __init__(self):
        self.cuda = _FakeBackend()
        self.mps = _FakeBackend()


def _clear(device, **kw):
    """Run empty_device_cache against a stub torch; return it for assertions."""
    fake = _FakeTorch()
    saved = sys.modules.get("torch")
    sys.modules["torch"] = fake
    try:
        empty_device_cache(device, **kw)
    finally:
        if saved is None:
            del sys.modules["torch"]
        else:
            sys.modules["torch"] = saved
    return fake


_cuda = _clear("cuda")
check("empty_device_cache('cuda') clears the CUDA cache", _cuda.cuda.emptied == 1)
check("empty_device_cache('cuda') leaves MPS alone", _cuda.mps.emptied == 0)

_mps = _clear("mps")
check("empty_device_cache('mps') clears the MPS cache", _mps.mps.emptied == 1)
check("empty_device_cache('mps') leaves CUDA alone", _mps.cuda.emptied == 0)

# The resolved-device predicate is the point: a `--device cpu` run on a machine
# that HAS a CUDA card must not clear a cache this process never filled.
_cpu = _clear("cpu")
check("empty_device_cache('cpu') clears nothing",
      _cpu.cuda.emptied == 0 and _cpu.mps.emptied == 0)

check("empty_device_cache does not synchronize by default", _clear("cuda").cuda.synced == 0)
check("empty_device_cache(synchronize=True) drains the queue",
      _clear("cuda", synchronize=True).cuda.synced == 1)


class _HubError(Exception):
    def __init__(self, status_code):
        self.response = SimpleNamespace(status_code=status_code)


class _MissingRepo(_HubError):
    pass


class _GatedRepo(_MissingRepo):
    pass


_repo = "example/test-model"
_api = Mock()
_hub = SimpleNamespace(HfApi=lambda: _api)
_hub_errors = SimpleNamespace(
    GatedRepoError=_GatedRepo,
    HfHubHTTPError=_HubError,
    RepositoryNotFoundError=_MissingRepo,
)
with patch.dict(sys.modules, {"huggingface_hub": _hub, "huggingface_hub.errors": _hub_errors}):
    for error, kind in (
        (_GatedRepo(403), "gated_repo"),
        (_MissingRepo(404), "repo_not_found"),
        (_HubError(401), "hf_unauthorized"),
        (_HubError(503), None),
        (None, None),
    ):
        _api.model_info.reset_mock(side_effect=True)
        _api.model_info.side_effect = error
        stderr = io.StringIO()
        code = None
        with contextlib.redirect_stderr(stderr):
            try:
                runner_common.probe_hf_auth(_repo)
            except SystemExit as exc:
                code = exc.code
        _api.model_info.assert_called_once_with(_repo)
        markers = [line for line in stderr.getvalue().splitlines() if line.startswith("USER_ERROR:")]
        check(f"HF probe exits only on fatal errors ({kind}, {error})", code == (2 if kind else None))
        check(f"HF probe emits the expected marker ({kind}, {error})",
              markers == ([f"USER_ERROR:{kind}:{_repo}"] if kind else []))


class _FluxPipe:
    def __call__(self, prompt, height, width, num_inference_steps, generator, callback_on_step_end=None):
        pass


class _QwenPipe:
    def __call__(self, prompt, height, width, num_inference_steps, generator, *,
                 true_cfg_scale=1.0, negative_prompt="", callback_on_step_end=None,
                 callback_on_step_end_tensor_inputs=None, image=None):
        pass


class _GuidancePipe:
    def __call__(self, prompt, height, width, num_inference_steps, generator, *,
                 guidance_scale=1.0, true_cfg_scale=1.0, negative_prompt=""):
        pass


_args = SimpleNamespace(prompt="a picture", height=32, width=48, steps=8, guidance=3.5,
                        negative_prompt="unwanted")
_generator = object()
_callback = object()
_base = dict(prompt="a picture", height=32, width=48, num_inference_steps=8, generator=_generator)

_flux_kwargs, _ = runner_common.build_common_pipe_kwargs(_FluxPipe(), _args, _generator, _callback)
check("kwargs omit unsupported negatives, guidance, and callback inputs",
      _flux_kwargs == dict(_base, callback_on_step_end=_callback))
_qwen_kwargs, _accepted = runner_common.build_common_pipe_kwargs(_QwenPipe(), _args, _generator, _callback)
check("kwargs support Qwen's guidance alias and explicit callback inputs",
      _qwen_kwargs == dict(_base, true_cfg_scale=3.5, negative_prompt="unwanted",
                           callback_on_step_end=_callback, callback_on_step_end_tensor_inputs=["latents"]))
check("the live signature remains available for model-specific image input",
      "image" in _accepted and "image" not in _qwen_kwargs)
_args.negative_prompt = ""
_guidance_kwargs, _ = runner_common.build_common_pipe_kwargs(_GuidancePipe(), _args, _generator, None)
check("guidance_scale takes priority and optional empty inputs stay absent",
      _guidance_kwargs == dict(_base, guidance_scale=3.5))

# --- wire protocol + WAV helpers shared by the music/transcription sidecars ---
# server/lib/sidecarProcess.js parses `STAGE:` from stderr and `RESULT:` from
# stdout; both must be flushed so the idle watchdog and result reader see them.
class _FlushSpy(io.StringIO):
    flushes = 0

    def flush(self):
        type(self).flushes += 1
        super().flush()


def _capture(fn, *args):
    out, err = _FlushSpy(), _FlushSpy()
    _FlushSpy.flushes = 0
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        fn(*args)
    return out.getvalue(), err.getvalue(), _FlushSpy.flushes


_out, _err, _flushes = _capture(runner_common.log_stage, "load-model", "repo/name")
check("log_stage writes STAGE:name:detail to stderr only, flushed",
      _out == "" and _err == "STAGE:load-model:repo/name\n" and _flushes == 1)
_out, _err, _ = _capture(runner_common.log_stage, "done")
check("log_stage omits the detail separator when there is no detail",
      _out == "" and _err == "STAGE:done\n")
_out, _err, _flushes = _capture(runner_common.emit_result, {"output": "a.wav", "durationSec": 1.5})
check("emit_result writes RESULT:<json> to stdout only, flushed",
      _err == "" and _out == 'RESULT:{"output": "a.wav", "durationSec": 1.5}\n' and _flushes == 1)

with tempfile.TemporaryDirectory() as _wav_dir:
    _wav_path = os.path.join(_wav_dir, "out.wav")
    _samples = array.array("h", [0, 1000, -1000, 32767] * 500)  # 2000 interleaved stereo-pair samples
    _pcm = SimpleNamespace(tobytes=_samples.tobytes)
    runner_common.write_pcm16_wav(_wav_path, _pcm, 32000, 2)
    with wave.open(_wav_path, "rb") as _wav:
        check("write_pcm16_wav writes 16-bit PCM with the requested rate and channels",
              (_wav.getnchannels(), _wav.getsampwidth(), _wav.getframerate(), _wav.getnframes())
              == (2, 2, 32000, 1000))
    check("wav_duration_seconds reads the true rendered length",
          runner_common.wav_duration_seconds(_wav_path) == 1000 / 32000)

try:
    import numpy as _np
except ImportError:
    print("⏭️  numpy not installed — skipping to_stereo/resample_linear checks")
else:
    check("to_stereo orients mono, channels-first and channels-last to (2, samples)",
          all(runner_common.to_stereo(_np.zeros(shape), _np).shape == (2, 8)
              for shape in ((8,), (1, 8), (2, 8), (8, 2), (8, 1), (1, 2, 8))))
    for _bad in (_np.zeros(0), _np.zeros((3, 4)), _np.zeros((3, 4, 5))):
        try:
            runner_common.to_stereo(_bad, _np)
            check(f"to_stereo rejects shape {_bad.shape}", False)
        except RuntimeError:
            check(f"to_stereo rejects shape {_bad.shape}", True)
    _audio = _np.zeros((2, 441), dtype=_np.float32)
    check("resample_linear converts 44.1 kHz to 32 kHz and passes equal rates through",
          runner_common.resample_linear(_audio, 44100, 32000, _np).shape == (2, 320)
          and runner_common.resample_linear(_audio, 32000, 32000, _np) is _audio)


if FAILS:
    print(f"\n❌ {len(FAILS)} test(s) failed:")
    for f in FAILS:
        print(f"   - {f}")
    sys.exit(1)
print("\n✅ all _runner_common tests passed")
