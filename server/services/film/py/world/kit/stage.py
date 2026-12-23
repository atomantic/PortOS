"""The world scene in Blender: the room, its lights, every placed asset and the anchors.

`build` makes the whole scene once per shot from world.json; `pose` sets the
camera for one frame and `act` poses the cast and props for it. A room with an environment model (`room.shell`) uses
that model instead of the plain floor and walls.

Each model keeps the size it was built at. The layout checks in PortOS work on
each asset's declared `sizeMeters` (the catalog's measured size, else the
build's declared box), which the build review already holds the model to; the
stage only grounds each model and centers its footprint on its position.
"""

import math
from types import SimpleNamespace

import bpy
from mathutils import Matrix, Vector

from portos_film import actions, models

from kit import layout

WALL_COLOR = (0.78, 0.76, 0.72)
FLOOR_COLOR = (0.55, 0.5, 0.45)


def _rest():
    """Stop the clip the importer left playing and stand every rigged model in its rest pose.

    A rigged model's rest pose is each control at its default (#25622), so a
    model posed by no action stands as it was built.
    """
    for obj in bpy.data.objects:
        if obj.animation_data:
            obj.animation_data.action = None
        if obj.type == "ARMATURE" and obj.pose:
            for bone in obj.pose.bones:
                bone.location = (0.0, 0.0, 0.0)
                bone.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
                bone.rotation_euler = (0.0, 0.0, 0.0)
                bone.scale = (1.0, 1.0, 1.0)


def _material(name, color, roughness=0.8):
    made = bpy.data.materials.new(name)
    if made.node_tree is None:
        made.use_nodes = True
    shader = made.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (*color, 1.0)
    shader.inputs["Roughness"].default_value = roughness
    return made


def _box(name, size, location, material, collection):
    """A box `size` (x, y, z) with its bottom face centered on `location`."""
    sx, sy, sz = (value / 2.0 for value in size)
    verts = [(x, y, z) for z in (0.0, sz * 2.0) for y in (-sy, sy) for x in (-sx, sx)]
    faces = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    made = bpy.data.objects.new(name, mesh)
    made.location = location
    made.data.materials.append(material)
    collection.objects.link(made)
    return made


def _room(room, kind, collection):
    """Floor, three walls with their doors and windows cut out (open toward -Y, where the wide camera stands) and the ceiling."""
    wall = _material("Wall", WALL_COLOR)
    floor = _material("Floor", FLOOR_COLOR)
    for box in layout.shell_boxes(room, kind):
        _box(box["name"], box["size"], box["location"], floor if box["name"] == "Floor" else wall, collection)


def _light(name, kind, energy, location, target, collection, size=None, color=(1.0, 1.0, 1.0)):
    data = bpy.data.lights.new(name, kind)
    data.energy = energy
    data.color = color
    if size is not None and kind == "POINT":
        data.shadow_soft_size = size
    elif size is not None:
        data.size = size
    made = bpy.data.objects.new(name, data)
    made.location = location
    made.rotation_euler = (Vector(target) - Vector(location)).to_track_quat("-Z", "Y").to_euler()
    collection.objects.link(made)
    return made


def _bounds(root):
    """The world-space box of the meshes under `root`, as `(low, high)`; zero size when it has none."""
    bpy.context.view_layer.update()
    low = Vector((float("inf"),) * 3)
    high = Vector((float("-inf"),) * 3)
    for obj in root.children_recursive:
        if obj.type != "MESH":
            continue
        for corner in obj.bound_box:
            point = obj.matrix_world @ Vector(corner)
            low = Vector((min(low[i], point[i]) for i in range(3)))
            high = Vector((max(high[i], point[i]) for i in range(3)))
    if low.x == float("inf"):
        return Vector(root.location), Vector(root.location)
    return low, high


def build(ctx, data, kind):
    """The whole scene for one `kind` of shot: sky, room or shell, lights, each placed asset and an empty per anchor."""
    scene = bpy.context.scene
    collection = scene.collection
    room = data["room"]
    world = bpy.data.worlds.new("World sky")
    if world.node_tree is None:
        world.use_nodes = True
    lit = layout.lights(data)
    world.node_tree.nodes.get("Background").inputs["Strength"].default_value = lit["world"]
    scene.world = world

    if not room.get("shell"):
        _room(room, kind, collection)
    # The lights world.json's direction asks for (the scene's first two lights without one).
    for light in lit["lights"]:
        _light(light["name"], light["type"], light["energy"], light["location"], light["target"], collection,
               size=light["size"], color=light["color"])

    placed = {}
    bases = {}
    for placement in data.get("placements") or []:
        root, _actions = models.load(ctx, placement["slug"], settle=_rest)
        x, y, z = placement["position"]
        # models.load grounds the model; also center its footprint on the root so the position is the
        # footprint's center, as the layout checks assume, and keep the grounding offset under `z`.
        # Shift the children, not the root, so the asset turns about its footprint's center.
        low, high = _bounds(root)
        shift = Matrix.Translation((-(low.x + high.x) / 2.0, -(low.y + high.y) / 2.0, 0.0))
        for child in root.children:
            child.matrix_world = shift @ child.matrix_world
        root.location = (x, y, root.location.z + z)
        root.rotation_euler = (0.0, 0.0, math.radians(placement.get("rotationDeg") or 0.0))
        placed[placement["slug"]] = root
        bases[placement["slug"]] = {"location": tuple(root.location), "rotation": placement.get("rotationDeg") or 0.0,
                                    "ground": root.location.z - z}
    for anchor in data.get("anchors") or []:
        marker = bpy.data.objects.new("anchor:%s" % anchor["id"], None)
        marker.empty_display_type = "SINGLE_ARROW"
        marker.empty_display_size = 0.3
        marker.location = anchor["position"]
        # The arrow points the way a figure standing here faces (-Y at 0 degrees).
        marker.rotation_euler = (math.radians(-90.0), 0.0, math.radians(anchor.get("facingDeg") or 0.0))
        collection.objects.link(marker)

    camera = bpy.data.objects.new("World camera", bpy.data.cameras.new("World camera"))
    collection.objects.link(camera)
    scene.camera = camera
    bpy.context.view_layer.update()
    return SimpleNamespace(camera=camera, placed=placed, bases=bases, data=data, timeline=actions.plan(data),
                           sizes={asset["slug"]: asset["sizeMeters"] for asset in data.get("assets") or []})


def state(stage, t):
    """Where the beats have the cast and props at `t` (portos_film/actions.py), or None without beats."""
    return actions.state_at(stage.data, stage.timeline, t) if stage.timeline["beats"] else None


def act(stage, now):
    """Pose the cast and props as `now` (from `state`) has them."""
    if now is not None:
        actions.apply(now, stage.placed, stage.bases, stage.sizes)


def pose(stage, cam):
    stage.camera.location = cam["location"]
    stage.camera.rotation_euler = (Vector(cam["target"]) - Vector(cam["location"])).to_track_quat("-Z", "Y").to_euler()
    stage.camera.data.lens = cam["lens"]
    stage.camera.data.sensor_width = 36.0
    stage.camera.data.clip_start = 0.05
    stage.camera.data.clip_end = cam["clipEnd"]
