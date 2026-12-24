"""Action beats for a World Builder scene (#25622): what the cast does, at any time.

world.json's `beats` say what each actor (a placed cast member) and prop does
from a time on: walk to an anchor, sit, lie down, stand up, pick a prop up, place
it at an anchor, read it, or play one of its own actions. They are played with the
actions each model's rig declares (`action:<id>` in its GLB, posed 0 to 1).

    from portos_film import actions
    timeline = actions.plan(data)                # once per shot; standard library only
    state = actions.state_at(data, timeline, t)  # where everything is and how it is posed at `t`
    actions.apply(state, roots, bases, sizes, ground)    # in Blender, every frame

`plan` mirrors planBeats in PortOS (server/lib/worldBuilder/sceneBeats.js):
the same durations, order and positions, so the checks PortOS ran describe
what plays here. Nothing depends on the frame before: `state_at` works from
the plan alone.
"""

import math

WALK_SPEED_MPS = 1.2
MIN_WALK_SECONDS = 0.25
# One stride cycle of the rig's walk action, however long the action itself runs.
WALK_CYCLE_SECONDS = 1.0
DEFAULT_SECONDS = {"sit": 1.5, "lie": 2.0, "stand": 1.5, "pick_up": 1.2, "place_on": 1.2, "use": 1.0, "act": 1.0, "read": 4.0}
DEFAULT_READ_ACTION = "open"
# How long a read takes to open the prop at its start and close it at its end.
READ_OPEN_SECONDS = 0.5
HAND = "hand_right"
# Someone who changes direction turns over this long, not at once; on arriving, mostly in their last steps.
TURN_SECONDS = 0.4
# The ground under something that lies is looked at in this grid, as shares of its size. What rises more steeply there
# than STEEPEST_RISE (meters per meter) is a stone or a ledge, and this far above it the ground does not matter.
SAMPLES = (-0.5, -0.25, 0.0, 0.25, 0.5)
STEEPEST_RISE, OFF_THE_GROUND_M = 0.6, 0.3
# The sides of itself something can tip over toward: the axis it goes round, and which way.
TIPS = {"front": ("x", 1.0), "back": ("x", -1.0), "left": ("y", 1.0), "right": ("y", -1.0)}
# Someone tipped farther than this lies.
LYING_DEG = 45.0
# What is tipped to within this of flat comes down onto the ground all around its middle.
SETTLING_DEG = 20.0
# What of a body is this near its lowest point, as a share of its height, touches the ground; and farther than this from
# its middle, as a share of the way to its end, that is at one end of it.
TOUCHING, AT_ONE_END = 0.02, 0.4


def _clamp(value, low=0.0, high=1.0):
    return max(low, min(high, value))


def _ease(p):
    return p * p * (3.0 - 2.0 * p)


def lies(tip):
    """Whether a cast member with this `tip` lies: more than leaning, and not on its head."""
    return bool(tip) and LYING_DEG < tip["deg"] < 180.0 - LYING_DEG


def tipped(size, tip):
    """A box `size` (`{x, y, z}`) that has tipped over as a placement's `tip` says and rests on the ground again: its size
    then, and `moved(point)`, where a point of it has come to, both times from the middle of the ground it covers.

    Mirrors tippedSize in PortOS (server/lib/worldBuilder/sceneBoxes.js).
    """
    axis, way = TIPS[tip["toward"]]
    turn = way * math.radians(tip["deg"])
    c, s = math.cos(turn), math.sin(turn)
    along = "y" if axis == "x" else "x"
    tall = abs(s) * size[along] + abs(c) * size["z"]

    def moved(point):
        x, y, z = point[0], point[1], point[2] - size["z"] / 2.0
        if axis == "x":
            y, z = y * c - z * s, y * s + z * c
        else:
            x, z = x * c + z * s, z * c - x * s
        return (x, y, z + tall / 2.0)

    return {**size, along: abs(c) * size[along] + abs(s) * size["z"], "z": tall}, moved


