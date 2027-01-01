"""PortOS native check driver: import one staged asset, measure it and render fixed views.

Runs inside Blender (5 or newer), started by PortOS in its sandboxed worker:

    blender --background --factory-startup --disable-autoexec --python-exit-code 1 \
        --python portos_check_driver.py -- job.json

The job names the staged asset (`asset.glb` or `asset.fbx`, beside this file) and
which of this driver's fixed operations to run. It carries no path, no code and
no Blender setting. Measurements go to `report.json` and pictures to
`<view>.png` in the worker's output folder; nothing else is written and the
asset is never saved back. The driver reports facts; the server judges them.

Progress goes to stdout as one JSON object per line behind `PORTOS_CHECK `.
"""

import json
import math
import os
import re
import sys
import traceback

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import bpy  # noqa: E402
from mathutils import Matrix, Vector  # noqa: E402

from portos_review_light import aim_camera, flat_light  # noqa: E402

PREFIX = "PORTOS_CHECK "
OUT = os.environ["PORTOS_WORKER_OUTPUT"]
ASSETS = {"glb": "asset.glb", "fbx": "asset.fbx"}
# Front is -Y, as glTF's +Z forward lands in Blender; azimuth turns toward +X.
AZIMUTHS = {"front": 0.0, "side": 90.0, "back": 180.0, "face": 0.0}
MAX_MESHES = 100
MAX_NAMES = 200
MAX_MATERIALS = 200
MAX_NAME = 200
# Each look: degrees the sun leaves the view direction, its strength and the surround's, as a share of the flat review light.
LOOKS = {"textured": (0.0, 1.0, 1.0), "clay": (45.0, 1.5, 0.3), "grazing": (65.0, 3.0, 0.15)}
# A shape that moves no vertex further than this does nothing anyone could see.
STILL_METERS = 1e-5

stage = "start"


def emit(event, **fields):
    sys.stdout.write(PREFIX + json.dumps({"event": event, **fields}) + "\n")
    sys.stdout.flush()


def enter(name):
    global stage
    stage = name
    emit("stage", stage=name)


def short(name):
    return str(name)[:MAX_NAME]


def plain(name):
    return "".join(ch for ch in str(name).lower() if ch.isalnum())


def load_asset(kind):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    path = os.path.join(HERE, ASSETS[kind])
    if kind == "glb":
        # Without the stand-in meshes the importer draws for bones, which the asset does not hold.
        bpy.ops.import_scene.gltf(filepath=path, disable_bone_shape=True)
    else:
        # No image search: only what the file embeds is used. The sandbox refuses any path it names.
        bpy.ops.import_scene.fbx(filepath=path, use_image_search=False)


def scene_meshes():
    return [obj for obj in bpy.context.scene.objects if obj.type == "MESH" and obj.data.vertices]


def posed_points(obj):
    """World-space vertices of `obj` as posed and morphed now."""
    evaluated = obj.evaluated_get(bpy.context.evaluated_depsgraph_get())
    mesh = evaluated.to_mesh()
    try:
        matrix = obj.matrix_world
        return [matrix @ vertex.co for vertex in mesh.vertices]
    finally:
        evaluated.to_mesh_clear()


def bounds_of(points):
    if not points:
        return None
    return ([min(point[axis] for point in points) for axis in range(3)], [max(point[axis] for point in points) for axis in range(3)])


def armature_of(obj):
    for modifier in obj.modifiers:
        if modifier.type == "ARMATURE" and modifier.object:
            return modifier.object
    return None


def skin_facts(obj):
    rig = armature_of(obj)
    if not rig:
        return None
    bones = {group.index for group in obj.vertex_groups if group.name in rig.data.bones}
    unweighted = uneven = most = 0
    for vertex in obj.data.vertices:
        weights = [entry.weight for entry in vertex.groups if entry.group in bones and entry.weight > 0]
        most = max(most, len(weights))
        if not weights:
            unweighted += 1
        elif abs(sum(weights) - 1.0) > 0.01:
            uneven += 1
    return {"armature": short(rig.name), "joints": len(bones), "unweightedVertices": unweighted, "unevenVertices": uneven, "maxInfluences": most}


def morph_keys(obj):
    keys = obj.data.shape_keys
    return [block for block in keys.key_blocks if block != keys.reference_key] if keys else []


def mesh_facts(obj, points):
    mesh = obj.data
    low, high = bounds_of(points)
    morphs = [short(block.name) for block in morph_keys(obj)]
    return {
        "name": short(obj.name), "vertices": len(mesh.vertices), "triangles": len(mesh.loop_triangles), "uvLayers": len(mesh.uv_layers),
        "materials": [short(slot.material.name) for slot in obj.material_slots if slot.material][:MAX_MATERIALS],
        "min": low, "max": high, "skin": skin_facts(obj), "morphCount": len(morphs), "morphs": morphs[:MAX_NAMES],
    }


def image_facts(image):
    return {"name": short(os.path.basename(image.name.replace("\\", "/"))), "width": image.size[0], "height": image.size[1],
            "embedded": image.packed_file is not None and image.size[0] > 0}


