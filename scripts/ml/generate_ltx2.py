#!/usr/bin/env python3
"""PortOS bridge to dgrauet/ltx-2-mlx pipelines.

Translates the PortOS spawn-protocol used by `mlx_video.generate_av` into the
dgrauet `ltx_pipelines_mlx` Python API. Lives in the ltx-2-mlx venv (see
scripts/setup-image-video.sh INSTALL_LTX2 path) and is invoked by the Node
videoGen service when the selected model has `runtime: 'ltx2'` in
data/media-models.json.

Why a wrapper at all (vs. spawning `ltx-2-mlx <subcommand>` directly):
  - The dgrauet CLI uses bare `print(...)` and `tqdm` for progress; PortOS's
    queue dispatcher parses `STAGE:`, `STATUS:`, `DOWNLOAD:` prefixed lines
    out of stderr to drive SSE. We translate by emitting our prefixes around
    pipeline boundaries (load_models / encode / denoise / decode / save).
  - PortOS already has FFLF / extend / image / text mode semantics that map
    to different pipeline classes here. Putting the dispatch in Python keeps
    the Node side simple — one helper, four subcommands, identical contract
    to the existing `python -m mlx_video.generate_av` invocation.

Modes (class names shown new→old; we resolve whichever the installed pin has):
  text   → TI2VidOneStagePipeline / TextToVideoPipeline .generate_and_save
  image  → TI2VidOneStagePipeline / ImageToVideoPipeline .generate_and_save (--image)
  fflf   → KeyframeInterpolationPipeline.generate_and_save (--image start, --last-image end);
           on 0.18+ pins (no keyframe pipeline) TI2VidTwoStagesPipeline with guide-bound images
  extend → RetakePipeline / ExtendPipeline .extend_from_video (--extend-from-video, --extend-frames, --direction)
  a2v    → A2VidPipelineTwoStage / AudioToVideoPipeline .generate_and_save (--audio, optional --image)
  ic     → ICLoraPipeline.generate_and_save (--ic-mode, --ic-lora-path, --ic-reference)

IC-LoRA remix modes (--mode ic):
  The IC ("In-Context") pipeline conditions generation on a *reference video*
  channel (VideoConditionByReferenceLatent) with a per-mode IC-LoRA fused into
  the Stage-1 transformer. The 2.3 adapters use ICLoraPipeline; the 2.5
  Ingredients adapter uses the guided dev two-stage pipeline with a separate
  reference sheet and an optional first-frame anchor.

Pin compatibility — class renames + frame_rate:
  The v0.14.x line of ltx-2-mlx renamed every public pipeline class and
  switched the output-rate keyword from `fps` to `frame_rate`. PortOS pins a
  specific commit (see scripts/setup-image-video.sh LTX2_PIN), but installs
  upgrade on their own schedule, so this bridge resolves both the pipeline
  class (_resolve_pipeline) and the rate keyword (_rate_kwargs) from the live
  API — old and new pins both work.

Output: writes the rendered .mp4 to --output. Emits a final JSON line on
stdout ({"video_path": "<output>"}) so the Node parent can read the result
metadata, mirroring the contract used by mlx_video.generate_av.

Exit strategy — os._exit(0) in main():
  At LTX2 pins past the upstream May-9 refactor, Metal command-buffer
  completion handlers hold the GIL through CPython frame teardown, stalling
  every Distilled/Extend/two-stage render 5-15 min after "Decoding done".
  The .mp4 is already on disk and stdout flushed before we exit, so skipping
  the normal deallocator teardown is safe and saves up to 15 min per render.
"""
from __future__ import annotations

import argparse
import dataclasses
import functools
import hashlib
import importlib
import inspect
import json
import os
import re
import shutil
import sys
from pathlib import Path
from typing import NoReturn

DISTILLED_LORA_V11 = "ltx-2.3-22b-distilled-lora-384-1.1.safetensors"
DISTILLED_LORA_LEGACY = "ltx-2.3-22b-distilled-lora-384.safetensors"

# Must be set BEFORE any ltx_core_mlx import: ltx_core_mlx.model.transformer.model
# reads LTX2_DIT_EVAL_EVERY at import time. Phosphene's M4 Max 64 GB I2V Balanced
# 5s / 121 f matrix: upstream default =8 runs ~3 min/step (per-block Metal
# command-buffer churn); =1 runs ~7 s/step (~25× faster denoise); =0 is also
# fast but extends the post-decode deallocator hang. =1 wins on both axes.
# setdefault lets a caller-supplied env var override.
os.environ.setdefault("LTX2_DIT_EVAL_EVERY", "1")
os.environ.setdefault("LTX2_GEMMA_EVAL_EVERY", "1")

# Sibling import: parse_user_loras is shared with generate_av_lora.py (the
# mlx_video LoRA runtime) so the strict --user-loras validation lives in one
# place. sys.path[0] is already this dir when run as a script; insert defensively
# for direct and imported execution. _runner_common is stdlib-only at import time, so
# this is safe from the ltx-2-mlx venv (no torch pulled in).
sys.path.insert(0, str(Path(__file__).resolve().parent))
from _runner_common import (  # noqa: E402
    LTX25_DISTILLED_LORA_FILENAME,
    LTX25_DISTILLED_LORA_LEGACY_FILENAME,
    emit_runtime_fingerprint,
    parse_user_loras,
    write_stepwise_preview,
)

# The 2.5 pack's distilled adapter, shared with the upscale runner so a re-pin
# is one edit (see _runner_common). The legacy name is the retired community
# pack's spelling of the same adapter.
DISTILLED_LORA_25 = LTX25_DISTILLED_LORA_FILENAME
DISTILLED_LORA_25_LEGACY = LTX25_DISTILLED_LORA_LEGACY_FILENAME


def emit_status(msg: str) -> None:
    """STATUS: line — single status update routed to PortOS SSE as `status`."""
    print(f"STATUS:{msg}", file=sys.stderr, flush=True)


def emit_stage(stage: int, step: int, total: int, label: str) -> None:
    """STAGE: line — structured progress, parsed as `progress` (step/total) by PortOS."""
    print(f"STAGE:{stage}:STEP:{step}:{total}:{label}", file=sys.stderr, flush=True)


def _resolve_pipeline(*names: str, method: str | None = None):
    """Return the first available pipeline class from ltx_pipelines_mlx.

    LTX-2 renamed every public pipeline class in the v0.14.x line
    (TextToVideoPipeline → TI2VidOneStagePipeline, TwoStagePipeline →
    TI2VidTwoStagesPipeline, AudioToVideoPipeline → A2VidPipelineTwoStage, …).
    We try the names in preference order — new name first, legacy name as
    fallback — so this bridge works against both the v0.14.x pins new installs
    get AND the pre-rename pins an existing install may still have checked out
    until it re-runs setup-image-video.sh.

    `method`, when given, additionally requires the class to define it — used by
    the extend path, where pre-rename pins expose ExtendPipeline.extend_from_video
    and v0.14.x folds that into RetakePipeline.extend_from_video (deleting the
    `extend` module). Preferring whichever class actually defines the method
    avoids selecting a same-named class that happens to lack it.

    Raises a clear SystemExit instead of surfacing an opaque ImportError deep
    inside a runner.
    """
    pkg = importlib.import_module("ltx_pipelines_mlx")
    for name in names:
        cls = getattr(pkg, name, None)
        if cls is not None and (method is None or hasattr(cls, method)):
            return cls
    want = f"pipeline with .{method}()" if method else "expected pipelines"
    raise SystemExit(
        f"ltx-2-mlx exposes no {want} among {names!r} — the installed pin may "
        "be too old or too new for this bridge."
    )


def _available_modules(*loaders):
    """Yield successfully imported modules in preference order."""
    for load_module in loaders:
        try:
            yield load_module()
        except ImportError:
            continue


def _rate_kwarg_name(func) -> str | None:
    """Which output frame-rate keyword `func` accepts: 'frame_rate', 'fps', or None.

    v0.14.x renamed the output-rate parameter from `fps` to `frame_rate` across
    generate_and_save / _decode_and_save_video. Inspecting the live signature
    lets one call site feed either API. Only an *explicit* parameter counts — a
    bare **kwargs is not treated as accepting the rate, so we never smuggle an
    unknown keyword through.
    """
    try:
        params = inspect.signature(func).parameters
    except (TypeError, ValueError):
        return None
    if "frame_rate" in params:
        return "frame_rate"
    if "fps" in params:
        return "fps"
    return None


def _rate_kwargs(func, fps: float) -> dict:
    """Return {<rate-keyword>: fps} for `func`, or {} if it takes neither.

    New pins require `frame_rate` on generate_and_save (keyword-only, no
    default), so passing it is mandatory there; old pins where the rate is
    bound via bind_output_fps instead return {} and rely on that wrapper.
    """
    name = _rate_kwarg_name(func)
    return {name: fps} if name else {}


def _bind_combined_image_conditioning_rate(module, fps: float):
    """Supply frame_rate for the v0.14.x A2V caller that omits it.

    ltx-pipelines-mlx 0.14.8 made ``combined_image_conditionings.frame_rate``
    mandatory, but its two-stage A2V pipeline still calls that helper twice
    without the new keyword when an input image is present. Patch the imported
    orchestration helper for this render only. Pins whose helper predates the
    parameter are left untouched; already-correct callers may still pass their
    own rate and win over this default.
    """
    original = getattr(module, "combined_image_conditionings", None)
    if original is None:
        return lambda: None
    try:
        has_frame_rate = "frame_rate" in inspect.signature(original).parameters
    except (TypeError, ValueError):
        has_frame_rate = False
    if not has_frame_rate:
        return lambda: None

    def combined_image_conditionings_with_rate(*args, **kwargs):
        kwargs.setdefault("frame_rate", fps)
        return original(*args, **kwargs)

    module.combined_image_conditionings = combined_image_conditionings_with_rate
    return lambda: setattr(module, "combined_image_conditionings", original)


def _patch_a2v_image_conditioning_rate(fps: float):
    try:
        orchestration = importlib.import_module("ltx_pipelines_mlx.utils._orchestration")
    except ImportError:
        return lambda: None
    return _bind_combined_image_conditioning_rate(orchestration, fps)


def _import_image_conditioning_input():
    """v0.14.x ImageConditioningInput (per-image strength field), or None on old pins.

    Pre-rename pins have no ltx_pipelines_mlx.utils.args module; image strength
    there is injected via the legacy VideoConditionByLatentIndex monkey-patch
    instead (see _image_conditioning_kwargs / _apply_legacy_image_strength).
    """
    try:
        from ltx_pipelines_mlx.utils.args import ImageConditioningInput
    except ImportError:
        return None
    return ImageConditioningInput


def _image_conditioning_input(cls, path: str, frame_idx: int, strength: float, binding: str = "at"):
    """Build one ImageConditioningInput on either shape the pins expose.

    ltx-pipelines-mlx 0.18 (the upstream LTX-2.5 pin, #20707) made it a frozen
    dataclass ``(path, strength, binding, crf)`` built through classmethods:
    ``at`` keeps the earlier rule (frame 0 replaces, later frames guide) and
    ``guide`` binds any frame as a keyframe guide. Earlier v0.14.x pins take
    ``(path, frame_idx, strength)`` directly and have no guide binding.
    """
    factory = getattr(cls, binding, None)
    if callable(factory):
        return factory(path, frame_idx, strength)
    if binding != "at":
        raise SystemExit(f"This ltx-2-mlx pin has no '{binding}' image binding.")
    return cls(path=path, frame_idx=frame_idx, strength=strength)


_EXTEND_TC_CONFIG: dict | None = None
_A2V_TC_CONFIG: dict | None = None
_EXTEND_TC_PATCH_OK = False
_A2V_TC_PATCH_OK = False


def _install_guided_denoise_teacache_patches() -> None:
    """Wire TeaCache into the Extend and A2V Stage-1 denoise loops.

    The extend pipeline and `A2VidPipelineTwoStage` (ltx_pipelines_mlx.
    a2vid_two_stage) each `from ...samplers import guided_denoise_loop` into
    their OWN module namespace and call it without a `teacache=` argument. We
    must patch the symbol on *those exact modules* — patching any other module
    leaves the real call site untouched and silently no-ops. We then activate
    the controller only while the matching runner has a per-call config set.

    The extend denoise loop lives in different modules across pins: pre-rename
    pins call it from `ltx_pipelines_mlx.extend`; v0.14.x deletes that module
    and the extend path runs through `ltx_pipelines_mlx.retake`. We resolve
    whichever module actually exposes `guided_denoise_loop` (preferring `extend`
    so pre-rename behavior is unchanged), matching how run_extend resolves
    ExtendPipeline before RetakePipeline.
    """
    global _EXTEND_TC_PATCH_OK, _A2V_TC_PATCH_OK
    try:
        import ltx_pipelines_mlx.a2vid_two_stage as a2v_mod
        from ltx_pipelines_mlx.ti2vid_two_stages import (
            _build_teacache_controller as build_stage1_teacache,
        )
    except Exception:
        return

    # Pre-rename pins carry the denoise loop in extend; newer pins moved it
    # into retake. An importable module can still lack the loop.
    extend_modules = _available_modules(
        lambda: importlib.import_module("ltx_pipelines_mlx.extend"),
        lambda: importlib.import_module("ltx_pipelines_mlx.retake"),
    )
    extend_mod = next((mod for mod in extend_modules if hasattr(mod, "guided_denoise_loop")), None)
    if extend_mod is None:
        return

    original_extend_guided_denoise_loop = extend_mod.guided_denoise_loop
    original_a2v_guided_denoise_loop = a2v_mod.guided_denoise_loop

    def build_controller(config: dict | None, fallback_steps: int, sigmas):
        if not config or not config.get("enable"):
            return None
        # `sigmas` carries num_steps+1 values, so len(sigmas)-1 is the real
        # step count. fallback_steps (the pipeline's native Stage-1 default)
        # only applies if a caller ever omits sigmas.
        n_steps = len(sigmas) - 1 if sigmas is not None else config.get("num_steps", fallback_steps)
        try:
            # thresh=None lets _build_teacache_controller apply its own
            # LTX2_TEACACHE_THRESH default (0.5 at the current pin).
            return build_stage1_teacache(n_steps, config.get("thresh"))
        except Exception:
            return None

    def guided_denoise_loop_with_extend_teacache(*args, teacache=None, **kwargs):
        if teacache is None:
            teacache = build_controller(_EXTEND_TC_CONFIG, 30, kwargs.get("sigmas"))
        return original_extend_guided_denoise_loop(*args, teacache=teacache, **kwargs)

    def guided_denoise_loop_with_a2v_teacache(*args, teacache=None, **kwargs):
        if teacache is None:
            teacache = build_controller(_A2V_TC_CONFIG, 30, kwargs.get("sigmas"))
        return original_a2v_guided_denoise_loop(*args, teacache=teacache, **kwargs)

    extend_mod.guided_denoise_loop = guided_denoise_loop_with_extend_teacache
    a2v_mod.guided_denoise_loop = guided_denoise_loop_with_a2v_teacache
    _EXTEND_TC_PATCH_OK = True
    _A2V_TC_PATCH_OK = True


_install_guided_denoise_teacache_patches()


_A2V_FREEZE_STAGE2_AUDIO = False
_A2V_FREEZE_PATCH_OK = False


def _install_a2v_stage2_audio_freeze() -> None:
    """Hold the supplied audio fixed through A2V's Stage-2 refine, as in Stage 1.

    `A2VidPipelineTwoStage` freezes the encoded song in Stage 1 (denoise_mask 0)
    but re-noises it at Stage 2's start sigma and denoises it with the video, so
    the refine pass attends to a drifting audio latent and the mouth loosens
    off the real vocal. The pipeline discards that refined audio anyway (it
    muxes the original file), so freezing it costs nothing. Stage 2 is the
    module's only `denoise_loop` call; the patch swaps its audio state for the
    clean latent with a zero mask while `run_a2v` has the flag set.
    """
    global _A2V_FREEZE_PATCH_OK
    try:
        import mlx.core as mx
        import ltx_pipelines_mlx.a2vid_two_stage as a2v_mod
        from ltx_core_mlx.conditioning.types.latent_cond import LatentState
    except Exception:
        return
    original_denoise_loop = getattr(a2v_mod, "denoise_loop", None)
    if original_denoise_loop is None:
        return

    def denoise_loop_with_frozen_audio(*args, **kwargs):
        audio_state = kwargs.get("audio_state")
        # Upstream (#20707) already builds Stage 2's audio `frozen=True`; leave
        # that state untouched so its frozen-sigma handling still applies.
        if _A2V_FREEZE_STAGE2_AUDIO and audio_state is not None and not getattr(audio_state, "frozen", False):
            frozen_fields = dict(
                latent=audio_state.clean_latent,
                clean_latent=audio_state.clean_latent,
                denoise_mask=mx.zeros_like(audio_state.denoise_mask),
            )
            # Keep every other field the pin's LatentState carries (keyframe
            # masks, generated-keyframe layout, …) rather than dropping them.
            kwargs["audio_state"] = (dataclasses.replace(audio_state, **frozen_fields)
                                     if dataclasses.is_dataclass(audio_state)
                                     else LatentState(**frozen_fields, positions=audio_state.positions,
                                                      attention_mask=audio_state.attention_mask))
        return original_denoise_loop(*args, **kwargs)

    a2v_mod.denoise_loop = denoise_loop_with_frozen_audio
    _A2V_FREEZE_PATCH_OK = True


_install_a2v_stage2_audio_freeze()


def _teacache_config(enabled: bool, patch_ok: bool, num_steps: int,
                     thresh: float | None = None) -> dict:
    return {
        "enable": bool(enabled) and patch_ok,
        "thresh": thresh,
        "num_steps": num_steps,
    }


def _teacache_thresh_label(thresh: float | None) -> str:
    return f"{thresh}" if thresh is not None else "upstream default 0.5"


