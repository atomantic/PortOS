"""The room-and-book acceptance probe (#25624): the shipped world scene film, run unchanged, with each rendered
frame's transforms recorded.

scripts/world-builder-room-acceptance.js stages the World Builder starter's film.py beside this file as
scene_film.py. The film driver renders through this module, which hands every call to that film and, once a
frame is posed, appends what the frame shows to `<out>/probe-<ctx.options["probe"]>.jsonl`: each asset's root,
the reader's right hand (its origin and its mesh's center), the book's pages (where they are and where they sit in the hand's own space), the
camera, the lights and how far the land around an outdoor scene reaches.
"""

import importlib.util
import json
import math
import os

import bpy
from mathutils import Vector

_spec = importlib.util.spec_from_file_location("scene_film", os.path.join(os.path.dirname(os.path.abspath(__file__)), "scene_film.py"))
scene_film = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(scene_film)

describe = scene_film.describe
build_shot = scene_film.build_shot


def _vector(value):
    return [round(float(n), 6) for n in value]


def _named(root, name):
    for obj in [root] + list(root.children_recursive):
        if obj.name.split(".")[0] == name:
            return obj
    return None


def _center(obj):
    corners = [obj.matrix_world @ Vector(corner) for corner in obj.bound_box]
    return [sum(point[i] for point in corners) / len(corners) for i in range(3)]


def frame(ctx, shot, t, frame_number):
    scene_film.frame(ctx, shot, t, frame_number)
    stage = scene_film.current["stage"]
    bpy.context.view_layer.update()
    roots = {slug: {"location": _vector(root.matrix_world.translation),
                    "headingDeg": round(math.degrees(root.matrix_world.to_euler().z), 4)} for slug, root in stage.placed.items()}
    hand = _named(stage.placed["reader"], "hand_right")
    pages = _named(stage.placed["book"], "pages")
    in_hand = hand.matrix_world.inverted() @ pages.matrix_world
    camera = bpy.context.scene.camera
    land = bpy.data.objects.get("Land")
    sample = {
        "shot": shot["id"], "t": round(t, 6), "frame": frame_number, "roots": roots,
        "hand": _vector(hand.matrix_world.translation), "handCenter": _vector(_center(hand)), "pages": _vector(_center(pages)),
        "pagesInHand": {"location": _vector(in_hand.translation), "rotationDeg": [round(math.degrees(a), 4) for a in in_hand.to_euler()]},
        "camera": {"location": _vector(camera.matrix_world.translation), "lens": round(camera.data.lens, 4)},
        "landM": round(max(land.dimensions) / 2.0, 1) if land else None,
        "lights": sorted(({"name": obj.name, "type": obj.data.type, "energy": round(obj.data.energy, 4), "color": _vector(obj.data.color)}
                          for obj in bpy.context.scene.objects if obj.type == "LIGHT"), key=lambda light: light["name"]),
    }
    with open(os.path.join(ctx.out_dir, "probe-%s.jsonl" % ctx.options.get("probe", "run")), "a", encoding="utf-8") as handle:
        handle.write(json.dumps(sample) + "\n")
