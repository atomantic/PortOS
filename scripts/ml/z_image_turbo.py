#!/usr/bin/env python3
"""
PortOS Z-Image-Turbo runner.

Spawned by `server/services/imageGen/local.js` when the active model has
`runner: 'z-image'` in `data/media-models.json`. Mirrors the CLI surface of
`flux2_macos.py` so the dispatcher only needs to swap the binary path; all
the SSE / stage-marker / stepwise / cancel plumbing on the JS side stays the
same.

Z-Image-Turbo (Tongyi/Alibaba) is Apache 2.0 — no HF token / license probe
needed for its own weights. Runs on MPS (Apple Silicon) or CUDA via diffusers.
Reuses the shared FLUX.2 torch and diffusers runtime.

Other models routed through this runner can require a gated external text
encoder (e.g. HiDream-I1 loads Llama-3.1-8B-Instruct as `text_encoder_4`), so
`load_external_text_encoder()` uses the shared Hugging Face auth probe.
"""

import argparse
import gc
import hashlib
import inspect
import os
import sys
from pathlib import Path

os.environ.setdefault("PYTORCH_MPS_FAST_MATH", "1")

import torch
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _runner_common import (  # noqa: E402
    add_common_image_args,
    apply_memory_optimizations,
    build_common_pipe_kwargs,
    common_image_metadata,
    decode_with_finite_retry,
    emit_image_execution_marker,
    empty_device_cache,
    heartbeat,
    install_hf_error_handler,
    log_stage,
    log_stepwise_summary,
    make_generator,
    make_stepwise_callback,
    pick_device,
    place_pipeline,
    probe_hf_auth,
    set_vae_tiling,
    suppress_cosmetic_clip_truncation,
    write_sidecar,
)
from lora_utils import apply_loras  # noqa: E402


def load_external_text_encoder(repo: str, encoder_class: str, tokenizer_class: str, dtype, revision=None):
    """Load a separately-distributed text encoder + its tokenizer.

    HiDream-I1 needs Llama-3.1-8B-Instruct as `text_encoder_4` / `tokenizer_4`,
    passed to HiDreamImagePipeline.from_pretrained as kwargs. The base
    HiDream-I1 repo doesn't ship Llama weights — they're loaded from a
    separate (gated) repo. This helper resolves the encoder + tokenizer
    classes by name from transformers and loads them. `encoder_class` is
    required; `tokenizer_class` defaults to AutoTokenizer when unset.
    """
    import transformers

    print(f"STAGE:download-text-encoder:{repo}", file=sys.stderr, flush=True)
    print(f"🔧 diffusers runner: text encoder ← {repo} ({encoder_class})", file=sys.stderr)
    enc_cls = getattr(transformers, encoder_class, None)
    if enc_cls is None:
        print(f"❌ Unknown transformers text-encoder class: {encoder_class}", file=sys.stderr)
        sys.exit(2)
    tok_cls = (
        getattr(transformers, tokenizer_class, None) if tokenizer_class else transformers.AutoTokenizer
    )
    if tok_cls is None:
        print(f"❌ Unknown transformers tokenizer class: {tokenizer_class}", file=sys.stderr)
        sys.exit(2)
    # Gated encoders (e.g. HiDream's Llama-3.1-8B-Instruct) 401 deep inside
    # transformers after a multi-GB download attempt. Probe HF auth first so a
    # missing/unaccepted-license HF_TOKEN fails fast with a clear message.
    probe_hf_auth(repo)
    with heartbeat("loading-text-encoder"):
        # output_hidden_states / output_attentions are required for HiDream
        # (it reaches into Llama's hidden states for prompt conditioning).
        # Harmless for other LMs that ignore the kwargs.
        text_encoder = enc_cls.from_pretrained(
            repo,
            output_hidden_states=True,
            output_attentions=True,
            torch_dtype=dtype,
            revision=revision,
        )
        tokenizer = tok_cls.from_pretrained(repo, revision=revision)
    return text_encoder, tokenizer