def material_facts(material):
    shader = None
    images = []
    if material.node_tree:
        for node in material.node_tree.nodes:
            if node.type == "BSDF_PRINCIPLED" and shader is None:
                shader = node
            if node.type == "TEX_IMAGE" and node.image and node.image not in images:
                images.append(node.image)

    def value(name):
        return round(float(shader.inputs[name].default_value), 4) if shader and not shader.inputs[name].is_linked else None

    return {"name": short(material.name), "metallic": value("Metallic"), "roughness": value("Roughness"), "images": [image_facts(image) for image in images[:16]]}


def armature_facts(obj):
    bones = obj.data.bones
    return {"name": short(obj.name), "bones": len(bones), "roots": [short(bone.name) for bone in bones if not bone.parent][:16],
            "boneNames": [short(bone.name) for bone in bones][:MAX_NAMES]}


def inspect(points):
    meshes = scene_meshes()
    materials = list({slot.material.name: slot.material for obj in meshes for slot in obj.material_slots if slot.material}.values())
    armatures = [obj for obj in bpy.context.scene.objects if obj.type == "ARMATURE"]
    low, high = bounds_of([corner for entry in points.values() for corner in entry])
    triangles = 0
    for obj in meshes:
        obj.data.calc_loop_triangles()
        triangles += len(obj.data.loop_triangles)
    return {
        "counts": {"objects": len(bpy.context.scene.objects), "meshes": len(meshes), "materials": len(materials), "armatures": len(armatures),
                   "actions": len(bpy.data.actions), "triangles": triangles, "vertices": sum(len(obj.data.vertices) for obj in meshes)},
        "bounds": {"min": low, "max": high, "size": [b - a for a, b in zip(low, high)]},
        "meshes": [mesh_facts(obj, points[obj.name]) for obj in meshes[:MAX_MESHES]],
        "materials": [material_facts(material) for material in materials[:MAX_MATERIALS]],
        "armatures": [armature_facts(obj) for obj in armatures[:16]],
        "truncated": len(meshes) > MAX_MESHES or len(materials) > MAX_MATERIALS or len(armatures) > 16,
    }


def face_points(points):
    """What the face view frames, and how it was found: the head bone's skin, else the top of the model."""
    found = []
    for obj in scene_meshes():
        rig = armature_of(obj)
        if not rig:
            continue
        heads = {group.index for group in obj.vertex_groups if group.name in rig.data.bones and plain(group.name.split(":")[-1]) == "head"}
        if heads:
            found.extend(points[obj.name][vertex.index] for vertex in obj.data.vertices
                         if any(entry.group in heads and entry.weight > 0.5 for entry in vertex.groups))
    if found:
        return found, "head-bone"
    everything = [corner for entry in points.values() for corner in entry]
    low, high = bounds_of(everything)
    line = high[2] - (high[2] - low[2]) * 0.16
    return [corner for corner in everything if corner[2] >= line], "top-of-model"


def view_of(name, corners):
    """An orthographic camera on `corners` from the view's fixed direction."""
    turn = math.radians(AZIMUTHS[name])
    right, up, back = Vector((math.cos(turn), math.sin(turn), 0)), Vector((0, 0, 1)), Vector((math.sin(turn), -math.cos(turn), 0))
    low, high = (Vector(corner) for corner in bounds_of(corners))
    reach = max((high - low).length, 1e-4)
    wide = max(max(axis.dot(c) for c in corners) - min(axis.dot(c) for c in corners) for axis in (right, up))
    return {"projection": "ORTHO", "right": right, "up": up, "back": back, "location": (low + high) / 2 + back * reach * 2,
            "orthoScale": max(wide, 1e-4) * 1.1, "clipStart": reach / 1000, "clipEnd": reach * 12}


def render_settings(scene, job):
    render = scene.render
    # Cycles on the CPU: the sandbox has no GPU, and a fixed seed gives the same picture again.
    render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = job["samples"]
    scene.cycles.seed = 0
    scene.cycles.use_animated_seed = False
    scene.cycles.use_denoising = False
    render.threads_mode = "FIXED"
    render.threads = job["threads"]
    render.resolution_x = render.resolution_y = job["size"]
    render.resolution_percentage = 100
    render.use_compositing = False
    render.use_sequencer = False
    render.film_transparent = False
    render.image_settings.file_format = "PNG"
    render.image_settings.color_mode = "RGB"
    scene.view_settings.view_transform = "Standard"


def clay_material():
    """One matte neutral material for every surface, so the pictures show shape and no texture or normal map."""
    clay = bpy.data.materials.new("portos_clay")
    clay.use_nodes = True
    shader = next(node for node in clay.node_tree.nodes if node.type == "BSDF_PRINCIPLED")
    shader.inputs["Base Color"].default_value = (0.5, 0.5, 0.5, 1.0)
    shader.inputs["Roughness"].default_value = 0.9
    return clay


