"""
Shared LoRA application for `flux2_macos.py` and `z_image_turbo.py`.

diffusers converts the adapter's keys (`lora_state_dict`) and PortOS adds the
deltas itself: each targeted linear layer holds its adapter tensors as
non-persistent buffers, so they follow `.to()` and CPU offload, and one forward
hook adds `B(A(x)) * scale` (LoRA) or `kron(w1, w2)(x) * scale` (LoKr) to the
layer's output. The arithmetic and the dtype rules match peft 0.21, so a seed
renders the same image.
"""

import math
import re
import sys
from pathlib import Path

# mflux trains FLUX.2 double-block attention `to_out` as a bare Linear and
# exports the key `...transformer_blocks.N.attn.to_out.lora_*`. But diffusers'
# Flux2Attention wraps that projection in `ModuleList([Linear, Dropout])`, so
# an adapter can only attach to the inner `.0` — the bare key names a ModuleList
# and the whole adapter would be rejected (silent base render). Insert the `.0`.
# The anchor `\.transformer_blocks` (leading dot) deliberately skips
# `single_transformer_blocks`, whose `to_out` IS a bare Linear in diffusers and
# is already correctly keyed. Every other mflux target (to_q/k/v, add_*_proj,
# to_add_out, ff.linear_in/out, ff_context, single to_qkv_mlp_proj/to_out)
# already matches diffusers Flux2 naming.
_TO_OUT_RE = re.compile(r"(\.transformer_blocks\.\d+\.attn\.to_out)(\.(?:lora_[AB]|alpha))")

_PREFIX = "transformer."
_LORA_PARTS = ("lora_A.weight", "lora_B.weight", "lora_B.bias")
_LOKR_PARTS = ("lokr_w1", "lokr_w1_a", "lokr_w1_b", "lokr_w2", "lokr_w2_a", "lokr_w2_b")


def _remap_mflux_flux2_keys(state_dict):
    """Return (remapped_dict, n_changed) with double-block to_out keys fixed."""
    out = {}
    changed = 0
    for k, v in state_dict.items():
        nk = _TO_OUT_RE.sub(lambda m: f"{m.group(1)}.0{m.group(2)}", k)
        if nk != k:
            changed += 1
        out[nk] = v
    return out, changed


def _lora_needs_to_out_remap(path) -> bool:
    """Cheap header-only peek — true iff this is an mflux-style FLUX.2 adapter
    keying double-block to_out without the diffusers `.0`."""
    try:
        from safetensors import safe_open
        with safe_open(path, framework="pt") as f:
            return any(_TO_OUT_RE.search(k) for k in f.keys())
    except Exception:
        return False  # not a safetensors / unreadable → let lora_state_dict handle it


def _read_lora(pipe, path):
    """The adapter as (diffusers-keyed state dict, adapter metadata or None).

    mflux double-block to_out keys are normalized to the diffusers `.0` form
    first when needed (passing a state_dict instead of the path)."""
    source = path
    if _lora_needs_to_out_remap(path):
        from safetensors.torch import load_file
        source, changed = _remap_mflux_flux2_keys(load_file(path))
        print(f"🔁 mflux adapter: remapped {changed} double-block to_out key(s) → diffusers .0 form",
              file=sys.stderr, flush=True)
    return type(pipe).lora_state_dict(source, return_lora_metadata=True)


def _group_by_module(weights):
    """{"module.path": {"lora_A.weight": tensor, ...}} from a flat state dict."""
    modules = {}
    for key, value in weights.items():
        part = next((p for p in _LORA_PARTS + _LOKR_PARTS if key.endswith(f".{p}")), None)
        if part is None:
            raise ValueError(f"unsupported adapter key {key} (DoRA, LoHa and convolutional LoKr are not supported)")
        modules.setdefault(key[: -len(part) - 1], {})[part] = value
    return modules


def _pattern_value(patterns, module_name, default):
    """peft's `rank_pattern` / `alpha_pattern` lookup: a key matches the whole
    module path or a dot-separated suffix of it."""
    for pattern, value in (patterns or {}).items():
        if re.match(rf"(.*\.)?({pattern})$", module_name):
            return value
    return default


