"""The world scene as plain numbers: its shots, cameras and lights. Standard library only.

world.json (see film.py) is the source; every function here is pure, so a
frame never depends on the one before it. Heights in world.json are measured
from the ground; `ground(x, y)` says how high that is, and is level at 0
unless a place model rises there (kit/land.py finds it in Blender).
"""

import json
import math
import os
from types import SimpleNamespace

from portos_film.actions import LYING_DEG, plan, tipped

SENSOR_MM = 36.0
WALL_THICK_M = 0.05
SHOTS = (("wide", "Wide"), ("plan", "Plan"), ("hero", "Hero"))
# A film that follows the beats: its framing of whoever walks, reads, uses something or plays an action of their own.
# Talking is seen close up, and everything else whole.
FOLLOWED = {"walk_to": "dolly", "read": "medium", "use": "medium", "act": "medium"}
FOLLOWED_LABELS = {"wide": "Wide", "full": "%s, all of it", "medium": "%s", "dolly": "%s, alongside", "close_up": "%s, close up"}
# It opens on the whole scene for this long, no shot is shorter than the next, and somebody already at it is cut to only
# while this much of the beat is left. So long after the last beat it shows the whole scene again, if that leaves it time to be seen.
OPENING_S, SHORTEST_S, LEFT_TO_SEE_S = 2.0, 1.5, 0.75
AFTER_S, CLOSING_S = 1.0, 2.0
# How far the open air goes: the land ends there, and the cameras see a little farther.
HORIZON_M = 6000.0
CLIP_START_M = 0.05


def level(_x, _y):
    """The ground where nothing says otherwise."""
    return 0.0


def setting(room, ground=level, top=None, back=None):
    """What the cameras and lights must know of the place, which only Blender can tell (kit/stage.py).

    `ground(x, y)` is how high the floor or land is there; `top` and `back` are how far the inside of a room goes up
    and back, which a room model's own ceiling and wall cut short. `faces` maps a cast member to its face, `(x, y, z,
    span)`: from the middle of its base, unturned, and how far its eyes (or its face) span.

    Two answer for the scene as it is posed: `seen(slug)`, where a cast member's face or a thing's middle is (None when
    the model does not say), and `clear(start, end, through)`, whether nothing stands between two points, looking
    through the assets named in `through`.
    """
    return SimpleNamespace(ground=ground, top=room["heightM"] if top is None else top, back=room["depthM"] / 2.0 if back is None else back,
                           faces={}, seen=lambda _slug: None, clear=lambda _start, _end, _through=(): True)


def load(src):
    with open(os.path.join(src, "world.json"), encoding="utf-8") as handle:
        return json.load(handle)


def _watched(beats, t):
    """The beat a film shows at `t`, None between beats: something short like sitting down before an action somebody plays,
    that before a walk or a read, and of two the one that began last. What somebody plays while they walk is seen anyway."""
    running = [beat for beat in beats if beat["start"] <= t < beat["end"]]
    busy = {beat.get("actor") for beat in running if beat["kind"] != "act"}

    def rank(beat):
        return ({"walk_to": 0, "read": 0, "act": 1}.get(beat["kind"], 2), beat["start"], beat["index"])

    return max((beat for beat in running if beat["kind"] != "act" or beat["actor"] not in busy), key=rank, default=None)


def _following(beats, end):
    """`[(start, framing, slug)]` for a film nobody has directed, cut to the beats: the whole scene, then whoever does
    something, back to who is still at it when somebody else is done, and the whole scene at the end."""
    cut = [(0.0, "wide", None)]
    for t in sorted({moment for beat in beats for moment in (beat["start"], beat["end"])}):
        beat = _watched(beats, t)
        if beat is None:
            continue
        shown = ("close_up" if beat.get("action") == "talk" else FOLLOWED.get(beat["kind"], "full"), beat.get("actor") or beat["prop"])
        start = max(t, cut[-1][0] + (SHORTEST_S if cut[1:] else OPENING_S))
        if shown != cut[-1][1:] and start + SHORTEST_S <= end and (start == t or start + LEFT_TO_SEE_S <= beat["end"]):
            cut.append((start, *shown))
    over = max([cut[-1][0] + SHORTEST_S] + [beat["end"] + AFTER_S for beat in beats])
    if cut[1:] and over + CLOSING_S <= end:
        cut.append((over, "wide", None))
    return cut