# ---------------------------------------------------------------------------
# Speed profiles (#4875)
#
# PortOS picks a named schedule declaratively (server/lib/videoSpeedProfiles.js)
# and hands it here as ordinary --steps/--stage2-steps/--cfg-scale plus the
# levers only this process can check: is the pinned two-stage pipeline new
# enough to accept `enable_teacache`, and is the distilled adapter the schedule
# was measured with actually inside the model pack?
#
# Neither question is fatal. A profile whose TeaCache is unavailable still
# renders at its step schedule — it is just slower than the label promises, and
# THAT is the thing the user must be told rather than left to infer from a
# stopwatch. So each unavailable lever is recorded in `degraded`, announced as a
# STATUS line, and reported to PortOS on a single SPEEDPROFILE: line that the
# history record keeps beside the requested profile id.
# ---------------------------------------------------------------------------

_SPEED_PROFILE_REPORT: dict = {}


def _accepts_kwarg(fn, name: str) -> bool:
    """Does `fn` declare an EXPLICIT keyword parameter called `name`?

    Used to probe the pinned pipeline rather than assume a version.

    Deliberately strict in both directions:
      - a signature that can't be read at all is False, since a wrong True
        means a TypeError mid-render rather than a slow one;
      - a bare `**kwargs` is ALSO False. Such a wrapper would accept the
        argument without erroring, but nothing says it forwards it — and
        reporting `teacache: true` for a render that got no acceleration is
        exactly the misleading speed claim this feature exists to prevent.
        Degrading on an un-introspectable wrapper costs a real speed-up only
        in a case we cannot verify anyway.

    The KIND is checked, not just the name: a positional-only parameter (or a
    `**name` catch-all that happens to be spelled the same) matches by name but
    cannot be passed by keyword, so accepting it would raise TypeError at the
    call — the very outcome the probe exists to avoid.
    """
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return False
    param = params.get(name)
    return param is not None and param.kind in (
        inspect.Parameter.POSITIONAL_OR_KEYWORD,
        inspect.Parameter.KEYWORD_ONLY,
    )


def speed_profile_begin(args: argparse.Namespace) -> None:
    """Start a speed-profile report for this render. No-op without a profile."""
    global _SPEED_PROFILE_REPORT
    if not args.speed_profile:
        _SPEED_PROFILE_REPORT = {}
        return
    _SPEED_PROFILE_REPORT = {
        "id": args.speed_profile,
        "steps": args.steps,
        "stage2Steps": args.stage2_steps,
        "cfgScale": args.cfg_scale,
        "teacache": False,
        "teacacheThresh": args.teacache_thresh,
        "adapter": None,
        "degraded": [],
    }


def speed_profile_degrade(lever: str, message: str) -> None:
    """Record a lever this render could not apply, and say so out loud."""
    if not _SPEED_PROFILE_REPORT:
        return
    if lever not in _SPEED_PROFILE_REPORT["degraded"]:
        _SPEED_PROFILE_REPORT["degraded"].append(lever)
    emit_status(message)


def speed_profile_applied(**fields) -> None:
    """Record levers that DID apply (teacache=True, adapter=<filename>, …)."""
    if not _SPEED_PROFILE_REPORT:
        return
    _SPEED_PROFILE_REPORT.update(fields)


def speed_profile_emit() -> None:
    """Emit the SPEEDPROFILE: line PortOS stamps onto the history record.

    Best-effort, exactly like emit_runtime_fingerprint: a reporting failure
    must never abort a render that is otherwise fine.
    """
    if not _SPEED_PROFILE_REPORT:
        return
    try:
        print(f"SPEEDPROFILE:{json.dumps(_SPEED_PROFILE_REPORT)}", file=sys.stderr, flush=True)
    except Exception as err:  # pragma: no cover - defensive
        print(f"⚠️ speed profile report failed: {err}", file=sys.stderr, flush=True)


def teacache_refusal(pipe) -> str | None:
    """Why the pin would refuse TeaCache for this pipeline's pack, or None.

    Upstream ltx-2-mlx (the LTX-2.5 pin since #20707) raises ValueError from
    `BasePipeline._check_teacache_supported(True)` on an LTX-2.5 pack: its
    coefficients are calibrated for LTX-2.3 only. That guard runs inside
    generate_and_save, so passing `enable_teacache=True` fails the render
    before sampling. Ask the pin's own guard rather than restating its rule.
    The PortOS Extend/A2V hooks inject a controller below that guard, so a
    pipeline that never calls it (RetakePipeline leaves `_is_25` unset) is
    also checked with the pin's `is_ltx25_pack`. A pin with neither (the 2.3
    pin, the retired fork) refuses nothing, as before.
    """
    check = getattr(pipe, "_check_teacache_supported", None)
    if callable(check):
        try:
            check(True)
        except ValueError as exc:
            return str(exc)
    try:
        from ltx_pipelines_mlx.utils.generation import is_ltx25_pack
    except ImportError:
        return None
    model_dir = getattr(pipe, "model_dir", None)
    if model_dir is None:
        return None
    try:
        is_25 = is_ltx25_pack(model_dir)
    except Exception:  # an unreadable config is the pipeline's error to raise, not this probe's
        return None
    return "TeaCache is calibrated for LTX-2.3 only and the pinned runtime refuses it on LTX-2.5 packs." if is_25 else None


def _drop_refused_teacache(pipe, lever: str = "teacache") -> bool:
    """True (after saying so) when the pin would refuse TeaCache for `pipe`."""
    reason = teacache_refusal(pipe)
    if reason is None:
        return False
    message = f"TeaCache dropped for this render: {reason}"
    if _SPEED_PROFILE_REPORT:
        speed_profile_degrade(lever, message)
    else:
        emit_status(message)
    return True


def _two_stage_teacache_kwargs(generate_and_save, args: argparse.Namespace) -> dict:
    """TeaCache kwargs for the two-stage pipeline, or {} when unavailable.

    `enable_teacache` landed on `TI2VidTwoStagesPipeline.generate_and_save`
    after the pipelines were renamed; a pre-rename pin has the two-stage path
    but not the kwarg, and passing it there is a TypeError, not a slow render.
    """
    if not args.teacache:
        return {}
    pipe = getattr(generate_and_save, "__self__", None)
    if pipe is not None and _drop_refused_teacache(pipe):
        return {}
    if not _accepts_kwarg(generate_and_save, "enable_teacache"):
        speed_profile_degrade(
            "teacache",
            "TeaCache unavailable at this ltx-2-mlx pin — rendering the profile's "
            "step schedule without cache acceleration (slower than the profile's estimate).",
        )
        return {}
    kwargs = {"enable_teacache": True}
    # `teacache_thresh` is probed SEPARATELY rather than assumed to ride along
    # with `enable_teacache`. A pin that carries one but not the other would
    # raise TypeError on the call — turning a lever we could not apply into a
    # failed render, which is the one outcome this whole path exists to avoid.
    #
    # When the profile declares NO override there is nothing to lose: the kwarg
    # is omitted and the pin applies its own calibrated default (0.5), which is
    # exactly what the profile wanted. But when the profile named a specific
    # threshold and the pin cannot take it, the render samples at a DIFFERENT
    # threshold than the schedule specifies — a partly-applied profile, so it
    # is recorded as degraded rather than reported as a clean full run.
    if args.teacache_thresh is not None:
        if _accepts_kwarg(generate_and_save, "teacache_thresh"):
            kwargs["teacache_thresh"] = args.teacache_thresh
        else:
            speed_profile_applied(teacacheThresh=None)
            speed_profile_degrade(
                "teacacheThresh",
                f"This ltx-2-mlx pin takes no TeaCache threshold override, so the "
                f"profile's {args.teacache_thresh} is not in effect — sampling at the "
                "pin's own calibrated default instead.",
            )
    speed_profile_applied(teacache=True)
    emit_status(
        f"TeaCache active on Stage 1 (thresh={_teacache_thresh_label(kwargs.get('teacache_thresh'))})"
    )
    return kwargs


def configure_negative_prompt(negative_prompt: str) -> None:
    """Thread PortOS' negative prompt into ltx-2-mlx's CFG encoder.

    The dgrauet pipeline APIs don't expose `negative_prompt` on every public
    generate method. Internally, all text/video/audio pipelines read
    DEFAULT_NEGATIVE_PROMPT at call time. Post-May-9 upstream refactor the
    constant lives in up to three places:
      - ltx_pipelines_mlx.ti2vid_one_stage  (T2V / I2V / A2V one-stage paths)
      - ltx_pipelines_mlx._base             (base class used by Q8/HQ paths)
      - ltx_pipelines_mlx.utils.constants  (two-stage / extend shared import)
      - ltx_core_mlx.utils.constants       (older upstream layouts)

    We overwrite it on every module that already defines it (REPLACE semantics,
    not append). Modules absent at the current LTX2 pin are skipped silently.
    """
    if not negative_prompt:
        return

    candidates = _available_modules(
        lambda: importlib.import_module("ltx_pipelines_mlx.ti2vid_one_stage"),
        lambda: importlib.import_module("ltx_pipelines_mlx._base"),
        lambda: importlib.import_module("ltx_pipelines_mlx.utils.constants"),
        lambda: importlib.import_module("ltx_core_mlx.utils.constants"),
    )
    patched = 0
    for module in candidates:
        if hasattr(module, "DEFAULT_NEGATIVE_PROMPT"):
            module.DEFAULT_NEGATIVE_PROMPT = negative_prompt
            patched += 1

    if patched:
        emit_status("Using custom negative prompt")


# Boundary markers bracketing the Gemma prompt encode. PortOS reads these off
# stderr (generateVideoHelpers.js) to tell a render that died INSIDE the encoder
# from one that died in the denoise loop — only the former is worth relaunching
# with a smaller prompt budget. Kept as module constants so the shape is
# assertable from the test suite rather than duplicated as literals.
PROMPT_ENCODE_BEGIN_MARKER = "STAGE:encode-prompt"
PROMPT_ENCODE_END_MARKER = "STAGE:encode-prompt-done"


def gemma_max_length() -> int:
    """The sequence budget ltx-2-mlx will apply (``LTX2_GEMMA_MAX_LENGTH``, default 1024)."""
    return int(os.environ.get("LTX2_GEMMA_MAX_LENGTH", "1024"))


def enforce_prompt_token_limit(encoder, prompt: str) -> None:
    """Refuse a prompt the Gemma encoder would silently truncate.

    ltx-2-mlx's ``GemmaEncoder.tokenize`` keeps only the LAST ``max_length``
    tokens of an over-long input, so the start of an accepted prompt (usually the
    subject) would vanish while history still shows the full text. This counts
    with the encoder's own tokenizer on the exact string it will tokenize
    (``text.strip()``) and exits before any sampling work. PortOS never lowers
    the budget to recover from a Metal watchdog abort for the same reason.

    Silently skipped when the loaded encoder exposes no tokenizer, so a pin with a
    different layout keeps its upstream behavior.
    """
    tokenizer = getattr(getattr(encoder, "_text_encoder", None), "_tokenizer", None)
    if not callable(getattr(tokenizer, "encode", None)):
        return
    count = len(tokenizer.encode(prompt.strip()))
    limit = gemma_max_length()
    if count > limit:
        raise SystemExit(
            f"Prompt is {count} Gemma tokens but the text encoder accepts at most {limit}; "
            "shorten the prompt (it would otherwise lose its beginning)."
        )


# Source fingerprints of utils/blocks.py read at the shipped pins. Checking the
# file also refuses locally modified lifecycle code despite an unchanged HEAD.
#
# Two LTX-2.5 lifecycles have been read and split:
#   - "fork": the retired community fork (MrMoferFRAN/ltx-2-mlx @ 5795228),
#     whose PromptEncoder resolves its tower through `_text_encoder_source()`;
#   - "upstream": dgrauet/ltx-2-mlx @ 6a25c29 (#20707), whose `load()` picks the
#     tower with `select_text_encoder()` and builds the connector with the
#     checkpoint's RoPE precision plus, on 2.5 packs, the projection weights
#     that ship inside `text_encoder.safetensors`. The split below reuses that
#     `load()` for each half instead of re-deriving either rule.
# Re-read PromptEncoder.load()/encode() and re-record the digest when
# LTX25_EXPECTED_REVISION moves (generate_ltx2.test.js pins the pair).
_SPLIT_PROMPT_BLOCKS = {
    "4ffe1779fc416d3cb45c5828ee7f86468100f2a60a94de455069dcf2c62a9925": "fork",
    "11093ce30cb62cf177c00fb531d2d954556565917b89f4d715f8de4558d56fcd": "upstream",
}
_LEGACY_PROMPT_BLOCKS_SHA256 = "e0765177397d5677c5855b6ded558bc471f9432605481606bb123e80b197ac7a"
_SPLIT_PROMPT_REVISION = "6a25c29131bb5a99720f1d3a668b5bd435188a00"
_PROMPT_ENCODE_POLICY = {"mode": "resident", "calls": 0}
# Stands in for the half of PromptEncoder.load() a split phase must skip: the
# upstream load() builds each tower only while its slot is still None.
_SPLIT_PHASE_PLACEHOLDER = object()


def _eval_connector_on_cpu(extractor) -> None:
    """Resolve lazily loaded connector weights on the CPU stream.

    ``load_weights`` only registers lazy disk reads; left alone, the first GPU
    projection is queued in a committed Metal command buffer that then blocks on
    the disk read, and slow storage can outlast the macOS GPU watchdog
    (``kIOGPUCommandBufferCallbackErrorTimeout``, SIGABRT).
    """
    import mlx.core as mx
    from mlx.utils import tree_flatten

    arrays = [v for _, v in tree_flatten(extractor.parameters()) if isinstance(v, mx.array)]
    with mx.stream(mx.cpu):
        mx.eval(arrays)


def _split_prompt_lifecycle(blocks) -> str | None:
    """Which inspected 2.5 lifecycle is installed: "fork", "upstream", or None for 2.3."""
    source = getattr(blocks, "__file__", None)
    digest = hashlib.sha256(Path(source).read_bytes()).hexdigest() if source else None
    if digest == _LEGACY_PROMPT_BLOCKS_SHA256:
        return None
    lifecycle = _SPLIT_PROMPT_BLOCKS.get(digest)
    if lifecycle is None:
        raise RuntimeError(
            "Split prompt encoding requires the inspected LTX-2.5 blocks source "
            f"at {_SPLIT_PROMPT_REVISION}; installed lifecycle is unsupported."
        )
    return lifecycle


def _split_prompt_runtime_supported(blocks) -> bool:
    """Accept an inspected 2.5 lifecycle; keep the shipped 2.3 path unchanged."""
    return _split_prompt_lifecycle(blocks) is not None


def _load_text_tower_only(encoder, original_load, lifecycle: str) -> None:
    """Load the Gemma tower alone, exactly as the pin's own load() would."""
    if lifecycle == "fork":
        path, encoder_class = encoder._text_encoder_source()
        encoder._text_encoder = encoder_class()
        encoder._text_encoder.load(path)
        return
    encoder._feature_extractor = _SPLIT_PHASE_PLACEHOLDER
    try:
        original_load(encoder)
    finally:
        encoder._feature_extractor = None


def _load_connector_only(encoder, original_load, blocks, lifecycle: str) -> None:
    """Build the prompt connector alone, exactly as the pin's own load() would."""
    if lifecycle == "fork":
        encoder._feature_extractor = blocks.GemmaFeaturesExtractorV2()
        weights = blocks.load_split_safetensors(
            encoder.model_dir / "connector.safetensors", prefix="connector.",
        )
        encoder._feature_extractor.connector.load_weights(list(weights.items()))
        del weights
        return
    encoder._text_encoder = _SPLIT_PHASE_PLACEHOLDER
    try:
        original_load(encoder)
    finally:
        encoder._text_encoder = None


def configure_prompt_encode_policy(active: bool) -> None:
    """Install before pipeline construction, with per-render activation/reset.

    load() is patched too: BasePipeline preloads it before calling encode().
    Wrappers consult the current policy so a later resident run uses the original
    load/encode methods, regardless of marker/encoder-override installation order.
    """
    global _PROMPT_ENCODE_POLICY
    _PROMPT_ENCODE_POLICY = {"mode": "resident", "calls": 0}
    if not active:
        return
    from ltx_pipelines_mlx.utils import blocks

    lifecycle = _split_prompt_lifecycle(blocks)
    if lifecycle is None:
        _PROMPT_ENCODE_POLICY["mode"] = "legacy-resident"
        return
    cls = blocks.PromptEncoder
    if not getattr(cls.load, "_portos_split_prompt", False):
        original_load, original_encode = cls.load, cls.encode
        marked = getattr(original_encode, "_portos_prompt_encode_markers", False)
        if marked:
            original_encode = original_encode.__wrapped__

        @functools.wraps(original_load)
        def load(self):
            if _PROMPT_ENCODE_POLICY["mode"] != "split":
                return original_load(self)
            try:
                if self._feature_extractor is not None:
                    raise RuntimeError("Split prompt encoding found a resident connector")
                if self._text_encoder is None:
                    _load_text_tower_only(self, original_load, lifecycle)
                    blocks.aggressive_cleanup()
            except BaseException:
                self.free()
                raise

        @functools.wraps(original_encode)
        def encode(self, prompt):
            if _PROMPT_ENCODE_POLICY["mode"] != "split":
                return original_encode(self, prompt)
            hidden, mask = None, None
            try:
                self.load()
                enforce_prompt_token_limit(self, prompt)
                hidden, mask = self._text_encoder.encode_all_layers(
                    prompt, max_length=gemma_max_length(),
                )
                # MLX evaluation severs the lazy dependencies on model weights.
                # Both the entire hidden-state tree and mask must finish BEFORE
                # dropping the model or allocating any connector weights.
                blocks._materialize(hidden, mask)
                self._text_encoder = None
                blocks.aggressive_cleanup()

                _load_connector_only(self, original_load, blocks, lifecycle)
                _eval_connector_on_cpu(self._feature_extractor)
                video, audio = self._feature_extractor(hidden, attention_mask=mask)
                blocks._materialize(video, audio)
                _PROMPT_ENCODE_POLICY["calls"] += 1
                return video, audio
            finally:
                hidden, mask = None, None
                # Always release, even for encode() or free_after=False callers:
                # retaining either tower would defeat the next lane's split.
                self.free()

        load._portos_split_prompt = True
        cls.load, cls.encode = load, encode
        if marked:
            install_prompt_encode_markers()
    _PROMPT_ENCODE_POLICY["mode"] = "split"