def _adapter_term(name, layer, parts, config, scale):
    """Validate one adapter's tensors against one layer and place them beside its
    weight. Returns (kind, factor, tensors); raises without touching the model."""
    import torch

    if not isinstance(layer, torch.nn.Linear):
        raise ValueError(f"{name} is a {type(layer).__name__}, not a linear layer")
    weight = layer.weight
    # Same dtype rule as peft: follow a floating-point compute dtype (an int8
    # layer's scales, or what an SDNQ weight reports), else keep the file's.
    compute_dtype = getattr(layer, "weight_scale", weight).dtype
    dtype = compute_dtype if compute_dtype.is_floating_point else None

    def place(part):
        tensor = parts.get(part)
        return None if tensor is None else tensor.to(device=weight.device, dtype=dtype or tensor.dtype)

    out_features, in_features = layer.out_features, layer.in_features
    is_lokr = any(part in parts for part in _LOKR_PARTS)
    if is_lokr:
        if any(part in parts for part in _LORA_PARTS):
            raise ValueError(f"{name} mixes LoRA and LoKr weights")
        factors = []
        rank = None
        for side in ("w1", "w2"):
            full, a, b = (place(f"lokr_{side}{suffix}") for suffix in ("", "_a", "_b"))
            if full is None:
                if a is None or b is None:
                    raise ValueError(f"{name} is missing lokr_{side}")
                rank = a.shape[1]  # w2 wins over w1, as in diffusers' LoKr config
                full = a @ b
            factors.append(full)
        w1, w2 = factors
        rank = rank or max(w2.shape)
        if w1.ndim != 2 or w2.ndim != 2 or (w1.shape[0] * w2.shape[0], w1.shape[1] * w2.shape[1]) != (out_features, in_features):
            raise ValueError(
                f"{name} shape mismatch: LoKr factors {tuple(w1.shape)} x {tuple(w2.shape)} "
                f"on a {in_features} -> {out_features} layer"
            )
        tensors = (w1, w2.contiguous())
    else:
        down, up, bias = (place(part) for part in _LORA_PARTS)
        if down is None or up is None:
            raise ValueError(f"{name} is missing lora_A or lora_B")
        rank = down.shape[0]
        if (
            down.ndim != 2 or up.ndim != 2 or down.shape[1] != in_features
            or tuple(up.shape) != (out_features, rank)
            or (bias is not None and tuple(bias.shape) != (out_features,))
        ):
            raise ValueError(
                f"{name} shape mismatch: lora_A {tuple(down.shape)} and lora_B {tuple(up.shape)} "
                f"on a {in_features} -> {out_features} layer"
            )
        tensors = (down, up, bias)

    # Without adapter metadata the converters have already folded alpha into the
    # weights, so alpha equals the rank. With it, peft's defaults are 8 and 8.
    if config is None:
        r = alpha = rank
    else:
        r = _pattern_value(config.get("rank_pattern"), name, config.get("r", 8))
        alpha = _pattern_value(config.get("alpha_pattern"), name, config.get("alpha" if is_lokr else "lora_alpha", 8))
        if not is_lokr and r != rank:
            raise ValueError(f"{name} shape mismatch: metadata says rank {r}, the weights have rank {rank}")
    divisor = math.sqrt(r) if config and not is_lokr and config.get("use_rslora") else r
    return ("lokr" if is_lokr else "lora", scale * alpha / divisor, tensors)


def _fuse_lokr_targets(transformer, modules, attached):
    """BFL-format FLUX.2 LoKr targets fused QKV projections. A Kronecker delta
    cannot be split back into Q, K and V, so fuse the model's projections."""
    names = dict(transformer.named_modules())
    fused = {m for m in modules if m.rsplit(".", 1)[-1] in ("to_qkv", "to_added_qkv")}
    if fused <= names.keys() or not hasattr(transformer, "fuse_qkv_projections"):
        return
    if getattr(transformer, "is_quantized", False):
        raise ValueError("this LoKr targets fused QKV projections, which a quantized transformer cannot build")
    unfused = {"to_q", "to_k", "to_v", "add_q_proj", "add_k_proj", "add_v_proj"}
    if any(name.rsplit(".", 1)[-1] in unfused for name in attached):
        raise ValueError("this LoKr targets fused QKV projections; list it before the other LoRAs")
    # Fusion concatenates `weight` tensors, so int8 rows need their scales applied first.
    for name, module in names.items():
        if name.rsplit(".", 1)[-1] in unfused and hasattr(module, "dequantize"):
            transformer.set_submodule(name, module.dequantize())
    transformer.fuse_qkv_projections()