def shots(ctx, data=None):
    """`[{id, label, kind, start, end, ...}]` tiling the timeline, cut on frames.

    The directed shots (`direction.shots` in world.json) when there are any: each from its start to the next
    one's, the last to the end, with its framing as `kind` and its subject, anchor, shoulder, lens and move.
    Otherwise shots that follow the beats, and without beats three equal ones: Wide, Plan and Hero.

    Mirrored by sceneShots in PortOS (server/lib/worldBuilder/sceneCut.js).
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
    beats = plan(data)["beats"] if data else []
    if beats:
        names = {asset["slug"]: asset["name"] for asset in data["assets"]}
        cut = [(round(start * fps) / fps, framing, slug) for start, framing, slug in _following(beats, end)]
        return [{"id": "s%03d" % ((index + 1) * 10), "label": FOLLOWED_LABELS[framing].replace("%s", names.get(slug, "")), "kind": framing,
                 "start": start, "end": cut[index + 1][0] if cut[index + 1:] else end, "subject": slug}
                for index, (start, framing, slug) in enumerate(cut)]
    edges = [round(end * index / len(SHOTS) * fps) / fps for index in range(len(SHOTS))] + [end]
    return [{"id": "s%03d" % ((index + 1) * 10), "label": label, "kind": kind, "start": edges[index], "end": edges[index + 1]}
            for index, (kind, label) in enumerate(SHOTS)]


def look(shot):
    """The entry of a look PortOS asks for on top of the film's own shots (`watch`: a framing and the asset it follows, if
    it has one), or None for a shot of the film."""
    watch = shot.get("watch")
    return watch and {"id": shot["id"], "label": shot["id"], "kind": watch["framing"], "subject": watch.get("subject"), "move": "static"}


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


# Subject framings: (lens mm, the height in meters the frame holds of someone PERSON_M tall, degrees off the subject's front).
FRAMINGS = {"full": (35.0, 2.0, 35.0), "medium": (40.0, 1.3, 25.0), "close_up": (60.0, 0.5, 15.0), "dolly": (35.0, 1.9, 90.0),
            "over_shoulder": (40.0, None, 0.0)}
# Everyone else in the cast fills the frame as much as such a person would; a long, low animal counts as this share of its length.
PERSON_M, LONG_SHARE, SMALLEST_M = 1.7, 0.6, 0.25
# A close-up holds a wide face too: at least this many times what its eyes span.
EYES_SPAN = 1.2
# A prop this long fills the frame as FRAMINGS has it; a smaller one is filmed from as much nearer, down to the smallest.
PROP_M, SMALLEST_PROP_M = 0.6, 0.1
# Of a large prop the frame holds at least this share of its longest side.
PROP_SHARE = {"full": 1.5, "medium": 1.3, "close_up": 0.6, "dolly": 1.5}
MOVE_SCALE = {"static": (1.0, 1.0), "push_in": (1.15, 0.8), "pull_out": (0.8, 1.15)}
# Where on a figure the camera looks: the chest, or the eyes for a close-up, as a share of its height. The middle for all of it.
CHEST, EYES = 0.72, 0.92
LOOKED_AT = {"close_up": "face", "full": "middle"}
# Seated, a figure's chest and eyes drop by about this share of its standing height.
SEATED_DROP = 0.25
# A held prop is this far in front of the one holding it (when they are PERSON_M tall), at this share of their height.
HELD_REACH_M, HELD_SHARE = 0.3, 0.6
# A thing is looked at from where someone standing has their eyes, at most this steeply down or up.
STANDING_EYES_M, STEEPEST_DOWN, STEEPEST_UP = 1.5, 20.0, 15.0
# How far inside the walls and below the ceiling a camera stays, and how far off the ground.
WALL_MARGIN_M = 0.15
LOWEST_CAMERA_M = 0.2
# The room left around the things in the open air when the whole scene is framed: this share of the wider way, at most so much.
AREA_MARGIN, WIDEST_MARGIN_M = 0.15, 1.0
# The framings of the whole scene that stand back from it: `establishing` holds the whole place, `wide` what stands and happens in it.
OUTLOOKS = ("establishing", "wide")
# An establishing shot in the open air: its lens; its height, at this share of what stands tallest there so that this rises
# above the horizon, and between so much and so much for each meter it stands back; and how far from the middle of the
# frame toward its edge the horizon may come at the top and the middle of the place at the bottom.
ESTABLISHING_FOV_DEG, BELOW_THE_TOPS, ESTABLISHING_RISE, HORIZON_SHARE = 70.0, 0.4, (0.1, 0.2), 0.6
# A shot aimed at a cast member's chest keeps what stands taller than a person would (a fin, ears) this much of their height
# below its top edge, as long as the face stays above this share of the frame's lower half.
OVERHEAD, LOWEST_FACE = 0.04, 0.45


def _size(data, slug):
    for asset in data.get("assets") or []:
        if asset["slug"] == slug:
            return asset
    return None


def _placed(data, slug):
    """`(asset, placement)`, the asset with the size it has as it stands, leans or lies there; None for what the scene does not have."""
    asset, placement = _size(data, slug), next((p for p in data.get("placements") or [] if p["slug"] == slug), None)
    if asset and placement and placement.get("tip"):
        asset = {**asset, "sizeMeters": tipped(asset["sizeMeters"], placement["tip"])[0]}
    return asset, placement


def stage_area(data):
    """What a shot of the whole scene frames, `{center: (x, y), width, depth, height}`: the room, or in the
    open air the part of it where things stand and happen."""
    room = data["room"]
    whole = {"center": (0.0, 0.0), "width": room["widthM"], "depth": room["depthM"], "height": room["heightM"]}
    if not room.get("outdoors"):
        return whole
    # Each spot as (x, y, radius, top): the anchors somebody goes to or a shot looks at, and everything that stands there.
    used = {entry.get("anchor") for entry in (data.get("beats") or []) + ((data.get("direction") or {}).get("shots") or [])}
    spots = [(a["position"][0], a["position"][1], 0.5, a["position"][2]) for a in data.get("anchors") or [] if a["id"] in used]
    for placement in data.get("placements") or []:
        asset, _placement = _placed(data, placement["slug"])
        if asset is None or placement["slug"] == room.get("shell"):
            continue
        size, (x, y, z) = asset["sizeMeters"], placement["position"]
        spots.append((x, y, math.hypot(size["x"], size["y"]) / 2.0, z + size["z"]))
    if not spots:
        return whole
    left, right = min(x - r for x, _y, r, _z in spots), max(x + r for x, _y, r, _z in spots)
    front, back = min(y - r for _x, y, r, _z in spots), max(y + r for _x, y, r, _z in spots)
    around = 2.0 * min(WIDEST_MARGIN_M, AREA_MARGIN * max(right - left, back - front))
    return {"center": ((left + right) / 2.0, (front + back) / 2.0), "width": right - left + around, "depth": back - front + around,
            "height": max(2.0, 1.2 * max(top for _x, _y, _r, top in spots))}


def _spot(asset, part, place):
    """The point on an asset a camera looks at, from the middle of its base and unturned: this `part` of a cast member, a thing's middle."""
    height = asset["sizeMeters"]["z"]
    if asset["type"] != "character" or part == "middle":
        return (0.0, 0.0, height / 2.0)
    x, y, z = (place.faces.get(asset["slug"]) or (0.0, 0.0, height * EYES))[:3]
    # The chest lies halfway between the face and the middle of the body, so on a long animal it is behind the head.
    return (x, y, z) if part == "face" else (x / 2.0, y / 2.0, z * CHEST / EYES)