def install_prompt_encode_markers() -> None:
    """Bracket every Gemma prompt encode with the two STAGE: markers.

    ``PromptEncoder.encode`` is the single chokepoint every mode's prompt
    conditioning routes through (``__call__`` fans out to it for both the single
    and batched shapes), so patching it on the CLASS covers text/image/fflf/
    extend/a2v/ic without touching a runner. Same shape as
    ``install_ltx25_encoder_override`` above, and idempotent via the marker
    attribute so a double install can't nest the brackets.

    The end marker means "control left the encoder", not "the encode succeeded":
    it is emitted from ``finally``, so a Python-level encode failure also clears
    the phase. That biases PortOS AWAY from relaunching, which is the safe
    direction — a hard Metal abort kills the process outright, so ``finally``
    never runs and the phase correctly stays open.

    Silently skipped on a pin that does not expose ``PromptEncoder``; PortOS then
    simply never sees an encode phase and never arms the retry.
    """
    try:
        from ltx_pipelines_mlx.utils.blocks import PromptEncoder
    except ImportError:
        return

    original = getattr(PromptEncoder, "encode", None)
    if original is None or getattr(original, "_portos_prompt_encode_markers", False):
        return

    @functools.wraps(original)
    def encode(self, prompt, *args, **kwargs):
        print(PROMPT_ENCODE_BEGIN_MARKER, file=sys.stderr, flush=True)
        try:
            # The tokenizer only exists after load(); upstream's encode() calls it
            # first and it is idempotent, so loading here costs nothing extra.
            if _PROMPT_ENCODE_POLICY["mode"] != "split":
                if callable(getattr(self, "load", None)):
                    self.load()
                enforce_prompt_token_limit(self, prompt)
            return original(self, prompt, *args, **kwargs)
        finally:
            print(PROMPT_ENCODE_END_MARKER, file=sys.stderr, flush=True)

    encode._portos_prompt_encode_markers = True
    PromptEncoder.encode = encode


def refuse_retired_ltx25_pack(model: str, prompt_encoder_cls=None) -> None:
    """Refuse an LTX-2.5 pack laid out for a runtime other than the installed one.

    The retired community pack (`MrMofer/ltx-2.5-mlx-q8`) ships its Gemma 4 tower
    as a `text_encoder/` directory; the upstream runtime (#20707) reads only the
    flat `text_encoder.safetensors` + `text_encoder_config.json` pair and, when
    that pair is missing, quietly conditions on the LTX-2.3 Gemma 3 id instead —
    a different text tower and an unannounced download. Only a local directory
    can be inspected; a repo id is left to the pipeline.
    """
    root = Path(model)
    legacy_config = root / "text_encoder" / "config.json"
    if not legacy_config.is_file() or (root / "text_encoder.safetensors").is_file():
        return
    try:
        legacy_type = json.loads(legacy_config.read_text(encoding="utf-8")).get("model_type")
    except (OSError, ValueError):
        return
    if legacy_type != "gemma4":
        return
    if prompt_encoder_cls is None:
        try:
            from ltx_pipelines_mlx.utils.blocks import PromptEncoder as prompt_encoder_cls
        except ImportError:
            return
    if hasattr(prompt_encoder_cls, "_text_encoder_source"):
        return
    raise SystemExit(
        f"The LTX-2.5 pack at {model} uses the retired community layout (text_encoder/), which the "
        "pinned upstream runtime cannot read. Download dgrauet/ltx-2.5-mlx-q8 in Video Gen."
    )


COMPUTE_DTYPE_CHOICES = ("float32", "float16", "bfloat16")


def configure_compute_dtype(args: argparse.Namespace) -> None:
    """Export --compute-dtype as LTX2_COMPUTE_DTYPE unless the environment already sets it."""
    if args.compute_dtype is None:
        return
    ambient = os.environ.get("LTX2_COMPUTE_DTYPE", "").strip()
    if ambient:
        emit_status(f"DiT compute dtype {ambient} (from LTX2_COMPUTE_DTYPE)")
        return
    os.environ["LTX2_COMPUTE_DTYPE"] = args.compute_dtype
    emit_status(f"DiT compute dtype {args.compute_dtype}")


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="PortOS ltx-2-mlx bridge")
    p.add_argument("--mode", required=True, choices=["text", "image", "fflf", "extend", "a2v", "ic"])
    p.add_argument("--prompt", required=True)
    p.add_argument("--negative-prompt", default="")
    p.add_argument("--output", required=True, help="Output .mp4 path")
    p.add_argument("--preview-dir", default=None,
                   help="Job-scoped directory where the latest decoded denoise frame is published")
    p.add_argument("--model", required=True, help="HF repo id or local path (e.g. dgrauet/ltx-2.3-mlx-q4)")
    p.add_argument("--gemma", default=None,
                   help="Shared Gemma repo for LTX-2.3. Omit on LTX-2.5 packs that "
                        "ship Gemma 4 under text_encoder/.")
    p.add_argument("--text-encoder-id",
                   help="id of the substituted LTX-2.5 prompt conditioner (shim directory name)")
    p.add_argument("--text-encoder-file", action="append", default=[],
                   help="an already-cached file of the substitute — shards, the shard index and the "
                        "tokenizer/generation configs (repeatable; the whole pinned set)")
    p.add_argument("--text-encoder-shim-root",
                   help="directory the composed conditioner root is built under")
    p.add_argument("--text-encoder-config-json", default=None,
                   help="JSON object merged over the substitute's own config.json in the shim "
                        "(e.g. {\"model_type\": \"gemma4\"} for a unified checkpoint)")
    p.add_argument("--height", type=int, default=480)
    p.add_argument("--width", type=int, default=704)
    p.add_argument("--num-frames", type=int, default=97)
    p.add_argument("--fps", type=float, default=24.0)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--steps", type=int, default=None,
                   help="One-stage steps; for fflf this maps to stage1-steps")
    p.add_argument("--stage2-steps", type=int, default=None)
    p.add_argument("--cfg-scale", type=float, default=None)
    p.add_argument("--distilled", action="store_true",
                   help="Use the pre-distilled LTX checkpoint and its 8/3 schedule instead of a dev DiT.")
    p.add_argument("--image-strength", type=float, default=None,
                   help="First-frame conditioning strength for image mode (0.0-1.0).")
    p.add_argument("--i2v-reference-mode", choices=["anchor", "inspire"], default="anchor",
                   help="What --image PROMISES in image mode. 'anchor' (default) pins it as "
                        "frame one, reproducing those pixels; 'inspire' conditions loosely so "
                        "the reference guides subject/style while frame one is generated. "
                        "'inspire' needs a pin whose generate_and_save accepts "
                        "images=[ImageConditioningInput(...)]; the run FAILS rather than "
                        "silently anchoring when it does not.")
    p.add_argument("--dev-transformer", default=None,
                   help="Filename of the non-distilled (dev) transformer inside the model repo. "
                        "Required for fflf mode — KeyframeInterpolationPipeline rejects pure-distilled "
                        "models because they hallucinate unrelated content during interpolation. "
                        "Default for fflf: transformer-dev.safetensors (matches dgrauet/ltx-2.3-mlx-q4 + q8 layouts).")
    p.add_argument("--distilled-lora", default=None,
                   help="Filename of the distilled LoRA inside the model repo, fused on top of the "
                        "dev transformer for stage 2. By default PortOS prefers the 1.1 adapter "
                        "when the selected model includes it, otherwise it uses the legacy adapter.")
    p.add_argument("--lora-strength", type=float, default=1.0,
                   help="Distilled-LoRA fusion strength (default 1.0, matches dgrauet's CLI).")
    p.add_argument("--a2v-lora-stage-strengths", type=json.loads, default=None,
                   help="User-LoRA motion/refine multipliers as [0..1, 0..1]; A2V only")
    p.add_argument("--user-loras", default=None,
                   help="JSON list of {path, strength} dicts — user LoRAs (e.g. a "
                        "fal LTX-2.3 LoRA) applied on every transformer load: added at "
                        "inference beside quantized projections, fused into float ones "
                        "(see ltx_runtime_lora.py). Works across "
                        "all modes (text/image/fflf/extend/a2v) because every pipeline "
                        "loads its DiT through _load_transformer_with_optional_streaming.")
    p.add_argument("--image", default=None, help="Source/start frame (image, fflf modes)")
    p.add_argument("--last-image", default=None, help="End frame (fflf mode)")
    p.add_argument("--keyframes-json", default=None,
                   help="Multi-keyframe interpolation: JSON-encoded list of {path,index} dicts "
                        "(length >= 2, indices strictly ascending in [0, num_frames-1]). When "
                        "set, fflf mode uses these instead of --image/--last-image — unlocks "
                        "N>2 keyframes for cross-shot continuity, character anchoring, etc.")
    p.add_argument("--extend-from-video", default=None, help="Source video path (extend mode)")
    p.add_argument("--extend-frames", type=int, default=2,
                   help="Number of latent frames to add (extend mode); 1 latent ≈ 8 pixel frames")
    p.add_argument("--extend-direction", choices=["before", "after"], default="after")
    p.add_argument("--audio", default=None, help="Source audio path (a2v mode) — WAV/MP3/etc.")
    p.add_argument("--audio-start", type=float, default=0.0,
                   help="Start offset in seconds into the audio file (a2v mode).")
    p.add_argument("--no-audio", action="store_true",
                   help="Write silent video. Skip audio decoding where supported; otherwise strip the audio track.")
    p.add_argument("--video-decoder", choices=["conv", "diffusion"], default="conv",
                   help="Experimental LTX 2.5 diffusion decoding trades more time for different detail.")
    p.add_argument("--ic-mode", default=None,
                   help="IC-LoRA remix flavor label for --mode ic (e.g. control). Names which "
                        "capability the fused IC-LoRA provides; used for logging only — the "
                        "pipeline itself is identical across flavors, and the real per-mode rules "
                        "arrive as the flags below. Free-form so PortOS' registry, not this "
                        "helper, decides which flavors exist.")
    p.add_argument("--ic-lora-path", default=None,
                   help="IC-LoRA weight for --mode ic: a local .safetensors path OR a HuggingFace "
                        "repo id (ICLoraPipeline resolves a repo id via snapshot_download). "
                        "Required for ic mode — PortOS resolves the per-mode default on the Node "
                        "side so the weight registry lives in one place.")
    p.add_argument("--ic-reference", action="append", default=None, metavar="PATH",
                   help="Reference clip for the IC-LoRA video-conditioning channel. Repeatable; "
                        "how many the fused weight expects is set by --ic-min/max-references.")
    # NO DEFAULTS. A 1/1 default would silently green-light a direct
    # `--ic-mode ingredients --ic-reference one.mp4` invocation that omitted the
    # flags: the wrong reference count for a weight yields plausible-looking
    # garbage rather than an error, so "caller forgot the bounds" must fail loudly
    # instead of falling back to some other weight's contract. Required together.
    p.add_argument("--ic-min-references", type=int, default=None,
                   help="Fewest --ic-reference entries the fused weight accepts (from PortOS' "
                        "icLoraWeights registry, which owns the per-weight contract). REQUIRED "
                        "for --mode ic, alongside --ic-max-references.")
    p.add_argument("--ic-max-references", type=int, default=None,
                   help="Most --ic-reference entries the fused weight accepts. REQUIRED for "
                        "--mode ic, alongside --ic-min-references.")
    p.add_argument("--ic-strength", type=float, default=1.0,
                   help="Per-reference conditioning strength (0.0-1.0+) applied to every "
                        "--ic-reference entry.")
    p.add_argument("--ic-attention-strength", type=float, default=None,
                   help="IC-LoRA conditioning ATTENTION strength in [0.0, 1.0] — 0 ignores the "
                        "reference entirely, 1 is full conditioning. Omit for the pipeline default.")
    p.add_argument("--ic-skip-stage-2", action="store_true",
                   help="Skip the IC-LoRA pipeline's 2x upscale + refine pass (half-resolution "
                        "output, roughly half the wall time).")
    p.add_argument("--compute-dtype", choices=COMPUTE_DTYPE_CHOICES, default=None,
                   help="DiT attention/feed-forward compute dtype (LTX2_COMPUTE_DTYPE on "
                        "the LTX-2.5 runtime). An LTX2_COMPUTE_DTYPE already in the "
                        "environment wins, so an operator can force float32.")
    p.add_argument("--no-teacache", action="store_true",
                   help="Disable TeaCache acceleration for supported LTX-2 denoise loops "
                        "(extend and a2v Stage 1).")
    p.add_argument("--teacache-thresh", type=float, default=None,
                   help="rel_l1_thresh for TeaCache on extend/a2v Stage 1, and on the "
                        "two-stage T2V/I2V Stage 1 when --teacache is passed. Higher = more "
                        "skipping = faster but lower fidelity (~1.2x at 0.5, up to ~3x at 1.5). "
                        "Omit to use the pipeline default (0.5).")
    p.add_argument("--speed-profile", default=None,
                   help="Name of the PortOS speed profile driving this render "
                        "(server/lib/videoSpeedProfiles.js). Purely a label: the schedule "
                        "itself arrives as --steps/--stage2-steps/--cfg-scale. Enables the "
                        "SPEEDPROFILE: report naming which levers actually applied.")
    p.add_argument("--teacache", action="store_true",
                   help="Request TeaCache on the two-stage T2V/I2V Stage 1 denoise loop. "
                        "Off by default there (unlike extend/a2v, where it is on unless "
                        "--no-teacache). Degrades with an explicit status when the pinned "
                        "pipeline predates the enable_teacache kwarg.")
    p.add_argument("--require-adapter", default=None,
                   help="Distilled adapter filename this render's speed profile was "
                        "measured with. Reported as degraded (never fatal) when the model "
                        "pack does not carry it, so a slower render is never presented as "
                        "the profile's validated speed.")
    p.add_argument("--mlx-cache-limit-mb", default=None,
                   help="Cap the MLX allocator cache at this many MB for the whole run, "
                        "reasserted before every render. Omit to derive a conservative "
                        "ceiling from physical memory. PORTOS_MLX_CACHE_LIMIT_MB sets the "
                        "same knob ambiently; this flag wins over it.")
    p.add_argument("--streaming-mode", choices=STREAMING_MODE_CHOICES, default="auto",
                   help="Block-streaming policy for the pipeline's transformer (#6499): "
                        "'resident' always materializes it (pre-#6499 behavior), 'stream' "
                        "always streams blocks from disk — and REFUSES before loading any "
                        "weights on a mode whose pinned pipeline has no streaming parameter "
                        "(Extend at this pin) — and 'auto' (default) streams on a machine at "
                        "or below the auto-stream RAM ceiling and stays resident above it or "
                        "when physical memory can't be read.")
    return p.parse_args()


def parse_text_encoder_config_overrides(raw: str | None) -> dict:
    """Parse `--text-encoder-config-json` into the dict merged over the shim config."""
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise SystemExit(f"--text-encoder-config-json must be valid JSON: {exc}") from exc
    if not isinstance(parsed, dict):
        raise SystemExit(
            f"--text-encoder-config-json must be a JSON object; got {type(parsed).__name__}."
        )
    return parsed


def validate_reference_mode_args(args: argparse.Namespace) -> None:
    """Reject a loose reference on a mode that cannot express one, before any load.

    A loose ("inspire") reference is an image-mode promise. Every other mode pins
    its conditioning by construction — fflf keyframes, extend latents, a2v audio,
    an IC reference clip — so the flag has nothing to loosen there, and accepting
    it would render an anchored clip under a loose-reference label. PortOS gates
    this server-side too; this covers a direct CLI caller.
    """
    if args.i2v_reference_mode != "anchor" and args.mode != "image":
        raise SystemExit(
            f"--i2v-reference-mode {args.i2v_reference_mode} applies to --mode image only; "
            f"got --mode {args.mode}."
        )


def validate_text_encoder_args(args: argparse.Namespace) -> None:
    """Reject a partial substitution set before any weights load.

    All-or-nothing, mirroring generate_minimax_h3.py: without the id there is
    nowhere to build the shim, and without the shim root there is nowhere to put
    it. Accepting a partial set would silently fall back to the conditioner
    packed in the model and hand the user a render they'd have no way to tell
    apart from a substituted one.
    """
    encoder_flags = (args.text_encoder_id, args.text_encoder_file, args.text_encoder_shim_root)
    if any(encoder_flags) and not all(encoder_flags):
        raise SystemExit(
            "--text-encoder-id, --text-encoder-file and --text-encoder-shim-root must be given together."
        )
    if args.text_encoder_id and not re.fullmatch(r"[A-Za-z0-9._-]+", args.text_encoder_id):
        raise SystemExit(f"--text-encoder-id must be a bare directory-safe name; got {args.text_encoder_id!r}.")
    if not args.text_encoder_file and args.text_encoder_config_json:
        raise SystemExit("--text-encoder-config-json needs --text-encoder-file.")
    # A substitution and the 2.3 shared encoder are mutually exclusive: --gemma
    # is only read when the pack ships no local gemma4 tower, which is exactly
    # the case where the override below has nothing to replace.
    if args.text_encoder_file and args.gemma:
        raise SystemExit("--text-encoder-file substitutes an LTX-2.5 pack's own conditioner; --gemma cannot apply.")
    parse_text_encoder_config_overrides(args.text_encoder_config_json)


