"""Flat review lighting and camera placement, shared by the model review renders and the native checks.

Staged beside portos_model_driver.py and ../../blenderChecks/py/portos_check_driver.py.
"""

import bpy
from mathutils import Matrix, Vector


def flat_light(scene):
    """A uniform white surround the camera sees as mid gray, so light and dark models both read."""
    world = bpy.data.worlds.new("portos_review")
    world.use_nodes = True
    tree = world.node_tree
    tree.nodes.clear()
    output = tree.nodes.new("ShaderNodeOutputWorld")
    mix = tree.nodes.new("ShaderNodeMixShader")
    path = tree.nodes.new("ShaderNodeLightPath")
    surround = tree.nodes.new("ShaderNodeBackground")
    backdrop = tree.nodes.new("ShaderNodeBackground")
    surround.inputs["Color"].default_value = (1.0, 1.0, 1.0, 1.0)
    surround.inputs["Strength"].default_value = 0.55
    backdrop.inputs["Color"].default_value = (0.12, 0.12, 0.12, 1.0)
    tree.links.new(path.outputs["Is Camera Ray"], mix.inputs["Fac"])
    tree.links.new(surround.outputs["Background"], mix.inputs[1])
    tree.links.new(backdrop.outputs["Background"], mix.inputs[2])
    tree.links.new(mix.outputs["Shader"], output.inputs["Surface"])
    scene.world = world
    for obj in scene.objects:
        if obj.type in ("LIGHT", "LIGHT_PROBE"):
            obj.hide_render = True
    # A shadowless sun along the view direction gives every view the same relief.
    sun = bpy.data.lights.new("portos_review_sun", "SUN")
    sun.energy = 1.6
    sun.use_shadow = False
    # From there every flat glossy or metal face turned to the camera would mirror it and show white, not its own color.
    sun.specular_factor = 0.0
    lamp = bpy.data.objects.new("portos_review_sun", sun)
    scene.collection.objects.link(lamp)
    return lamp


def aim_camera(camera, lamp, view):
    right, up, back = (Vector(view[axis]) for axis in ("right", "up", "back"))
    rotation = Matrix((right, up, back)).transposed().to_4x4()
    camera.matrix_world = Matrix.Translation(Vector(view["location"])) @ rotation
    lamp.matrix_world = rotation
    data = camera.data
    data.type = view["projection"]
    data.sensor_fit = "AUTO"
    data.sensor_width = 36.0
    data.clip_start = view["clipStart"]
    data.clip_end = view["clipEnd"]
    if view["projection"] == "ORTHO":
        data.ortho_scale = view["orthoScale"]
    else:
        data.lens = view["lens"]