def load_qwen_fp8_transformer(spec, base_path, dtype):
    """Read only Omni's pinned tensor data. Architecture comes from stock Qwen."""
    from huggingface_hub import hf_hub_download

    repo, revision, filename, expected_sha256 = spec
    log_stage("download-pipeline", repo)
    path = hf_hub_download(repo_id=repo, filename=filename, revision=revision, token=False)
    log_stage("verify", filename)
    with open(path, "rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != expected_sha256:
            raise ValueError("Qwen Omni failed SHA-256 verification. Remove its cached weights and download again.")

    from accelerate import init_empty_weights
    from diffusers import QwenImage21Transformer2DModel
    from safetensors import safe_open

    config = QwenImage21Transformer2DModel.load_config(Path(base_path) / "transformer")
    with init_empty_weights():
        transformer = QwenImage21Transformer2DModel.from_config(config)
    # TorchAO stores each matrix as E4M3 values and one FP32 scale per row.
    # Expand on CPU before placement so MPS never needs FP8 kernels. Norms
    # are already BF16. Ignore serialized TorchAO type metadata entirely.
    state = {}
    with safe_open(path, framework="pt", device="cpu") as weights:
        for key in weights.keys():
            if key.endswith("._weight_scale"):
                continue
            value = weights.get_tensor(key)
            if key.endswith("._weight_qdata"):
                prefix = key.removesuffix("._weight_qdata")
                value = value.float().mul_(weights.get_tensor(prefix + "._weight_scale"))
                key = prefix + ".weight"
            state[key] = value.to(dtype)
    transformer.load_state_dict(state, strict=True, assign=True)
    return transformer.eval()


# The pipelines whose processor reads input images.
IMAGE_PROCESSOR_CLASSES = {
    "QwenImage21Pipeline": "Qwen3VLProcessor",
    "QwenImageEditPipeline": "Qwen2VLProcessor",
}


def image_only_processor(base):
    """`base` without its video processor, the only part that needs torchvision.

    transformers then picks its Pillow image processor by itself. Its resizing
    rounds slightly differently from torchvision's (usually within 2/255; more on
    hard edges when one side grows and the other shrinks)."""

    class ImageOnly(base):
        def __init__(self, image_processor=None, tokenizer=None, chat_template=None, **kwargs):
            super().__init__(image_processor, tokenizer, None, chat_template=chat_template, **kwargs)

        def __call__(self, images=None, text=None, videos=None, **kwargs):
            # The base class would drop video silently when it has no video processor.
            if videos is not None:
                raise ValueError("Video input is not supported by this image runtime.")
            return super().__call__(images=images, text=text, **kwargs)

        @classmethod
        def get_attributes(cls):
            return ["image_processor", "tokenizer"]

    ImageOnly.__name__ = base.__name__
    return ImageOnly


def load_image_only_processor(pipeline_class: str, repo: str, revision=None):
    import transformers

    if not os.path.isdir(repo):
        from huggingface_hub import snapshot_download

        # Load from the folder, as diffusers does: by repo id the tokenizer loader
        # looks for a processor/config.json that no cache holds, and fails offline.
        repo = snapshot_download(repo_id=repo, revision=revision, allow_patterns=["processor/*"])
    base = getattr(transformers, IMAGE_PROCESSOR_CLASSES[pipeline_class])
    return image_only_processor(base).from_pretrained(os.path.join(repo, "processor"))


def load_pipeline(
    repo: str,
    device: str,
    dtype,
    pipeline_class: str = "",
    text_encoder_repo: str = "",
    text_encoder_class: str = "",
    tokenizer_class: str = "",
    revision=None,
    text_encoder_revision=None,
    qwen_fp8_transformer=None,
    pipeline_files=None,
):
    # When the registry pins a pipeline class (e.g. ErnieImagePipeline,
    # HiDreamImagePipeline, QwenImagePipeline) load it directly. Falls back
    # to AutoPipelineForText2Image so Z-Image-Turbo and any future registered
    # model continues to work without a flag.
    import diffusers
    suppress_cosmetic_clip_truncation()

    # HiDream needs a 4th text encoder + tokenizer loaded externally and
    # passed as kwargs. The text-encoder-repo flag is the trigger; if it's
    # set, the loaded objects are passed as text_encoder_4 / tokenizer_4 to
    # the pipeline constructor. Other diffusers-runner models leave this
    # path untouched.
    extra_kwargs = {}
    if text_encoder_repo:
        if not text_encoder_class:
            print("❌ --text-encoder-repo set but --text-encoder-class missing", file=sys.stderr)
            sys.exit(2)
        text_encoder, tokenizer = load_external_text_encoder(
            text_encoder_repo, text_encoder_class, tokenizer_class, dtype,
            revision=text_encoder_revision,
        )
        extra_kwargs["text_encoder_4"] = text_encoder
        extra_kwargs["tokenizer_4"] = tokenizer

    print(f"STAGE:download-pipeline:{repo}", file=sys.stderr, flush=True)
    print(f"🔧 diffusers runner: pipeline ← {repo} (class={pipeline_class or 'auto'})", file=sys.stderr)
    with heartbeat("loading-pipeline"):
        if pipeline_class:
            cls = getattr(diffusers, pipeline_class, None)
            if cls is None:
                print("USER_ERROR:torch_runtime_broken", file=sys.stderr, flush=True)
                print(
                    f"❌ Unknown diffusers pipeline class: {pipeline_class}. "
                    "Open Create → Image, pick this model and use Update runtime.",
                    file=sys.stderr,
                )
                sys.exit(2)
            if qwen_fp8_transformer:
                from huggingface_hub import snapshot_download

                if pipeline_class != "QwenImage21Pipeline" or not revision or not pipeline_files:
                    raise ValueError("The FP8 transformer requires the pinned Qwen Image 2.1 pipeline")
                repo = snapshot_download(repo_id=repo, revision=revision, allow_patterns=pipeline_files, token=False)
                extra_kwargs["transformer"] = load_qwen_fp8_transformer(qwen_fp8_transformer, repo, dtype)
                extra_kwargs.update(use_safetensors=True, local_files_only=True)
                # Keep the MPS VAE in float32 from the outset, including its first encode.
                extra_kwargs["dtype"] = {"default": dtype, "vae": torch.float32} if device == "mps" else dtype
            else:
                extra_kwargs["torch_dtype"] = dtype
            # After the FP8 branch, so that path reads its verified local snapshot.
            if pipeline_class in IMAGE_PROCESSOR_CLASSES:
                extra_kwargs["processor"] = load_image_only_processor(pipeline_class, repo, revision)
            pipe = cls.from_pretrained(repo, low_cpu_mem_usage=True, revision=revision, **extra_kwargs)
        else:
            from diffusers import AutoPipelineForText2Image
            pipe = AutoPipelineForText2Image.from_pretrained(
                repo,
                torch_dtype=dtype,
                low_cpu_mem_usage=True,
                revision=revision,
                **extra_kwargs,
            )
    print("STAGE:move-to-device", file=sys.stderr, flush=True)
    with heartbeat("move-to-device"):
        placement = place_pipeline(pipe, device)
    return pipe, placement


def to_i2i_pipeline(pipe):
    # AutoPipelineForImage2Image.from_pipe reuses the loaded weights — no
    # second download. If the loaded pipeline class has no registered i2i
    # sibling, this raises and we fall back to txt2img.
    from diffusers import AutoPipelineForImage2Image
    return AutoPipelineForImage2Image.from_pipe(pipe)


def encode_references_in_vae_dtype(pipe):
    """Qwen 2.1 reference images reach the VAE encoder in the transformer's bfloat16,
    which the float32 MPS VAE rejects ("Input type (BFloat16) and bias type (float)").
    Encode in the VAE's dtype and hand the latents back in the caller's dtype."""
    encode_vae_image = getattr(pipe, "_encode_vae_image", None)
    if encode_vae_image is None:
        # A diffusers release without this private hook: generations without references
        # still work, so warn instead of failing every Qwen 2.1 load.
        print("⚠️ qwen-image-2.1 pipeline has no _encode_vae_image; reference images may fail on MPS", file=sys.stderr)
        return

    def encode_in_vae_dtype(image, generator):
        return encode_vae_image(image.to(dtype=pipe.vae.dtype), generator).to(dtype=image.dtype)

    pipe._encode_vae_image = encode_in_vae_dtype


def release_denoising_components(pipe) -> None:
    """Drop the transformer and text encoder once the denoising loop is done.

    The full Qwen 2.1 pipeline sits on MPS with no offload, and its float32 VAE
    decode needs another few GiB on top — on a 32 GB Mac that crossed the MPS
    high-watermark and failed a finished 40-step render at its very last step.
    The runner is one-shot per image, so nothing needs these modules again."""
    for name in ("transformer", "text_encoder"):
        if getattr(pipe, name, None) is not None:
            setattr(pipe, name, None)
    gc.collect()
    mps = getattr(torch, "mps", None)
    if mps is not None and torch.backends.mps.is_available():
        mps.empty_cache()


def decode_qwen21_latents(pipe, latents, height: int, width: int):
    release_denoising_components(pipe)
    vae = pipe.vae
    unpacked = pipe._unpack_latents(latents, height, width, pipe.vae_scale_factor)

    def decode(dtype):
        if vae.dtype != dtype:
            vae.to(dtype=dtype)
        aligned = unpacked.to(dtype=dtype)
        mean = (
            torch.tensor(vae.config.latents_mean)
            .view(1, vae.config.z_dim, 1, 1, 1)
            .to(device=aligned.device, dtype=dtype)
        )
        std = (
            torch.tensor(vae.config.latents_std)
            .view(1, vae.config.z_dim, 1, 1, 1)
            .to(device=aligned.device, dtype=dtype)
        )
        return vae.decode(aligned * std + mean, return_dict=False)[0]

    try:
        decoded, retried = decode_with_finite_retry(
            lambda: decode(vae.dtype),
            lambda: decode(torch.float32),
            torch.isfinite,
        )
    except FloatingPointError as err:
        message = (
            "Qwen Image 2.1 MPS VAE decode produced NaNs after a float32 retry — "
            "try float32 or a different model"
        )
        print("USER_ERROR:qwen_mps_nan", file=sys.stderr, flush=True)
        print(f"❌ {message}", file=sys.stderr, flush=True)
        raise RuntimeError(message) from err
    if retried:
        print("⚠️ qwen-image-2.1 VAE decode recovered after a float32 retry", file=sys.stderr)
    return pipe.image_processor.postprocess(decoded[:, :, 0], output_type="pil")


def release_text_encoder_before_denoising(pipe) -> None:
    """Free Qwen 2.1's text encoder once the prompt is encoded.

    The pipeline keeps its Qwen VL text encoder resident through every
    denoising step although the loop only reads the embeddings, which pushes a
    32 GB Mac deep into swap. The encoder is dropped on the transformer's first
    forward: by then the prompt, the negative prompt and any reference images
    are all encoded, by the pipeline's own code. Passing precomputed
    `prompt_embeds` instead doesn't work with reference images, because the
    pipeline call can't take the image-token mask that comes with them."""
    transformer = getattr(pipe, "transformer", None)
    if transformer is None or getattr(pipe, "text_encoder", None) is None:
        return
    handle = None

    def release(_module, _args):
        handle.remove()
        pipe.text_encoder = None
        gc.collect()
        torch.mps.empty_cache()

    handle = transformer.register_forward_pre_hook(release)


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="PortOS Z-Image-Turbo runner")
    p.add_argument("--repo", required=True, help="HF repo for the pipeline weights")
    add_common_image_args(p, default_guidance=1.0)
    p.add_argument("--revision", default=None, help="immutable HF commit SHA for --repo (omitted only for user forks)")
    p.add_argument("--qwen-fp8-transformer", nargs=4, metavar=("REPO", "REVISION", "FILE", "SHA256"))
    p.add_argument("--pipeline-files", nargs="+", help="exact shared Qwen base files for a transformer override")
    p.add_argument("--reference-images", nargs="+", default=[], help="Qwen 2.1 reference images (10 inputs total)")
    p.add_argument("--pipeline-class", default="", help="optional explicit diffusers pipeline class (e.g. ErnieImagePipeline, HiDreamImagePipeline)")
    p.add_argument("--use-pe", action="store_true", help="enable the prompt enhancer (ERNIE-Image's use_pe kwarg)")
    p.add_argument("--text-encoder-repo", default="", help="HF repo for an external text encoder (HiDream → Llama-3.1-8B-Instruct)")
    p.add_argument("--text-encoder-revision", default=None, help="immutable HF commit SHA for --text-encoder-repo")
    p.add_argument("--text-encoder-class", default="", help="transformers class name for the external text encoder (e.g. LlamaForCausalLM)")
    p.add_argument("--tokenizer-class", default="", help="transformers class name for the external tokenizer (defaults to AutoTokenizer)")
    return p.parse_args()


