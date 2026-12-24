"""The side of its subject a shot's camera stands on, chosen once for the whole shot. Standard library only.

A framing asks for an angle to the way its subject faces, and a shelf, a wall or somebody else can be just there.
`choose` weighs what the framing asks for against what is in the way through the shot, and keeps one side: the camera
then follows its subject without jumping, and without swinging round when the subject turns.
"""

import math

from kit import layout

# What a camera can do about something in the way: go round its subject in these steps, higher, or closer with a wider lens.
STEP_DEG = 30
LIFTS_DEG = (0.0, 15.0, 30.0)
NEARER = (1.0, 0.75, 0.6)
# What that costs, in degrees off the angle the framing asks for (fewer than NOTICED_DEG count for less): a degree up or
# down, a lens twice as wide, the other hand, and a subject twice as large in the frame as asked, where a wall holds the camera close.
NOTICED_DEG, TILT_COST, WIDER_LENS_COST, OTHER_HAND_COST, TOO_LARGE_COST = 45.0, 0.8, 20.0, 5.0, 100.0
# As far off to the front as to the back is not the same: each degree past somebody's side costs this much more.
BEHIND_COST = 0.7
# And what it costs to leave things as they are: the subject hidden for the whole shot, or a camera up against something.
HIDDEN_COST, TIGHT_COST = 200.0, 100.0
ELBOW_ROOM_M = 0.12
# The shot is looked at about once a second, and candidates this many at a time, the ones the framing likes best first.
MOST_LOOKS = 9
BATCH = 40


def _moments(entry):
    count = max(3, min(MOST_LOOKS, round(entry["end"] - entry["start"]) + 1))
    # The end belongs to the next shot.
    span = max(0.0, entry["end"] - entry["start"] - 1e-3)
    return [entry["start"] + span * index / (count - 1) for index in range(count)]


def _views(entry, subjects):
    """Every way the camera could stand, the framing's own first."""
    if entry["kind"] == "hero":
        return [{"hand": 1.0}, {"hand": -1.0}]
    if entry["kind"] in layout.OUTLOOKS:
        return [{"turn": turn, "lift": lift} for lift in LIFTS_DEG for turn in (0.0, STEP_DEG / 2.0, -STEP_DEG / 2.0, STEP_DEG, -STEP_DEG)]
    if entry["kind"] == "over_shoulder":
        return [{"hand": hand, "lift": lift, "near": near} for hand in (1.0, -1.0) for lift in LIFTS_DEG for near in NEARER]
    off = layout.FRAMINGS[entry["kind"]][2]
    sides = []
    for side in [subject["front"] + hand * off for hand in (1.0, -1.0) for subject in subjects] + [
            subjects[0]["front"] + off + turn for turn in range(0, 360, STEP_DEG)]:
        if all(layout.apart(side, other) > 3.0 for other in sides):
            sides.append(side)
    return [{"side": side, "lift": lift, "near": near, "body": max(layout.body_toward(subject, side) for subject in subjects)}
            for side in sides for lift in LIFTS_DEG for near in NEARER]


def _strays(view, cam):
    """How far this camera is from what the framing asks for."""
    cost = WIDER_LENS_COST * (1.0 / view.get("near", 1.0) - 1.0) + (0.0 if view.get("hand", 1.0) > 0 else OTHER_HAND_COST)
    misses = cam.get("misses") or ("turn" in view and {"turn": abs(view["turn"]), "tilt": view["lift"], "larger": 0.0})
    if misses:
        cost += misses["turn"] * min(1.0, misses["turn"] / NOTICED_DEG) + TILT_COST * misses["tilt"] + TOO_LARGE_COST * misses["larger"]
        cost += BEHIND_COST * misses.get("behind", 0.0)
    return cost