def _heading_toward(dx, dy, fallback):
    """The rotation about Z (degrees) that turns a model's -Y front toward (dx, dy)."""
    if math.hypot(dx, dy) < 1e-9:
        return fallback
    return math.degrees(math.atan2(dx, -dy))


def plan(data):
    """`{"beats": [...], "end": seconds}`: each beat with its `end` (and a walk's `from`/`to`), in play order.

    Beats naming an asset or anchor the scene does not have are left out; PortOS refuses them before saving.
    """
    assets = {asset["slug"]: asset for asset in data.get("assets") or []}
    placed = {placement["slug"]: placement for placement in data.get("placements") or []}
    anchors = {anchor["id"]: anchor for anchor in data.get("anchors") or []}
    where = {}
    ordered = sorted(enumerate(data.get("beats") or []), key=lambda item: (item[1]["start"], item[0]))
    planned = []
    for index, beat in ordered:
        kind = beat["kind"]
        end = beat["start"] + float(beat.get("seconds") or DEFAULT_SECONDS.get(kind, 0.0) * int(beat.get("repeat") or 1))
        entry = dict(beat, index=index)
        anchor = anchors.get(beat.get("anchor")) if beat.get("anchor") else None
        actor = beat.get("actor")
        if actor is not None:
            if actor not in assets or actor not in placed:
                continue
            if actor not in where:
                position = placed[actor]["position"]
                where[actor] = (float(position[0]), float(position[1]))
            if kind == "walk_to":
                if anchor is None:
                    continue
                x, y = where[actor]
                to = (float(anchor["position"][0]), float(anchor["position"][1]))
                distance = math.hypot(to[0] - x, to[1] - y)
                end = beat["start"] + max(MIN_WALK_SECONDS, distance / float(beat.get("speedMps") or WALK_SPEED_MPS))
                entry["from"], entry["to"] = [x, y], [to[0], to[1]]
                where[actor] = to
            elif kind in ("sit", "lie", "stand") and anchor is not None:
                where[actor] = (float(anchor["position"][0]), float(anchor["position"][1]))
        entry["end"] = round(end, 6)
        planned.append(entry)
    return {"beats": planned, "end": round(max([0.0] + [beat["end"] for beat in planned]), 6)}


def _progress(beat, t):
    span = beat["end"] - beat["start"]
    return 1.0 if span <= 0 else _clamp((t - beat["start"]) / span)


def _turn_to(actor, heading, when):
    """Have the actor turn to `heading` from the time `when`, from the way they face by then."""
    if heading != actor["heading"]:
        actor["turn"] = (when, _facing(actor, when))
        actor["heading"] = heading


def _facing(actor, t):
    """The way an actor faces at `t`: the heading they have, or partway to it while they turn."""
    if actor["turn"] is None:
        return actor["heading"]
    since, before = actor["turn"]
    p = _clamp((t - since) / TURN_SECONDS)
    left = (actor["heading"] - before + 180.0) % 360.0 - 180.0
    return actor["heading"] - left * (1.0 - _ease(p))


def _height_at(anchor, up):
    """How high someone at the height `up` is once they are at an anchor: as deep in the water as it lies, and out of it
    again. A spot up on a shelf is walked up to, not onto, unless they are off the ground already."""
    z = float(anchor["position"][2])
    return z if up > 0.0 else min(z, 0.0)


def _go(actor, anchor, up, share):
    """Bring an actor this share of the way to an anchor and to the height `up`."""
    actor["position"] = [n + (float(to) - n) * share for n, to in zip(actor["position"], anchor["position"])] if anchor else actor["position"]
    actor["up"] += (up - actor["up"]) * share


def _lying(p, sits):
    """How far someone has lain down and how far they sit (0 to 1) at `p` on the way: they sit down first when their rig can."""
    return (_ease(max(0.0, 2.0 * p - 1.0)), min(2.0 * p, 2.0 - 2.0 * p)) if sits else (_ease(p), 0.0)