def build_ltx25_encoder_shim(
    shim_root: Path,
    encoder_id: str,
    encoder_files: list[Path],
    config_overrides: dict,
) -> Path:
    """Compose a standalone Gemma 4 checkpoint directory from the substitute.

    Unlike the MiniMax H3 shim next door — which links an upstream checkpoint
    root through and swaps only `text_encoder/` — everything here comes from the
    substitute: mlx-lm loads a Gemma 4 tower from one self-describing directory,
    and the LTX-2.5 pack contributes only its connector, which is loaded
    separately and never sees this path.

    Every pinned file is linked in under its own basename: the shards, the
    `model.safetensors.index.json` that names them, and the tokenizer /
    generation configs. Only `config.json` is generated, because two things must
    change before `Gemma4LanguageModel.load()` will accept it — `model_type`
    (a unified checkpoint publishes `gemma4_unified`, which that loader
    hard-rejects) and the `vision_config` / `audio_config` blocks, dropped so
    what remains matches what the fork's own converter emits. The substitute's
    `quantization` block is copied verbatim: its per-layer group-size overrides
    are part of how the weights were packed, and a mismatch dequantizes to noise.

    Rebuilt from scratch on every render — the links are free, and a stale shim
    pointing at a blob the user has since re-downloaded would otherwise load
    silently-wrong weights.
    """
    for encoder_file in encoder_files:
        if not encoder_file.is_file():
            raise RuntimeError(f"Substituted text encoder is missing: {encoder_file}")
    names = [f.name for f in encoder_files]
    if len(set(names)) != len(names):
        raise RuntimeError(f"Substituted text encoder has duplicate file names: {sorted(names)}")
    source_config = next((f for f in encoder_files if f.name == "config.json"), None)
    if source_config is None:
        raise RuntimeError("Substituted text encoder must pin its own config.json.")

    root = shim_root / encoder_id
    shutil.rmtree(root, ignore_errors=True)
    root.mkdir(parents=True, exist_ok=True)

    for encoder_file in encoder_files:
        # config.json is generated below, not linked: linking it through would
        # hand the loader the very `model_type` the override exists to correct.
        if encoder_file.name != "config.json":
            (root / encoder_file.name).symlink_to(encoder_file)

    config = json.loads(source_config.read_text(encoding="utf-8"))
    config.pop("vision_config", None)
    config.pop("audio_config", None)
    config.update(config_overrides)
    (root / "config.json").write_text(json.dumps(config, indent=2), encoding="utf-8")

    return root


def filter_ltx25_unified_weights(weights: dict) -> dict:
    """Drop the unified checkpoint's residual visual-only tensors.

    mlx-lm's Gemma 4 sanitizer already removes ``vision_tower.*``,
    ``audio_tower.*`` and the multimodal projectors before strict weight
    loading.  The pinned Heretic unified checkpoints additionally publish ten
    or eleven ``vision_embedder.*`` tensors (sometimes under a leading
    ``model.``),
    which are not part of the text-only ``gemma4`` module tree and otherwise
    make strict loading fail.  Filter only that proven visual prefix: using
    ``strict=False`` would also hide a genuinely missing language tensor.
    """
    return {
        key: value
        for key, value in weights.items()
        if not key.removeprefix("model.").startswith("vision_embedder.")
    }


def install_ltx25_unified_weight_filter() -> None:
    """Extend mlx-lm's Gemma 4 sanitizer for the pinned unified candidate.

    Installed only for an explicit LTX-2.5 substitution and before the model
    loads.  Mark the wrapper so a process that installs the adapter twice does
    not stack it; normal PortOS renders install it once and then ``os._exit``.
    """
    from mlx_lm.models.gemma4 import Model

    original = Model.sanitize
    if getattr(original, "_portos_ltx25_unified_filter", False):
        return

    def sanitize(self, weights):
        return original(self, filter_ltx25_unified_weights(weights))

    sanitize._portos_ltx25_unified_filter = True
    Model.sanitize = sanitize


def install_ltx25_encoder_override(shim_dir: Path) -> None:
    """Point the pack's conditioner resolution at the shim, for every pipeline.

    ``PromptEncoder._text_encoder_source`` prefers a local ``text_encoder/``
    reporting ``model_type: "gemma4"`` unconditionally and ignores
    ``gemma_model_id``, so a substitution has to override that method rather than
    pass an argument. Patched on the CLASS — not on a constructed pipeline — so
    it cannot be skipped by a mode that builds its pipeline differently, or by a
    mode added later. This is the same shape as
    ``generate_minimax_h3.install_key_prefix_map``.

    The wrapped original still resolves the encoder CLASS, so nothing here has to
    import ``Gemma4LanguageModel`` from a path the pinned fork could move — and a
    pack that does NOT resolve to it (an LTX-2.3 model dir reached through this
    flag) fails loudly instead of conditioning on the wrong architecture.
    """
    from ltx_pipelines_mlx.utils.blocks import PromptEncoder

    original = getattr(PromptEncoder, "_text_encoder_source", None)
    if original is None:
        # Upstream dgrauet/ltx-2-mlx (#20707) vendors its own Gemma 4 tower and
        # loads it from the pack's flat `text_encoder.safetensors`; it has no
        # resolution seam to redirect, and an mlx-lm-format substitute is not a
        # checkpoint that tower can read. Refuse rather than render stock while
        # the history record claims a substitution.
        raise SystemExit(
            "Substituted LTX-2.5 text encoders are not supported on the pinned upstream "
            "ltx-2-mlx runtime, which loads only the model pack's own Gemma 4 tower. "
            "Render with the stock text encoder."
        )

    def _text_encoder_source(self):
        _, encoder_class = original(self)
        if encoder_class.__name__ != "Gemma4LanguageModel":
            raise RuntimeError(
                "A substituted text encoder needs an LTX-2.5 pack whose own conditioner is gemma4; "
                f"this model dir resolves to {encoder_class.__name__}."
            )
        return str(shim_dir), encoder_class

    PromptEncoder._text_encoder_source = _text_encoder_source


# What each adapter actually received (#12262), emitted as LORASTRATEGY: after
# the render so PortOS stamps it on the history record. Plain data only — it
# never holds a pipeline or transformer.
_LORA_REPORT = None


def _lora_report():
    global _LORA_REPORT
    if _LORA_REPORT is None:
        from ltx_runtime_lora import AdapterReport
        _LORA_REPORT = AdapterReport()
    return _LORA_REPORT


def _install_adapters(pipe, specs: list[tuple[str, float]], *, ic: bool = False, user_stage_strengths=None):
    """Apply user (and, for IC, reference) adapters at inference time (#12262).

    Every pipeline builds its DiT through _load_transformer_with_optional_streaming,
    which the runtime uses to merge `_pending_loras` into the weights and
    re-quantize — lossy on a q4/q8 pack. ltx_runtime_lora replaces that hook so
    each quantized projection keeps its packed weights and adds the delta at
    inference, decided per projection from the loaded module type. A user
    adapter still attaches on every load, so stage reloads keep it; IC adapters
    attach once, before stage 1 (see install_pipeline_adapters).
    """
    if not specs and not ic:
        return lambda: None
    from ltx_runtime_lora import install_pipeline_adapters
    if specs:
        names = ", ".join(f"{Path(p).name}@{s:g}" for p, s in specs)
        emit_status(f"Applying {len(specs)} user LoRA(s): {names}")
    return install_pipeline_adapters(pipe, list(specs or []), report=_lora_report(), status=emit_status,
                                     ic=ic, user_stage_strengths=user_stage_strengths)


def _apply_user_loras(pipe, specs: list[tuple[str, float]]) -> None:
    """User LoRAs for every non-IC mode. No-op when none were requested."""
    _install_adapters(pipe, specs, ic=False)


def report_lora_strategy() -> None:
    if _LORA_REPORT is not None:
        _LORA_REPORT.emit()


def bind_output_fps(pipe, fps: float) -> None:
    """Make pipeline _decode_and_save_video() calls decode at the requested rate.

    The output-rate keyword is `frame_rate` on v0.14.x pins and `fps` on
    pre-rename pins; we bind whichever the live method accepts. We inject the
    rate only when the caller hasn't already supplied it, so a generate_and_save
    that threads `frame_rate=` through to the decoder internally isn't
    double-set.
    """
    decode_and_save = pipe._decode_and_save_video
    rate_name = _rate_kwarg_name(decode_and_save)

    def decode_with_fps(video_latent, audio_latent, output_path, **kwargs):
        if rate_name and rate_name not in kwargs:
            kwargs[rate_name] = fps
        return decode_and_save(video_latent, audio_latent, output_path, **kwargs)

    pipe._decode_and_save_video = decode_with_fps