def focus(data, state, slug, part="chest", place=None):
    """`{point: [x, y, z], heading, front, lies, asset, spot}`: where `slug` is at this moment (`state` from portos_film/actions.state_at,
    or None), the point on it a camera looks at (`spot` is that point on the asset itself), the way it faces (degrees, 0
    toward -Y), the side it is best seen from and how far a cast member has lain down (0 to 1). Of a cast member the
    camera looks at `part`: its "face", its "chest" or the "middle" of its body."""
    place = place or setting(data["room"])
    asset = _size(data, slug)
    placement = next((p for p in data.get("placements") or [] if p["slug"] == slug), None)
    if asset is None or placement is None:
        return None
    spot = _spot(asset, part, place)
    actors = (state or {}).get("actors") or {}
    prop = ((state or {}).get("props") or {}).get(slug)
    x, y, z = placement["position"]
    heading, tip = float(placement.get("rotationDeg") or 0.0), placement.get("tip")
    if slug in actors:
        (x, y), heading, tip = actors[slug]["position"], actors[slug]["heading"], actors[slug]["tip"]
        z = actors[slug]["up"] - asset["sizeMeters"]["z"] * SEATED_DROP * _seated(actors[slug])
    elif prop and prop.get("heldBy") in actors:
        holder, tall = actors[prop["heldBy"]], _size(data, prop["heldBy"])["sizeMeters"]["z"]
        heading = holder["heading"]
        fx, fy = _front(heading)
        x, y = holder["position"]
        spot = (0.0, 0.0, 0.0)
        point = [x + fx * HELD_REACH_M * tall / PERSON_M, y + fy * HELD_REACH_M * tall / PERSON_M,
                 tall * (HELD_SHARE - SEATED_DROP * _seated(holder)) + place.ground(x, y)]
        return {"point": point, "heading": heading, "front": heading, "lies": 0.0, "asset": asset, "spot": spot}
    elif prop and prop.get("position"):
        (x, y, z), heading = prop["position"], prop.get("heading") or 0.0
    front, lies = heading, 0.0
    if tip:
        size, moved = tipped(asset["sizeMeters"], tip)
        asset, spot, lies = {**asset, "sizeMeters": size}, moved(spot), min(1.0, tip["deg"] / 90.0) if asset["type"] == "character" else 0.0
        if lies * 90.0 > LYING_DEG and tip["toward"] in ("front", "back"):
            # From beside them, not from their feet, on whichever side is toward the open front, where the cameras have room.
            front = min((heading + 90.0, heading - 90.0), key=lambda side: apart(side, 0.0))
    (fx, fy), (sx, sy, sz) = _front(heading), spot
    return {"point": [x - fy * sx - fx * sy, y + fx * sx - fy * sy, z + sz + place.ground(x, y)], "heading": heading, "front": front,
            "lies": lies, "asset": asset, "spot": spot}