def _midpoint(beat):
    return beat["start"] + (beat["end"] - beat["start"]) / 2.0


def state_at(data, timeline, t):
    """Every actor's place, heading and pose layers, and every prop's place, holder and action values, at `t`.

    An actor is `{"position": [x, y], "up": meters above the ground, "heading": deg, "tip": tip or None,
    "layers": [(action id, 0-1)]}`: layers are posed in order, so the arm's carry stays over the legs' sit. What it is
    playing of its own lies over them all; once played it lies under them, so its last pose stands until another beat
    moves the same parts. Its `tip` is as in a placement, with the `share` of the way it has come while it lies down or
    gets up. A prop is `{"heldBy": actor or None, "position": [x, y, z] or None (its placement), "heading": deg or None,
    "tip": tip or None, "actions": {id: 0-1}}`: held upright, and put down the way it lay.
    """
    anchors = {anchor["id"]: anchor for anchor in data.get("anchors") or []}
    actors = {}
    props = {}
    placed = {placement["slug"]: placement for placement in data.get("placements") or []}
    can = {asset["slug"]: asset.get("actions") or [] for asset in data.get("assets") or []}

    def actor_of(slug):
        if slug not in actors:
            placement = placed[slug]
            x, y, up = (float(value) for value in placement["position"])
            actors[slug] = {"position": [x, y], "up": up, "heading": float(placement.get("rotationDeg") or 0.0), "turn": None,
                            "tip": placement.get("tip"), "tipped": 1.0 if placement.get("tip") else 0.0, "seated": 0.0,
                            "reach": None, "walk": None, "holding": None, "reading": False, "acts": {}}
        return actors[slug]

    def prop_of(slug):
        if slug not in props:
            props[slug] = {"heldBy": None, "position": None, "heading": None, "tip": (placed.get(slug) or {}).get("tip"), "actions": {}}
        return props[slug]

    # Everything a beat moves is in the state from the start, so an earlier frame puts it back.
    for beat in timeline["beats"]:
        if beat.get("actor") is not None:
            actor_of(beat["actor"])
        if beat.get("prop") is not None:
            prop_of(beat["prop"])
    for beat in timeline["beats"]:
        if beat["start"] > t:
            break
        p = _progress(beat, t)
        kind = beat["kind"]
        anchor = anchors.get(beat.get("anchor")) if beat.get("anchor") else None
        if kind in ("use", "act"):
            value = 1.0 if p >= 1.0 else (p * int(beat.get("repeat") or 1)) % 1.0
            value = 1.0 - value if beat.get("reverse") else value
            if kind == "use":
                prop_of(beat["prop"])["actions"][beat["action"]] = value
            else:
                actor_of(beat["actor"])["acts"][beat["action"]] = (value, p < 1.0)
            continue
        actor = actor_of(beat["actor"])
        running = t < beat["end"]
        if kind == "walk_to":
            start, to = beat["from"], beat["to"]
            _turn_to(actor, _heading_toward(to[0] - start[0], to[1] - start[1], actor["heading"]), beat["start"])
            arriving = max(beat["start"], beat["end"] - 0.75 * TURN_SECONDS)
            if t >= arriving:
                _turn_to(actor, float(anchor.get("facingDeg") or 0.0), arriving)
            actor["position"] = [start[0] + (to[0] - start[0]) * p, start[1] + (to[1] - start[1]) * p] if running else list(to)
            _go(actor, None, _height_at(anchor, actor["up"]), p)
            # Whoever leaned straightens up as they set off.
            actor["tipped"] *= 1.0 - _ease(_clamp((t - beat["start"]) / TURN_SECONDS))
            actor["walk"] = ((t - beat["start"]) / WALK_CYCLE_SECONDS) % 1.0 if running else None
        elif kind in ("sit", "lie", "stand"):
            lay = actor["tipped"] > 0.0
            up = actor["up"]
            if anchor is not None:
                _turn_to(actor, float(anchor.get("facingDeg") or 0.0), beat["start"])
                up = float(anchor["position"][2]) if kind == "lie" else _height_at(anchor, up)
            elif kind == "stand" and lay:
                # Off the bed or the table they lay on.
                up = min(up, 0.0)
            # To a seat they step at once; lying down and getting up take them there.
            _go(actor, anchor, up, 1.0 if kind == "sit" and not lay else _ease(p))
            if kind == "sit":
                actor["seated"], actor["tipped"] = p, actor["tipped"] * (1.0 - _ease(p))
            elif kind == "lie":
                actor["tip"] = {"toward": beat.get("toward") or "back", "deg": 90.0}
                actor["tipped"], actor["seated"] = (_ease(p), 1.0 - p) if actor["seated"] > 0.0 else _lying(p, "sit" in can[beat["actor"]])
            else:
                actor["tipped"], actor["seated"] = _lying(1.0 - p, "sit" in can[beat["actor"]]) if lay else (0.0, 1.0 - p)
        elif kind in ("pick_up", "place_on"):
            # Reach out over the first half, back over the second; the prop changes hands at the turn.
            actor["reach"] = (p * 2.0 if p < 0.5 else 2.0 - p * 2.0) if running else None
            prop = prop_of(beat["prop"])
            if t >= _midpoint(beat):
                if kind == "pick_up":
                    actor["holding"], prop["heldBy"] = beat["prop"], beat["actor"]
                else:
                    actor["holding"], prop["heldBy"] = None, None
                    if anchor is not None:
                        prop["position"] = [float(value) for value in anchor["position"]]
                        prop["heading"] = float(anchor.get("facingDeg") or 0.0)
        elif kind == "read":
            action = beat.get("action") or DEFAULT_READ_ACTION
            opened = _clamp(min((t - beat["start"]) / READ_OPEN_SECONDS, (beat["end"] - t) / READ_OPEN_SECONDS)) if running else 0.0
            prop_of(beat["prop"])["actions"][action] = opened

    out = {}
    for slug, actor in actors.items():
        acts = [(action, value, playing) for action, (value, playing) in actor["acts"].items()]
        layers = [(action, value) for action, value, playing in acts if not playing]
        if actor["seated"] > 0.0:
            layers.append(("sit", actor["seated"]))
        if actor["tipped"] > 0.0 and lies(actor["tip"]) and "lie" in can[slug]:
            layers.append(("lie", actor["tipped"]))
        if actor["walk"] is not None:
            layers.append(("walk", actor["walk"]))
        if actor["reach"] is not None:
            layers.append(("reach", actor["reach"]))
        elif actor["holding"]:
            layers.append(("carry", 0.0))
        layers += [(action, value) for action, value, playing in acts if playing]
        tip = {**actor["tip"], "deg": actor["tip"]["deg"] * actor["tipped"], "share": actor["tipped"]} if actor["tipped"] > 0.0 else None
        out[slug] = {"position": actor["position"], "up": actor["up"], "heading": _facing(actor, t), "tip": tip, "layers": layers}
    for prop in props.values():
        if prop["heldBy"]:
            prop["tip"] = None
    return {"actors": out, "props": props}


