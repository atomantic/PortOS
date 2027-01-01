#!/usr/bin/env python3
"""
PortOS FLUX.2-klein runner.

Spawned by `server/services/imageGen/local.js` when the active model has
`runner: 'flux2'` in `data/media-models.json`. Mirrors `mflux-generate`'s
CLI surface so the dispatcher only needs to swap the binary path; all the
progress / metadata / stepwise / cancel plumbing on the JS side stays the
same.

Quantization branches:
  - `sdnq`: Disty0/FLUX.2-klein-{4B,9B}-SDNQ-4bit-dynamic*. Tokenizer is
    pulled from the gated `black-forest-labs/...` base repo because the
    SDNQ packages ship without vocab files. sdnq_weights.py loads the 4-bit
    transformer and text encoder.
  - `int8`: aydin99/FLUX.2-klein-4B-int8 — flux2_quantized.py loads its int8
    transformer and text encoder, which are stitched into a
    Flux2KleinPipeline that draws VAE/scheduler from the gated base repo.

Both branches need an HF_TOKEN with the FLUX.2-klein license accepted.
"""

import argparse
import os
import sys
from pathlib import Path

# Must precede `import torch` — enables the fast-math kernel path on MPS,
# matches the upstream reference implementation.
os.environ.setdefault("PYTORCH_MPS_FAST_MATH", "1")

import torch
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _runner_common import (  # noqa: E402
    add_common_image_args,
    apply_memory_optimizations,
    build_common_pipe_kwargs,
    common_image_metadata,
    emit_image_execution_marker,
    empty_device_cache,
    heartbeat,
    install_hf_error_handler,
    log_stepwise_summary,
    make_generator,
    make_stepwise_callback,
    pick_device,
    probe_hf_auth,
    set_vae_tiling,
    suppress_cosmetic_clip_truncation,
    write_sidecar,
)
from lora_utils import apply_loras  # noqa: E402


def _resolve_pipeline_cls(use_kv: bool):
    """Pick the diffusers pipeline class. `Flux2KleinKVPipeline` uses K/V-cached
    reference-token attention for multi-reference editing; both classes share
    the same component init signature (scheduler/vae/text_encoder/tokenizer/
    transformer/is_distilled), so any flux2-klein repo loads into either.

    Imports are lazy + branch-specific so a venv whose diffusers pin predates
    the KV pipeline (i.e. before `Flux2KleinKVPipeline` was added upstream)
    still serves single-image renders. The KV branch fails loudly with a clear
    upgrade hint instead of an opaque ImportError mid-load."""
    if use_kv:
        try:
            from diffusers import Flux2KleinKVPipeline
        except ImportError:
            # The marker makes the server re-check the runtime, so the page offers the update.
            print("USER_ERROR:torch_runtime_broken", file=sys.stderr, flush=True)
            print(
                "❌ Multi-reference editing needs a newer image runtime (Flux2KleinKVPipeline). "
                "Open Create → Image, pick this model and use Update runtime.",
                file=sys.stderr,
            )
            sys.exit(65)
        return Flux2KleinKVPipeline
    from diffusers import Flux2KleinPipeline

    return Flux2KleinPipeline


def load_pipeline_bf16(repo: str, device: str, dtype, pipeline_cls, revision=None):
    """Native bf16 load — no SDNQ, no Int8. Pipeline + tokenizer come from
    the gated base repo (e.g. black-forest-labs/FLUX.2-klein-9B). Practical
    only with ~64+ GB unified memory for the 9B variant."""
    print(f"STAGE:download-pipeline:{repo}", file=sys.stderr, flush=True)
    print(f"🔧 bf16: pipeline ({pipeline_cls.__name__}) ← {repo}", file=sys.stderr)
    with heartbeat("loading-pipeline"):
        pipe = pipeline_cls.from_pretrained(
            repo,
            revision=revision,
            torch_dtype=dtype,
            low_cpu_mem_usage=True,
        )
    print("STAGE:move-to-device", file=sys.stderr, flush=True)
    with heartbeat("move-to-device"):
        pipe.to(device)
    return pipe


