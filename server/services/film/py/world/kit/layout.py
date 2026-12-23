"""The world scene as plain numbers: its shots, cameras and lights. Standard library only.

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


def shots(ctx, data=None):
    """`[{id, label, kind, start, end, ...}]` tiling the timeline, cut on frames.

    The directed shots (`direction.shots` in world.json) when there are any: each from its start to the next
    one's, the last to the end, with its framing as `kind` and its subject, anchor, shoulder, lens and move.
    Otherwise three equal shots: Wide, Plan and Hero.
    """
    fps = ctx.fps
    duration = float((ctx.song or {}).get("durationSec") or 0.0)
    end = math.ceil(duration * fps - 1e-9) / fps
    directed = ((data or {}).get("direction") or {}).get("shots") or []
    if directed:
        out = []
        for entry in directed:
            start = round(float(entry["start"]) * fps) / fps
            # A shot that starts at or past the end (or on its predecessor's frame) is left out.
            if start >= end or (out and start <= out[-1]["start"]):
                continue
            if out:
                out[-1]["end"] = start
            out.append({"id": entry["id"], "label": entry["label"], "kind": entry["framing"], "start": start, "end": end,
                        "subject": entry.get("subject"), "anchor": entry.get("anchor"), "over": entry.get("over"),
                        "fovDeg": entry.get("fovDeg"), "move": entry.get("move") or "static"})
        if out:
            return out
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


# Subject framings: (lens mm, the height in meters the frame holds, degrees off the subject's front).
FRAMINGS = {"medium": (40.0, 1.3, 25.0), "close_up": (60.0, 0.5, 15.0), "dolly": (35.0, 1.9, 90.0), "over_shoulder": (40.0, None, 0.0)}
MOVE_SCALE = {"static": (1.0, 1.0), "push_in": (1.15, 0.8), "pull_out": (0.8, 1.15)}
# Where on a figure the camera looks: the chest, or the eyes for a close-up, as a share of its height.
CHEST, EYES = 0.72, 0.92
# Seated, a figure's chest and eyes drop by about this share of its standing height.
SEATED_DROP = 0.25
# A held prop is this far in front of the one holding it, at this share of their height.
HELD_REACH_M, HELD_SHARE = 0.3, 0.6
# How far inside the walls and below the ceiling a camera stays.
WALL_MARGIN_M = 0.15


def _size(data, slug):
    for asset in data.get("assets") or []:
        if asset["slug"] == slug:
            return asset
    return None


def focus(data, state, slug, share=CHEST):
    """`{point: [x, y, z], heading}`: where `slug` is at this moment (`state` from portos_film/actions.state_at,
    or None), the point on it a camera looks at, and the way it faces (degrees, 0 toward -Y)."""
    asset = _size(data, slug)
    placement = next((p for p in data.get("placements") or [] if p["slug"] == slug), None)
    if asset is None or placement is None:
        return None
    height = asset["sizeMeters"]["z"]
    actors = (state or {}).get("actors") or {}
    props = (state or {}).get("props") or {}
    if slug in actors:
        actor = actors[slug]
        seated = dict(actor.get("layers") or []).get("sit", 0.0)
        z = height * (share - SEATED_DROP * seated) + placement["position"][2]
        return {"point": [actor["position"][0], actor["position"][1], z], "heading": actor["heading"]}
    prop = props.get(slug)
    if prop and prop.get("heldBy") and prop["heldBy"] in actors:
        holder = actors[prop["heldBy"]]
        held = _size(data, prop["heldBy"])
        seated = dict(holder.get("layers") or []).get("sit", 0.0)
        z = (held["sizeMeters"]["z"] if held else 1.6) * (HELD_SHARE - SEATED_DROP * seated)
        fx, fy = _front(holder["heading"])
        return {"point": [holder["position"][0] + fx * HELD_REACH_M, holder["position"][1] + fy * HELD_REACH_M, z], "heading": holder["heading"]}
    if prop and prop.get("position"):
        x, y, z = prop["position"]
        return {"point": [x, y, z + height / 2.0], "heading": prop.get("heading") or 0.0}
    x, y, z = placement["position"]
    share = share if asset["type"] == "character" else 0.5
    return {"point": [x, y, z + height * share], "heading": float(placement.get("rotationDeg") or 0.0)}


def _anchor_focus(data, anchor_id):
    anchor = next((a for a in data.get("anchors") or [] if a["id"] == anchor_id), None)
    if anchor is None:
        return None
    x, y, z = anchor["position"]
    # A standing spot on the floor is looked at chest high; a spot on a surface, at the surface.
    return {"point": [x, y, z if z > 0.05 else 1.2], "heading": float(anchor.get("facingDeg") or 0.0)}


def _front(heading):
    h = math.radians(heading)
    return (math.sin(h), -math.cos(h))


def _inside(room, location):
    """Keep a camera inside the walls and under the ceiling; the open front (-Y) has no wall."""
    half_w = room["widthM"] / 2.0 - WALL_MARGIN_M
    x = max(-half_w, min(half_w, location[0]))
    y = min(room["depthM"] / 2.0 - WALL_MARGIN_M, location[1])
    z = max(0.2, min(room["heightM"] - 0.1, location[2]))
    return (x, y, z)


def _directed(data, entry, t, aspect, state, reach):
    """A subject framing's camera, or None when it has nothing to frame (the shot then shows the wide view)."""
    room = data["room"]
    kind = entry["kind"]
    share = EYES if kind == "close_up" else CHEST
    subject = focus(data, state, entry["subject"], share) if entry.get("subject") else None
    subject = subject or (_anchor_focus(data, entry["anchor"]) if entry.get("anchor") else None)
    if subject is None:
        return None
    lens, fit, off = FRAMINGS[kind]
    if entry.get("fovDeg"):
        lens = lens_for_fov(entry["fovDeg"], aspect)
    begin, finish = MOVE_SCALE.get(entry.get("move") or "static", (1.0, 1.0))
    scale = begin + (finish - begin) * _ease(_progress(entry, t))
    target = subject["point"]
    if kind == "over_shoulder":
        over = focus(data, state, entry["over"], EYES) if entry.get("over") else None
        if over is None:
            return None
        dx, dy = target[0] - over["point"][0], target[1] - over["point"][1]
        length = math.hypot(dx, dy)
        # A subject at the shoulder itself (or the shoulder framing its own figure): look the way that figure faces.
        ux, uy = (dx / length, dy / length) if length > 0.1 else _front(over["heading"])
        if length <= 0.1:
            target = (over["point"][0] + ux * HELD_REACH_M, over["point"][1] + uy * HELD_REACH_M, target[2])
        back = 0.7 * scale
        # Behind and to the right of the shoulder, a little above the eyes.
        location = (over["point"][0] - ux * back + uy * 0.3, over["point"][1] - uy * back - ux * 0.3, over["point"][2] + 0.1)
    else:
        sensor_v = SENSOR_MM / aspect if aspect >= 1.0 else SENSOR_MM
        half_v = math.atan((sensor_v / 2.0) / lens)
        distance = (fit / 2.0) / math.tan(half_v) * scale
        fx, fy = _front(subject["heading"] + off)
        location = (target[0] + fx * distance, target[1] + fy * distance, target[2])
    return {"location": _inside(room, location), "target": tuple(target), "lens": lens, "clipEnd": reach * 10.0}