def _seated(actor):
    return dict(actor.get("layers") or []).get("sit", 0.0)


def _anchor_focus(data, anchor_id, place):
    anchor = next((a for a in data.get("anchors") or [] if a["id"] == anchor_id), None)
    if anchor is None:
        return None
    x, y, z = anchor["position"]
    # A standing spot on the floor is looked at chest high; a spot on a surface, at the surface.
    facing = float(anchor.get("facingDeg") or 0.0)
    return {"point": [x, y, (z if z > 0.05 else 1.2) + place.ground(x, y)], "heading": facing, "front": facing, "lies": 0.0,
            "asset": None, "spot": (0.0, 0.0, 0.0)}


def subject_of(data, entry, state, place, t):
    """What a subject framing frames at `t`, as `focus` returns it, or None when the scene has none of it."""
    part = LOOKED_AT.get(entry["kind"], "chest")
    subject = focus(data, state, entry["subject"], part, place) if entry.get("subject") else None
    if subject is None:
        return _anchor_focus(data, entry["anchor"], place) if entry.get("anchor") else None
    x, y, z = _off_the_reckoning((entry.get("view") or {}).get("aim"), t)
    if subject["asset"]["type"] == "character" and part != "face":
        # The chest moves half as far as the face does, and the middle of the body stays where it is.
        x, y, z = (x / 2.0, y / 2.0, z) if part == "chest" else (0.0, 0.0, 0.0)
    return {**subject, "point": [n + off for n, off in zip(subject["point"], (x, y, z))]}


def _off_the_reckoning(aim, t):
    """How far the subject really is from where `focus` reckons it, `aim` being that at some moments of the shot as
    `[(t, (x, y, z))]`. Eased from one to the next, so a camera follows someone who lies down and does not bob with every step."""
    if not aim:
        return (0.0, 0.0, 0.0)
    later = next((i for i, (at, _off) in enumerate(aim) if at > t), len(aim))
    (t0, a), (t1, b) = aim[max(0, later - 1)], aim[min(len(aim) - 1, later)]
    p = _ease((t - t0) / (t1 - t0)) if t1 > t0 and t > t0 else 0.0
    return tuple(m + (n - m) * p for m, n in zip(a, b))


def held_height(asset, kind, place):
    """The height in meters a subject framing holds of this asset (None: an anchor, framed as a person there would be)."""
    fit = FRAMINGS[kind][1]
    if asset is None or asset["type"] == "place":
        return fit
    longest = max(asset["sizeMeters"].values())
    if asset["type"] != "character":
        return max(fit * min(1.0, max(SMALLEST_PROP_M, longest) / PROP_M), PROP_SHARE[kind] * longest)
    fit *= max(SMALLEST_M, asset["sizeMeters"]["z"], LONG_SHARE * longest) / PERSON_M
    return max(fit, EYES_SPAN * place.faces[asset["slug"]][3]) if kind == "close_up" and asset["slug"] in place.faces else fit


def body_toward(subject, side):
    """How far the subject reaches from the point that is looked at toward a camera on this side of it, past what a
    standing person would: a long animal's head and a house's wall come before the camera does."""
    asset = subject["asset"]
    if asset is None or asset["type"] == "place":
        return 0.0
    size, (sx, sy, _sz) = asset["sizeMeters"], subject["spot"]
    dx, dy = _front(side - subject["heading"])
    return max(0.0, (abs(dx) * size["x"] + abs(dy) * size["y"]) / 2.0 - (sx * dx + sy * dy) - 0.2 * size["z"])


def _looking_down(subject, lies, distance, place):
    """How steeply a camera at this distance looks down (degrees): level at a cast member, and from where someone standing has their eyes at
    a thing or someone who `lies`."""
    share = lies if _in_the_cast(subject) else 1.0
    x, y, z = subject["point"]
    lift = max(-1.0, min(1.0, (STANDING_EYES_M - (z - place.ground(x, y))) / distance))
    return share * max(-STEEPEST_UP, min(STEEPEST_DOWN, math.degrees(math.asin(lift))))


def _in_the_cast(subject):
    return subject["asset"] is not None and subject["asset"]["type"] == "character"