def load_pipeline_sdnq(repo: str, tokenizer_repo: str, device: str, dtype, pipeline_cls, revision=None, tokenizer_revision=None):
    from accelerate import init_empty_weights
    from diffusers import Flux2Transformer2DModel
    from huggingface_hub import snapshot_download
    from sdnq_weights import decode_for, load_sdnq
    from transformers import AutoConfig, AutoModelForCausalLM, AutoTokenizer

    # STAGE markers are parsed by server/services/imageGen/local.js#handleLine
    # and emitted as `stage` SSE events so the UI can show "Downloading model
    # weights (~8 GB on first run)" instead of a misleading "step 0/8". The
    # tokenizer is small (a few MB), the pipeline + transformer is the big
    # ~8 GB SDNQ-quantized weights download — flagged as `download-pipeline`.
    print(f"STAGE:download-tokenizer:{tokenizer_repo}", file=sys.stderr, flush=True)
    print(f"🔧 sdnq: tokenizer ← {tokenizer_repo}", file=sys.stderr)
    with heartbeat("loading-tokenizer"):
        tokenizer = AutoTokenizer.from_pretrained(tokenizer_repo, subfolder="tokenizer", use_fast=False, revision=tokenizer_revision)
    print(f"STAGE:download-pipeline:{repo}", file=sys.stderr, flush=True)
    print(f"🔧 sdnq: pipeline ({pipeline_cls.__name__}) ← {repo}", file=sys.stderr)
    with heartbeat("loading-pipeline"):
        model_path = snapshot_download(repo, revision=revision)

    decoder = decode_for(device)
    print("STAGE:load-transformer", file=sys.stderr, flush=True)
    with heartbeat("loading-transformer"):
        config = Flux2Transformer2DModel.load_config(f"{model_path}/transformer")
        with init_empty_weights():
            transformer = Flux2Transformer2DModel.from_config(config)
        load_sdnq(transformer, f"{model_path}/transformer", dtype, decoder)

    print("STAGE:load-text-encoder", file=sys.stderr, flush=True)
    with heartbeat("loading-text-encoder"):
        config = AutoConfig.from_pretrained(f"{model_path}/text_encoder")
        with init_empty_weights():
            text_encoder = AutoModelForCausalLM.from_config(config, dtype=dtype)
        load_sdnq(text_encoder, f"{model_path}/text_encoder", dtype, decoder)
        pipe = pipeline_cls.from_pretrained(
            model_path,
            transformer=transformer,
            text_encoder=text_encoder,
            tokenizer=tokenizer,
            torch_dtype=dtype,
        )
    # No dtype in the move below: Module.to would also cast the text encoder's
    # rotary frequencies to bfloat16, whose rounding error grows with position.
    print("STAGE:move-to-device", file=sys.stderr, flush=True)
    with heartbeat("move-to-device"):
        pipe.to(device)
    return pipe