def _descendants(root):
    return [root] + list(root.children_recursive)


def _named(root, name):
    """The object under `root` named `name` (Blender adds .001 when another model has one too)."""
    for obj in _descendants(root):
        if obj.name == name or obj.name.split(".")[0] == name:
            return obj
    return None


def _middle(part):
    """The middle of `part`'s meshes (its own and those under it) in world space, as posed now.

    Not its origin: a built model often keeps every part's origin at the model's own (its feet), and the
    rig turns that point with the arm, far from the hand.
    """
    from mathutils import Vector

    corners = [obj.matrix_world @ Vector(corner) for obj in _descendants(part) if obj.type == "MESH" for corner in obj.bound_box]
    if not corners:
        return part.matrix_world.translation.copy()
    low = Vector(tuple(min(point[i] for point in corners) for i in range(3)))
    high = Vector(tuple(max(point[i] for point in corners) for i in range(3)))
    return (low + high) / 2.0


def _tracks(root, action_id):
    """`[(object, action, slot)]` of the imported `action:<id>` animation on the models under `root`."""
    wanted = "action:%s" % action_id
    found = []
    for obj in _descendants(root):
        if not obj.animation_data:
            continue
        for track in obj.animation_data.nla_tracks:
            if (track.name == wanted or track.name.rsplit(".", 1)[0] == wanted) and track.strips:
                strip = track.strips[0]
                found.append((obj, strip.action, getattr(strip, "action_slot", None)))
    return found


