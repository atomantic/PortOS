"""The world scene as plain numbers: its shots and cameras. Standard library only.

world.json (see film.py) is the source; every function here is pure, so a
frame never depends on the one before it.
"""

import json
import math
import os

SENSOR_MM = 36.0
SHOTS = (("wide", "Wide"), ("plan", "Plan"), ("hero", "Hero"))


def load(src):
    with open(os.path.join(src, "world.json"), encoding="utf-8") as handle:
        return json.load(handle)


def shots(ctx):
    """`[{id, label, kind, start, end}]`: three equal shots tiling the timeline, cut on frames."""
    fps = ctx.fps
    duration = float((ctx.song or {}).get("durationSec") or 0.0)
    end = math.ceil(duration * fps - 1e-9) / fps
    edges = [round(end * index / len(SHOTS) * fps) / fps for index in range(len(SHOTS))] + [end]
    return [{"id": "s%03d" % ((index + 1) * 10), "label": label, "kind": kind, "start": edges[index], "end": edges[index + 1]}
            for index, (kind, label) in enumerate(SHOTS)]


def lens_for_fov(fov_deg, aspect):
    """The focal length whose horizontal field of view is `fov_deg` on a 36 mm sensor (fitted to the wider side)."""
    half = math.radians(max(1.0, min(179.0, fov_deg))) / 2.0
    lens = (SENSOR_MM / 2.0) / math.tan(half)
    # Blender fits the sensor to the wider side; a portrait frame keeps the same horizontal view.
    return lens if aspect >= 1.0 else lens / aspect


def _progress(entry, t):
    span = entry["end"] - entry["start"]
    return 0.0 if span <= 0 else max(0.0, min(1.0, (t - entry["start"]) / span))


def _ease(p):
    return p * p * (3.0 - 2.0 * p)


def camera(data, entry, t, aspect):
    """`{location, target, lens, clipEnd}` for the shot `entry` at time `t`."""
    room = data["room"]
    width, depth, height = room["widthM"], room["depthM"], room["heightM"]
    reach = math.sqrt(width * width + depth * depth + height * height)
    kind = entry["kind"]
    p = _ease(_progress(entry, t))
    if kind == "wide":
        eye = room["cameraHeightM"]
        lens = lens_for_fov(room["fovDeg"], aspect)
        # Stand back from the open front until the room's width fits the field of view.
        half_fov = math.atan((SENSOR_MM / 2.0) / lens)
        back = (width / 2.0) / math.tan(half_fov) if half_fov > 0 else depth
        location = (0.0, -depth / 2.0 - back * (1.0 - 0.08 * p), eye)
        target = (0.0, 0.0, eye)
    elif kind == "plan":
        lens = 35.0
        half_fov = math.atan((SENSOR_MM / 2.0) / lens)
        fit = max(width, depth * aspect) / 2.0 / math.tan(half_fov)
        location = (0.0, -0.001, height + fit * 1.1)
        target = (0.0, 0.0, 0.0)
    else:
        lens = 28.0
        angle = math.radians(-40.0 + 15.0 * p)
        radius = reach * (0.75 - 0.15 * p)
        location = (math.sin(angle) * radius, -math.cos(angle) * radius, min(height * 0.85, 1.0 + 0.6 * height))
        target = (0.0, 0.0, height * 0.35)
    return {"location": location, "target": target, "lens": lens, "clipEnd": reach * 10.0}