def load_pipeline_int8(repo: str, base_repo: str, device: str, dtype, pipeline_cls, revision=None, base_revision=None):
    from accelerate import init_empty_weights
    from diffusers import Flux2Transformer2DModel
    from huggingface_hub import snapshot_download
    from transformers import AutoConfig, AutoModelForCausalLM, AutoTokenizer

    from flux2_quantized import load_int8

    print(f"STAGE:download-int8-snapshot:{repo}", file=sys.stderr, flush=True)
    print(f"🔧 int8: snapshot ({pipeline_cls.__name__}) ← {repo}", file=sys.stderr)
    with heartbeat("downloading-snapshot"):
        model_path = snapshot_download(repo, revision=revision)

    print("STAGE:load-transformer", file=sys.stderr, flush=True)
    print("🔧 int8: transformer …", file=sys.stderr)
    with heartbeat("loading-transformer"):
        with init_empty_weights():
            transformer = Flux2Transformer2DModel.from_config(Flux2Transformer2DModel.load_config(model_path))
        load_int8(transformer, f"{model_path}/diffusion_pytorch_model.safetensors", dtype)
        transformer.to(device=device, dtype=dtype)

    print("STAGE:load-text-encoder", file=sys.stderr, flush=True)
    print("🔧 int8: text encoder …", file=sys.stderr)
    # AutoModelForCausalLM picks the right class from the config
    # (Qwen3ForCausalLM here). transformers>=4.51 ships Qwen3 in-tree so we
    # don't need trust_remote_code; passing it would let a maliciously edited
    # model registry point at a repo that executes arbitrary Python at load.
    with heartbeat("loading-text-encoder"):
        config = AutoConfig.from_pretrained(f"{model_path}/text_encoder")
        with init_empty_weights():
            text_encoder = AutoModelForCausalLM.from_config(config)
        load_int8(text_encoder, f"{model_path}/text_encoder/model.safetensors", dtype)
        # No dtype here: Module.to would also cast the rotary frequencies to
        # bfloat16, whose rounding error grows with token position.
        text_encoder.to(device)

        tokenizer = AutoTokenizer.from_pretrained(f"{model_path}/tokenizer")

    print(f"🔧 int8: VAE/scheduler ← {base_repo}", file=sys.stderr)
    with heartbeat("loading-vae-scheduler"):
        pipe = pipeline_cls.from_pretrained(
            base_repo,
            revision=base_revision,
            transformer=None,
            text_encoder=None,
            tokenizer=None,
            torch_dtype=dtype,
        )
        pipe.transformer = transformer
        pipe.text_encoder = text_encoder
        pipe.tokenizer = tokenizer
        pipe.to(device)
    return pipe


def _unpack_flux2_latents(latents, height: int, width: int, vae_scale: int = 8, patch: int = 2):
    """Convert Flux2 transformer-packed latents `(B, num_patches, C*P*P)` back
    to the VAE-friendly `(B, C, H_lat, W_lat)` layout.

    For 1024×576 with vae_scale=8 patch=2: `(1, 2304, 128)` → `(1, 16, 72, 128)`
    (2304 = 36×64 patches, 128 = 16 channels × 2×2 patch). diffusers' own
    `_unpack_latents_with_ids` requires an `x_ids` tensor not exposed to the
    callback, so we do the math ourselves.
    """
    bsz, num_patches, ch_packed = latents.shape
    h = height // vae_scale // patch
    w = width // vae_scale // patch
    c = ch_packed // (patch * patch)
    if h * w != num_patches or c * patch * patch != ch_packed:
        raise ValueError(
            f"unpack mismatch: latents={tuple(latents.shape)} expected "
            f"num_patches={h*w} channels_packed={c*patch*patch} for {height}x{width}"
        )
    latents = latents.view(bsz, h, w, c, patch, patch)
    latents = latents.permute(0, 3, 1, 4, 2, 5)
    return latents.reshape(bsz, c, h * patch, w * patch)


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="PortOS FLUX.2-klein runner")
    p.add_argument("--quantization", required=True, choices=["sdnq", "int8", "none"])
    p.add_argument("--repo", required=True, help="HF repo for the quantized weights")
    p.add_argument("--revision", default=None, help="immutable HF commit SHA for --repo (omitted only for user forks)")
    p.add_argument("--tokenizer-repo", default=None, help="HF repo for tokenizer (sdnq variants)")
    p.add_argument("--tokenizer-revision", default=None, help="immutable HF commit SHA for --tokenizer-repo")
    p.add_argument("--base-pipeline-repo", default=None, help="HF repo for VAE/scheduler (int8 variant)")
    p.add_argument("--base-pipeline-revision", default=None, help="immutable HF commit SHA for --base-pipeline-repo")
    # Reference-editing repo for the bf16 (`quantization=none`) path. The base
    # FLUX.2-klein-9B transformer wasn't tuned for the K/V reference-editing
    # task, so when reference images are present we load the `-kv` sibling repo
    # instead. Absent (or no reference images) → the plain bf16 path stays on
    # `--repo`. See server/lib/mediaModels.js `kvRepo`.
    p.add_argument("--kv-repo", default=None, help="HF repo to load for multi-reference editing on the bf16 path (FLUX.2-klein-9B-kv)")
    add_common_image_args(p, default_guidance=3.5)
    # Multi-reference editing. When at least one reference image is provided,
    # the runner loads `Flux2KleinKVPipeline` instead of `Flux2KleinPipeline`
    # and forwards the list of PIL refs as the pipeline's `image=` kwarg.
    # `--reference-strengths` is honored per-reference via a runtime patch on
    # Flux2KVLayerCache.store + the extract-mode causal-attention helper — see
    # `_install_per_ref_strength_patch` below. Up to 4 references (route-side cap).
    p.add_argument("--kv-revision", default=None, help="immutable HF commit SHA for --kv-repo")
    p.add_argument("--reference-images", nargs="*", default=[], help="absolute paths to reference images (multi-reference KV editing)")
    p.add_argument("--reference-strengths", nargs="*", default=[], help="0..1 strength per reference image, parallel to --reference-images (1.0 = full influence, 0.0 = ignore)")
    return p.parse_args()