def _overhead(subject, kind, place):
    """How far a shot aimed at the chest has to look higher, so that nothing on top of a cast member who is up is cut off."""
    if kind not in ("medium", "dolly") or not _in_the_cast(subject):
        return 0.0
    asset, half = subject["asset"], held_height(subject["asset"], kind, place) / 2.0
    chest, face = subject["spot"][2], _spot(asset, "face", place)[2]
    over = asset["sizeMeters"]["z"] * (1.0 + OVERHEAD) - chest - half
    return max(0.0, min(over, face - chest + LOWEST_FACE * half)) * (1.0 - subject["lies"])


def _front(heading):
    h = math.radians(heading)
    return (math.sin(h), -math.cos(h))


def _inside(room, location, place, lowest=LOWEST_CAMERA_M):
    """Keep a camera off the ground and, in a room, inside the walls and under the ceiling; the open front (-Y) has no wall."""
    x, y, z = location
    if not room.get("outdoors"):
        half_w = room["widthM"] / 2.0 - WALL_MARGIN_M
        x = max(-half_w, min(half_w, x))
        y = min(place.back - WALL_MARGIN_M, y)
        z = min(place.top - 0.1, z)
    return (x, y, max(place.ground(x, y) + lowest, z))


def _directed(data, entry, t, aspect, state, clip_end, place):
    """A subject framing's camera, or None when it has nothing to frame (the shot then shows the wide view).

    `entry["view"]` is how kit/view.py has it stand for this shot: its `side` of the subject (degrees round, 0 toward
    -Y), `lift` (degrees higher), `near` (how much closer, with a lens as much wider unless the shot has its own),
    `hand` (1 past the right shoulder, -1 past the left), `lies` (how far down the subject gets in it) and `aim` (see
    `subject_of`). Without it the camera keeps the framing's own angle to the way the subject faces at `t`.
    """
    kind, view, subject = entry["kind"], entry.get("view") or {}, subject_of(data, entry, state, place, t)
    if subject is None:
        return None
    near, lift, chosen = view.get("near", 1.0), view.get("lift", 0.0), entry.get("fovDeg")
    lens = lens_for_fov(chosen, aspect) if chosen else FRAMINGS[kind][0] * near
    begin, finish = MOVE_SCALE.get(entry.get("move") or "static", (1.0, 1.0))
    scale = begin + (finish - begin) * _ease(_progress(entry, t))
    tx, ty, tz = subject["point"]
    tz += _overhead(subject, kind, place)
    # Someone small is filmed from their own height, not from above.
    lowest = max(0.03, min(LOWEST_CAMERA_M, tz - place.ground(tx, ty)))
    if kind == "over_shoulder":
        over = focus(data, state, entry["over"], "face", place) if entry.get("over") else None
        if over is None:
            return None
        ox, oy, oz = over["point"]
        size = over["asset"]["sizeMeters"]
        length = math.hypot(tx - ox, ty - oy)
        # A subject at the shoulder itself (or the shoulder framing its own figure): look the way that figure faces.
        ux, uy = ((tx - ox) / length, (ty - oy) / length) if length > 0.1 else _front(over["heading"])
        if length <= 0.1:
            tx, ty = ox + ux * HELD_REACH_M, oy + uy * HELD_REACH_M
        # On the line from the subject past the side of the neck (or `lift` above it), so the one in front stays beside the view, not in it.
        beside = (min(size["x"], size["y"]) / 2.0 + 0.08 * size["z"]) * view.get("hand", 1.0)
        neck = (ox + uy * beside, oy - ux * beside, oz + (lift / 120.0 - 0.06) * size["z"])
        line = [n - at for n, at in zip(neck, (tx, ty, tz))]
        behind = 0.45 * size["z"] * scale * near / math.hypot(*line)
        location = _inside(data["room"], tuple(n + along * behind for n, along in zip(neck, line)), place, lowest)
        misses = {"turn": 0.0, "tilt": lift, "larger": 0.0}
    else:
        half = held_height(subject["asset"], kind, place) / 2.0 * scale
        distance = half / _tan_half_height(lens, aspect)
        side = view.get("side", subject["front"] + FRAMINGS[kind][2])
        away = distance + view.get("body", body_toward(subject, side))
        back = away * near if chosen else away
        down = _looking_down(subject, view.get("lies", subject["lies"]), back, place)
        up = math.radians(down + lift)
        fx, fy = _front(side)
        location = _inside(data["room"], (tx + fx * back * math.cos(up), ty + fy * back * math.cos(up), tz + back * math.sin(up)), place, lowest)
        dx, dy, dz = location[0] - tx, location[1] - ty, location[2] - tz
        stands = max(1e-3, math.hypot(dx, dy, dz))
        off = apart(math.degrees(math.atan2(dx, -dy)), subject["front"])
        misses = {"turn": abs(off - FRAMINGS[kind][2]), "tilt": abs(math.degrees(math.asin(dz / stands)) - down),
                  "larger": max(0.0, away / stands - 1.0), "behind": max(0.0, off - 90.0) if _in_the_cast(subject) else 0.0}
        if _in_the_cast(subject):
            # Up against a wall the frame is smaller: it loses the feet, not the head.
            rise = half * (1.0 - 1.0 / (1.0 + misses["larger"]))
            tz += rise
            location = _inside(data["room"], (*location[:2], location[2] + rise), place, lowest)
    return {"location": location, "target": (tx, ty, tz), "lens": lens, "clipStart": CLIP_START_M, "clipEnd": clip_end, "misses": misses}