def _ltx_preview_shapes(args: argparse.Namespace) -> list[tuple[int, int, int]]:
    """Return the one-stage and two-stage latent shapes this pin may denoise.

    The LTX sampler carries packed video rows rather than a 5-D latent. The
    pipeline's own shape helper is the compatibility boundary for both the
    pre-rename and v0.14.x pins, so the preview hook never hardcodes the
    temporal or spatial compression factors.
    """
    try:
        from ltx_core_mlx.components.patchifiers import compute_video_latent_shape
    except ImportError:
        return []

    try:
        from ltx_core_mlx.components.patchifiers import snap_output_dimensions
    except ImportError:
        # Older checked-out pins do not expose the convenience snapper. Their
        # public latent-shape helper still accepts snapped dimensions, and the
        # server's video dimensions are already multiples of 64 in practice.
        snap_output_dimensions = lambda height, width, two_stage: (height, width)

    one_h, one_w = snap_output_dimensions(args.height, args.width, two_stage=False)
    full_h, full_w = snap_output_dimensions(args.height, args.width, two_stage=True)
    dimensions = ((one_h, one_w), (full_h // 2, full_w // 2), (full_h, full_w))
    shapes = []
    seen = set()
    for height, width in dimensions:
        shape = compute_video_latent_shape(args.num_frames, height, width)
        if shape not in seen:
            seen.add(shape)
            shapes.append(shape)
    return shapes


def _install_ltx_stepwise_preview(pipe, args: argparse.Namespace):
    """Tap the installed LTX sampler after each video denoise step.

    ``ltx-pipelines-mlx`` has no stable public callback on the versions PortOS
    supports. Its sampler does, however, call the module-local ``euler_step``
    once for video and once for audio. Wrapping that narrow primitive keeps the
    bridge source-pinned and lets us project the packed video rows back through
    the pipeline's own patchifier and decoder. Preview failures are deliberately
    non-fatal: the final render remains the source of truth.
    """
    preview_dir = getattr(args, "preview_dir", None)
    if not preview_dir:
        return lambda: None
    try:
        import numpy as np
        import mlx.core as mx
        from ltx_pipelines_mlx.utils import samplers
    except ImportError as exc:
        print(f"⚠️ stepwise LTX preview unavailable: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
        return lambda: None

    shapes = _ltx_preview_shapes(args)
    if not shapes:
        return lambda: None
    original_euler_step = samplers.euler_step
    state = {"saved": 0}

    def shape_for_tokens(token_count: int):
        exact = [(shape[0] * shape[1] * shape[2], shape) for shape in shapes
                 if shape[0] * shape[1] * shape[2] == token_count]
        if exact:
            return exact[0][1]
        # Keyframe conditioning appends rows to the generated video rows. Pick
        # the smallest compatible base shape so the appended rows are not
        # mistaken for a larger two-stage canvas.
        compatible = [(token_count - base, shape) for base, shape in
                      ((shape[0] * shape[1] * shape[2], shape) for shape in shapes)
                      if token_count > base and token_count - base <= base * 4]
        return min(compatible, key=lambda item: item[0])[1] if compatible else None

    def publish(result, shape) -> None:
        stage = "start"
        try:
            frames, latent_height, latent_width = shape
            token_count = frames * latent_height * latent_width
            stage = "eval-sampler-result"
            mx.eval(result)
            tokens = result[:, :token_count, :]
            stage = "unpatchify"
            latent = pipe.video_patchifier.unpatchify(tokens, shape)
            # Decode one temporal latent slice. It is enough to show the
            # forming composition and avoids decoding the entire clip while
            # the DiT is still resident for the next step.
            frame_index = max(0, frames // 2)
            latent = latent[:, :, frame_index:frame_index + 1, :, :]
            stage = "load-decoder"
            decoder_block = getattr(pipe, "video_decoder_block", None)
            if decoder_block is not None and hasattr(decoder_block, "load"):
                decoder = decoder_block.load()
            else:
                decoder = getattr(pipe, "vae_decoder", decoder_block)
            if decoder is None:
                raise RuntimeError("pipeline exposes no video decoder")
            stage = "decode"
            decoded = decoder.decode(latent)
            # Some MLX decoder implementations return bfloat16-backed arrays;
            # normalize before crossing into NumPy, whose buffer bridge does
            # not support that dtype consistently on Apple Silicon.
            decoded = decoded.astype(mx.float32)
            stage = "eval-decoded"
            mx.eval(decoded)
            # MLX exposes a buffer view whose PEP 3118 item size is not
            # consistent for some decoded uint8 tensors. Force a detached
            # NumPy copy at this boundary instead of asking numpy.asarray to
            # consume that view in place.
            stage = "numpy-copy"
            array = np.array(decoded)
            frame = array[0, :, array.shape[2] // 2, :, :].transpose(1, 2, 0)
            frame = np.clip((frame + 1.0) * 127.5, 0, 255).astype("uint8")
            stage = "publish-png"
            if write_stepwise_preview(preview_dir, frame):
                state["saved"] += 1
        except Exception as exc:  # best-effort instrumentation around a live runner
            print(f"⚠️ LTX stepwise preview failed at {stage}: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)

    def euler_step(sample, denoised, sigma, sigma_next):
        result = original_euler_step(sample, denoised, sigma, sigma_next)
        # Identify the video call by its row count rather than by alternating
        # video/audio turns: upstream (#20707) skips the audio step entirely
        # when the audio latent is frozen, which would desynchronize a toggle.
        # Audio rows never reach a video canvas's count.
        shape = shape_for_tokens(int(sample.shape[1]))
        if shape is not None:
            publish(result, shape)
        return result

    samplers.euler_step = euler_step

    def restore():
        if samplers.euler_step is euler_step:
            samplers.euler_step = original_euler_step

    return restore


def _run_with_ltx_stepwise_preview(pipe, args: argparse.Namespace, render):
    # Every mode routes its render through here, so this is where the allocator
    # cache ceiling is reasserted: loading weights resets it, and a two-stage or
    # chained job renders more than once inside one process.
    reassert_mlx_cache_policy()
    restore = _install_ltx_stepwise_preview(pipe, args)
    try:
        return render()
    finally:
        restore()


def _apply_legacy_image_strength(image_strength: float) -> bool:
    """Inject I2V strength on pre-rename pins; return True if the hook applied.

    Pre-rename pins drive first-frame conditioning through a module-level
    `VideoConditionByLatentIndex` symbol on ti2vid_one_stage (and ti2vid_two_stages)
    that we subclass to bake in the strength — replaced wholesale, not appended.
    v0.14.x reworked image conditioning and no longer exposes that hook (strength
    is carried by ImageConditioningInput instead — see _image_conditioning_kwargs),
    so this returns False there and the caller surfaces a clear notice.
    """
    from ltx_pipelines_mlx import ti2vid_one_stage
    if not hasattr(ti2vid_one_stage, "VideoConditionByLatentIndex"):
        return False

    from ltx_core_mlx.conditioning.types.latent_cond import VideoConditionByLatentIndex as BaseCondition

    class PortOSVideoCondition(BaseCondition):
        def __init__(self, frame_indices, clean_latent, strength=1.0):
            super().__init__(frame_indices, clean_latent, strength=image_strength)

    ti2vid_one_stage.VideoConditionByLatentIndex = PortOSVideoCondition
    try:
        from ltx_pipelines_mlx import ti2vid_two_stages
        if hasattr(ti2vid_two_stages, "VideoConditionByLatentIndex"):
            ti2vid_two_stages.VideoConditionByLatentIndex = PortOSVideoCondition
    except ImportError:
        pass
    return True


# Conditioning strength applied to a loose ("inspire") reference when the caller
# passes no --image-strength. PortOS resolves the same default server-side and
# always sends an explicit value (see lib/video/videoReferenceModes.js —
# INSPIRE_DEFAULT_IMAGE_STRENGTH is authoritative), so this only covers a direct
# CLI invocation of this script.
INSPIRE_DEFAULT_IMAGE_STRENGTH = 0.35


def _image_conditioning_kwargs(generate_and_save, image: str | None,
                               image_strength: float | None,
                               reference_mode: str = "anchor") -> dict:
    """I2V image kwarg(s) for generate_and_save, honoring --image-strength on both pins.

    `reference_mode` is what the image PROMISES (#4874). "anchor" is the historical
    behavior: the reference is frame one. "inspire" conditions the same frame-0 slot
    at a deliberately low strength so the reference steers subject/style while the
    opening frame is re-generated — the only loose-reference mechanism the MLX
    pipelines expose. Because that mechanism IS the per-image strength field, a pin
    without it cannot honor "inspire" at all; this raises there instead of falling
    back to a bare `image=`, which would anchor the render the user asked NOT to be
    anchored. "anchor" keeps its existing graceful degradation.

    Returns {} when there's no source image. With no strength override and an
    anchored reference we pass a bare `image=` on every pin — unchanged behavior.
    With a strength override (or any loose reference, which always resolves one):

      - v0.14.x carries per-image strength as a first-class field on
        ImageConditioningInput passed through `images=[...]` (passing
        `images=[ImageConditioningInput(path, 0, 1.0)]` is exactly what the
        pipeline builds from a bare `image=` internally, so this only changes
        the strength); and
      - pre-rename pins take a bare `image=` and get strength from the legacy
        VideoConditionByLatentIndex monkey-patch, applied here just before
        generate reads it. If even that hook is absent we surface a notice and
        fall back to the pipeline default rather than silently dropping it.

    Pin selection is by the live API: the new path needs both an `images`
    parameter on generate_and_save AND an importable ImageConditioningInput.
    """
    if not image:
        return {}
    loose = reference_mode == "inspire"
    if image_strength is None and not loose:
        return {"image": image}
    if image_strength is not None and (image_strength < 0.0 or image_strength > 1.0):
        raise SystemExit("--image-strength must be between 0.0 and 1.0")
    strength = INSPIRE_DEFAULT_IMAGE_STRENGTH if image_strength is None else image_strength

    ImageConditioningInput = _import_image_conditioning_input()
    if ImageConditioningInput is not None and \
            "images" in inspect.signature(generate_and_save).parameters:
        emit_status(f"Using {reference_mode} reference at image strength {strength:g}")
        return {"images": [_image_conditioning_input(ImageConditioningInput, image, 0, strength)]}

    if loose:
        raise SystemExit(
            "--i2v-reference-mode inspire needs per-image conditioning strength "
            "(ImageConditioningInput), which this ltx-2-mlx pin does not expose. "
            "Re-run with --i2v-reference-mode anchor, or select an LTX-2.5 model."
        )
    if _apply_legacy_image_strength(strength):
        emit_status(f"Using image strength {strength:g}")
    else:
        emit_status(
            "--image-strength not supported at this ltx-2-mlx pin "
            "(reworked image conditioning) — using pipeline default"
        )
    return {"image": image}


# --- I2V anchor preservation across an ancestral (SDE) denoise -----------------
#
# LTX-2.5 samples distilled stage 1 with the ancestral (SDE) Euler loop, which
# renoises the WHOLE latent after every step. The conditioned tokens — the
# frame-0 rows an image-to-video render pins to the supplied picture — live in
# that same latent, so a loop that does not re-apply the conditioning mask AFTER
# the renoise leaves the anchor clean only on the terminal step. The clip that
# comes out is plausible and coherent; it just isn't the picture the user handed
# in, and nothing in the output says so.
#
# PortOS does not own the pin, so the invariant is enforced rather than assumed:
#
#   1. a pin whose own ancestral loop re-applies the mask after the renoise is
#      used as-is ("native");
#   2. a pin that does not gets a clean-room hook at the sampler seam — the same
#      re-application, expressed through the pin's OWN `apply_denoise_mask`, and
#      idempotent, so it cannot fight a loop that already does it ("hook"); and
#   3. a pin that exposes neither is REFUSED before any weights load, because
#      the alternative is silently shipping an unanchored clip.
#
# Scoped to `--mode image`: that is the only mode whose whole promise is "the
# reference IS frame one" (lib/video/videoReferenceModes.js). T2V has a uniform mask
# and nothing to preserve, and the FFLF/extend/a2v pipelines are left byte-
# identical — this seam is not on their path unless they route through the same
# ancestral loop, which they do not on any pin PortOS ships.


# The two ancestral-loop layouts PortOS has read: (loop function, the call that
# advances + renoises the sample inside it, the module-level step a hook can
# wrap). The community fork (pin 5795228, LTX-2.5 port) ran a dedicated
# `ancestral_denoise_loop` around `ancestral_euler_step`. Upstream
# dgrauet/ltx-2-mlx (pin 6a25c29, #20707) ports the reference
# `_ancestral_euler_denoising_loop` driver, which advances through a per-loop
# `step_fn(` closure — there is no module-level step to wrap, so that layout is
# either native or refused, never hooked.
_ANCESTRAL_LOOP_LAYOUTS = (
    ("ancestral_denoise_loop", "ancestral_euler_step(", "ancestral_euler_step"),
    ("_ancestral_euler_denoising_loop", "step_fn(", None),
)


def _ancestral_loop_layout(samplers):
    """(loop name, step marker, hookable step name) for the pin, or None."""
    for loop_name, marker, step_name in _ANCESTRAL_LOOP_LAYOUTS:
        if hasattr(samplers, loop_name) and (step_name is None or hasattr(samplers, step_name)):
            return loop_name, marker, step_name
    return None


def _import_ancestral_sampler():
    """The installed pin's sampler module, or None when it has no ancestral loop.

    A pin with neither known ancestral layout never injects noise mid-denoise
    (plain Euler), so the anchor holds by construction and there is nothing here
    to enforce — that is the LTX-2.3 pin, and why this returns a sentinel rather
    than raising.
    """
    try:
        from ltx_pipelines_mlx.utils import samplers
    except ImportError:
        return None
    if _ancestral_loop_layout(samplers) is None:
        return None
    return samplers


def _ancestral_loop_source(samplers) -> str | None:
    """The pin's ancestral loop as source text, or None when it cannot be read.

    Every verdict below is read off this rather than inferred from a version
    string, because the whole problem is that PortOS does not control which
    commit is checked out. A source-less sampler (a C extension, a pin shipped
    as a .pyc) yields None and is REFUSED — the invariant cannot be proven, and
    the hook below cannot be proven to reach the loop either.
    """
    layout = _ancestral_loop_layout(samplers)
    if layout is None:
        return None
    try:
        return inspect.getsource(getattr(samplers, layout[0]))
    except (OSError, TypeError):
        return None


def _sampler_preserves_conditioned_tokens(loop_source: str, step_marker: str = "ancestral_euler_step(") -> bool:
    """Does the pin's own ancestral loop re-apply the mask AFTER the ancestral step?

    The window starts at the LAST step call (`step_marker`), so the
    `apply_denoise_mask` every pin runs on x0 *before* the step cannot be
    mistaken for the post-renoise one the invariant needs.
    """
    _, marker, tail = loop_source.rpartition(step_marker)
    return bool(marker) and "apply_denoise_mask" in tail


def _hook_can_reach_loop(loop_source: str) -> bool:
    """Does the loop route its conditioning through the seam the hook wraps?

    The hook learns each latent's (clean, mask) pair by wrapping the module-level
    `apply_denoise_mask` the loop calls on x0. A fork that inlines that blend, or
    reaches it through a module reference, never trips the recorder — the hook
    would install, report success, and preserve nothing. So the call has to be
    visible in the loop before the hook is allowed to claim the invariant.
    """
    return "apply_denoise_mask" in loop_source


def _install_ancestral_anchor_hook(samplers) -> bool:
    """Clean-room compatibility hook at the sampler seam. True when installed.

    Two module-global wrappers, both inside the pin's own `samplers` module, so
    they take effect no matter which module imported the loop by name:

      - `apply_denoise_mask` — the loop already calls it once per latent per step
        to pin x0 to the clean tokens. Wrapping it RECORDS the (clean, mask) pair
        for each latent; the return value is the pin's own, untouched.
      - `ancestral_euler_step` — after the pin's step (Euler + renoise) returns,
        the recorded pair for that latent is applied again, which is exactly the
        reference `post_process_latent` the broken pins are missing.

    Pairs are keyed by latent SHAPE rather than by call order, so an extra model
    call, a reordered loop, or a pipeline that denoises video only still lands on
    the right mask. Two latents sharing a shape WITHIN one step (video and audio
    of equal token count) is the one case a shape cannot disambiguate, so those
    steps keep the pin's own behavior — never a wrong mask — and only for as long
    as the collision lasts.
    """
    try:
        from ltx_core_mlx.conditioning.types.latent_cond import apply_denoise_mask
    except ImportError:
        return False
    if getattr(samplers.ancestral_euler_step, "_portos_anchor_hook", False):
        return True

    original_apply = getattr(samplers, "apply_denoise_mask", None)
    if original_apply is None:
        return False
    original_step = samplers.ancestral_euler_step
    conditioning: dict = {}
    steps_taken = [0]

    def _key(latent):
        shape = getattr(latent, "shape", None)
        return None if shape is None else tuple(shape)

    @functools.wraps(original_apply)
    def recording_apply_denoise_mask(x0, clean_latent, denoise_mask):
        key = _key(clean_latent)
        if key is not None:
            prior = conditioning.get(key)
            # Ambiguity is a property of THIS batch of records, not of the shape
            # forever: two latents of equal token count inside one step cannot be
            # told apart, but the same shape restated in a later step (stage 2
            # rebuilding its latent state) is an ordinary replacement.
            same_batch = prior is not None and prior["batch"] == steps_taken[0]
            collides = same_batch and (
                prior["clean"] is not clean_latent or prior["mask"] is not denoise_mask
                or prior["ambiguous"]
            )
            conditioning[key] = {
                "clean": clean_latent, "mask": denoise_mask,
                "batch": steps_taken[0], "ambiguous": collides,
            }
        return original_apply(x0, clean_latent, denoise_mask)

    @functools.wraps(original_step)
    def anchor_preserving_ancestral_euler_step(sample, denoised, *args, **kwargs):
        result = original_step(sample, denoised, *args, **kwargs)
        key = _key(sample)
        steps_taken[0] += 1
        record = conditioning.get(key) if key is not None else None
        if record is None or record["ambiguous"]:
            return result
        clean_latent, denoise_mask = record["clean"], record["mask"]
        # The step returns float32 while the latent state is held in the model
        # dtype; match the result so the blend does not silently upcast the
        # whole latent. A pin (or a test double) whose arrays carry no dtype
        # skips the cast rather than guessing one.
        dtype = getattr(result, "dtype", None)
        if dtype is not None:
            clean_latent = clean_latent.astype(dtype)
            denoise_mask = denoise_mask.astype(dtype)
        return apply_denoise_mask(result, clean_latent, denoise_mask)

    anchor_preserving_ancestral_euler_step._portos_anchor_hook = True
    samplers.apply_denoise_mask = recording_apply_denoise_mask
    samplers.ancestral_euler_step = anchor_preserving_ancestral_euler_step
    return True


def enforce_i2v_anchor_invariant(args) -> str:
    """Guarantee the frame-0 anchor survives every denoise step, or refuse to render.

    Returns which mechanism is carrying the invariant — "not-required" (no
    ancestral sampler on this pin, or not an anchored I2V render), "native" (the
    pin's own loop), or "hook" (the compatibility hook above). Raises SystemExit
    when the installed pin has the ancestral sampler but can supply neither.

    Called from main() BEFORE any pipeline is constructed, so a refusal costs the
    user a second rather than a full model load.
    """
    if not args.image or not (args.mode == "image" or (args.mode == "ic" and getattr(args, "ic_mode", None) == "ingredients-25")):
        return "not-required"
    samplers = _import_ancestral_sampler()
    if samplers is None:
        return "not-required"
    _loop_name, step_marker, hookable_step = _ancestral_loop_layout(samplers)
    loop_source = _ancestral_loop_source(samplers)
    if loop_source is not None:
        if _sampler_preserves_conditioned_tokens(loop_source, step_marker):
            return "native"
        if hookable_step and _hook_can_reach_loop(loop_source) and _install_ancestral_anchor_hook(samplers):
            emit_status("Preserving the frame-one anchor across the ancestral denoise")
            return "hook"
    raise SystemExit(
        "This ltx runtime samples image-to-video with the ancestral (SDE) Euler "
        "loop but neither preserves the conditioned frame across its steps nor "
        "routes its conditioning through a seam PortOS can preserve it at — "
        "the render would drift off the supplied image. Open Create → Generate Video, "
        "pick this model and use the runtime's Upgrade or Install button to restore the pinned LTX-2.5 checkout."
    )


def _one_stage_kwargs(args: argparse.Namespace, **extra) -> dict:
    """Shared generate_and_save kwargs for the one-stage text/image runners.

    Omits num_steps when --steps is unset so each pin applies its own default —
    the new TI2VidOneStagePipeline types num_steps as a non-optional int and
    would choke on an explicit None.
    """
    kwargs: dict = dict(
        prompt=args.prompt,
        output_path=args.output,
        height=args.height,
        width=args.width,
        num_frames=args.num_frames,
        seed=args.seed,
        **extra,
    )
    if args.steps is not None:
        kwargs["num_steps"] = args.steps
    return kwargs


def _prefer_distilled_lora(pipe, requested: str | None, required: str | None = None) -> str:
    """Select the newest compatible distilled adapter already in model_dir.

    BasePipeline resolves a HuggingFace repo ID to its cached snapshot during
    construction, but does not load the transformer until generate_and_save().
    That gives the bridge a safe point to prefer the 1.1 adapter without
    making a separate Hub metadata request. Repositories that do not carry 1.1
    keep using the legacy file; an explicit CLI value always wins.

    `required` is the adapter a speed profile's schedule was measured against
    (--require-adapter). Its absence from the pack is NOT fatal — the render
    proceeds on whatever adapter is there — but it is reported as a degraded
    lever so the profile's speed claim isn't presented as if it held.
    """
    selected = requested
    if selected is None:
        selected = next(
            (
                filename
                for filename in (DISTILLED_LORA_25, DISTILLED_LORA_25_LEGACY,
                                 DISTILLED_LORA_V11, DISTILLED_LORA_LEGACY)
                if (Path(pipe.model_dir) / filename).exists()
            ),
            DISTILLED_LORA_LEGACY,
        )
    pipe._distilled_lora = selected
    emit_status(f"Using distilled adapter {selected}")
    if required and selected != required:
        speed_profile_degrade(
            "adapter",
            f"Speed profile expects the {required} adapter, which this model pack "
            f"does not carry — rendering with {selected} instead (slower than the "
            "profile's estimate).",
        )
    else:
        speed_profile_applied(adapter=selected)
    return selected


def _gemma_kwargs(args: argparse.Namespace) -> dict:
    """LTX-2.5 packs ship Gemma 4 under text_encoder/; omit the 2.3 shared encoder."""
    if args.gemma:
        return {"gemma_model_id": args.gemma}
    return {}


def build_pipeline_options(pipeline_cls, pipeline_label: str, optional: dict) -> dict:
    """Keep only optional constructor options the resolved pipeline explicitly accepts.

    Pins evolve independently: a strict Retake/Extend constructor can omit a
    streaming option accepted by the text/image path. Required arguments and
    user-selected runtime constraints stay at each call site, deliberately
    outside this filter, so a changed contract still fails instead of becoming
    an altered render. Explicit streaming requests are rejected by
    ``configure_streaming_policy`` before this helper can downgrade them.
    """
    accepted = {
        name: value
        for name, value in optional.items()
        if _accepts_kwarg(pipeline_cls.__init__, name)
    }
    dropped = [name for name in optional if name not in accepted]
    if dropped:
        emit_status(
            f"Skipping unsupported optional constructor option(s) for "
            f"{pipeline_label}: {', '.join(dropped)}"
        )
    return accepted


def _pipeline_optional_kwargs(pipeline_cls, pipeline_label: str, streaming_policy: dict) -> dict:
    """Build the optional constructor subset shared by every LTX pipeline path."""
    optional = {}
    if streaming_policy["requestedMode"] != "resident":
        optional["low_ram_streaming"] = streaming_policy["active"]
    return build_pipeline_options(pipeline_cls, pipeline_label, optional)


def _configure_video_output(pipe, args: argparse.Namespace) -> None:
    """Apply output-only options without changing joint A/V denoising."""
    if getattr(args, "video_decoder", "conv") == "diffusion":
        if not hasattr(pipe, "video_decoder") or not (Path(pipe.model_dir) / "vae_decoder_av.safetensors").is_file():
            raise SystemExit("Diffusion decoding requires an LTX 2.5 runtime and its diffusion VAE weights.")
        pipe.video_decoder = "diffusion"
    if getattr(args, "no_audio", False) and hasattr(pipe, "generate_audio"):
        pipe.generate_audio = False
        args.native_silent_video = True


SAMPLER_PASS_LINE_PREFIX = "SAMPLERPASS:"
TWO_STAGE_PASS_LABELS = ("First pass", "Refinement pass")


def two_stage_sampler_plan(stage1_steps, stage2_steps) -> list:
    """Effective step count of each two-stage sampler pass, ``None`` when unknown.

    Stage 1 runs the requested step count. Stage 2 runs the tail of the pin's
    ``STAGE_2_SIGMAS`` table: every supported pin (the legacy head slice and the
    newer ``shorten_schedule(..., keep="tail")``) yields ``min(steps, table)``
    steps, or the whole table when no count was requested. A pin without that
    table leaves the refinement total unknown rather than guessed.
    """
    first = stage1_steps if isinstance(stage1_steps, int) and stage1_steps > 0 else None
    try:
        from ltx_pipelines_mlx.scheduler import STAGE_2_SIGMAS
        table_steps = len(STAGE_2_SIGMAS) - 1
    except Exception:
        table_steps = None
    if not isinstance(table_steps, int) or table_steps <= 0:
        refine = None
    elif not stage2_steps or stage2_steps < 0:
        refine = table_steps
    else:
        refine = min(stage2_steps, table_steps)
    return [first, refine]


def emit_sampler_pass(payload: dict) -> None:
    """SAMPLERPASS: line — named sampler pass plus whole-render sampler progress.

    ``overall`` is the fraction of ALL planned sampler steps completed, or
    ``None`` when any pass total is unknown; PortOS then shows the named pass
    without a whole-render percentage instead of a misleading one. The leading
    newline terminates any tqdm bar still mid-line on stderr (tqdm redraws with
    a bare carriage return), so the marker always starts its own line.
    """
    print(f"\n{SAMPLER_PASS_LINE_PREFIX}{json.dumps(payload, separators=(',', ':'))}", file=sys.stderr, flush=True)


def _install_two_stage_pass_progress(plan: list):
    """Report each two-stage sampler pass as one stage of a whole render.

    The pipeline prints one tqdm bar per pass, each running 0→100%, so a raw
    reading jumps from 100% back to 0% at the refinement pass. Both pins call
    ``guided_denoise_loop`` (stage 1) and ``denoise_loop`` (stage 2) through the
    names imported into ``ltx_pipelines_mlx.ti2vid_two_stages``; each call there
    is one pass. A call's own ``sigmas`` is its effective schedule, and the
    sampler module's ``tqdm`` iterator is the per-step boundary. Instrumentation
    is best-effort: a pin without these seams keeps its raw tqdm progress.
    """
    try:
        two_stages = importlib.import_module("ltx_pipelines_mlx.ti2vid_two_stages")
        from ltx_pipelines_mlx.utils import samplers
    except Exception:
        return lambda: None
    loop_names = [name for name in ("guided_denoise_loop", "denoise_loop") if callable(getattr(two_stages, name, None))]
    if not loop_names or not callable(getattr(samplers, "tqdm", None)):
        return lambda: None

    plan = list(plan)
    state = {"pass": 0, "overall": 0.0}
    original_tqdm = samplers.tqdm
    originals = {name: getattr(two_stages, name) for name in loop_names}

    def report(index: int, step: int) -> None:
        passes = max(len(plan), index + 1)
        steps = plan[index] if index < len(plan) else None
        totals = [plan[i] if i < len(plan) else None for i in range(passes)]
        overall = None
        if all(isinstance(total, int) and total > 0 for total in totals):
            done = sum(totals[:index]) + min(step, totals[index])
            # A pass whose effective schedule differs from the plan re-bases
            # the total; never let that read as the render going backwards.
            overall = max(state["overall"], done / sum(totals))
            state["overall"] = overall
        label = TWO_STAGE_PASS_LABELS[index] if index < len(TWO_STAGE_PASS_LABELS) else f"Pass {index + 1}"
        emit_sampler_pass({"pass": index + 1, "passes": passes, "label": label,
                           "step": step, "steps": steps, "overall": overall})

    def wrap(original):
        def loop(*args, **kwargs):
            index = state["pass"]
            state["pass"] += 1
            try:
                effective = len(kwargs.get("sigmas")) - 1
            except TypeError:
                effective = None
            if isinstance(effective, int) and effective > 0:
                while len(plan) <= index:
                    plan.append(None)
                plan[index] = effective
            counted = {"bar": False}

            def counting_tqdm(*bar_args, **bar_kwargs):
                bar = original_tqdm(*bar_args, **bar_kwargs)
                # Only the pass's outer step bar counts; a nested helper bar
                # inside the same loop is passed through untouched.
                if counted["bar"]:
                    return bar
                counted["bar"] = True

                def steps():
                    done = 0
                    for item in bar:
                        yield item
                        # Resumed only once the loop asks for the next step,
                        # so the previous step's denoise has completed.
                        done += 1
                        report(index, done)
                return steps()

            report(index, 0)
            samplers.tqdm = counting_tqdm
            try:
                return original(*args, **kwargs)
            finally:
                samplers.tqdm = original_tqdm
        loop.__wrapped__ = original
        return loop

    for name, original in originals.items():
        setattr(two_stages, name, wrap(original))

    def restore():
        for name, original in originals.items():
            if getattr(getattr(two_stages, name, None), "__wrapped__", None) is original:
                setattr(two_stages, name, original)
        samplers.tqdm = original_tqdm

    return restore


def _run_with_two_stage_pass_progress(plan: list, render):
    restore = _install_two_stage_pass_progress(plan)
    try:
        return render()
    finally:
        restore()


def run_two_stage(args: argparse.Namespace, image: str | None = None, reference: str | None = None) -> str:
    """T2V/I2V path that honors CFG via the dgrauet two-stage pipeline."""
    TwoStagePipeline = _resolve_pipeline("TI2VidTwoStagesPipeline", "TwoStagePipeline")
    streaming_policy = configure_streaming_policy(args, TwoStagePipeline, "two-stage")
    optional_kwargs = _pipeline_optional_kwargs(
        TwoStagePipeline, "two-stage", streaming_policy
    )
    emit_status(f"Loading two-stage pipeline ({args.model})…")
    emit_stage(1, 0, 1, "Loading model")
    pipe = TwoStagePipeline(
        model_dir=args.model,
        dev_transformer=args.dev_transformer or "transformer-dev.safetensors",
        distilled_lora=args.distilled_lora or DISTILLED_LORA_LEGACY,
        distilled_lora_strength=args.lora_strength,
        **optional_kwargs,
        **_gemma_kwargs(args),
    )
    _prefer_distilled_lora(pipe, args.distilled_lora, args.require_adapter)
    _refuse_if_streaming_distilled_adapter_missing(pipe, streaming_policy["active"])
    _apply_user_loras(pipe, args.user_lora_specs)
    _configure_video_output(pipe, args)
    bind_output_fps(pipe, args.fps)
    emit_status("Loaded")
    emit_status("Generating with CFG…")
    # Speed-profile TeaCache. Probed against THIS pin's signature rather than
    # assumed, and reported as degraded when the kwarg isn't there — see
    # _two_stage_teacache_kwargs. {} on every non-profile render, so a quality
    # render calls generate_and_save with exactly the arguments it always did.
    teacache_kwargs = _two_stage_teacache_kwargs(pipe.generate_and_save, args)
    stage1_steps = args.steps if args.steps is not None else 30
    sampler_plan = two_stage_sampler_plan(stage1_steps, args.stage2_steps)
    def generate():
        return _run_with_ltx_stepwise_preview(pipe, args, lambda: _run_with_two_stage_pass_progress(
            sampler_plan, lambda: pipe.generate_and_save(
                prompt=args.prompt,
                output_path=args.output,
                height=args.height,
                width=args.width,
                num_frames=args.num_frames,
                seed=args.seed,
                stage1_steps=stage1_steps,
                stage2_steps=args.stage2_steps,
                cfg_scale=args.cfg_scale if args.cfg_scale is not None else 3.0,
                **teacache_kwargs,
                **_image_conditioning_kwargs(pipe.generate_and_save, image, args.image_strength,
                                             args.i2v_reference_mode),
                **_rate_kwargs(pipe.generate_and_save, args.fps),
            )))
    if reference is None:
        return generate()
    from ltx25_reference import reference_sheet_conditioning
    from ltx_runtime_lora import release_pipeline_adapters
    try:
        with reference_sheet_conditioning(
            pipe, adapter_path=args.ic_lora_path, reference_path=reference,
            strength=args.ic_strength,
            attention_strength=args.ic_attention_strength if args.ic_attention_strength is not None else 1.0,
            num_frames=args.num_frames, report=_lora_report(), status=emit_status,
            frame_rate=args.fps,
        ):
            return generate()
    finally:
        release_pipeline_adapters(pipe)


def run_distilled(args: argparse.Namespace) -> str:
    """Run a pre-distilled checkpoint without the dev transformer's CFG/LoRA pass."""
    DistilledPipeline = _resolve_pipeline("DistilledPipeline")
    streaming_policy = configure_streaming_policy(args, DistilledPipeline, "distilled")
    emit_status(f"Loading distilled pipeline ({args.model})…")
    emit_stage(1, 0, 1, "Loading model")
    pipe = DistilledPipeline(
        model_dir=args.model,
        **_pipeline_optional_kwargs(DistilledPipeline, "distilled", streaming_policy),
        **_gemma_kwargs(args),
    )
    _apply_user_loras(pipe, args.user_lora_specs)
    _configure_video_output(pipe, args)
    bind_output_fps(pipe, args.fps)
    emit_status("Loaded distilled model")
    image_kwargs = _image_conditioning_kwargs(
        pipe.generate_and_save, args.image, args.image_strength, args.i2v_reference_mode
    )
    return _run_with_ltx_stepwise_preview(pipe, args, lambda: pipe.generate_and_save(
        prompt=args.prompt,
        output_path=args.output,
        height=args.height,
        width=args.width,
        num_frames=args.num_frames,
        seed=args.seed,
        stage1_steps=8,
        stage2_steps=3,
        **image_kwargs,
        **_rate_kwargs(pipe.generate_and_save, args.fps),
    ))


def run_text(args: argparse.Namespace) -> str:
    if getattr(args, "distilled", False):
        return run_distilled(args)
    if args.cfg_scale is not None:
        return run_two_stage(args)
    OneStagePipeline = _resolve_pipeline("TI2VidOneStagePipeline", "TextToVideoPipeline")
    streaming_policy = configure_streaming_policy(args, OneStagePipeline, "one-stage")
    optional_kwargs = _pipeline_optional_kwargs(
        OneStagePipeline, "one-stage", streaming_policy
    )
    emit_status(f"Loading T2V pipeline ({args.model})…")
    emit_stage(1, 0, 1, "Loading model")
    pipe = OneStagePipeline(model_dir=args.model, **optional_kwargs, **_gemma_kwargs(args))
    _apply_user_loras(pipe, args.user_lora_specs)
    _configure_video_output(pipe, args)
    bind_output_fps(pipe, args.fps)
    emit_status("Loaded")
    emit_status("Generating T2V…")
    return _run_with_ltx_stepwise_preview(pipe, args, lambda: pipe.generate_and_save(
        **_one_stage_kwargs(args),
        **_rate_kwargs(pipe.generate_and_save, args.fps),
    ))


def run_image(args: argparse.Namespace) -> str:
    if not args.image:
        raise SystemExit("--image is required for image mode")
    # --image-strength is threaded into generate_and_save via
    # _image_conditioning_kwargs (per-pipe, since the new/old pins carry it
    # differently); both the two-stage and one-stage paths below pick it up.
    if args.cfg_scale is not None:
        return run_two_stage(args, image=args.image)
    OneStagePipeline = _resolve_pipeline("TI2VidOneStagePipeline", "ImageToVideoPipeline")
    streaming_policy = configure_streaming_policy(args, OneStagePipeline, "one-stage")
    optional_kwargs = _pipeline_optional_kwargs(
        OneStagePipeline, "one-stage", streaming_policy
    )
    emit_status(f"Loading I2V pipeline ({args.model})…")
    emit_stage(1, 0, 1, "Loading model")
    pipe = OneStagePipeline(model_dir=args.model, **optional_kwargs, **_gemma_kwargs(args))
    _apply_user_loras(pipe, args.user_lora_specs)
    _configure_video_output(pipe, args)
    bind_output_fps(pipe, args.fps)
    emit_status("Loaded")
    emit_status("Generating I2V…")
    image_kwargs = _image_conditioning_kwargs(
        pipe.generate_and_save, args.image, args.image_strength, args.i2v_reference_mode
    )
    return _run_with_ltx_stepwise_preview(pipe, args, lambda: pipe.generate_and_save(
        **_one_stage_kwargs(args, **image_kwargs),
        **_rate_kwargs(pipe.generate_and_save, args.fps),
    ))


def _resolve_keyframes(args: argparse.Namespace) -> tuple[list[str], list[int]]:
    """Decide between multi-keyframe (--keyframes-json) and legacy 2-keyframe.

    Multi-keyframe wins when --keyframes-json is non-empty. Validation is
    strict so agent bugs surface here before any GPU work.
    """
    last_pixel_frame = args.num_frames - 1
    if args.keyframes_json:
        try:
            raw = json.loads(args.keyframes_json)
        except json.JSONDecodeError as e:
            raise SystemExit(f"--keyframes-json is not valid JSON: {e}")
        if not isinstance(raw, list) or len(raw) < 2:
            raise SystemExit("--keyframes-json must be a list of length >= 2")
        images: list[str] = []
        indices: list[int] = []
        for i, kf in enumerate(raw):
            if not isinstance(kf, dict) or "path" not in kf or "index" not in kf:
                raise SystemExit(f"keyframe[{i}] must be an object with 'path' and 'index'")
            path = kf["path"]
            idx = kf["index"]
            if not isinstance(path, str) or not path:
                raise SystemExit(f"keyframe[{i}].path must be a non-empty string")
            if not isinstance(idx, int) or isinstance(idx, bool):
                raise SystemExit(f"keyframe[{i}].index must be an int")
            if not Path(path).exists():
                raise SystemExit(f"keyframe[{i}].path does not exist: {path}")
            if idx < 0 or idx > last_pixel_frame:
                raise SystemExit(
                    f"keyframe[{i}].index {idx} out of range [0, {last_pixel_frame}]"
                )
            if indices and idx <= indices[-1]:
                raise SystemExit(
                    f"keyframe indices must be strictly ascending; got {indices[-1]} then {idx}"
                )
            images.append(path)
            indices.append(idx)
        return images, indices
    if not args.image or not args.last_image:
        raise SystemExit(
            "fflf mode requires either --keyframes-json or both --image and --last-image"
        )
    return [args.image, args.last_image], [0, last_pixel_frame]


def run_fflf(args: argparse.Namespace) -> str:
    """Keyframe interpolation — N keyframes at arbitrary frame indices.

    Pixel frame indices map to LTX's latent grid; num_frames must be 8k+1
    (LTX latent boundary) — the panel UI enforces this via FRAME_OPTIONS.

    Two callers:
      - Legacy FFLF (--image start, --last-image end at [0, num_frames-1])
      - Multi-keyframe (--keyframes-json with N>=2 anchor points). Agent SDK
        uses this for character continuity, cross-shot anchoring, and
        compositional control.
    """
    if getattr(importlib.import_module("ltx_pipelines_mlx"), "KeyframeInterpolationPipeline", None) is None:
        return run_fflf_guided(args)
    KeyframeInterpolationPipeline = _resolve_pipeline("KeyframeInterpolationPipeline")
    keyframe_images, keyframe_indices = _resolve_keyframes(args)
    # Keyframe interpolation needs the dev (non-distilled) transformer +
    # the distilled LoRA fused on top for stage 2. Defaults match the file
    # names in dgrauet/ltx-2.3-mlx-q4 and dgrauet/ltx-2.3-mlx-q8 — caller
    # can override via --dev-transformer / --distilled-lora when a future
    # repo renames them.
    dev_transformer = args.dev_transformer or "transformer-dev.safetensors"
    distilled_lora = args.distilled_lora or DISTILLED_LORA_LEGACY
    streaming_policy = configure_streaming_policy(args, KeyframeInterpolationPipeline, "keyframe-interpolation")
    optional_kwargs = _pipeline_optional_kwargs(
        KeyframeInterpolationPipeline, "keyframe-interpolation", streaming_policy
    )
    emit_status(f"Loading Keyframe pipeline ({args.model}, dev+lora)…")
    emit_stage(1, 0, 1, "Loading model")
    pipe = KeyframeInterpolationPipeline(
        model_dir=args.model,
        dev_transformer=dev_transformer,
        distilled_lora=distilled_lora,
        distilled_lora_strength=args.lora_strength,
        **optional_kwargs,
        **_gemma_kwargs(args),
    )
    _prefer_distilled_lora(pipe, args.distilled_lora)
    _refuse_if_streaming_distilled_adapter_missing(pipe, streaming_policy["active"])
    _apply_user_loras(pipe, args.user_lora_specs)
    emit_status("Loaded")
    emit_status(f"Interpolating between {len(keyframe_images)} keyframes at indices {keyframe_indices}…")
    return _run_with_ltx_stepwise_preview(pipe, args, lambda: pipe.generate_and_save(
        prompt=args.prompt,
        output_path=args.output,
        keyframe_images=keyframe_images,
        keyframe_indices=keyframe_indices,
        height=args.height,
        width=args.width,
        num_frames=args.num_frames,
        seed=args.seed,
        stage1_steps=args.steps,
        stage2_steps=args.stage2_steps,
        cfg_scale=args.cfg_scale if args.cfg_scale is not None else 3.0,
        **_rate_kwargs(pipe.generate_and_save, args.fps),
    ))


def run_fflf_guided(args: argparse.Namespace) -> str:
    """Keyframe interpolation on a pin without KeyframeInterpolationPipeline.

    ltx-pipelines-mlx 0.18 (upstream v1.5.0, the LTX-2.5 pin since #20707)
    removed that pipeline. Its documented replacement is the guided two-stage
    pipeline with every keyframe bound as an image GUIDE at its pixel frame and
    `refine_audio=True` — the same dev + distilled-LoRA layout, so the adapter,
    streaming and LoRA handling below match `run_two_stage`. One behavior moves
    with upstream: an unset --steps now means the two-stage default of 30
    stage-1 steps where the keyframe pipeline defaulted to 20.
    """
    TwoStagePipeline = _resolve_pipeline("TI2VidTwoStagesPipeline")
    ImageConditioningInput = _import_image_conditioning_input()
    if ImageConditioningInput is None or not callable(getattr(ImageConditioningInput, "guide", None)) \
            or not _accepts_kwarg(TwoStagePipeline.generate_and_save, "images"):
        raise SystemExit(
            "This ltx-2-mlx pin has neither KeyframeInterpolationPipeline nor guide-bound "
            "image conditioning, so it cannot interpolate keyframes."
        )
    keyframe_images, keyframe_indices = _resolve_keyframes(args)
    streaming_policy = configure_streaming_policy(args, TwoStagePipeline, "keyframe-guided")
    optional_kwargs = _pipeline_optional_kwargs(TwoStagePipeline, "keyframe-guided", streaming_policy)
    emit_status(f"Loading two-stage keyframe pipeline ({args.model}, dev+lora)…")
    emit_stage(1, 0, 1, "Loading model")
    pipe = TwoStagePipeline(
        model_dir=args.model,
        dev_transformer=args.dev_transformer or "transformer-dev.safetensors",
        distilled_lora=args.distilled_lora or DISTILLED_LORA_LEGACY,
        distilled_lora_strength=args.lora_strength,
        **optional_kwargs,
        **_gemma_kwargs(args),
    )
    _prefer_distilled_lora(pipe, args.distilled_lora)
    _refuse_if_streaming_distilled_adapter_missing(pipe, streaming_policy["active"])
    _apply_user_loras(pipe, args.user_lora_specs)
    _configure_video_output(pipe, args)
    bind_output_fps(pipe, args.fps)
    emit_status("Loaded")
    emit_status(f"Interpolating between {len(keyframe_images)} keyframes at indices {keyframe_indices}…")
    images = [_image_conditioning_input(ImageConditioningInput, path, index, 1.0, binding="guide")
              for path, index in zip(keyframe_images, keyframe_indices)]
    refine_audio = {"refine_audio": True} if _accepts_kwarg(pipe.generate_and_save, "refine_audio") else {}
    return _run_with_ltx_stepwise_preview(pipe, args, lambda: pipe.generate_and_save(
        prompt=args.prompt,
        output_path=args.output,
        images=images,
        height=args.height,
        width=args.width,
        num_frames=args.num_frames,
        seed=args.seed,
        stage1_steps=args.steps,
        stage2_steps=args.stage2_steps,
        cfg_scale=args.cfg_scale if args.cfg_scale is not None else 3.0,
        **refine_audio,
        **_rate_kwargs(pipe.generate_and_save, args.fps),
    ))


def run_extend(args: argparse.Namespace) -> str:
    """Extend an existing video by N latent frames (1 latent ≈ 8 pixel frames).
    Conditions on the entire source video's latent — motion AND visual content
    flow into the new frames. Mirrors dgrauet's CLI `_cmd_extend` memory pattern:
    free DiT + text encoder before decode (otherwise OOMs at the VAE pass).
    """
    global _EXTEND_TC_CONFIG
    from ltx_core_mlx.utils.memory import aggressive_cleanup
    # v0.14.x: RetakePipeline.extend_from_video; pre-rename pins: ExtendPipeline.
    # New name first (the resolver contract) — and on the old pin RetakePipeline
    # lacks extend_from_video, so method-presence still selects ExtendPipeline.
    ExtendPipeline = _resolve_pipeline(
        "RetakePipeline", "ExtendPipeline", method="extend_from_video"
    )
    if not args.extend_from_video:
        raise SystemExit("--extend-from-video is required for extend mode")
    # RetakePipeline/ExtendPipeline has no streaming parameter at the pins this
    # bridge targets. configure_streaming_policy() still runs; the optional
    # constructor filter reports that drop for auto mode and rejects an explicit
    # --streaming-mode stream request before weights are constructed.
    streaming_policy = configure_streaming_policy(args, ExtendPipeline, "extend")
    optional_kwargs = _pipeline_optional_kwargs(ExtendPipeline, "extend", streaming_policy)
    emit_status(f"Loading Extend pipeline ({args.model})…")
    emit_stage(1, 0, 1, "Loading model")
    pipe = ExtendPipeline(
        model_dir=args.model,
        **optional_kwargs,
        **_gemma_kwargs(args),
    )
    _apply_user_loras(pipe, args.user_lora_specs)
    emit_status("Loaded")
    emit_status(f"Extending video {args.extend_direction} by {args.extend_frames} latent frames…")
    num_steps = args.steps if args.steps is not None else 30
    extend_teacache = not args.no_teacache and not _drop_refused_teacache(pipe)
    _EXTEND_TC_CONFIG = _teacache_config(extend_teacache, _EXTEND_TC_PATCH_OK, num_steps,
                                         args.teacache_thresh)
    if _EXTEND_TC_CONFIG["enable"]:
        emit_status(f"TeaCache active on extend (thresh={_teacache_thresh_label(args.teacache_thresh)})")
    try:
        video_latent, audio_latent = _run_with_ltx_stepwise_preview(pipe, args, lambda: pipe.extend_from_video(
            prompt=args.prompt,
            video_path=args.extend_from_video,
            extend_frames=args.extend_frames,
            direction=args.extend_direction,
            seed=args.seed,
            num_steps=num_steps,
            cfg_scale=args.cfg_scale if args.cfg_scale is not None else 3.0,
        ))
    finally:
        _EXTEND_TC_CONFIG = None
    # Mirror cli._decode_and_save: drop the DiT + text encoder before the VAE
    # decode — otherwise full-res decode + the still-resident transformer OOMs
    # the unified-memory budget. Then load_decoders() pulls the VAE back in
    # on demand.
    if pipe.low_memory:
        pipe.dit = None
        pipe.text_encoder = None
        pipe.feature_extractor = None
        pipe._loaded = False
        aggressive_cleanup()
    # The full-res VAE decode below is this mode's largest allocation, and the
    # cleanup above releases the allocator limit along with the buffers when it
    # runs — so reassert the ceiling before the decoders come back in.
    reassert_mlx_cache_policy()
    pipe._load_decoders()
    bind_output_fps(pipe, args.fps)
    return pipe._decode_and_save_video(video_latent, audio_latent, args.output)


# Trailing silence added past the clip, so the audio VAE always has more source
# than the `num_frames / fps * 25` tokens the pipeline slices and positions.
A2V_AUDIO_TAIL_PAD_SEC = 0.25


def a2v_audio_covering_clip(audio_path: str, start_sec: float, num_frames: int, fps: float,
                            out_dir: str) -> tuple[str, float, str | None]:
    """Return (audio path, start offset, temp path to delete) whose audio covers the clip.

    A2VidPipelineTwoStage reads at most `num_frames / fps` seconds, encodes it,
    and slices `round(num_frames / fps * 25)` audio tokens while sizing RoPE
    positions for exactly that count. Audio that ends at (or a frame before)
    the clip's end encodes to fewer tokens, and the render dies in
    `apply_rope_split` with a broadcast error. A Music Video window is cut to
    `(num_frames - 1) / fps` (the federated wire contract), so it is always a
    frame short. Re-cut it from `start_sec` and pad with silence to the clip
    plus `A2V_AUDIO_TAIL_PAD_SEC`; the pipeline discards tokens past the clip.
    Without ffmpeg the original audio is returned unchanged.
    """
    import shutil
    import subprocess
    import tempfile
    if not shutil.which("ffmpeg"):
        emit_status("ffmpeg not on PATH — passing a2v audio unpadded")
        return audio_path, start_sec, None
    cover_sec = num_frames / fps + A2V_AUDIO_TAIL_PAD_SEC
    fd, padded = tempfile.mkstemp(prefix="a2v-audio-", suffix=".wav", dir=out_dir)
    os.close(fd)
    proc = subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-ss", f"{max(0.0, start_sec):.6f}", "-i", audio_path, "-vn",
         "-af", f"apad=whole_dur={cover_sec:.6f}", "-t", f"{cover_sec:.6f}",
         "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", padded],
        check=False,
    )
    if proc.returncode != 0 or Path(padded).stat().st_size == 0:
        Path(padded).unlink(missing_ok=True)
        emit_status(f"a2v audio padding failed (exit {proc.returncode}); passing audio unpadded")
        return audio_path, start_sec, None
    return padded, 0.0, padded


def run_a2v(args: argparse.Namespace) -> str:
    """Audio-to-video — generate a clip whose motion + audio track sync to an
    input WAV/MP3. Two-stage pipeline (dev model + CFG at half-res, then
    distilled-LoRA refine at full-res), so it shares the same dev_transformer +
    distilled_lora layout as fflf — a fully-distilled-only repo will fail
    here for the same reason it fails for fflf.

    The pipeline always emits A/V; --no-audio re-muxes after to drop audio,
    but doing that for a2v is unusual (the audio is the conditioning input).
    --image is optional: when provided, conditions the FIRST frame the same
    way ImageToVideoPipeline does, so motion + audio sync to a chosen still.
    """
    global _A2V_TC_CONFIG, _A2V_FREEZE_STAGE2_AUDIO
    AudioToVideoPipeline = _resolve_pipeline("A2VidPipelineTwoStage", "AudioToVideoPipeline")
    if not args.audio:
        raise SystemExit("--audio is required for a2v mode")
    from ltx_runtime_lora import release_pipeline_adapters, validate_stage_strengths
    strengths = validate_stage_strengths(getattr(args, "a2v_lora_stage_strengths", None))
    if strengths != (1.0, 1.0):
        if not args.user_lora_specs:
            raise ValueError("A2V stage strengths require at least one selected user LoRA")
        from ltx_a2v_lora_probe import require_a2v_stage_capability
        require_a2v_stage_capability(AudioToVideoPipeline)
    streaming_policy = configure_streaming_policy(args, AudioToVideoPipeline, "a2v")
    optional_kwargs = _pipeline_optional_kwargs(
        AudioToVideoPipeline, "a2v", streaming_policy
    )
    emit_status(f"Loading A2V pipeline ({args.model})…")
    emit_stage(1, 0, 1, "Loading model")
    pipe = AudioToVideoPipeline(model_dir=args.model, **optional_kwargs, **_gemma_kwargs(args))
    padded_audio = None
    restore_image_rate = lambda: None
    restore_adapters = lambda: None
    try:
        _prefer_distilled_lora(pipe, args.distilled_lora)
        _refuse_if_streaming_distilled_adapter_missing(pipe, streaming_policy["active"])
        restore_adapters = _install_adapters(pipe, args.user_lora_specs, user_stage_strengths=strengths)
        emit_status("Loaded")
        emit_status(f"Generating A2V from {Path(args.audio).name}…")
        stage1_steps = args.steps if args.steps is not None else 30
        a2v_teacache = not args.no_teacache and not _drop_refused_teacache(pipe)
        _A2V_TC_CONFIG = _teacache_config(a2v_teacache, _A2V_TC_PATCH_OK, stage1_steps,
                                          args.teacache_thresh)
        if _A2V_TC_CONFIG["enable"]:
            emit_status(f"TeaCache active on A2V Stage 1 (thresh={_teacache_thresh_label(args.teacache_thresh)})")
        audio_path, audio_start, padded_audio = a2v_audio_covering_clip(
            args.audio, args.audio_start, args.num_frames, args.fps, str(Path(args.output).parent))
        restore_image_rate = _patch_a2v_image_conditioning_rate(args.fps)
        _A2V_FREEZE_STAGE2_AUDIO = _A2V_FREEZE_PATCH_OK
        if _A2V_FREEZE_PATCH_OK:
            emit_status("Holding the supplied audio fixed through the refine pass")
        return _run_with_ltx_stepwise_preview(pipe, args, lambda: pipe.generate_and_save(
            prompt=args.prompt,
            output_path=args.output,
            audio_path=audio_path,
            image=args.image,
            height=args.height,
            width=args.width,
            num_frames=args.num_frames,
            seed=args.seed,
            stage1_steps=stage1_steps,
            stage2_steps=args.stage2_steps,
            cfg_scale=args.cfg_scale if args.cfg_scale is not None else 3.0,
            audio_start_time=audio_start,
            **_rate_kwargs(pipe.generate_and_save, args.fps),
        ))
    finally:
        restore_adapters()
        release_pipeline_adapters(pipe)
        restore_image_rate()
        _A2V_TC_CONFIG = None
        _A2V_FREEZE_STAGE2_AUDIO = False
        if padded_audio:
            Path(padded_audio).unlink(missing_ok=True)


def run_ic_lora(args: argparse.Namespace) -> str:
    """IC-LoRA reference-conditioned generation (control / ingredients / colorize).

    ICLoraPipeline is a two-stage distilled pipeline whose Stage 1 fuses an
    IC-LoRA and appends the reference clip(s) as VideoConditionByReferenceLatent
    tokens; Stage 2 reloads a clean transformer and refines at 2x. The flavor
    2.3 modes use ICLoraPipeline; ingredients-25 uses the guided dev pipeline
    so the adapter matches the 2.5 model on which it was trained.

    Notes:
      - `--ic-lora-path` may be a local .safetensors OR an HF repo id; the
        pipeline's own _resolve_lora_path handles the download. PortOS normally
        pre-fetches the weight through its HF-cache surface so the pull shows up
        with progress instead of stalling silently mid-render.
      - `reference_downscale_factor` is read off the LoRA's safetensors metadata
        by the pipeline (Union-Control ships 2, halving the reference clip), and
        it requires height/width divisible by that factor. A mismatch raises
        inside the pipeline; we surface the resolution rule in the error so the
        user knows to nudge the dimensions rather than the reference.
      - User LoRAs stack ON TOP of the IC-LoRA rather than replacing it: the
        IC-LoRA rides `lora_paths` (attached before Stage 1 only) while user
        LoRAs attach on every transformer load, so an Ingredients x Character
        stack composes and the clean Stage-2 reload keeps the user adapters
        but not the IC one. Both apply at inference time on a quantized pack
        rather than being merged and re-quantized (#12262).
      - Ingredients is MULTI-reference (2-8) and conditions on stills, but the
        reference channel is a video encoder end-to-end: iclora_utils probes each
        reference with ffprobe and feeds it to the video VAE, whose reshape needs
        a (1 + 8k)-frame input. PortOS therefore materializes each still into a
        tiny 9-frame constant clip before invoking this helper, so `--ic-reference`
        is uniformly a video path regardless of the weight's reference kind.
    """
    ic_mode = args.ic_mode or "control"
    if not args.ic_lora_path:
        raise SystemExit("--ic-lora-path is required for ic mode")
    references = list(args.ic_reference or [])
    # Bounds come from the caller (PortOS' icLoraWeights registry owns them) so
    # this helper never carries a second table that can drift. Enforced anyway:
    # a weight fed the wrong reference count produces plausible-looking garbage
    # rather than an error, so a direct/script caller needs the guard too.
    lo, hi = args.ic_min_references, args.ic_max_references
    if lo is None or hi is None:
        raise SystemExit(
            "--ic-min-references and --ic-max-references are both required for ic mode "
            "(they carry the fused weight's reference contract; guessing them would let a "
            "wrong reference count render plausible-looking garbage)"
        )
    if lo < 1 or hi < lo:
        raise SystemExit(
            f"--ic-min-references/--ic-max-references must satisfy 1 <= min <= max; got {lo}/{hi}"
        )
    if not (lo <= len(references) <= hi):
        expected = f"exactly {lo}" if lo == hi else f"{lo}-{hi}"
        raise SystemExit(
            f"--ic-mode {ic_mode} needs {expected} --ic-reference clip(s); got {len(references)}"
        )
    for ref in references:
        if not Path(ref).exists():
            raise SystemExit(f"--ic-reference does not exist: {ref}")
    if args.ic_attention_strength is not None and not (0.0 <= args.ic_attention_strength <= 1.0):
        raise SystemExit("--ic-attention-strength must be between 0.0 and 1.0")

    if ic_mode == "ingredients-25":
        if len(references) != 1:
            raise SystemExit("LTX 2.5 Ingredients requires one prepared composite reference sheet")
        if args.ic_skip_stage_2:
            raise SystemExit("LTX 2.5 Ingredients does not support skipping stage 2")
        return run_two_stage(args, image=args.image, reference=references[0])

    ICLoraPipeline = _resolve_pipeline("ICLoraPipeline")

    streaming_policy = configure_streaming_policy(args, ICLoraPipeline, "ic-lora")
    optional_kwargs = _pipeline_optional_kwargs(
        ICLoraPipeline, "ic-lora", streaming_policy
    )
    emit_status(f"Loading IC-LoRA pipeline ({args.model}, {ic_mode})…")
    emit_stage(1, 0, 1, "Loading model")
    pipe = ICLoraPipeline(
        model_dir=args.model,
        # Fusion strength 1.0 — the IC-LoRA is the mode, not a stylistic dial, so
        # PortOS exposes no knob for it (the user-facing dial is --ic-strength,
        # which weights the reference conditioning). Upstream's CLI defaults the
        # same way.
        lora_paths=[(args.ic_lora_path, 1.0)],
        **optional_kwargs,
        **_gemma_kwargs(args),
    )
    # `lora_paths` stays populated: the constructor reads the reference
    # downscale factor from it, and the installed _fuse_loras attaches it.
    _install_adapters(pipe, args.user_lora_specs, ic=True)
    bind_output_fps(pipe, args.fps)
    emit_status("Loaded")
    ref_names = ", ".join(Path(r).name for r in references)
    emit_status(f"Generating IC-LoRA {ic_mode} from {ref_names} (strength {args.ic_strength:g})…")
    kwargs: dict = dict(
        prompt=args.prompt,
        output_path=args.output,
        video_conditioning=[(ref, args.ic_strength) for ref in references],
        height=args.height,
        width=args.width,
        num_frames=args.num_frames,
        seed=args.seed,
        stage1_steps=args.steps,
        stage2_steps=args.stage2_steps,
        skip_stage_2=args.ic_skip_stage_2,
        **_rate_kwargs(pipe.generate_and_save, args.fps),
    )
    if args.ic_attention_strength is not None:
        kwargs["conditioning_attention_strength"] = args.ic_attention_strength
    from ltx_runtime_lora import release_pipeline_adapters
    try:
        return _run_with_ltx_stepwise_preview(pipe, args, lambda: pipe.generate_and_save(**kwargs))
    finally:
        release_pipeline_adapters(pipe)


def maybe_strip_audio(output_path: str) -> None:
    """Remux the output without the audio stream when --no-audio is set.

    Caller already wrote `<output_path>` containing both video + audio; we
    swap it for a video-only mp4 in place. ffmpeg's `-an` drops the audio
    stream, `-c:v copy` skips re-encoding so this is fast and lossless.
    """
    import shutil
    import subprocess
    import tempfile
    if not Path(output_path).exists():
        return
    if not shutil.which("ffmpeg"):
        emit_status("ffmpeg not on PATH — leaving audio in output despite --no-audio")
        return
    fd, tmp = tempfile.mkstemp(suffix=".mp4", dir=os.path.dirname(output_path))
    os.close(fd)
    try:
        proc = subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", output_path, "-c:v", "copy", "-an", tmp],
            check=False,
        )
        if proc.returncode == 0 and Path(tmp).stat().st_size > 0:
            os.replace(tmp, output_path)
            emit_status("Stripped audio (--no-audio)")
        else:
            os.unlink(tmp)
            emit_status(f"ffmpeg audio-strip failed (exit {proc.returncode}); keeping A/V")
    except OSError as e:
        emit_status(f"ffmpeg audio-strip skipped: {e}")


# MLX keeps freed Metal buffers in an allocator cache so the next allocation of
# that size is free. Left uncapped, that cache competes with the LIVE tensors of
# a long video render: a 22B DiT plus a decode pass can push the machine into
# swap (or a Metal OOM abort) purely because the allocator is still holding
# buffers this render no longer needs. Capping it costs a little allocation
# throughput and buys headroom, so PortOS derives a conservative ceiling from
# physical memory and reasserts it before every render.
#
# The ceiling is a fixed fraction of physical memory clamped at both ends: the
# floor keeps a small machine from thrashing against a near-zero cache, the cap
# keeps a very large machine from parking tens of GB in the allocator "just in
# case". 1/8 of RAM lands at 2 GB on a 16 GB box, 8 GB on a 64 GB box, and hits
# the cap at 96 GB.
MLX_CACHE_FRACTION = 0.125
MLX_CACHE_FLOOR_MB = 1024
MLX_CACHE_CEILING_MB = 12288
MLX_CACHE_LIMIT_ENV = "PORTOS_MLX_CACHE_LIMIT_MB"

_MLX_CACHE_POLICY: dict = {}


def derive_mlx_cache_limit_mb(physical_bytes) -> int | None:
    """Conservative allocator-cache ceiling in MB for a machine that size.

    Pure — no MLX, no environment, no I/O. Returns None when the caller could
    not determine physical memory; resolve_mlx_cache_policy turns that into "no
    policy" rather than a guess.
    """
    if isinstance(physical_bytes, bool) or not isinstance(physical_bytes, (int, float)):
        return None
    if physical_bytes <= 0:
        return None
    derived = int(physical_bytes * MLX_CACHE_FRACTION) // (1024 * 1024)
    return max(MLX_CACHE_FLOOR_MB, min(MLX_CACHE_CEILING_MB, derived))


def validate_mlx_cache_limit_mb(raw, source: str) -> int | None:
    """Parse an explicit cache-limit override in MB; None when unset.

    An override REPLACES the derived ceiling rather than being clamped into it —
    a caller naming a number knows this machine better than a blanket fraction
    does — so validation only rejects values that cannot mean anything. A bad
    value is fatal rather than ignored: falling back to the derived ceiling
    would report a policy the caller never asked for.
    """
    if raw is None or raw == "":
        return None
    try:
        limit = int(str(raw).strip())
    except ValueError:
        limit = 0
    if limit < 1:
        raise SystemExit(f"{source} must be a positive whole number of MB; got {raw!r}.")
    return limit


def physical_memory_bytes() -> int | None:
    """Total physical RAM in bytes, or None where the platform will not say.

    Windows has no ``os.sysconf``; the helper is import-safe there and simply
    reports "unknown", which is also what the LTX runtime itself is on that OS.
    """
    sysconf = getattr(os, "sysconf", None)
    names = getattr(os, "sysconf_names", {})
    if sysconf is None or "SC_PHYS_PAGES" not in names or "SC_PAGE_SIZE" not in names:
        return None
    try:
        total = sysconf("SC_PHYS_PAGES") * sysconf("SC_PAGE_SIZE")
    except (OSError, ValueError):  # pragma: no cover - platform dependent
        return None
    return total if total > 0 else None


def resolve_mlx_cache_policy(physical_bytes, override_raw=None, env_raw=None) -> dict:
    """Effective cache policy as ``{"limitMb": int | None, "source": str}``.

    Precedence: an explicit flag beats the ambient
    environment, which beats the ceiling derived from physical memory. A machine
    whose memory could not be read gets ``limitMb: None`` and MLX's own default
    stands — a blind floor would throttle a large box exactly as readily as it
    would protect a small one.
    """
    override = validate_mlx_cache_limit_mb(override_raw, "--mlx-cache-limit-mb")
    if override is not None:
        return {"limitMb": override, "source": "flag"}
    ambient = validate_mlx_cache_limit_mb(env_raw, MLX_CACHE_LIMIT_ENV)
    if ambient is not None:
        return {"limitMb": ambient, "source": "env"}
    derived = derive_mlx_cache_limit_mb(physical_bytes)
    if derived is None:
        return {"limitMb": None, "source": "unknown-memory"}
    return {"limitMb": derived, "source": "derived"}


def _mlx_cache_limit_setter():
    """The installed MLX's cache-limit entry point, or None when it has none.

    Probed rather than assumed, the same shape as _resolve_pipeline: the API
    moved from ``mx.metal.set_cache_limit`` to ``mx.set_cache_limit`` and the
    legacy spelling is deprecated on new wheels, while installs upgrade on their
    own schedule. New name first, legacy second.
    """
    try:
        import mlx.core as mx
    except Exception:
        return None
    setter = getattr(mx, "set_cache_limit", None)
    if callable(setter):
        return setter
    setter = getattr(getattr(mx, "metal", None), "set_cache_limit", None)
    return setter if callable(setter) else None


def apply_mlx_cache_policy(policy: dict, announce: bool = False) -> bool:
    """Push `policy` at the installed MLX. True when the limit actually took.

    Called before pipeline construction and again before every render: loading
    weights (and some pins' own setup) resets the allocator limit, so a
    once-at-startup cap quietly stops holding partway through a long job. Only
    the startup call announces — a per-render status line would be noise.
    """
    limit_mb = (policy or {}).get("limitMb")
    if limit_mb is None:
        if announce:
            emit_status("MLX allocator cache left at its default — physical memory unknown")
        return False
    setter = _mlx_cache_limit_setter()
    if setter is None:
        if announce:
            emit_status("Installed MLX exposes no cache-limit API — allocator cache left at its default")
        return False
    try:
        setter(limit_mb * 1024 * 1024)
    except Exception as err:
        if announce:
            emit_status(f"MLX allocator cache could not be capped ({err}) — left at its default")
        return False
    if announce:
        emit_status(f"MLX allocator cache capped at {limit_mb} MB ({policy.get('source')})")
    return True


def reassert_mlx_cache_policy() -> bool:
    """Re-apply this run's cache ceiling. Silent — startup already announced it.

    Called at every boundary where the allocator limit can have been reset since
    it was installed: before each render, and before the extend decode (which
    frees the DiT behind an aggressive_cleanup() and pulls the VAE back in, the
    single largest allocation of that mode). What a pipeline does INSIDE one call
    — a stage-2 transformer reload — is out of this wrapper's reach; the cap
    simply resumes at the next boundary.

    When block streaming (#6499) is active for this render, the pipeline's own
    construction already zeroed the allocator cache (BasePipeline.__init__ sets
    it before any module loads) — reasserting the physical-memory-derived
    ceiling here would silently undo that zero-cache policy at the very next
    boundary, defeating the reason streaming was requested. Keep it pinned at
    zero for a streaming render instead of falling back to the resident ceiling.
    """
    if _STREAMING_POLICY.get("active"):
        return apply_mlx_cache_policy({"limitMb": 0, "source": "streaming"})
    return apply_mlx_cache_policy(_MLX_CACHE_POLICY)


def configure_mlx_cache(args: argparse.Namespace) -> dict:
    """Resolve this run's allocator-cache ceiling and install it. Returns the policy.

    Called once before any pipeline is constructed — the first weight load is
    already large enough to strand buffers in the cache for the rest of the run.
    _run_with_ltx_stepwise_preview reasserts the same policy per render.
    """
    global _MLX_CACHE_POLICY
    _MLX_CACHE_POLICY = resolve_mlx_cache_policy(
        physical_memory_bytes(),
        args.mlx_cache_limit_mb,
        os.environ.get(MLX_CACHE_LIMIT_ENV),
    )
    apply_mlx_cache_policy(_MLX_CACHE_POLICY, announce=True)
    return _MLX_CACHE_POLICY


# --------------------------------------------------------------------------
# Block streaming (#6499) — mmaps the transformer's safetensors and streams
# blocks in per-forward instead of materializing all 48 in unified memory
# (ltx-2-mlx's `low_ram_streaming` pipeline constructor kwarg; adopted
# clean-room from Phosphene commits 3f63e773 + e12fc6a1). Cuts transformer
# peak RSS from ~10-12 GB (q8) / ~22 GB (bf16) to well under 1 GB, at the
# cost of ~48 extra Metal sync points per forward.
#
# Whether a given render MODE's pinned pipeline constructor even exposes the
# parameter is answered by _accepts_kwarg against the ACTUAL resolved class —
# never assumed from the mode name — because RetakePipeline (extend mode) has
# none at the pins this bridge targets while every other mode's pipeline does.
# --------------------------------------------------------------------------

STREAMING_MODE_CHOICES = ("auto", "resident", "stream")

# 'auto' streams on a machine at or below this much physical RAM, and stays
# resident above it (or when physical memory can't be read). Block streaming
# adds real per-forward overhead, so it is only worth the cost automatically
# on a box tight enough that a ~10-12x smaller transformer footprint matters.
STREAMING_AUTO_RAM_CEILING_BYTES = 24 * 1024 ** 3  # 24 GiB

_STREAMING_POLICY: dict = {}
_STREAMING_PIPELINE_LABEL: str | None = None


def resolve_streaming_policy(requested_mode: str, physical_bytes, pipeline_supports_streaming: bool) -> dict:
    """Effective per-pipeline block-streaming policy. Pure — no MLX, no I/O.

    Mirrors resolve_mlx_cache_policy's shape: an explicit request either wins
    or is reported as refused, 'auto' derives from what THIS pipeline's
    pinned constructor exposes and how much physical RAM this machine has.
    Never raises — configure_streaming_policy decides whether an explicit
    'stream' request this pipeline cannot honor should exit the process.

    Returns ``{"requestedMode": str, "active": bool, "supports": bool,
    "reason": str | None}``. `reason` explains every case where `active` is
    not simply "the caller asked for it": the pipeline lacks the parameter,
    physical memory could not be read, or this machine sits above the auto
    ceiling.
    """
    if requested_mode == "resident":
        return {"requestedMode": "resident", "active": False, "supports": pipeline_supports_streaming, "reason": None}
    if not pipeline_supports_streaming:
        return {
            "requestedMode": requested_mode, "active": False, "supports": False,
            "reason": "the selected pipeline's pinned constructor has no streaming parameter",
        }
    if requested_mode == "stream":
        return {"requestedMode": "stream", "active": True, "supports": True, "reason": None}
    # auto
    if physical_bytes is None:
        return {
            "requestedMode": "auto", "active": False, "supports": True,
            "reason": "physical memory unknown — remaining resident",
        }
    if physical_bytes <= STREAMING_AUTO_RAM_CEILING_BYTES:
        return {"requestedMode": "auto", "active": True, "supports": True, "reason": None}
    ceiling_gib = STREAMING_AUTO_RAM_CEILING_BYTES // (1024 ** 3)
    return {
        "requestedMode": "auto", "active": False, "supports": True,
        "reason": f"physical memory is above the {ceiling_gib} GiB auto-stream ceiling",
    }


def configure_streaming_policy(args: argparse.Namespace, pipeline_cls, pipeline_label: str) -> dict:
    """Resolve + install this render's streaming policy for `pipeline_cls`.

    Called once per run_* right where the pipeline class was picked — support
    depends on which class the mode routed to. Inspects the ACTUAL resolved
    constructor via _accepts_kwarg rather than assuming from the mode name, so
    an older pin that predates `low_ram_streaming` degrades the same way a
    newer one without it would.

    An explicit `--streaming-mode stream` the pipeline cannot honor exits
    HERE, before any weights load — never silently downgrading to a resident
    render and reporting a memory ceiling this run did not keep.
    """
    global _STREAMING_POLICY, _STREAMING_PIPELINE_LABEL
    supports = _accepts_kwarg(pipeline_cls.__init__, "low_ram_streaming")
    policy = resolve_streaming_policy(args.streaming_mode, physical_memory_bytes(), supports)
    if args.streaming_mode == "stream" and not policy["active"]:
        raise SystemExit(
            f"--streaming-mode stream was requested but the {pipeline_label} pipeline "
            f"cannot honor it at this pin ({policy['reason']}). Refusing before loading "
            "weights rather than silently rendering resident and claiming a memory "
            "ceiling this run did not keep."
        )
    configure_prompt_encode_policy(policy["active"])
    _STREAMING_POLICY = policy
    _STREAMING_PIPELINE_LABEL = pipeline_label
    if policy["active"]:
        emit_status("Block streaming enabled — transformer blocks stream from disk")
    elif policy["reason"] and policy["supports"] and args.streaming_mode != "resident":
        emit_status(f"Block streaming not used: {policy['reason']}")
    return policy


def _refuse_if_streaming_distilled_adapter_missing(pipe, active: bool) -> None:
    """Preflight the streaming Stage 1 -> 2 distilled-adapter swap.

    ``TI2VidTwoStagesPipeline._swap_to_distilled_streamer`` (the streaming
    variant of the Stage 1 -> Stage 2 transition used by two-stage/fflf/a2v)
    only discovers a missing file when it RUNS — after Stage 1 has already
    denoised, the exact "costly render" this guard exists to avoid (#6499
    acceptance: reject an unsupported LoRA-adapter combination before a
    costly render). At the default LoRA strength it needs a pre-fused
    ``transformer-distilled*.safetensors``; at any other strength it needs
    the distilled LoRA safetensors itself. Callers pass the pipe AFTER
    `_prefer_distilled_lora` has set `pipe._distilled_lora`, so this reads the
    adapter this render will actually try to use.
    """
    if not active:
        return
    model_dir = Path(pipe.model_dir)
    strength = getattr(pipe, "_distilled_lora_strength", 1.0)
    if abs(strength - 1.0) <= 1e-6:
        if not list(model_dir.glob("transformer-distilled*.safetensors")):
            raise SystemExit(
                f"Block streaming needs a pre-fused transformer-distilled*.safetensors in "
                f"{model_dir} at the default LoRA strength, and none was found. Refusing "
                "before Stage 1 renders rather than failing at the Stage 1->2 swap."
            )
        return
    lora_path = model_dir / pipe._distilled_lora
    if not lora_path.exists():
        raise SystemExit(
            f"Block streaming needs {lora_path} for the Stage 1->2 swap at LoRA strength "
            f"{strength:g}, and it was not found. Refusing before Stage 1 renders."
        )


def report_streaming_policy() -> None:
    """Emit the STREAMPOLICY: report PortOS persists onto the render record.

    Called once after the render completes (main()). No-op for a process that
    never reached configure_streaming_policy — nothing to report; a resident
    render behaves exactly as it did before this setting existed. Includes
    peak MLX memory when streaming was active: the number a smaller-hardware
    claim should be backed by, not an assumption about what streaming saves
    (#6499 acceptance: "a representative small-memory smoke render must
    report peak memory and successful output before claiming expanded
    hardware support").
    """
    if not _STREAMING_POLICY:
        return
    report = {"pipeline": _STREAMING_PIPELINE_LABEL, **_STREAMING_POLICY,
              "encodePolicy": dict(_PROMPT_ENCODE_POLICY)}
    if _PROMPT_ENCODE_POLICY["mode"] == "split" and not _PROMPT_ENCODE_POLICY["calls"]:
        raise RuntimeError("Split prompt encoding was configured but no prompt reached the adapter")
    if _STREAMING_POLICY.get("active"):
        try:
            import mlx.core as mx
            report["peakMb"] = round(mx.get_peak_memory() / (1024 * 1024))
        except Exception:
            pass
    print(f"STREAMPOLICY:{json.dumps(report)}", file=sys.stderr, flush=True)


def main() -> NoReturn:
    args = parse_args()
    validate_text_encoder_args(args)
    validate_reference_mode_args(args)
    if args.distilled and (args.mode not in ("text", "image") or bool(args.image) != (args.mode == "image")
                           or args.last_image or args.keyframes_json or args.extend_from_video or args.audio
                           or args.negative_prompt):
        raise SystemExit("The pre-distilled pipeline supports text-to-video or a single first-frame image, without negative prompts or extra conditioning.")
    # One-line runtime fingerprint at startup — captured by PortOS onto the
    # render record so garbled output can be tied to a specific ltx/mlx stack.
    emit_runtime_fingerprint("ltx2", ["ltx_pipelines_mlx", "ltx_core_mlx", "mlx", "mlx_metal"])
    Path(args.output).parent.mkdir(parents=True, exist_ok=True)
    refuse_retired_ltx25_pack(args.model)
    # Substituted LTX-2.5 prompt conditioner (#4320). Installed BEFORE any
    # runner builds its pipeline, so every mode picks it up from the class.
    if args.text_encoder_file:
        # Bare phase marker plus a separate STATUS line: the SSE parser reads
        # field 2 of a STAGE frame as `step`/`heartbeat`, so the encoder id
        # cannot ride along in the marker itself.
        print("STAGE:swap-text-encoder", file=sys.stderr, flush=True)
        emit_status(f"Conditioning with the {args.text_encoder_id} text encoder")
        install_ltx25_unified_weight_filter()
        install_ltx25_encoder_override(build_ltx25_encoder_shim(
            Path(args.text_encoder_shim_root),
            args.text_encoder_id,
            [Path(f) for f in args.text_encoder_file],
            parse_text_encoder_config_overrides(args.text_encoder_config_json),
        ))
    # Parse user LoRAs once up-front (strict validation surfaces bad input
    # before any model load). Each run_* installs them on its pipeline.
    from ltx_runtime_lora import validate_stage_strengths
    args.a2v_lora_stage_strengths = validate_stage_strengths(args.a2v_lora_stage_strengths)
    if args.a2v_lora_stage_strengths != (1.0, 1.0) and args.mode != "a2v":
        raise SystemExit("A2V LoRA stage strengths apply only to a2v mode")
    args.user_lora_specs = parse_user_loras(args.user_loras)
    configure_negative_prompt(args.negative_prompt)
    install_prompt_encode_markers()
    configure_mlx_cache(args)
    configure_compute_dtype(args)
    # Frame-one anchor contract (#5422). Runs before any pipeline is built so a
    # pin that cannot hold the anchor through an ancestral denoise refuses in a
    # second rather than after a full model load.
    enforce_i2v_anchor_invariant(args)

    runners = {
        "text": run_text,
        "image": run_image,
        "fflf": run_fflf,
        "extend": run_extend,
        "a2v": run_a2v,
        "ic": run_ic_lora,
    }
    if args.video_decoder == "diffusion" and not (
        args.mode in ("text", "image") or (args.mode == "ic" and args.ic_mode == "ingredients-25")
    ):
        raise SystemExit("Diffusion decoding is not supported for this render mode.")
    runner = run_distilled if args.distilled else runners[args.mode]
    # Opens the speed-profile report (no-op without --speed-profile); the
    # runner fills in which levers applied, and the reconcile below catches the
    # case where the chosen pipeline path never reached the lever at all — e.g.
    # a caller that omitted --cfg-scale, so `text` took the one-stage pipeline
    # that has no Stage-1 TeaCache to enable. Reported as degraded rather than
    # left silently absent, which would read back as "the profile applied".
    speed_profile_begin(args)
    saved_path = runner(args)
    # Block-streaming report (#6499) — after the render so a captured peak
    # memory reading covers the whole render (denoise + decode), not just
    # pipeline construction. No-op for a process whose mode never resolved a
    # streaming policy.
    report_streaming_policy()
    report_lora_strategy()
    if args.teacache and not _SPEED_PROFILE_REPORT.get("teacache") \
            and "teacache" not in _SPEED_PROFILE_REPORT.get("degraded", []):
        speed_profile_degrade(
            "teacache",
            f"TeaCache was requested but the {args.mode} render did not route through a "
            "pipeline that supports it — rendering without cache acceleration.",
        )
    speed_profile_emit()
    if args.no_audio and not getattr(args, "native_silent_video", False):
        maybe_strip_audio(saved_path)

    # Final JSON line on stdout — matches the contract mlx_video.generate_av
    # provides, so videoGen/local.js can pick up `result.video_path` from
    # job.resultJson without a separate parser branch per runtime.
    # flush=True ensures the JSON line reaches Node before os._exit skips
    # CPython teardown (see module docstring for why we avoid normal return).
    print(json.dumps({"video_path": saved_path}), flush=True)
    os._exit(0)


if __name__ == "__main__":
    main()