# Per-call config consumed by the monkey-patched KV-cache + attention helper.
# Populated immediately before `pipe(...)` and cleared in `finally` so that a
# subsequent generation without reference strengths runs unscaled. The patch
# itself is installed once per process (idempotent).
_PORTOS_KV_REF_STRENGTHS: list[float] = []


def _install_per_ref_strength_patch() -> None:
    """Monkey-patch diffusers' Flux2 KV path to honor per-reference strengths.

    The upstream `Flux2KleinKVPipeline` concatenates all reference latents into
    a single token sequence and caches their attention K/V on step 0; subsequent
    steps reuse the cached tensors. Upstream does not expose per-reference
    weighting, so this patch scales each reference's V slice by its strength —
    in both (a) the step-0 extract-mode attention (`_flux2_kv_causal_attention`,
    txt/img → ref path) and (b) the cache that feeds steps 1+
    (`Flux2KVLayerCache.store`). K is left unscaled so softmax still allocates
    attention budget across all reference tokens; only the per-token V
    contribution is attenuated. This matches the IP-Adapter-style "ref scale"
    convention: 1.0 reproduces upstream behavior, 0.0 zeros that reference's
    contribution.
    """
    from diffusers.models.transformers import transformer_flux2 as _t2

    if getattr(_t2.Flux2KVLayerCache, "_portos_per_ref_patched", False):
        return

    # One-shot warning gate — divisibility mismatch is a misuse signal
    # (the route always sends a parallel array; only a curl caller would
    # land here), so log once instead of spamming per-layer per-step.
    _warned = {"divisibility": False}

    def _scale_v_inplace(v_tensor, num_ref_tokens: int, offset: int):
        """Scale `v_tensor[:, offset:offset+num_ref_tokens]` in-place per ref.

        Caller is responsible for owning the tensor (either fresh via `.clone()`
        or an already-cloned view from upstream). All-1.0 strengths short-
        circuit before touching the tensor.
        """
        strengths = _PORTOS_KV_REF_STRENGTHS
        num_refs = len(strengths)
        if num_ref_tokens % num_refs != 0:
            if not _warned["divisibility"]:
                print(
                    f"⚠️ --reference-strengths count ({num_refs}) doesn't divide "
                    f"ref-token count ({num_ref_tokens}); applying full influence.",
                    file=sys.stderr,
                )
                _warned["divisibility"] = True
            return
        if all(float(s) == 1.0 for s in strengths):
            return
        tokens_per_ref = num_ref_tokens // num_refs
        for i, s in enumerate(strengths):
            sf = float(s)
            if sf == 1.0:
                continue
            start = offset + i * tokens_per_ref
            end = start + tokens_per_ref
            v_tensor[:, start:end].mul_(sf)

    # Cache patch — upstream already passes a fresh clone (see
    # `Flux2KVAttnProcessor` / `Flux2KVParallelSelfAttnProcessor`), so we
    # mutate it directly instead of cloning a second time per layer.
    _original_store = _t2.Flux2KVLayerCache.store

    def _store_scaled(self, k_ref, v_ref):
        if _PORTOS_KV_REF_STRENGTHS and v_ref.shape[1] > 0:
            _scale_v_inplace(v_ref, v_ref.shape[1], offset=0)
        _original_store(self, k_ref, v_ref)

    _t2.Flux2KVLayerCache.store = _store_scaled

    # Attention patch — extract mode only (cached mode reuses the already-
    # scaled cache). `value` here is the live combined sequence used by
    # other tokens' attention downstream, so clone before mutating.
    _original_attn = _t2._flux2_kv_causal_attention

    def _attn_scaled(query, key, value, num_txt_tokens, num_ref_tokens, kv_cache=None, backend=None):
        if num_ref_tokens > 0 and kv_cache is None and _PORTOS_KV_REF_STRENGTHS:
            value = value.clone()
            _scale_v_inplace(value, num_ref_tokens, offset=num_txt_tokens)
        return _original_attn(query, key, value, num_txt_tokens, num_ref_tokens, kv_cache=kv_cache, backend=backend)

    _t2._flux2_kv_causal_attention = _attn_scaled
    _t2.Flux2KVLayerCache._portos_per_ref_patched = True


