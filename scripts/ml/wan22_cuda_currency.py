"""Reject stale Wan 2.2 CUDA environments against the installed package lock."""

import importlib.metadata as metadata
import re
import sys
from pathlib import Path

pins = re.findall(r'^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;\\]+)', Path(sys.argv[1]).read_text(encoding='utf-8'), re.M)
assert pins, 'empty runtime lock'
current = sys.version_info[:2] == (3, 11) and not (Path(sys.base_prefix) / 'conda-meta').is_dir()
try:
    current = current and all(metadata.version(name) == version for name, version in pins)
except metadata.PackageNotFoundError:
    current = False
# Repair syncs away retired video dependencies; the runner uses the host FFmpeg.
current = current and all(next(metadata.distributions(name=name), None) is None for name in ('av', 'imageio', 'imageio-ffmpeg'))
sys.exit(0 if current else 78)
