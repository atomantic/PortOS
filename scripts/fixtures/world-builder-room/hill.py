"""A slope to stand the scene on in the open air: a room-and-book acceptance fixture.

Its ground rises along X as `groundAt` in scripts/world-builder-room-acceptance.js says.
"""

import bpy

WIDTH, DEPTH = 14.0, 12.0
MIDDLE, RISE = 0.9, 0.1


def describe(ctx):
    return {"title": "Hill", "sizeMeters": {"x": WIDTH, "y": DEPTH, "z": MIDDLE + RISE * WIDTH / 2}, "triangleBudget": 20,
            "parts": [{"id": "hill", "label": "Hill"}]}


def build(ctx):
    corners = [(x, y) for x in (-WIDTH / 2, WIDTH / 2) for y in (-DEPTH / 2, DEPTH / 2)]
    vertices = [(x, y, 0.0) for x, y in corners] + [(x, y, MIDDLE + RISE * x) for x, y in corners]
    faces = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]
    mesh = bpy.data.meshes.new("hill")
    mesh.from_pydata(vertices, [], faces)
    bpy.context.scene.collection.objects.link(bpy.data.objects.new("hill", mesh))
