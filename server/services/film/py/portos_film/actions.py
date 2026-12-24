"""Action beats for a World Builder scene (#25622): what the cast does, at any time.

world.json's `beats` say what each actor (a placed cast member) and prop does
from a time on: walk to an anchor, sit, stand, pick a prop up, place it at an
anchor, read it, or play one of its own actions. They are played with the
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
DEFAULT_SECONDS = {"sit": 1.5, "stand": 1.5, "pick_up": 1.2, "place_on": 1.2, "use": 1.0, "act": 1.0, "read": 4.0}
DEFAULT_READ_ACTION = "open"
# How long a read takes to open the prop at its start and close it at its end.
READ_OPEN_SECONDS = 0.5
HAND = "hand_right"
# Someone who changes direction turns over this long, not at once; on arriving, mostly in their last steps.
TURN_SECONDS = 0.4


def _clamp(value, low=0.0, high=1.0):
    return max(low, min(high, value))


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
            elif kind == "sit" and anchor is not None:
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
    return actor["heading"] - left * (1.0 - p * p * (3.0 - 2.0 * p))


def _midpoint(beat):
    return beat["start"] + (beat["end"] - beat["start"]) / 2.0


def state_at(data, timeline, t):
    """Every actor's place, heading and pose layers, and every prop's place, holder and action values, at `t`.

    An actor is `{"position": [x, y], "heading": deg, "layers": [(action id, 0-1)]}`: layers are posed in order,
    so the arm's carry stays over the legs' sit. What it is playing of its own lies over them all; once played it
    lies under them, so its last pose stands until another beat moves the same parts. A prop is
    `{"heldBy": actor or None, "position": [x, y, z] or None (its placement), "heading": deg or None,
    "actions": {id: 0-1}}`.
    """
    anchors = {anchor["id"]: anchor for anchor in data.get("anchors") or []}
    actors = {}
    props = {}
    placed = {placement["slug"]: placement for placement in data.get("placements") or []}

    def actor_of(slug):
        if slug not in actors:
            placement = placed[slug]
            actors[slug] = {"position": [float(placement["position"][0]), float(placement["position"][1])],
                            "heading": float(placement.get("rotationDeg") or 0.0), "turn": None, "seated": 0.0, "reach": None,
                            "walk": None, "holding": None, "reading": False, "acts": {}}
        return actors[slug]

    def prop_of(slug):
        if slug not in props:
            props[slug] = {"heldBy": None, "position": None, "heading": None, "actions": {}}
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
            actor["walk"] = ((t - beat["start"]) / WALK_CYCLE_SECONDS) % 1.0 if running else None
        elif kind == "sit":
            if anchor is not None:
                actor["position"] = [float(anchor["position"][0]), float(anchor["position"][1])]
                _turn_to(actor, float(anchor.get("facingDeg") or 0.0), beat["start"])
            actor["seated"] = p
        elif kind == "stand":
            actor["seated"] = 1.0 - p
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
        if actor["walk"] is not None:
            layers.append(("walk", actor["walk"]))
        if actor["reach"] is not None:
            layers.append(("reach", actor["reach"]))
        elif actor["holding"]:
            layers.append(("carry", 0.0))
        layers += [(action, value) for action, value, playing in acts if playing]
        out[slug] = {"position": actor["position"], "heading": _facing(actor, t), "layers": layers}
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


def _rest(root):
    for obj in _descendants(root):
        if obj.type == "ARMATURE" and obj.pose:
            for bone in obj.pose.bones:
                bone.location = (0.0, 0.0, 0.0)
                bone.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
                bone.rotation_euler = (0.0, 0.0, 0.0)
                bone.scale = (1.0, 1.0, 1.0)


def apply(state, roots, bases, sizes, ground=None):
    """Pose the scene for `state` in Blender.

    `roots` maps a slug to its model's root; `bases` to where the stage stood it, `{"location": (x, y, z),
    "rotation": degrees about Z, "ground": its root's height above its placement (the grounding)}`; `sizes`
    to its sizeMeters. `ground(x, y)` is how high the ground is there (level at 0 without it): whoever moves
    stays on it. A prop the beats have not moved goes back to its base, so any frame can come first.
    """
    import bpy
    from mathutils import Vector

    def rise(x, y):
        return ground(x, y) if ground else 0.0

    for slug, actor in state["actors"].items():
        root = roots.get(slug)
        if root is None:
            continue
        _rest(root)
        stood, (x, y) = bases[slug]["location"], actor["position"]
        root.location = (x, y, stood[2] - rise(stood[0], stood[1]) + rise(x, y))
        root.rotation_euler = (0.0, 0.0, math.radians(actor["heading"]))
        for action_id, value in actor["layers"]:
            _seek(root, action_id, value)
    bpy.context.view_layer.update()
    for slug, prop in state["props"].items():
        root = roots.get(slug)
        if root is None:
            continue
        _rest(root)
        holder = state["actors"].get(prop["heldBy"]) if prop["heldBy"] else None
        hand = _named(roots[prop["heldBy"]], HAND) if holder and roots.get(prop["heldBy"]) else None
        if hand is not None:
            # Held with its middle in the hand, turned with the one holding it.
            middle = _middle(hand)
            height = float((sizes.get(slug) or {}).get("z") or 0.0)
            root.location = middle - Vector((0.0, 0.0, height / 2.0))
            root.rotation_euler = (0.0, 0.0, math.radians(holder["heading"]))
        elif prop["position"] is not None:
            x, y, z = prop["position"]
            root.location = (x, y, z + bases[slug]["ground"] + rise(x, y))
            root.rotation_euler = (0.0, 0.0, math.radians(prop["heading"] or 0.0))
        else:
            root.location = bases[slug]["location"]
            root.rotation_euler = (0.0, 0.0, math.radians(bases[slug]["rotation"]))
        for action_id, value in prop["actions"].items():
            _seek(root, action_id, value)
    bpy.context.view_layer.update()