def validate_flux2_args(args, use_kv: bool) -> None:
    # Multi-reference editing is gated to SDNQ + bf16 today. The KV pipeline has
    # not been validated on the int8 transformer, so refuse early with a clear
    # message rather than mislead. Lift the int8 gate once it is.
    if use_kv and args.quantization == "int8":
        print(
            "❌ Multi-reference editing (--reference-images) is not supported on "
            "int8 quantization yet. Use an SDNQ variant (flux2-klein-9b / "
            "flux2-klein-4b) or the bf16 variant (flux2-klein-9b-bf16) for "
            "multi-reference renders.",
            file=sys.stderr,
        )
        sys.exit(64)
    # bf16 reference editing loads the `-kv` sibling repo (whose transformer is
    # tuned for the reference-editing task) instead of the base 9B repo. The
    # route always threads `--kv-repo` for this model, but guard the manual /
    # curl path so we don't silently run off-task on the base transformer.
    if use_kv and args.quantization == "none" and not args.kv_repo:
        print(
            "❌ Multi-reference editing on bf16 requires --kv-repo "
            "(the FLUX.2-klein-9B-kv sibling repo); the base 9B transformer "
            "is not tuned for reference editing.",
            file=sys.stderr,
        )
        sys.exit(64)


def load_flux2_pipeline(args, device: str, dtype, use_kv: bool):
    pipeline_cls = _resolve_pipeline_cls(use_kv)
    if use_kv and args.image_path:
        print(
            "⚠️ --image-path supplied alongside --reference-images; the KV pipeline "
            "doesn't support i2i strength, so the init image will be ignored.",
            file=sys.stderr,
        )

    if args.quantization == "sdnq":
        if not args.tokenizer_repo:
            print("❌ --tokenizer-repo is required for sdnq variants", file=sys.stderr)
            sys.exit(64)
        probe_hf_auth(args.tokenizer_repo)
        pipe = load_pipeline_sdnq(
            args.repo, args.tokenizer_repo, device, dtype, pipeline_cls,
            revision=args.revision, tokenizer_revision=args.tokenizer_revision,
        )
    elif args.quantization == "int8":
        if not args.base_pipeline_repo:
            print("❌ --base-pipeline-repo is required for int8 variants", file=sys.stderr)
            sys.exit(64)
        probe_hf_auth(args.base_pipeline_repo)
        pipe = load_pipeline_int8(
            args.repo, args.base_pipeline_repo, device, dtype, pipeline_cls,
            revision=args.revision, base_revision=args.base_pipeline_revision,
        )
    elif args.quantization == "none":
        # Native bf16 — `repo` is the gated base repo itself. For multi-reference
        # editing, load the `-kv` sibling repo instead (its transformer is tuned
        # for the K/V reference-editing task); the plain text/i2i path stays on
        # the base repo. Both share the same FLUX.2-klein license.
        use_kv_repo = use_kv and args.kv_repo
        bf16_repo = args.kv_repo if use_kv_repo else args.repo
        bf16_revision = args.kv_revision if use_kv_repo else args.revision
        probe_hf_auth(bf16_repo)
        pipe = load_pipeline_bf16(bf16_repo, device, dtype, pipeline_cls, revision=bf16_revision)
    else:
        print(f"❌ unknown quantization: {args.quantization}", file=sys.stderr)
        sys.exit(64)
    return pipe