def _seek(root, action_id, value):
    """Pose the models under `root` at `value` (0-1) through their `action:<id>`, then let the pose stand."""
    import bpy

    scene = bpy.context.scene
    for obj, action, slot in _tracks(root, action_id):
        first, last = action.frame_range
        frame = first + (last - first) * _clamp(value)
        data = obj.animation_data
        data.action = action
        if hasattr(data, "action_slot") and slot is not None:
            data.action_slot = slot
        whole = math.floor(frame)
        scene.frame_set(int(whole), subframe=frame - whole)
        data.action = None


def dragging(root):
    """Whether the cast member under `root` drags one end of it, as it stands without a pose. Moves the root."""
    points = _points(root)
    return bool(len(points)) and drags(points.tolist())


def lay(root):
    """Pose the cast member under `root` as it is when it lies, if its rig has a pose for that."""
    _seek(root, "lie", 1.0)


def _rest(root):
    for obj in _descendants(root):
        if obj.type == "ARMATURE" and obj.pose:
            for bone in obj.pose.bones:
                bone.location = (0.0, 0.0, 0.0)
                bone.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
                bone.rotation_euler = (0.0, 0.0, 0.0)
                bone.scale = (1.0, 1.0, 1.0)


def _points(root):
    """Every vertex of the meshes under `root` as they are posed, from the root unturned, as an array of `[x, y, z]`."""
    import bpy
    import numpy

    root.location, root.rotation_euler = (0.0, 0.0, 0.0), (0.0, 0.0, 0.0)
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    found = [numpy.zeros((0, 3))]
    for obj in _descendants(root):
        posed = obj.evaluated_get(depsgraph) if obj.type == "MESH" else None
        if posed is None or not len(posed.data.vertices):
            continue
        points = numpy.empty(3 * len(posed.data.vertices), dtype=numpy.float32)
        posed.data.vertices.foreach_get("co", points)
        matrix = numpy.array(posed.matrix_world)
        found.append(points.reshape(-1, 3) @ matrix[:3, :3].T + matrix[:3, 3])
    return numpy.concatenate(found)


def drags(points):
    """Whether a body as it stands (every `(x, y, z)` of it, its middle at y 0) touches the ground only near one of its
    ends, as a seal on its flippers does. Its other end goes down and drags. Standard library only."""
    low, high = min(z for _x, _y, z in points), max(z for _x, _y, z in points)
    touching = [y for _x, y, z in points if z <= low + TOUCHING * (high - low)]
    end = AT_ONE_END * max(abs(y) for _x, y, _z in points)
    return min(touching) > end or max(touching) < -end


def _highest(clear):
    """The rise, up to STEEPEST_RISE either way, at which `clear(rise)` is highest. It has one peak; where that is flat,
    as over a single point right under the middle, the most level rise of it."""
    def worth(rise):
        return clear(rise) - 1e-4 * abs(rise)

    low, high = -STEEPEST_RISE, STEEPEST_RISE
    for _step in range(24):
        third = (high - low) / 3.0
        if worth(low + third) < worth(high - third):
            low += third
        else:
            high -= third
    return (low + high) / 2.0