def _marks(data, entry, state, subject, cam, place):
    """What the camera should see, as `[(point, the assets it may be seen through, how much it counts)]`: points on the subject, or for
    the whole scene every asset, by its size: a spade behind a stone is no reason to look down on the cast."""
    if entry["kind"] in ("hero", *layout.OUTLOOKS):
        placed = [p["slug"] for p in data.get("placements") or [] if p["slug"] != data["room"].get("shell")]
        return [(spot["point"], (slug,), max(spot["asset"]["sizeMeters"].values()) ** 2)
                for slug, spot in ((slug, layout.focus(data, state, slug, "chest", place)) for slug in placed) if spot]
    point, asset = subject["point"], subject["asset"]
    if asset is None:
        return [(point, (), 1.0)]
    size = asset["sizeMeters"]
    holds = layout.held_height(asset, "medium" if entry["kind"] == "over_shoulder" else entry["kind"], place)
    up = min(0.25 * holds, 0.4 * size["z"])
    across = min(0.1 * holds, 0.35 * min(size["x"], size["y"]))
    dx, dy = cam["location"][0] - point[0], cam["location"][1] - point[1]
    length = math.hypot(dx, dy) or 1.0
    held = [slug for slug, prop in ((state or {}).get("props") or {}).items() if prop.get("heldBy") == asset["slug"]]
    x, y, z = point
    return [(mark, (asset["slug"], *held), 1.0) for mark in (
        (x, y, z), (x, y, z + up), (x, y, z - up),
        (x - dy / length * across, y + dx / length * across, z), (x + dy / length * across, y - dx / length * across, z))]


def _in_the_way(marks, cam, place):
    """What this camera does not see, and whether it stands up against something."""
    x, y, z = cam["location"]
    hidden = sum(counts for mark, through, counts in marks if not place.clear(mark, (x, y, z), through)) / sum(mark[2] for mark in marks) if marks else 0.0
    tight = not all(place.clear((x, y, z), (x + dx, y + dy, z + dz), ()) for dx, dy, dz in (
        (ELBOW_ROOM_M, 0.0, 0.0), (-ELBOW_ROOM_M, 0.0, 0.0), (0.0, ELBOW_ROOM_M, 0.0), (0.0, -ELBOW_ROOM_M, 0.0), (0.0, 0.0, ELBOW_ROOM_M)))
    return HIDDEN_COST * hidden + (TIGHT_COST if tight else 0.0)


def _off(data, slug, state, place):
    """How far the subject is, posed as it is, from where `layout.focus` reckons it."""
    real, reckoned = place.seen(slug), layout.focus(data, state, slug, "face", place)
    return tuple(a - b for a, b in zip(real, reckoned["point"])) if real and reckoned else (0.0, 0.0, 0.0)


def choose(data, entry, aspect, at, place):
    """`entry` with the `view` its camera keeps (see `layout.camera`); unchanged for a framing that stands where it stands.

    `at(t)` poses the scene for the time `t` and returns its state, so that `place` answers for that moment.
    """
    # A room is seen whole through its open front only; in the open air the views from farther back can move too.
    whole = entry["kind"] == "hero" or (entry["kind"] in layout.OUTLOOKS and bool(data["room"].get("outdoors")))
    if not whole and entry["kind"] not in layout.FRAMINGS:
        return entry
    moments, states, held = _moments(entry), [], {"aim": []}
    for t in moments:
        states.append(at(t))
        if entry.get("subject"):
            held["aim"].append((t, _off(data, entry["subject"], states[-1], place)))

    def seen(view, index):
        return layout.camera(data, {**entry, "view": {**view, **held}}, moments[index], aspect, states[index], place)

    if not whole and "misses" not in seen({}, 0):
        # Nothing to frame: the shot shows the wide view.
        return entry
    subjects = [not whole and layout.subject_of(data, {**entry, "view": held}, state, place, t) for state, t in zip(states, moments)]
    if not whole:
        # The camera looks down at somebody who lies down from the shot's first moment on, so it does not rise in the middle of it.
        held["lies"] = max(subject["lies"] for subject in subjects)
    looks = range(len(moments))
    ranked = sorted(((sum(_strays(view, seen(view, i)) for i in looks) / len(moments), number, view)
                     for number, view in enumerate(_views(entry, subjects))), key=lambda item: item[:2])
    best = None
    for first in range(0, len(ranked), BATCH):
        # Nothing further down the list can do better than this, whatever is in its way.
        if best and best[0] <= ranked[first][0]:
            break
        batch = [list(item) for item in ranked[first:first + BATCH]]
        for i, t in enumerate(moments):
            at(t)
            for item in batch:
                cam = seen(item[2], i)
                item[0] += _in_the_way(_marks(data, entry, states[i], subjects[i], cam, place), cam, place) / len(moments)
        best = min([best] * (best is not None) + batch, key=lambda item: item[:2])
    return {**entry, "view": {**best[2], **held}}