def load_flux2_inputs(args, use_kv: bool):
    # `formats=` pins PIL's decoder dispatch to the route layer's allowed-mime
    # set — defense in depth against a Ghostscript-pipeline invocation via a
    # spoofed EPS/PDF magic in a file the upload filter validated only by
    # browser-supplied mimetype. The route already enforces .png/.jpg/.webp
    # extensions and copies bytes through, so a malformed file just fails the
    # decode cleanly here instead of routing into another format handler.
    PIL_FORMATS_ALLOWED = ["PNG", "JPEG", "WEBP"]

    init_image = None
    if args.image_path and not use_kv:
        init_image = Image.open(args.image_path, formats=PIL_FORMATS_ALLOWED).convert("RGB").resize(
            (int(args.width), int(args.height)), Image.LANCZOS
        )

    # Multi-reference editing — load each reference at the output resolution.
    # The KV pipeline encodes refs through the VAE then caches their attention
    # K/V on step 0; mismatched aspect ratios get LANCZOS-resized so the
    # transformer sees a uniform patch grid across all references.
    reference_pils = None
    if use_kv:
        reference_pils = [
            Image.open(p, formats=PIL_FORMATS_ALLOWED).convert("RGB").resize(
                (int(args.width), int(args.height)), Image.LANCZOS
            )
            for p in args.reference_images
        ]
        print(
            f"🔗 multi-reference KV: {len(reference_pils)} reference image(s) at "
            f"{int(args.width)}x{int(args.height)}",
            file=sys.stderr,
        )

    return init_image, reference_pils


