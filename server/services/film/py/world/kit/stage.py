"""The world scene in Blender: the room, its lights, every placed asset and the anchors.

`build` makes the whole scene once per shot from world.json; `pose` sets the
camera for one frame and `act` poses the cast and props for it. A room with an environment model (`room.shell`) uses
that model instead of the plain floor and walls; in the open air (`room.outdoors`) there are no walls, and the
ground goes on to the horizon. Everything stands on the ground where it is, however high that is (kit/land.py).

Each model keeps the size it was built at. The layout checks in PortOS work on
each asset's declared `sizeMeters` (the catalog's measured size, else the
build's declared box), which the build review already holds the model to; the
stage only grounds each model and centers its footprint on its position.
"""

import math
import re
from statistics import median
from types import SimpleNamespace

import bpy
from mathutils import Matrix, Vector

from portos_film import actions, models

from kit import land, layout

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


def _sky(strength, share, colors):
    """The sky as a gradient from the horizon up (below it the horizon goes on), lighting the scene with `share` of what the camera sees."""
    world = bpy.data.worlds.new("World sky")
    if world.node_tree is None:
        world.use_nodes = True
    nodes, links = world.node_tree.nodes, world.node_tree.links
    background = nodes.get("Background")
    toward, height, ramp = nodes.new("ShaderNodeTexCoord"), nodes.new("ShaderNodeSeparateXYZ"), nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.interpolation = "EASE"
    ramp.color_ramp.elements[1].position = 0.7
    for stop, color in zip(ramp.color_ramp.elements, colors):
        stop.color = (*color, 1.0)
    links.new(toward.outputs["Generated"], height.inputs[0])
    links.new(height.outputs["Z"], ramp.inputs["Fac"])
    links.new(ramp.outputs["Color"], background.inputs["Color"])
    seen, light = nodes.new("ShaderNodeLightPath"), nodes.new("ShaderNodeMapRange")
    light.inputs["To Min"].default_value = strength * share
    light.inputs["To Max"].default_value = strength
    links.new(seen.outputs["Is Camera Ray"], light.inputs["Value"])
    links.new(light.outputs["Result"], background.inputs["Strength"])
    return world


def _bounds(root, parts=None):
    """The world-space box of the meshes under `root` (or of only these `parts`), as `(low, high)`; zero size when it has none."""
    bpy.context.view_layer.update()
    low = Vector((float("inf"),) * 3)
    high = Vector((float("-inf"),) * 3)
    for obj in root.children_recursive if parts is None else parts:
        if obj.type != "MESH":
            continue
        for corner in obj.bound_box:
            point = obj.matrix_world @ Vector(corner)
            low = Vector((min(low[i], point[i]) for i in range(3)))
            high = Vector((max(high[i], point[i]) for i in range(3)))
    if low.x == float("inf"):
        return Vector(root.location), Vector(root.location)
    return low, high


def _face(root):
    """The parts a cast member looks out of, as they are named: its eyes, else its face or head; empty when no name says."""
    said = [(obj, set(re.split("[^a-z]+", obj.name.lower()))) for obj in root.children_recursive if obj.type == "MESH"]
    return next((parts for parts in ([obj for obj, words in said if words & wanted] for wanted in ({"eye", "eyes"}, {"face"}, {"head"})) if parts), [])


def _middle(root, parts=None):
    low, high = _bounds(root, parts)
    return tuple((low + high) / 2.0)


def _clear(placed):
    """`clear(start, end, through)` of a `layout.setting`, for the scene as it is posed."""
    scene = bpy.context.scene
    owner = {obj.name: slug for slug, root in placed.items() for obj in root.children_recursive}

    def clear(start, end, through=()):
        depsgraph = bpy.context.evaluated_depsgraph_get()
        way = Vector(end) - Vector(start)
        left, direction, at = way.length, way.normalized(), Vector(start)
        while left > 0.0:
            hit, point, _normal, _index, obj, _matrix = scene.ray_cast(depsgraph, at, direction, distance=left)
            if not hit:
                return True
            if owner.get(obj.name) not in through:
                return False
            # On through the surface of an asset that does not count.
            step = (point - at).length + 1e-3
            left, at = left - step, at + direction * step
        return True

    return clear


def _ends(room, ground):
    """Where the inside of the room model ends, `(top, back)`: its ceiling and back wall seen from within, each None where it has none.

    Read before anything else stands in the room. Most of several looks must meet something, so a skylight or a
    window does not open the room, and the middle one counts, so a lamp or a shelf does not close it.
    """
    scene, depsgraph = bpy.context.scene, bpy.context.evaluated_depsgraph_get()
    width, depth, height = room["widthM"], room["depthM"], room["heightM"]

    def meets(origins, direction, axis):
        looks = [scene.ray_cast(depsgraph, origin, direction, distance=max(depth, height)) for origin in origins]
        met = [point[axis] for hit, point, *_rest in looks if hit]
        return median(met) if len(met) * 2 > len(looks) else None

    thirds = (-0.3, 0.0, 0.3)
    top = meets([(x * width, y * depth, ground(x * width, y * depth) + 1.0) for x in thirds for y in thirds], (0.0, 0.0, 1.0), 2)
    floor, up = ground(0.0, 0.0), height if top is None else top
    back = meets([(x * width, 0.0, floor + share * (up - floor)) for x in thirds for share in (0.5, 0.65, 0.8)], (0.0, 1.0, 0.0), 1)
    return top, back