def sag(clear):
    """How far a body that drags goes over about its X, in radians, until the ground carries it at both ends.

    `clear(rise)` is how high even ground that rises this much toward its back can come under its middle: it settles
    on the ground that comes highest. Standard library only.
    """
    return -math.atan(_highest(clear))


def settle(clear):
    """The same for a body that lies, to all sides: how much the ground it comes to rest on rises per meter toward its
    left and toward its back. `clear(left, back)` is how high ground that rises so can come under its middle."""
    def across(back):
        return _highest(lambda left: clear(left, back))

    back = _highest(lambda back: clear(across(back), back))
    return across(back), back


def _settling(points, middle):
    """The turn that brings a body, every one of its `points` as it lies, down onto the ground all around its middle."""
    from mathutils import Vector

    x, y, z = (points - middle).T
    rises = [STEEPEST_RISE * step / 6.0 for step in range(-6, 7)]
    # A handful of its thousands of points can touch the ground at all.
    low = sorted({int((z - left * x - back * y).argmin()) for left in rises for back in rises})
    x, y, z = x[low], y[low], z[low]
    left, back = settle(lambda left, back: float((z - left * x - back * y).min()))
    return Vector((-left, -back, 1.0)).rotation_difference(Vector((0.0, 0.0, 1.0)))


def slope(ground, x, y, heading, size):
    """The even surface nearest to the ground under a box of this size there: how much it rises per meter toward the box's
    left and toward its back, and how far its middle is over the ground's own. Standard library only."""
    c, s = math.cos(math.radians(heading)), math.sin(math.radians(heading))
    here = ground(x, y)
    left = back = over = 0.0
    for u in SAMPLES:
        for v in SAMPLES:
            px, py = u * size["x"], v * size["y"]
            most = STEEPEST_RISE * math.hypot(px, py)
            off = _clamp(ground(x + px * c - py * s, y + px * s + py * c) - here, -most, most)
            left, back, over = left + off * px, back + off * py, over + off
    spread = len(SAMPLES) * sum(share * share for share in SAMPLES)
    return left / (spread * size["x"] ** 2), back / (spread * size["y"] ** 2), max(0.0, over / len(SAMPLES) ** 2)


