"""Stand-ins for omitted upstream ACE-Step imports in the Apple Silicon and CUDA locks.

At ACESTEP_PIN the inference path imports spacy, librosa, torchaudio, torchvision
and loguru but reaches only `torchaudio.transforms.Resample`/`MelScale`,
`torchvision.transforms.Compose`/`Normalize` and loguru's `logger`: spacy serves
a sentence splitter with no callers, librosa is used only under
`music_vocoder.py`'s `__main__`, `torchaudio.load` reads audio-to-audio input the
runner never passes, and `torchaudio.save` is replaced by the runner. Re-check
that surface when bumping the pin.

The stand-ins are handed only to `acestep.*` modules and never enter
`sys.modules`, so the availability probes in transformers, diffusers and
accelerate keep reporting these packages as not installed. A package that is
installed (the CUDA locks retain torchaudio) is never replaced.

Stdlib-only at import time.
"""

import builtins
import importlib.util
import logging
import sys
from types import SimpleNamespace


def _unavailable(package, feature):
    def fail(*_args, **_kwargs):
        raise RuntimeError(f"{package} is not installed: ACE-Step's {feature} is not part of this runtime")

    return fail


def _spacy():
    languages = {"ar": "Arabic", "en": "English", "es": "Spanish", "ja": "Japanese", "zh": "Chinese"}
    splitter = _unavailable("spacy", "sentence splitter")
    return SimpleNamespace(lang=SimpleNamespace(**{
        code: SimpleNamespace(**{name: splitter}) for code, name in languages.items()
    }))


def _torchaudio():
    # Deferred: _acestep_audio.py imports torch.
    def resample(*args, **kwargs):
        from _acestep_audio import Resample

        return Resample(*args, **kwargs)

    def mel_scale(*args, **kwargs):
        from _acestep_audio import MelScale

        return MelScale(*args, **kwargs)

    return SimpleNamespace(
        load=_unavailable("torchaudio", "audio-to-audio input"),
        transforms=SimpleNamespace(Resample=resample, MelScale=mel_scale),
    )


def _compose(transforms):
    def apply(value):
        for transform in transforms:
            value = transform(value)
        return value

    return apply


def _normalize(mean, std, inplace=False):
    """`torchvision.transforms.Normalize` for float tensors shaped (..., C, H, W)."""

    def apply(tensor):
        import torch

        if not tensor.is_floating_point():
            raise TypeError(f"Normalize needs a float tensor, got {tensor.dtype}")
        if tensor.ndim < 3:
            raise ValueError(f"Normalize needs a (..., C, H, W) tensor, got shape {tuple(tensor.shape)}")
        mean_t = torch.as_tensor(mean, dtype=tensor.dtype, device=tensor.device)
        std_t = torch.as_tensor(std, dtype=tensor.dtype, device=tensor.device)
        if (std_t == 0).any():
            raise ValueError("Normalize std must not be zero")
        if mean_t.ndim == 1:
            mean_t = mean_t.view(-1, 1, 1)
        if std_t.ndim == 1:
            std_t = std_t.view(-1, 1, 1)
        if not inplace:
            tensor = tensor.clone()
        return tensor.sub_(mean_t).div_(std_t)

    return apply


def _torchvision():
    return SimpleNamespace(transforms=SimpleNamespace(Compose=_compose, Normalize=_normalize))


def _loguru():
    """loguru's `logger`: stderr output, `{}` formatting applied only when given arguments."""
    log = logging.getLogger("acestep")
    if not log.handlers:
        handler = logging.StreamHandler(sys.stderr)
        handler.setFormatter(logging.Formatter("%(asctime)s | %(levelname)-8s | %(name)s - %(message)s"))
        log.addHandler(handler)
        log.setLevel(logging.DEBUG)
        log.propagate = False

    def writer(level, **options):
        def write(message, *args, **kwargs):
            text = str(message)
            if args or kwargs:
                text = text.format(*args, **kwargs)
            log.log(level, "%s", text, **options)

        return write

    return SimpleNamespace(logger=SimpleNamespace(
        debug=writer(logging.DEBUG),
        info=writer(logging.INFO),
        warning=writer(logging.WARNING),
        error=writer(logging.ERROR),
        exception=writer(logging.ERROR, exc_info=True),
    ))


_BUILDERS = {
    "spacy": _spacy,
    "librosa": SimpleNamespace,
    "torchaudio": _torchaudio,
    "torchvision": _torchvision,
    "loguru": _loguru,
}


def install_acestep_shims():
    """Call before importing `acestep.pipeline_ace_step`. Safe to call twice."""
    real_import = builtins.__import__
    if getattr(real_import, "serves_acestep_shims", False):
        return
    stubs = {
        name: build()
        for name, build in _BUILDERS.items()
        if name not in sys.modules and importlib.util.find_spec(name) is None
    }
    if not stubs:
        return

    def shim_import(name, globals=None, locals=None, fromlist=(), level=0):
        top, *path = name.split(".")
        importer = str((globals or {}).get("__name__", ""))
        if level or top not in stubs or importer.split(".")[0] != "acestep":
            return real_import(name, globals, locals, fromlist, level)
        # As `__import__` does: `from a.b import c` gets a.b, `import a.b` gets a.
        module = stubs[top]
        for part in path if fromlist else ():
            module = getattr(module, part)
        return module

    shim_import.serves_acestep_shims = True
    builtins.__import__ = shim_import