def look_switch(scene, lamp):
    """`(look) -> None`: shade and light the next picture. The camera is not touched, so the looks of a view match pixel for pixel."""
    clay = clay_material()
    # The flat surround is the only background the camera does not see; clay needs less of it for the sun to show relief.
    surround = max((node.inputs["Strength"] for node in scene.world.node_tree.nodes if node.type == "BACKGROUND" and node.inputs["Strength"].default_value < 1.0),
                   key=lambda strength: strength.default_value)
    flat, head_on = surround.default_value, lamp.data.energy

    def switch(look):
        tilt, energy, share = LOOKS[look]
        bpy.context.view_layer.material_override = None if look == "textured" else clay
        surround.default_value = flat * share
        lamp.data.energy = head_on * energy
        # aim_camera has just pointed the sun along the view. From there it climbs, a little to one side: light from
        # above skims both cheeks and the profile, where light from the side would leave half the face dark.
        lamp.matrix_world = lamp.matrix_world @ Matrix.Rotation(math.radians(tilt / 6), 4, "Z") @ Matrix.Rotation(math.radians(-tilt), 4, "X")

    return switch


def stand_still():
    """The rest pose with every shape off, so the pictures show the asset and not a frame of its animation."""
    for obj in bpy.context.scene.objects:
        if obj.animation_data:
            obj.animation_data_clear()
        if obj.type == "ARMATURE":
            obj.data.pose_position = "REST"
        if obj.type == "MESH" and obj.data.shape_keys:
            if obj.data.shape_keys.animation_data:
                obj.data.shape_keys.animation_data_clear()
            for block in morph_keys(obj):
                block.value = 0.0
    bpy.context.view_layer.update()


def apply_expression(expression, points):
    """Set the expression's shapes. One control is every shape named by its first alias the asset has."""
    used = []
    missing = []
    for control in expression["controls"]:
        hits = []
        for name in control["names"]:
            # Exporters put the mesh's name in front; a whole name at a boundary only, so counterjawOpen is not jawOpen.
            named = re.compile(r"(?:^|[.:|/ _-])" + re.escape(name) + r"$", re.IGNORECASE)
            hits = [block for obj in scene_meshes() for block in morph_keys(obj) if named.search(block.name)]
            if hits:
                break
        for block in hits:
            block.value = min(max(control["value"], 0.0), 1.0)
            used.append(short(block.name))
        if not hits:
            missing.append(control["id"])
    bpy.context.view_layer.update()
    moved = 0.0
    for obj in scene_meshes():
        for before, after in zip(points[obj.name], posed_points(obj)):
            moved = max(moved, (after - before).length)
    return {"id": expression["id"], "shapes": sorted(set(used))[:MAX_NAMES], "missing": missing, "maxMoveMeters": moved, "moves": moved > STILL_METERS}


def main():
    with open(os.path.join(HERE, "job.json"), "r", encoding="utf-8") as handle:
        job = json.load(handle)
    emit("start", blender="%d.%d.%d" % tuple(bpy.app.version))
    enter("import")
    load_asset(job["format"])
    if not scene_meshes():
        raise RuntimeError("The asset has no mesh")
    enter("inspect")
    stand_still()
    points = {obj.name: posed_points(obj) for obj in scene_meshes()}
    report = {"blender": "%d.%d.%d" % tuple(bpy.app.version), **inspect(points), "views": [], "expressions": [], "faceFraming": None}

    scene = bpy.context.scene
    if job["views"] or job["expressions"]:
        enter("render")
        render_settings(scene, job)
        lamp = flat_light(scene)
        camera = bpy.data.objects.new("portos_check", bpy.data.cameras.new("portos_check"))
        scene.collection.objects.link(camera)
        scene.camera = camera
        everything = [corner for entry in points.values() for corner in entry]
        face, report["faceFraming"] = face_points(points)

        set_look = look_switch(scene, lamp)

        def shoot(name, view, look="textured"):
            aim_camera(camera, lamp, view)
            set_look(look)
            scene.render.filepath = os.path.join(OUT, name + ".png")
            bpy.ops.render.render(write_still=True)
            emit("view", name=name)

        for name in job["views"]:
            view = view_of(name, face if name == "face" else everything)
            for look in job["looks"]:
                shoot(name if look == "textured" else name + "-" + look, view, look)
            report["views"].append(name)
        for expression in job["expressions"]:
            facts = apply_expression(expression, points)
            # Without its shapes the picture would only repeat the neutral face.
            if facts["shapes"]:
                shoot("expression-" + expression["id"], view_of("face", face))
            report["expressions"].append(facts)
            stand_still()

    enter("report")
    with open(os.path.join(OUT, "report.json"), "w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, allow_nan=False)
    emit("done")


try:
    main()
except BaseException as error:  # noqa: B902 - SystemExit from an importer is reported too
    emit("error", stage=stage, message=("%s: %s" % (type(error).__name__, error))[:2000])
    sys.stderr.write(traceback.format_exc()[-16000:])
    sys.stderr.flush()
    sys.exit(1)