def put(root, spot, heading, lift, size, tip=None, ground=None, cast=False, dragging=False):
    """Stand a model with the middle of the ground it covers at `spot`, `(x, y, height above the ground there)`, turned
    to `heading` (degrees about Z).

    `lift` is its root's height above its lowest point when it is upright, `size` its sizeMeters. One that leans or
    lies (`tip`, as in a placement or a state) rests on whatever of it is lowest then; on the way down or up it is so
    by its `share`, so nobody jumps at either end. One that lies flat rolls until it rests all around its middle, not on
    one fin or a handle. What lies on a slope goes with it, and so does a cast member longer than it is tall; everything
    else stands straight. One that is `dragging` (`drags`) rests on both its ends as it is posed, except where something
    else carries it: in the water, on a bed, in the air.
    """
    from mathutils import Matrix, Quaternion, Vector

    x, y, up = spot
    turn = Matrix.Rotation(math.radians(heading), 3, "Z")
    height = up + (ground(x, y) if ground else 0.0)
    fallen = min(1.0, tip["deg"] / 90.0) if tip else 0.0
    flat = 1.0 if cast and max(size["x"], size["y"]) > size["z"] else fallen
    # Up on a bed or in the air, the slope below is none of its business.
    flat *= _clamp(1.0 - up / OFF_THE_GROUND_M)
    if ground and flat > 0.0:
        left, back, over = slope(ground, x, y, heading, tipped(size, tip)[0] if tip else size)
        height += over * flat
        turn = turn @ Vector((0.0, 0.0, 1.0)).rotation_difference(Vector((-left * flat, -back * flat, 1.0))).to_matrix()
    rest, own = Vector((0.0, 0.0, lift)), Matrix.Identity(3)
    settled = _clamp(1.0 - abs(up) / OFF_THE_GROUND_M) * (1.0 - fallen) if dragging else 0.0
    # Measured before it is turned, so it lies the same whichever way it faces.
    points = _points(root) if tip or settled else ()
    if len(points):
        if settled:
            own = Matrix.Rotation(settled * sag(lambda rise: float((points[:, 2] - rise * points[:, 1]).min())), 3, "X")
        if tip:
            axis, way = TIPS[tip["toward"]]
            own = Matrix.Rotation(way * math.radians(tip["deg"]), 3, axis.upper()) @ own
            flat = _clamp(1.0 - abs(90.0 - tip["deg"]) / SETTLING_DEG) * _clamp(1.0 + up / OFF_THE_GROUND_M)
            if flat > 0.0:
                roll = _settling(points @ [list(row) for row in own.transposed()], own @ Vector((0.0, 0.0, size["z"] / 2.0)))
                own = Quaternion().slerp(roll, flat).to_matrix() @ own
        posed = points @ [list(row) for row in own.transposed()]
        low, high = Vector(posed.min(axis=0)), Vector(posed.max(axis=0))
        rest = rest.lerp(Vector((0.0, 0.0, -low.z)), settled)
        if tip:
            rest = rest.lerp(Vector((-(low.x + high.x) / 2.0, -(low.y + high.y) / 2.0, -low.z)), tip.get("share", 1.0))
    root.location = Vector((x, y, height)) + turn @ rest
    root.rotation_euler = (turn @ own).to_euler()


def apply(state, roots, bases, sizes, ground=None):
    """Pose the scene for `state` in Blender.

    `roots` maps a slug to its model's root; `bases` to where the stage stood it, had it been upright, `{"location":
    (x, y, z), "rotation": degrees about Z, "ground": its root's height above its placement (the grounding), "dragging":
    as in `put`}`; `sizes` to its sizeMeters. `ground(x, y)` is how high the ground is there (level at 0 without it): whoever moves
    stays on it. A prop the beats have not moved goes back to its base, so any frame can come first.
    """
    import bpy
    from mathutils import Vector

    for slug, actor in state["actors"].items():
        root = roots.get(slug)
        if root is None:
            continue
        _rest(root)
        for action_id, value in actor["layers"]:
            _seek(root, action_id, value)
        put(root, (*actor["position"], actor["up"]), actor["heading"], bases[slug]["ground"], sizes[slug], actor["tip"], ground,
            cast=True, dragging=bases[slug].get("dragging", False))
    bpy.context.view_layer.update()
    for slug, prop in state["props"].items():
        root = roots.get(slug)
        if root is None:
            continue
        _rest(root)
        for action_id, value in prop["actions"].items():
            _seek(root, action_id, value)
        lift = bases[slug]["ground"]
        holder = state["actors"].get(prop["heldBy"]) if prop["heldBy"] else None
        hand = _named(roots[prop["heldBy"]], HAND) if holder and roots.get(prop["heldBy"]) else None
        if hand is not None:
            # Held with its middle in the hand, turned with the one holding it.
            middle = _middle(hand)
            height = float((sizes.get(slug) or {}).get("z") or 0.0)
            root.location = middle - Vector((0.0, 0.0, height / 2.0))
            root.rotation_euler = (0.0, 0.0, math.radians(holder["heading"]))
        elif prop["position"] is not None:
            put(root, prop["position"], prop["heading"] or 0.0, lift, sizes[slug], prop["tip"], ground)
        else:
            x, y, z = bases[slug]["location"]
            put(root, (x, y, z - lift - (ground(x, y) if ground else 0.0)), bases[slug]["rotation"], lift, sizes[slug], prop["tip"], ground)
    bpy.context.view_layer.update()