def apart(a, b):
    """How many degrees there are between two directions."""
    return abs((a - b + 180.0) % 360.0 - 180.0)


def _tan_half_height(lens, aspect):
    """The tangent of half the frame's vertical field of view."""
    return (SENSOR_MM / aspect if aspect >= 1.0 else SENSOR_MM) / 2.0 / lens


def camera(data, entry, t, aspect, state=None, place=None):
    """`{location, target, lens, clipStart, clipEnd}` for the shot `entry` at time `t`; for a shot of one subject also by
    how much it `misses` what the framing asks: degrees round the subject (`turn`), up or down (`tilt`) and past the side
    of a cast member toward their back (`behind`), and how much `larger` the subject is where a wall holds the camera
    close (1 = twice as large).

    `state` (portos_film/actions.state_at at `t`) is where the beats have the cast and props, so a directed
    shot follows its subject; without it each asset stands where it was placed. `place` is the `setting`.
    """
    room = data["room"]
    place = place or setting(room)
    ground = place.ground
    outdoors = bool(room.get("outdoors"))
    area = stage_area(data)
    (cx, cy), width, depth, height = area["center"], area["width"], area["depth"], area["height"]
    base = ground(cx, cy)
    reach = math.sqrt(width * width + depth * depth + height * height)
    clip_end = HORIZON_M * 1.5 if outdoors else reach * 10.0
    kind = entry["kind"]
    p = _ease(_progress(entry, t))
    if kind in FRAMINGS:
        directed = _directed(data, entry, t, aspect, state, clip_end, place)
        if directed is not None:
            return directed
        kind = "wide"
    # A directed shot's own lens and move; the scene's own shots (no `move`) keep their gentle drift.
    move = entry.get("move")
    chosen = lens_for_fov(entry["fovDeg"], aspect) if entry.get("fovDeg") else None
    begin, finish = MOVE_SCALE.get(move or "static", (1.0, 1.0))
    scale = begin + (finish - begin) * p
    clip_start = CLIP_START_M
    afar = kind == "establishing" and outdoors
    if afar:
        (cx, cy), width, depth = (0.0, 0.0), room["widthM"], room["depthM"]
        base = ground(cx, cy)
    if kind in OUTLOOKS:
        eye = room["cameraHeightM"]
        lens = chosen or lens_for_fov(ESTABLISHING_FOV_DEG if afar else room["fovDeg"], aspect)
        # In the open air the camera may stand further round and higher (`view`, from kit/view.py).
        view = entry.get("view") or {}
        turn, lift = math.radians(view.get("turn", 0.0)), math.radians(view.get("lift", 0.0))
        across = abs(math.cos(turn)) * width + abs(math.sin(turn)) * depth
        along = abs(math.sin(turn)) * width + abs(math.cos(turn)) * depth
        # Stand back from the open front until the room's width fits the field of view.
        half_fov = math.atan((SENSOR_MM / 2.0) / lens)
        back = (across / 2.0) / math.tan(half_fov) if half_fov > 0 else along
        if outdoors and not afar:
            # Nothing cuts the top off there, so what stands tall has to fit too.
            back = max(back, height / 2.0 / _tan_half_height(lens, aspect))
        drift = (1.0 - 0.08 * p) if move is None else scale
        # From afar the middle of the place fits the frame, not its near edge.
        away = back * drift if afar else along / 2.0 + back * drift
        if afar:
            lowest, highest = (rise * away for rise in ESTABLISHING_RISE)
            eye = max(eye, min(highest, max(lowest, BELOW_THE_TOPS * room["heightM"])))
        # From so far a third of the way up is as high.
        location = (cx + math.sin(turn) * away, cy - math.cos(turn) * away, base + eye + math.tan(lift / 3.0 if afar else lift) * away)
        target = (cx, cy, base + (height / 2.0 if outdoors else eye))
    elif kind == "plan":
        lens = chosen or 35.0
        half_fov = math.atan((SENSOR_MM / 2.0) / lens)
        fit = max(width, depth * aspect) / 2.0 / math.tan(half_fov)
        location = (cx, cy - 0.001, base + height + fit * 1.1 * scale)
        target = (cx, cy, base)
        if not outdoors:
            # Cut the room open under its ceiling, which a room model can have.
            clip_start = location[2] - place.top + 0.02
    else:
        lens = chosen or 28.0
        # The hero shot's push: its own (no move), held still, or run forward or back.
        sweep = {"static": 0.0, "push_in": p, "pull_out": 1.0 - p}.get(move, p)
        angle = math.radians(40.0 - 15.0 * sweep) * -(entry.get("view") or {}).get("hand", 1.0)
        radius = reach * (0.75 - 0.15 * sweep)
        if not outdoors:
            # In through the open front, never from beside it, where a side wall is in the way.
            widest = math.asin(min(1.0, max(0.0, width / 2.0 - 2.0 * WALL_MARGIN_M) / radius))
            angle = max(-widest, min(widest, angle))
        location = (cx + math.sin(angle) * radius, cy - math.cos(angle) * radius, base + min(height * 0.85, 1.0 + 0.6 * height))
        target = (cx, cy, base + height * 0.35)
    if outdoors and kind != "plan":
        # On a slope the camera keeps its height over the ground it stands on.
        x, y, z = location
        location = (x, y, max(z, ground(x, y) + (room["cameraHeightM"] if kind in OUTLOOKS else LOWEST_CAMERA_M)))
    if afar:
        # It looks as far down at the middle of the place as keeps the horizon in the frame, and no less than keeps the middle in it.
        distance, share = math.hypot(location[0] - cx, location[1] - cy), math.atan(HORIZON_SHARE * _tan_half_height(lens, aspect))
        middle = math.atan2(location[2] - base, distance)
        target = (cx, cy, location[2] - math.tan(max(min(middle, share), middle - share)) * distance)
    return {"location": location, "target": target, "lens": lens, "clipStart": clip_start, "clipEnd": clip_end}