def load_conditioning_images(pipe, args):
    init_image = None
    if args.image_path:
        # Unified editing pipelines already accept `image`; auto-conversion
        # can reject them and silently discard the user's conditioning image.
        native_image = "image" in inspect.signature(pipe.__call__).parameters
        mode = "RGBA" if args.pipeline_class == "QwenImage21Pipeline" else "RGB"
        with Image.open(args.image_path) as source:
            init_image = source.convert(mode)
        if not native_image:
            init_image = init_image.resize((int(args.width), int(args.height)), Image.LANCZOS)
            try:
                pipe = to_i2i_pipeline(pipe)
            except Exception as err:
                print(
                    f"⚠️ z-image: i2i sibling unavailable ({type(err).__name__}: {err}); "
                    f"falling back to txt2img and ignoring init image",
                    file=sys.stderr,
                )
                init_image = None

    if args.reference_images:
        images = [init_image] if init_image is not None else []
        for path in args.reference_images:
            with Image.open(path) as source:
                images.append(source.convert("RGBA"))
        init_image = images

    return pipe, init_image


def build_preview_hooks(pipe, pipeline_class: str):
    # ERNIE keeps latents 2x2 patch-packed during the loop (e.g. 32→128 ch at
    # half spatial) and decodes via vae.bn unnormalization + _unpatchify_latents
    # before vae.decode — the generic scaling/shift path fails with a channel
    # mismatch ([32,32,1,1] weight vs 128-ch input). When the loaded pipeline
    # exposes both hooks, pass an ERNIE-aware preview decoder.
    preview_decoder = None
    unpack_latents = None
    pipe_vae = getattr(pipe, "vae", None)
    if hasattr(pipe, "_unpatchify_latents") and pipe_vae is not None and hasattr(pipe_vae, "bn"):
        def preview_decoder(p, latents):  # noqa: E306 — local closure on purpose
            vae = p.vae
            mean = vae.bn.running_mean.view(1, -1, 1, 1).to(device=latents.device, dtype=latents.dtype)
            std = torch.sqrt(vae.bn.running_var.view(1, -1, 1, 1) + 1e-5).to(device=latents.device, dtype=latents.dtype)
            unpacked = p._unpatchify_latents(latents * std + mean)
            return vae.decode(unpacked, return_dict=False)[0]
    # Qwen-Image (and its Img2Img / Edit siblings) packs latents to 3D
    # `(B, num_patches, C*4)` like Flux, then unpacks to a 5-D video-VAE
    # layout `(B, C, 1, H, W)` and unnormalizes with per-channel
    # latents_mean/latents_std lists from vae.config before decoding. The
    # generic `latents/scaling + shift` path doesn't match either step, so
    # we wire both an unpack helper (3D→5D) and a Qwen-specific decoder.
    elif hasattr(pipe, "_unpack_latents") and getattr(getattr(pipe_vae, "config", None), "latents_mean", None) is not None:
        vae_scale_factor = getattr(pipe, "vae_scale_factor", 8)
        z_dim = getattr(pipe_vae.config, "z_dim", len(pipe_vae.config.latents_mean))
        # Pipeline config holds these as plain Python lists; build the CPU
        # tensors once here and lazily migrate to (device, dtype) per call —
        # the diffusion loop fires this closure ~30-50 times per render, and
        # rebuilding from a list every step is pure waste (mirrors how the
        # ERNIE branch above pulls vae.bn directly, not from a list).
        qwen_mean_cpu = torch.tensor(pipe_vae.config.latents_mean).view(1, z_dim, 1, 1, 1)
        # 2.1 stores the standard deviation; legacy Qwen stores its inverse.
        qwen_std = torch.tensor(pipe_vae.config.latents_std)
        qwen_scale_cpu = (qwen_std if pipeline_class == "QwenImage21Pipeline" else 1.0 / qwen_std).view(1, z_dim, 1, 1, 1)
        qwen_norm_cache = {}

        def unpack_latents(latents, height, width):  # noqa: E306
            return pipe._unpack_latents(latents, height, width, vae_scale_factor)

        def preview_decoder(p, latents):  # noqa: E306
            key = (latents.device, latents.dtype)
            cached = qwen_norm_cache.get(key)
            if cached is None:
                cached = (
                    qwen_mean_cpu.to(device=latents.device, dtype=latents.dtype),
                    qwen_scale_cpu.to(device=latents.device, dtype=latents.dtype),
                )
                qwen_norm_cache[key] = cached
            mean, scale = cached
            unnorm = latents * scale + mean
            decoded = p.vae.decode(unnorm, return_dict=False)[0]
            # Qwen's image VAE returns `(B, C, T, H, W)` with T=1 for stills.
            # Slice the temporal dim out so the generic post-decode path's
            # `decoded[0].permute(1, 2, 0)` receives the expected 4-D shape.
            return decoded[:, :, 0]

    return unpack_latents, preview_decoder


