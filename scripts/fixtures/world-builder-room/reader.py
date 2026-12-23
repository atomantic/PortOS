"""A blocky reader with hips, knees, shoulders, elbows and hands: a room-and-book acceptance fixture (#25624).

The cast contract the World Builder rigger works to: a part per hand named hand_left and hand_right, and
walk, sit, reach and carry actions. Built facing -Y, every control at its default (standing, arms down).
"""

import math

from room_parts import boxes

HIP_Z, SHOULDER_Z = 0.9, 1.42
LEG_X, ARM_X = 0.1, 0.2
LIMB = 0.1
ARM = 0.05
# Seated, the hips rest this much lower: on a 0.45 m seat, with the thighs level.
SEAT_DROP = 0.4
# Joints keep this much air between parts as built.
GAP = 0.02

# id: (part, origin, axis, min, max). An axis of -X lifts a limb forward (toward -Y); +X bends a knee back.
JOINTS = {
    "hip_l": ("thigh_l", (-LEG_X, 0, HIP_Z), (-1, 0, 0), -40, 100),
    "hip_r": ("thigh_r", (LEG_X, 0, HIP_Z), (-1, 0, 0), -40, 100),
    "knee_l": ("shin_l", (-LEG_X, 0, 0.48), (1, 0, 0), 0, 120),
    "knee_r": ("shin_r", (LEG_X, 0, 0.48), (1, 0, 0), 0, 120),
    "shoulder_l": ("upper_arm_l", (-ARM_X, 0, SHOULDER_Z), (-1, 0, 0), -40, 120),
    "shoulder_r": ("upper_arm_r", (ARM_X, 0, SHOULDER_Z), (-1, 0, 0), -40, 120),
    "elbow_l": ("forearm_l", (-ARM_X, 0, 1.11), (-1, 0, 0), 0, 140),
    "elbow_r": ("forearm_r", (ARM_X, 0, 1.11), (-1, 0, 0), 0, 140),
}


def describe(ctx):
    parts = [{"id": "torso", "label": "Torso"}, {"id": "head", "label": "Head", "parent": "torso"}]
    for side, name in (("l", "left"), ("r", "right")):
        parts += [
            {"id": "thigh_%s" % side, "label": "Thigh", "parent": "torso"},
            {"id": "shin_%s" % side, "label": "Shin", "parent": "thigh_%s" % side},
            {"id": "upper_arm_%s" % side, "label": "Upper arm", "parent": "torso"},
            {"id": "forearm_%s" % side, "label": "Forearm", "parent": "upper_arm_%s" % side},
            {"id": "hand_%s" % name, "label": "Hand", "parent": "forearm_%s" % side},
        ]
    # Sitting lowers the whole body onto the seat.
    controls = [{"id": "lower", "label": "Lower", "type": "slide", "partId": "torso", "origin": [0, 0, HIP_Z], "axis": [0, 0, -1],
                 "min": 0, "max": SEAT_DROP, "default": 0}]
    controls += [{"id": cid, "label": cid.replace("_", " "), "type": "hinge", "partId": part, "origin": list(origin),
                 "axis": list(axis), "min": low, "max": high, "default": 0}
                for cid, (part, origin, axis, low, high) in JOINTS.items()]
    touching = []
    for side, name in (("l", "left"), ("r", "right")):
        touching += [["torso", "thigh_%s" % side], ["thigh_%s" % side, "shin_%s" % side], ["torso", "upper_arm_%s" % side],
                     ["upper_arm_%s" % side, "forearm_%s" % side], ["forearm_%s" % side, "hand_%s" % name]]
    return {
        "title": "Reader",
        "sizeMeters": {"x": 2 * ARM_X + ARM, "y": 0.2, "z": 1.7},
        "triangleBudget": 400,
        "parts": parts,
        "controls": controls,
        "allowContact": touching + [["thigh_l", "thigh_r"]],
        "actions": [
            {"id": "walk", "label": "Walk", "seconds": 1},
            {"id": "sit", "label": "Sit", "seconds": 1.5},
            {"id": "reach", "label": "Reach", "seconds": 1},
            {"id": "carry", "label": "Carry", "seconds": 1},
        ],
    }


def value(cid, degrees):
    """`degrees` on control `cid` as PortOS poses it: 0 to 1 over its min to max."""
    _part, _origin, _axis, low, high = JOINTS[cid]
    return (degrees - low) / float(high - low)


def pose(ctx, action, t):
    if action == "walk":
        swing = 20.0 * math.sin(2.0 * math.pi * t)
        return {"hip_l": value("hip_l", swing), "hip_r": value("hip_r", -swing),
                "knee_l": value("knee_l", max(0.0, -swing)), "knee_r": value("knee_r", max(0.0, swing)),
                "shoulder_l": value("shoulder_l", -swing / 2), "shoulder_r": value("shoulder_r", swing / 2)}
    if action == "sit":
        return {"lower": t, "hip_l": value("hip_l", 90 * t), "hip_r": value("hip_r", 90 * t),
                "knee_l": value("knee_l", 90 * t), "knee_r": value("knee_r", 90 * t)}
    if action == "reach":
        return {"shoulder_r": value("shoulder_r", 50 * t), "elbow_r": value("elbow_r", 20 * t)}
    # carry: the forearm level in front of the waist.
    return {"elbow_r": value("elbow_r", 90)}


def build(ctx):
    torso = boxes("torso", [((0, 0, (HIP_Z + GAP + SHOULDER_Z + 0.03) / 2), (0.34, 0.2, SHOULDER_Z + 0.03 - HIP_Z - GAP))])
    boxes("head", [((0, 0, 1.585), (0.18, 0.18, 0.23))], parent=torso)
    for sign, side, name in ((-1, "l", "left"), (1, "r", "right")):
        thigh = boxes("thigh_%s" % side, [((sign * LEG_X, 0, (0.5 + HIP_Z) / 2), (LIMB, LIMB, HIP_Z - 0.5))], parent=torso)
        boxes("shin_%s" % side, [((sign * LEG_X, 0, 0.48 / 2), (LIMB, LIMB, 0.48))], parent=thigh)
        upper = boxes("upper_arm_%s" % side, [((sign * ARM_X, 0, (1.13 + SHOULDER_Z) / 2), (ARM, ARM, SHOULDER_Z - 1.13))], parent=torso)
        fore = boxes("forearm_%s" % side, [((sign * ARM_X, 0, (0.87 + 1.11) / 2), (ARM, ARM, 1.11 - 0.87))], parent=upper)
        boxes("hand_%s" % name, [((sign * ARM_X, 0, 0.81), (ARM, ARM, 0.1))], parent=fore)