def _plan_lora(pipe, path, scale, attached):
    """Every (module name, term) this adapter adds. Raises before anything is
    attached, so a rejected adapter leaves nothing behind."""
    state_dict, metadata = _read_lora(pipe, path)
    if not all("lora" in key or "lokr" in key for key in state_dict):
        raise ValueError("Invalid adapter checkpoint. We currently support LoRA and LoKr.")
    weights = {k.removeprefix(_PREFIX): v for k, v in state_dict.items() if k.startswith(_PREFIX)}
    ignored = len(state_dict) - len(weights)
    if ignored:
        print(f"⚠️ ignoring {ignored} text-encoder / non-transformer LoRA key(s)", file=sys.stderr)
    if not weights:
        raise ValueError("no transformer LoRA keys")
    config = None
    if metadata is not None:
        config = {k.removeprefix(_PREFIX): v for k, v in metadata.items() if k.startswith(_PREFIX)}
    is_lokr = any(".lokr_" in key for key in weights)
    if not is_lokr and "lora_A" not in next(iter(weights)):
        from diffusers.utils.state_dict_utils import convert_unet_state_dict_to_peft
        weights = convert_unet_state_dict_to_peft(weights)
    modules = _group_by_module(weights)

    transformer = pipe.transformer
    if is_lokr:
        _fuse_lokr_targets(transformer, modules, attached)
    available = dict(transformer.named_modules())
    targets = [name for name in modules if name in available]
    if not targets:
        raise ValueError(f"none of the {len(modules)} target module(s) exist in {type(transformer).__name__}")
    if len(targets) < len(modules):
        print(
            f"⚠️ {len(modules) - len(targets)} of {len(modules)} LoRA target(s) are not in this model — "
            "applying the rest",
            file=sys.stderr,
        )
    return [(name, _adapter_term(name, available[name], modules[name], config, scale)) for name in targets]


def _attach(layer, terms) -> None:
    """Register one layer's adapter tensors and the single hook that sums them."""
    import torch
    import torch.nn.functional as F

    slots = []
    for i, (kind, factor, tensors) in enumerate(terms):
        names = [f"portos_lora_{i}_{j}" for j in range(len(tensors))]
        for name, tensor in zip(names, tensors):
            layer.register_buffer(name, tensor, persistent=False)
        slots.append((kind, factor, names))

    def add_deltas(module, args, output):
        x = args[0]
        out = output
        for kind, factor, names in slots:
            # Read through the module: `.to()` replaces the buffer tensors.
            tensors = [getattr(module, name) for name in names]
            adapter_input = x.to(tensors[0].dtype)
            if kind == "lora":
                down, up, bias = tensors
                out = out + F.linear(F.linear(adapter_input, down), up, bias) * factor
            else:
                # Built per call, as peft does: keeping the Kronecker product
                # would hold a weight-sized tensor for every targeted layer.
                out = out + F.linear(adapter_input, torch.kron(*tensors) * factor)
        return out.to(output.dtype)

    layer.register_forward_hook(add_deltas)


def apply_loras(pipe, lora_paths, lora_scales) -> None:
    """Best-effort LoRA application. On per-LoRA failure (e.g. shape
    mismatch from a Flux.1 LoRA loaded onto Flux.2 / Z-Image) we log and
    continue without that LoRA — the runner still produces a base render
    rather than aborting the whole job."""
    if not lora_paths:
        return
    if not hasattr(pipe, "lora_state_dict") or getattr(pipe, "transformer", None) is None:
        print(
            f"⚠️ pipeline {type(pipe).__name__} doesn't support transformer LoRAs — "
            f"skipping {len(lora_paths)} LoRA(s)",
            file=sys.stderr,
        )
        return
    terms = {}  # module name -> adapter terms, in LoRA order
    active = []
    for i, path in enumerate(lora_paths):
        print(f"🎚️  loading LoRA: {Path(path).name}", file=sys.stderr, flush=True)
        raw = lora_scales[i] if i < len(lora_scales) else "1.0"
        try:
            scale = float(raw)
        except (TypeError, ValueError):
            scale = 1.0
        try:
            plan = _plan_lora(pipe, path, scale, terms)
        except Exception as err:
            print(
                f"⚠️ LoRA load failed for {Path(path).name}: {type(err).__name__}: {err}",
                file=sys.stderr,
            )
            continue
        for name, term in plan:
            terms.setdefault(name, []).append(term)
        active.append((Path(path).name, scale))
    if not active:
        return
    for name, layer_terms in terms.items():
        _attach(pipe.transformer.get_submodule(name), layer_terms)
    print(f"✅ active LoRA adapters: {active}", file=sys.stderr)