def camera(data, entry, t, aspect, state=None):
    """`{location, target, lens, clipEnd}` for the shot `entry` at time `t`.

    `state` (portos_film/actions.state_at at `t`) is where the beats have the cast and props, so a directed
    shot follows its subject; without it each asset stands where it was placed.
    """
    room = data["room"]
    width, depth, height = room["widthM"], room["depthM"], room["heightM"]
    reach = math.sqrt(width * width + depth * depth + height * height)
    kind = entry["kind"]
    p = _ease(_progress(entry, t))
    if kind in FRAMINGS:
        directed = _directed(data, entry, t, aspect, state, reach)
        if directed is not None:
            return directed
        kind = "wide"
    # A directed shot's own lens and move; the scene's own shots (no `move`) keep their gentle drift.
    move = entry.get("move")
    chosen = lens_for_fov(entry["fovDeg"], aspect) if entry.get("fovDeg") else None
    begin, finish = MOVE_SCALE.get(move or "static", (1.0, 1.0))
    scale = begin + (finish - begin) * p
    if kind == "wide":
        eye = room["cameraHeightM"]
        lens = chosen or lens_for_fov(room["fovDeg"], aspect)
        # Stand back from the open front until the room's width fits the field of view.
        half_fov = math.atan((SENSOR_MM / 2.0) / lens)
        back = (width / 2.0) / math.tan(half_fov) if half_fov > 0 else depth
        back = back * (1.0 - 0.08 * p) if move is None else back * scale
        location = (0.0, -depth / 2.0 - back, eye)
        target = (0.0, 0.0, eye)
    elif kind == "plan":
        lens = chosen or 35.0
        half_fov = math.atan((SENSOR_MM / 2.0) / lens)
        fit = max(width, depth * aspect) / 2.0 / math.tan(half_fov)
        location = (0.0, -0.001, height + fit * 1.1 * scale)
        target = (0.0, 0.0, 0.0)
    else:
        lens = chosen or 28.0
        # The hero shot's push: its own (no move), held still, or run forward or back.
        sweep = {"static": 0.0, "push_in": p, "pull_out": 1.0 - p}.get(move, p)
        angle = math.radians(-40.0 + 15.0 * sweep)
        radius = reach * (0.75 - 0.15 * sweep)
        location = (math.sin(angle) * radius, -math.cos(angle) * radius, min(height * 0.85, 1.0 + 0.6 * height))
        target = (0.0, 0.0, height * 0.35)
    return {"location": location, "target": target, "lens": lens, "clipEnd": reach * 10.0}