def run_diffusers_inference(pipe, args, device: str, seed: int, generator, callback, init_image, qwen21_mps: bool):
    pipe_kwargs, accepted = build_common_pipe_kwargs(pipe, args, generator, callback)
    # Qwen 2.1 disables true CFG for None. An empty string enables the
    # unconditional branch when Omni's default guidance is requested.
    if args.qwen_fp8_transformer and args.guidance > 1:
        pipe_kwargs.setdefault("negative_prompt", "")
    if init_image is not None and "image" in accepted:
        pipe_kwargs["image"] = init_image
        # Disable VAE tiling for i2i — tiled encode of a small image
        # produces seams on the output (matches flux2 reference).
        set_vae_tiling(pipe, False)
        if args.image_strength is not None and "strength" in accepted:
            pipe_kwargs["strength"] = float(args.image_strength)
    # ERNIE-Image's prompt enhancer — only pass when the loaded pipeline
    # exposes the kwarg (signature filter keeps Z-Image and other models
    # unaffected).
    if args.use_pe and "use_pe" in accepted:
        pipe_kwargs["use_pe"] = True
    if qwen21_mps:
        if "output_type" not in accepted:
            message = "Qwen Image 2.1 runtime cannot return latents; reinstall the local image runtime"
            print("USER_ERROR:torch_runtime_broken", file=sys.stderr, flush=True)
            print(f"❌ {message}", file=sys.stderr, flush=True)
            raise RuntimeError(message)
        pipe_kwargs["output_type"] = "latent"

    print("STAGE:inference", file=sys.stderr, flush=True)
    print(
        f"🎨 {args.model} generate seed={seed} {args.width}x{args.height} steps={args.steps} "
        f"guidance={args.guidance} device={device} references={len(args.reference_images)}",
        file=sys.stderr,
    )

    with torch.inference_mode():
        result = pipe(**pipe_kwargs)
        images = (
            decode_qwen21_latents(pipe, result.images, int(args.height), int(args.width))
            if qwen21_mps
            else result.images
        )
    return images