def run_flux2_inference(pipe, args, device: str, seed: int, generator, init_image, reference_pils):
    callback = make_stepwise_callback(
        args.stepwise_image_output_dir,
        pipe,
        int(args.height),
        int(args.width),
        unpack_latents=_unpack_flux2_latents,
    )
    pipe_kwargs, accepted = build_common_pipe_kwargs(pipe, args, generator, callback)
    if reference_pils is not None and "image" in accepted:
        # Flux2KleinKVPipeline accepts `image` as a single PIL or List[PIL].
        # Pass the list verbatim so it routes through the multi-reference
        # K/V-cache code path. The signature filter above guarantees the kwarg
        # is supported by the live pipeline.
        pipe_kwargs["image"] = reference_pils
        # Reference-conditioned decode: disable VAE tiling for the same reason
        # as i2i below (tiled encode of the reference images seams).
        set_vae_tiling(pipe, False)
    elif init_image is not None and "image" in accepted:
        pipe_kwargs["image"] = init_image
        # Disable VAE tiling for i2i — tiled encode of a small image
        # produces seams on the output (matches the reference impl).
        set_vae_tiling(pipe, False)
        if args.image_strength is not None and "strength" in accepted:
            pipe_kwargs["strength"] = float(args.image_strength)

    print("STAGE:inference", file=sys.stderr, flush=True)
    print(
        f"🎨 flux2 generate seed={seed} {args.width}x{args.height} steps={args.steps} "
        f"guidance={args.guidance} device={device}",
        file=sys.stderr,
    )

    # Activate per-reference V-scaling for the duration of this pipe call.
    # Padded to len(reference_pils) with 1.0 (the route always sends a full
    # parallel array, but a curl/test caller might omit trailing slots).
    honored_strengths: list[float] = []
    if reference_pils:
        _install_per_ref_strength_patch()
        honored_strengths = [float(s) for s in (args.reference_strengths or [])][: len(reference_pils)]
        while len(honored_strengths) < len(reference_pils):
            honored_strengths.append(1.0)
        if any(s != 1.0 for s in honored_strengths):
            entries = ", ".join(f"ref{i + 1}={s:.2f}" for i, s in enumerate(honored_strengths))
            print(f"🎚️ per-ref strengths honored: {entries}", file=sys.stderr)
        _PORTOS_KV_REF_STRENGTHS[:] = honored_strengths

    try:
        with torch.inference_mode():
            result = pipe(**pipe_kwargs)
    finally:
        _PORTOS_KV_REF_STRENGTHS.clear()
    return result, callback, honored_strengths


@install_hf_error_handler
def main() -> None:
    args = parse_args()

    device = pick_device(args.device)
    dtype = torch.bfloat16 if device in ("mps", "cuda") else torch.float32

    use_kv = bool(args.reference_images)
    validate_flux2_args(args, use_kv)
    pipe = load_flux2_pipeline(args, device, dtype, use_kv)
    # The runner only reports accelerator evidence after the pipeline has been
    # placed. A successful image alone must not be read as GPU confirmation.
    emit_image_execution_marker(
        "flux2",
        args.device,
        device,
        device,
        ["torch", "diffusers", "transformers", "accelerate"],
    )
    suppress_cosmetic_clip_truncation()

    apply_memory_optimizations(pipe, width=args.width, height=args.height)
    apply_loras(pipe, args.lora_paths or [], args.lora_scales or [])

    seed = args.seed if args.seed is not None else int(torch.randint(0, 2**31 - 1, (1,)).item())
    generator = make_generator(device, seed)

    init_image, reference_pils = load_flux2_inputs(args, use_kv)
    result, callback, honored_strengths = run_flux2_inference(
        pipe, args, device, seed, generator, init_image, reference_pils
    )
    image = result.images[0]
    image.save(args.output)

    log_stepwise_summary(callback)

    if args.metadata:
        sidecar = common_image_metadata(args, seed)
        sidecar["quantization"] = args.quantization
        if use_kv:
            sidecar["initImageFilename"] = None
            sidecar["initImageStrength"] = None
            sidecar["pipelineClass"] = type(pipe).__name__
            sidecar["referenceImageFilenames"] = [Path(p).name for p in args.reference_images]
            # Honored end-to-end: the runtime patch on Flux2KVLayerCache.store +
            # _flux2_kv_causal_attention scales each reference's V slice by the
            # corresponding strength (1.0 = upstream baseline, 0.0 = ignored).
            sidecar["referenceStrengths"] = honored_strengths
        write_sidecar(args.output, sidecar)

    # Free VRAM eagerly so a back-to-back generation in the same process
    # doesn't OOM. The PortOS runner respawns per request right now, so this
    # is mostly belt-and-suspenders.
    empty_device_cache(device, synchronize=True)

    print(f"✅ flux2 saved {args.output} (seed={seed})", file=sys.stderr)


if __name__ == "__main__":
    main()
