"""Shared by the room-and-book fixture models (#25624): box meshes, staged beside each model.py."""

import bpy

FACES = ((0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3))


def boxes(name, specs, parent=None):
    """One mesh object named `name` of axis-aligned boxes, each `((x, y, z) center, (w, d, h) size)`."""
    vertices, faces = [], []
    for (cx, cy, cz), (w, d, h) in specs:
        base = len(vertices)
        vertices += [(cx + sx * w / 2, cy + sy * d / 2, cz + sz * h / 2) for sx in (-1, 1) for sy in (-1, 1) for sz in (-1, 1)]
        faces += [tuple(base + i for i in face) for face in FACES]
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], faces)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    if parent is not None:
        obj.parent = parent
    return obj