def _contrast(scene):
    """AgX on its own renders flat; this look is Blender's own next step up. A Blender set up without it keeps its own view."""
    try:
        scene.view_settings.view_transform = "AgX"
        scene.view_settings.look = "AgX - Medium High Contrast"
    except TypeError as error:
        print("World view skipped: %s" % error, flush=True)


def build(ctx, data, kind):
    """The whole scene for one `kind` of shot: sky, room or shell, lights, each placed asset and an empty per anchor."""
    scene = bpy.context.scene
    collection = scene.collection
    room = data["room"]
    outdoors = bool(room.get("outdoors"))
    if not room.get("shell") and not outdoors:
        _room(room, kind, collection)

    placed = {}
    bases = {}
    sizes = {asset["slug"]: asset["sizeMeters"] for asset in data.get("assets") or []}
    # Each cast member's face parts, and where they are on the model unturned.
    looks = {asset["slug"]: [] for asset in data.get("assets") or [] if asset["type"] == "character"}
    faces = {}
    place = layout.setting(room)
    # The environment model first: the rest stands on it.
    placements = sorted(data.get("placements") or [], key=lambda placement: placement["slug"] != room.get("shell"))
    if outdoors and not room.get("shell"):
        land.beyond([], collection)
    for placement in placements:
        root, _actions = models.load(ctx, placement["slug"], settle=_rest)
        x, y, z = placement["position"]
        # models.load grounds the model; also center its footprint on the root so the position is the
        # footprint's center, as the layout checks assume, and keep the grounding offset under `z`.
        # Shift the children, not the root, so the asset turns about its footprint's center.
        low, high = _bounds(root)
        shift = Matrix.Translation((-(low.x + high.x) / 2.0, -(low.y + high.y) / 2.0, 0.0))
        for child in root.children:
            child.matrix_world = shift @ child.matrix_world
        if placement["slug"] in looks:
            face = looks[placement["slug"]] = _face(root)
            if face:
                low, high = _bounds(root, face)
                faces[placement["slug"]] = (*((low + high) / 2.0), max(high - low))
        lift = root.location.z
        size, tip, cast = sizes.get(placement["slug"]), placement.get("tip"), placement["slug"] in looks
        dragging = cast and size["y"] > size["z"] and actions.dragging(root)
        if cast and actions.lies(tip):
            actions.lay(root)
        heading = placement.get("rotationDeg") or 0.0
        actions.put(root, (x, y, z), heading, lift, size, tip, place.ground, cast=cast, dragging=dragging)
        placed[placement["slug"]] = root
        bases[placement["slug"]] = {"location": (x, y, z + place.ground(x, y) + lift), "rotation": heading, "ground": lift, "dragging": dragging}
        if placement["slug"] == room.get("shell"):
            parts = list(root.children_recursive)
            ground = land.height_over(parts + ([land.beyond(parts, collection)] if outdoors else []))
            place = layout.setting(room, ground, *(() if outdoors else _ends(room, ground)))
    for anchor in data.get("anchors") or []:
        marker = bpy.data.objects.new("anchor:%s" % anchor["id"], None)
        marker.empty_display_type = "SINGLE_ARROW"
        marker.empty_display_size = 0.3
        x, y, z = anchor["position"]
        marker.location = (x, y, z + place.ground(x, y))
        # The arrow points the way a figure standing here faces (-Y at 0 degrees).
        marker.rotation_euler = (math.radians(-90.0), 0.0, math.radians(anchor.get("facingDeg") or 0.0))
        collection.objects.link(marker)

    _contrast(scene)
    lit = layout.lights(data, place)
    scene.world = _sky(lit["world"], lit["share"], lit["sky"])
    for light in lit["lights"]:
        _light(light["name"], light["type"], light["energy"], light["location"], light["target"], collection,
               size=light["size"], color=light["color"])

    camera = bpy.data.objects.new("World camera", bpy.data.cameras.new("World camera"))
    collection.objects.link(camera)
    scene.camera = camera
    bpy.context.view_layer.update()
    place.faces, place.clear = faces, _clear(placed)
    place.seen = lambda slug: None if slug not in placed or looks.get(slug) == [] else _middle(placed[slug], looks.get(slug))
    return SimpleNamespace(camera=camera, placed=placed, bases=bases, data=data, timeline=actions.plan(data), place=place, sizes=sizes)


def state(stage, t):
    """Where the beats have the cast and props at `t` (portos_film/actions.py), or None without beats."""
    return actions.state_at(stage.data, stage.timeline, t) if stage.timeline["beats"] else None


def act(stage, now):
    """Pose the cast and props as `now` (from `state`) has them."""
    if now is not None:
        actions.apply(now, stage.placed, stage.bases, stage.sizes, stage.place.ground)


def pose(stage, cam):
    stage.camera.location = cam["location"]
    stage.camera.rotation_euler = (Vector(cam["target"]) - Vector(cam["location"])).to_track_quat("-Z", "Y").to_euler()
    stage.camera.data.lens = cam["lens"]
    stage.camera.data.sensor_width = 36.0
    stage.camera.data.clip_start = cam["clipStart"]
    stage.camera.data.clip_end = cam["clipEnd"]