# Mood presets: the sky's strength, then (energy, color temperature K) of the key (a sun through the window
# side), the fill (an area light under the ceiling, energy per square meter of floor) and the rim (an area
# light behind the room toward the camera), and the default watts and temperature of a lamp on an asset.
LIGHTING = {
    "daylight": {"world": 0.6, "key": (2.0, 5800.0), "fill": (120.0, 5200.0), "rim": (0.0, 6500.0), "lamp": (40.0, 2700.0)},
    "warm_desk_lamp": {"world": 0.12, "key": (0.3, 4500.0), "fill": (25.0, 3000.0), "rim": (150.0, 3200.0), "lamp": (80.0, 2600.0)},
    "dusk": {"world": 0.25, "key": (1.2, 2600.0), "fill": (40.0, 3600.0), "rim": (200.0, 7500.0), "lamp": (50.0, 2700.0)},
    "noir": {"world": 0.03, "key": (3.0, 6000.0), "fill": (8.0, 5000.0), "rim": (400.0, 6500.0), "lamp": (60.0, 3000.0)},
    "studio": {"world": 0.4, "key": (3.0, 5600.0), "fill": (60.0, 5600.0), "rim": (300.0, 5600.0), "lamp": (40.0, 3200.0)},
}


def kelvin_rgb(kelvin):
    """An RGB color (0-1) for a color temperature, by the usual blackbody fit (Tanner Helland)."""
    k = max(1000.0, min(40000.0, kelvin)) / 100.0
    red = 255.0 if k <= 66 else 329.698727446 * ((k - 60) ** -0.1332047592)
    green = 99.4708025861 * math.log(k) - 161.1195681661 if k <= 66 else 288.1221695283 * ((k - 60) ** -0.0755148492)
    if k >= 66:
        blue = 255.0
    elif k <= 19:
        blue = 0.0
    else:
        blue = 138.5177312231 * math.log(k - 10) - 305.0447927307
    return tuple(round(max(0.0, min(255.0, c)) / 255.0, 6) for c in (red, green, blue))


def lights(data):
    """`{"world": strength, "lights": [{name, type, energy, color, location, target, size}]}` for the scene.

    Without `direction.lighting` these are the scene's first lights, unchanged: a white ceiling area light and a
    window sun. With it, the preset's key, fill and rim scaled by `key`, `fill` and `rim`, the key at
    `colorTempK`, the sky at `worldStrength`, and a point lamp just above each practical's asset.
    """
    room = data["room"]
    width, depth, height = room["widthM"], room["depthM"], room["heightM"]
    ceiling = {"name": "Ceiling", "type": "AREA", "location": (0.0, 0.0, height - 0.05), "target": (0.0, 0.0, 0.0),
               "size": max(width, depth) * 0.6}
    window = {"name": "Window", "type": "SUN", "location": (width, -depth, height * 2.0), "target": (0.0, 0.0, 0.0), "size": None}
    lighting = (data.get("direction") or {}).get("lighting")
    if not lighting:
        white = (1.0, 1.0, 1.0)
        return {"world": 0.6, "lights": [{**ceiling, "energy": 120.0 * width * depth, "color": white},
                                          {**window, "energy": 2.0, "color": white}]}
    preset = LIGHTING[lighting["preset"]]
    key_energy, key_temp = preset["key"]
    fill_energy, fill_temp = preset["fill"]
    rim_energy, rim_temp = preset["rim"]
    out = [
        {**window, "name": "Key", "energy": key_energy * lighting.get("key", 1.0), "color": kelvin_rgb(lighting.get("colorTempK") or key_temp)},
        {**ceiling, "name": "Fill", "energy": fill_energy * width * depth * lighting.get("fill", 1.0), "color": kelvin_rgb(fill_temp)},
    ]
    rim = rim_energy * lighting.get("rim", 1.0)
    if rim > 0:
        out.append({"name": "Rim", "type": "AREA", "energy": rim, "color": kelvin_rgb(rim_temp), "location": (0.0, depth / 2.0 - 0.2, height * 0.8),
                    "target": (0.0, -depth / 2.0, height * 0.3), "size": width * 0.5})
    lamp_watts, lamp_temp = preset["lamp"]
    for index, lamp in enumerate(lighting.get("practicals") or []):
        asset = _size(data, lamp["slug"])
        placement = next((p for p in data.get("placements") or [] if p["slug"] == lamp["slug"]), None)
        if asset is None or placement is None:
            continue
        x, y, z = placement["position"]
        top = (x, y, z + asset["sizeMeters"]["z"] + 0.05)
        out.append({"name": "Lamp %d %s" % (index + 1, lamp["slug"]), "type": "POINT", "energy": lamp.get("watts", lamp_watts),
                    "color": kelvin_rgb(lamp.get("colorTempK") or lamp_temp), "location": top, "target": (x, y, z), "size": 0.05})
    return {"world": lighting.get("worldStrength", preset["world"]), "lights": out}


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