@install_hf_error_handler
def main() -> None:
    args = parse_args()

    input_count = len(args.reference_images) + bool(args.image_path)
    if args.reference_images and args.pipeline_class != "QwenImage21Pipeline":
        raise ValueError("Reference images require QwenImage21Pipeline")
    if args.pipeline_class == "QwenImage21Pipeline" and input_count > 10:
        raise ValueError("Qwen Image 2.1 accepts at most 10 input images")

    device = pick_device(args.device)
    dtype = torch.bfloat16 if device in ("mps", "cuda") else torch.float32

    pipe, placement = load_pipeline(
        args.repo,
        device,
        dtype,
        pipeline_class=args.pipeline_class,
        text_encoder_repo=args.text_encoder_repo,
        text_encoder_class=args.text_encoder_class,
        tokenizer_class=args.tokenizer_class,
        revision=args.revision,
        text_encoder_revision=args.text_encoder_revision,
        qwen_fp8_transformer=args.qwen_fp8_transformer,
        pipeline_files=args.pipeline_files,
    )
    emit_image_execution_marker(
        "diffusers-image",
        args.device,
        device,
        placement,
        ["torch", "diffusers", "transformers", "accelerate"],
    )

    pipe, init_image = load_conditioning_images(pipe, args)

    apply_memory_optimizations(pipe, width=args.width, height=args.height)
    apply_loras(pipe, args.lora_paths or [], args.lora_scales or [])

    qwen21_mps = args.pipeline_class == "QwenImage21Pipeline" and device == "mps"
    if qwen21_mps:
        if getattr(pipe.vae, "dtype", None) != torch.float32:
            pipe.vae.to(dtype=torch.float32)
        encode_references_in_vae_dtype(pipe)
        release_text_encoder_before_denoising(pipe)

    seed = args.seed if args.seed is not None else int(torch.randint(0, 2**31 - 1, (1,)).item())
    generator = make_generator(device, seed)

    unpack_latents, preview_decoder = build_preview_hooks(pipe, args.pipeline_class)
    callback = make_stepwise_callback(
        args.stepwise_image_output_dir,
        pipe,
        int(args.height),
        int(args.width),
        unpack_latents=unpack_latents,
        preview_decoder=preview_decoder,
    )

    images = run_diffusers_inference(pipe, args, device, seed, generator, callback, init_image, qwen21_mps)
    image = images[0]
    image.save(args.output)

    log_stepwise_summary(callback)

    if args.metadata:
        write_sidecar(args.output, common_image_metadata(args, seed))

    empty_device_cache(device, synchronize=True)

    print(f"✅ {args.model} saved {args.output} (seed={seed})", file=sys.stderr)


if __name__ == "__main__":
    main()
