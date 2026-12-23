"""The world scene as plain numbers: its shots and cameras. Standard library only.

world.json (see film.py) is the source; every function here is pure, so a
frame never depends on the one before it.
"""

import json
import math
import os

SENSOR_MM = 36.0
WALL_THICK_M = 0.05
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


def _wall_frames(room):
    """Each wall as `(name, length, place)`: `place(a0, a1, z0, z1)` turns a span along it into a box."""
    width, depth = room["widthM"], room["depthM"]
    half = WALL_THICK_M / 2.0

    def along_x(y):
        return lambda a0, a1, z0, z1: ((a1 - a0, WALL_THICK_M, z1 - z0), ((a0 + a1) / 2.0, y, z0))

    def along_y(x):
        return lambda a0, a1, z0, z1: ((WALL_THICK_M, a1 - a0, z1 - z0), (x, (a0 + a1) / 2.0, z0))

    return (("back", width, along_x(depth / 2.0 + half)),
            ("left", depth, along_y(-width / 2.0 - half)),
            ("right", depth, along_y(width / 2.0 + half)))


def shell_boxes(room, kind):
    """The plain room as boxes `{name, size, location}` (bottom face centered on `location`).

    The floor; the back, left and right walls (the front stays open for the
    camera) with each door and window cut out; and the ceiling when the room
    has one, left off the Plan shot so it can look down on the room. An
    opening's `offsetM` is its center along the wall from the wall's center:
    toward +X on the back wall, toward the back (+Y) on the side walls.
    """
    width, depth, height = room["widthM"], room["depthM"], room["heightM"]
    boxes = [{"name": "Floor", "size": (width, depth, WALL_THICK_M), "location": (0.0, 0.0, -WALL_THICK_M)}]
    openings = room.get("openings") or []
    for wall, length, place in _wall_frames(room):
        holes = [(max(-length / 2.0, o["offsetM"] - o["widthM"] / 2.0), min(length / 2.0, o["offsetM"] + o["widthM"] / 2.0),
                  max(0.0, o["sillM"]), min(height, o["sillM"] + o["heightM"])) for o in openings if o["wall"] == wall]
        # Slice the wall at every opening's side edges; in each slice, the wall is what the openings there leave.
        edges = sorted({-length / 2.0, length / 2.0, *(a for hole in holes for a in hole[:2] if -length / 2.0 < a < length / 2.0)})
        spans = []
        for a0, a1 in zip(edges, edges[1:]):
            middle = (a0 + a1) / 2.0
            cursor = 0.0
            for bottom, top in sorted((h[2], h[3]) for h in holes if h[0] < middle < h[1]):
                if bottom > cursor:
                    spans.append((a0, a1, cursor, bottom))
                cursor = max(cursor, top)
            if cursor < height:
                spans.append((a0, a1, cursor, height))
        for index, (a0, a1, z0, z1) in enumerate(spans):
            if a1 - a0 <= 1e-6 or z1 - z0 <= 1e-6:
                continue
            size, location = place(a0, a1, z0, z1)
            boxes.append({"name": "%s wall %d" % (wall.capitalize(), index + 1), "size": size, "location": location})
    if room.get("ceiling") and kind != "plan":
        boxes.append({"name": "Ceiling", "size": (width, depth, WALL_THICK_M), "location": (0.0, 0.0, height)})
    return boxes