# Mood presets for a room: the sky's strength, then (energy, color temperature K) of the key (a sun through
# the window side), the fill (an area light under the ceiling, energy per square meter of floor) and the rim
# (an area light behind the room toward the camera), and the default watts and temperature of a lamp on an
# asset. White paper reads as white, not burnt out, where about pi watts fall on a square meter: a sun of
# strength 3, or some 5 W of ceiling light for each square meter of floor (part of it lands on the walls). A
# mood's lights together stay about there.
PLAIN = {"world": 0.9, "key": (1.6, None), "fill": (5.5, None), "rim": (0.0, None)}
LIGHTING = {
    "daylight": {"world": 1.0, "key": (2.6, 5800.0), "fill": (4.2, 5400.0), "rim": (0.0, 6500.0), "lamp": (40.0, 2700.0)},
    "warm_desk_lamp": {"world": 0.6, "key": (0.1, 4500.0), "fill": (0.7, 3000.0), "rim": (10.0, 3200.0), "lamp": (80.0, 2600.0)},
    "dusk": {"world": 0.8, "key": (1.8, 2600.0), "fill": (1.4, 3600.0), "rim": (18.0, 7500.0), "lamp": (50.0, 2700.0)},
    "noir": {"world": 0.6, "key": (1.6, 6000.0), "fill": (0.2, 5000.0), "rim": (35.0, 6500.0), "lamp": (60.0, 3000.0)},
    "studio": {"world": 0.9, "key": (2.0, 5600.0), "fill": (4.0, 5600.0), "rim": (25.0, 5600.0), "lamp": (40.0, 3200.0)},
}
# How much of the sky's light a room gets: its walls keep the rest out, which EEVEE does not see by itself.
SKY_IN_A_ROOM = 0.2
# The same moods in the open air, where the sky is the fill: its strength, then (energy, color temperature K,
# degrees above the horizon, degrees round from the front toward +X) of the sun or moon and of the light from behind.
OPEN_AIR = {
    None: {"world": 1.0, "key": (3.0, None, 50.0, 40.0), "rim": (0.0, None, 30.0, 200.0)},
    "daylight": {"world": 1.0, "key": (3.2, 5600.0, 48.0, 40.0), "rim": (0.0, 6500.0, 30.0, 200.0)},
    "warm_desk_lamp": {"world": 1.0, "key": (0.4, 3000.0, 8.0, 100.0), "rim": (0.2, 6500.0, 25.0, 230.0)},
    "dusk": {"world": 1.0, "key": (3.0, 2800.0, 14.0, 75.0), "rim": (0.6, 7500.0, 30.0, 220.0)},
    "noir": {"world": 1.0, "key": (0.9, 9000.0, 35.0, 120.0), "rim": (0.3, 7000.0, 25.0, 215.0)},
    "studio": {"world": 1.0, "key": (2.4, 5600.0, 45.0, 35.0), "rim": (1.0, 5600.0, 30.0, 200.0)},
}
# Each mood's sky, as linear colors at the horizon and straight up. It lights the scene and shows behind it.
SKY = {
    None: ((0.72, 0.92, 1.12), (0.11, 0.28, 0.66)),
    "daylight": ((0.76, 0.94, 1.10), (0.09, 0.25, 0.64)),
    "warm_desk_lamp": ((0.20, 0.13, 0.16), (0.02, 0.025, 0.07)),
    "dusk": ((1.25, 0.52, 0.22), (0.13, 0.12, 0.30)),
    "noir": ((0.035, 0.05, 0.085), (0.005, 0.008, 0.02)),
    "studio": ((0.80, 0.80, 0.80), (0.40, 0.40, 0.40)),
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


def _light_color(kelvin):
    return kelvin_rgb(kelvin) if kelvin else (1.0, 1.0, 1.0)


def _sun(name, center, energy, kelvin, height_deg, round_deg):
    """A sun `height_deg` above the horizon and `round_deg` round from the front (-Y) toward +X."""
    up, turn = math.radians(height_deg), math.radians(round_deg)
    x, y = center
    return {"name": name, "type": "SUN", "energy": energy, "color": _light_color(kelvin), "size": None, "target": (x, y, 0.0),
            "location": (x + 100.0 * math.cos(up) * math.sin(turn), y - 100.0 * math.cos(up) * math.cos(turn), 100.0 * math.sin(up))}


def _room_lights(room, lighting, place):
    """The room's key through the window side, fill under the ceiling and rim behind it, and the sky's strength."""
    width, depth, height = room["widthM"], room["depthM"], room["heightM"]
    floor = place.ground(0.0, 0.0)
    preset = LIGHTING[lighting["preset"]] if lighting else PLAIN
    key, fill, rim = ((preset[part][0] * lighting.get(part, 1.0), preset[part][1]) for part in ("key", "fill", "rim"))
    lights = [{"name": "Key", "type": "SUN", "energy": key[0], "color": _light_color(lighting.get("colorTempK") or key[1]),
               "location": (width, -depth, height * 2.0), "target": (0.0, 0.0, 0.0), "size": None},
              {"name": "Fill", "type": "AREA", "energy": fill[0] * width * depth, "color": _light_color(fill[1]),
               "location": (0.0, 0.0, place.top - 0.05), "target": (0.0, 0.0, 0.0), "size": max(width, depth) * 0.6}]
    if rim[0] > 0:
        lights.append({"name": "Rim", "type": "AREA", "energy": rim[0], "color": _light_color(rim[1]), "location": (0.0, place.back - 0.2, floor + (place.top - floor) * 0.8),
                       "target": (0.0, -depth / 2.0, height * 0.3), "size": width * 0.5})
    return preset["world"], lights


def _open_air_lights(data, lighting):
    """The sun or moon and the light from behind, and the sky's strength: out there the sky is the fill."""
    preset = OPEN_AIR[lighting.get("preset")]
    center = stage_area(data)["center"]
    lights = []
    for name, part in (("Key", "key"), ("Rim", "rim")):
        energy, kelvin, *where = preset[part]
        energy *= lighting.get(part, 1.0)
        if energy > 0:
            lights.append(_sun(name, center, energy, (lighting.get("colorTempK") if part == "key" else None) or kelvin, *where))
    return preset["world"] * lighting.get("fill", 1.0), lights


def lights(data, place=None):
    """`{"world": strength, "share": 0-1, "sky": (horizon, zenith), "lights": [{name, type, energy, color, location, target, size}]}`:
    the sky as the camera sees it, how much of it lights the scene, and the lights.

    The mood preset of `direction.lighting`, or plain white light without one: its key, fill and rim scaled by
    `key`, `fill` and `rim`, the key at `colorTempK`, the sky at `worldStrength`, and a point lamp just above
    each practical's asset. `place` is the `setting`.
    """
    room = data["room"]
    place = place or setting(room)
    lighting = (data.get("direction") or {}).get("lighting") or {}
    mood = lighting.get("preset")
    world, out = _open_air_lights(data, lighting) if room.get("outdoors") else _room_lights(room, lighting, place)
    for index, lamp in enumerate(lighting.get("practicals") or []):
        asset, placement = _placed(data, lamp["slug"])
        if asset is None or placement is None:
            continue
        lamp_watts, lamp_temp = LIGHTING[mood]["lamp"]
        x, y, z = placement["position"]
        z += place.ground(x, y)
        out.append({"name": "Lamp %d %s" % (index + 1, lamp["slug"]), "type": "POINT", "energy": lamp.get("watts", lamp_watts),
                    "color": kelvin_rgb(lamp.get("colorTempK") or lamp_temp), "location": (x, y, z + asset["sizeMeters"]["z"] + 0.05),
                    "target": (x, y, z), "size": 0.05})
    return {"world": lighting.get("worldStrength", world), "share": 1.0 if room.get("outdoors") else SKY_IN_A_ROOM, "sky": SKY[mood], "lights": out}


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
