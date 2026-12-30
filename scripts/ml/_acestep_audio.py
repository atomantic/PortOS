"""The two torchaudio transforms ACE-Step uses, for the runtime that omits torchaudio.

`_acestep_shims.py` hands these to `acestep.*` modules. Both reproduce torchaudio
2.11.1 at the settings ACE-Step passes, including tensor dtypes and buffer names:
`mel_scale.fb` is a key in the vocoder checkpoint, which loads strictly.
Adapted from torchaudio (BSD-2-Clause, see THIRD_PARTY_NOTICES.md).
"""

import math

import torch
import torch.nn.functional as F

LOWPASS_FILTER_WIDTH = 6
ROLLOFF = 0.99

# Slaney mel scale: linear below 1 kHz, logarithmic above.
HZ_PER_MEL = 200.0 / 3
LOG_START_HZ = 1000.0
LOG_START_MEL = LOG_START_HZ / HZ_PER_MEL
LOG_STEP = math.log(6.4) / 27.0


def _hz_to_mel(freq):
    if freq < LOG_START_HZ:
        return freq / HZ_PER_MEL
    return LOG_START_MEL + math.log(freq / LOG_START_HZ) / LOG_STEP


def _mel_to_hz(mels):
    return torch.where(
        mels < LOG_START_MEL,
        HZ_PER_MEL * mels,
        LOG_START_HZ * torch.exp(LOG_STEP * (mels - LOG_START_MEL)),
    )


class Resample(torch.nn.Module):
    """Hann-windowed sinc resampling of (..., time) waveforms."""

    def __init__(self, orig_freq, new_freq, *, dtype=None):
        super().__init__()
        gcd = math.gcd(orig_freq, new_freq)
        self.orig, self.new = orig_freq // gcd, new_freq // gcd
        if self.orig == self.new:
            return
        base_freq = min(self.orig, self.new) * ROLLOFF
        self.width = math.ceil(LOWPASS_FILTER_WIDTH * self.orig / base_freq)
        # Without an explicit dtype the kernel is computed in float64 and stored as float32.
        idx = torch.arange(-self.width, self.width + self.orig, dtype=dtype or torch.float64)[None, None] / self.orig
        t = torch.arange(0, -self.new, -1, dtype=dtype)[:, None, None] / self.new + idx
        t = (t * base_freq).clamp_(-LOWPASS_FILTER_WIDTH, LOWPASS_FILTER_WIDTH)
        window = torch.cos(t * math.pi / LOWPASS_FILTER_WIDTH / 2) ** 2
        t *= math.pi
        kernel = torch.where(t == 0, torch.ones_like(t), t.sin() / t)
        kernel *= window * (base_freq / self.orig)
        self.register_buffer("kernel", kernel.to(dtype or torch.float32))

    def forward(self, waveform):
        if self.orig == self.new:
            return waveform
        *batch, length = waveform.shape
        padded = F.pad(waveform.reshape(-1, 1, length), (self.width, self.width + self.orig))
        resampled = F.conv1d(padded, self.kernel, stride=self.orig).transpose(1, 2).flatten(1)
        # torchaudio rounds the length through float32; keep that so long renders match it exactly.
        target = int(torch.ceil(torch.tensor(self.new * length / self.orig, dtype=torch.float32)))
        return resampled[:, :target].reshape(*batch, -1)


class MelScale(torch.nn.Module):
    """Slaney mel filterbank applied to (..., n_stft, time) spectrograms."""

    def __init__(self, n_mels, sample_rate, f_min, f_max, n_stft, norm, mel_scale):
        super().__init__()
        if (norm, mel_scale) != ("slaney", "slaney"):
            raise ValueError(f"MelScale supports only slaney norm and scale, got {norm!r} and {mel_scale!r}")
        freqs = torch.linspace(0, sample_rate // 2, n_stft)[:, None]
        edges = _mel_to_hz(torch.linspace(_hz_to_mel(f_min), _hz_to_mel(f_max), n_mels + 2))
        low, centre, high = edges[:-2], edges[1:-1], edges[2:]
        triangles = torch.minimum((freqs - low) / (centre - low), (high - freqs) / (high - centre)).clamp(min=0)
        self.register_buffer("fb", triangles * (2.0 / (high - low)))

    def forward(self, specgram):
        return torch.matmul(specgram.transpose(-1, -2), self.fb).transpose(-1, -2)
