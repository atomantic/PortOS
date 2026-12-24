"""The ground of a world scene in Blender: how high it is at a point and, in the open air, the land out to the horizon.

A place model stands with its lowest point on Z = 0, so what one walks on is somewhere above that: a floor on
its slab, sand on its dune. world.json's heights are measured from this ground, which `height_over` finds.
"""

import math
from collections import deque

import bpy
from mathutils import Vector

from kit import layout

# Less room than this above a surface and nothing stands on it.
HEADROOM_M = 0.4
# The land past a place's edge starts this far under it, so the place's own surface covers the seam.
SEAM_M = 0.03
GROUND_COLOR = (0.36, 0.32, 0.25)
# The place is searched for ground on a grid of this many cells a side.
CELLS = 48
DIRECTIONS = 144
# How far past the edge each ring of land lies, and how soon its height evens out.
RINGS_M = (0.0, 2.0, 6.0, 15.0, 40.0, 120.0, 400.0, 1500.0, layout.HORIZON_M)
EVEN_OUT_M = 30.0


def _measured(objects):
    """`[(object, to local, low, high)]` for each mesh, with its box in world space."""
    bpy.context.view_layer.update()
    out = []
    for obj in objects:
        if obj.type != "MESH" or not obj.data.polygons:
            continue
        corners = [obj.matrix_world @ Vector(corner) for corner in obj.bound_box]
        out.append((obj, obj.matrix_world.inverted_safe(), [min(c[i] for c in corners) for i in range(3)], [max(c[i] for c in corners) for i in range(3)]))
    return out


def _surfaces(measured, x, y):
    """Every surface on the vertical through (x, y), highest first: `[(z, faces up, object, polygon index)]`."""
    found = []
    for obj, to_local, low, high in measured:
        if not (low[0] <= x <= high[0] and low[1] <= y <= high[1]):
            continue
        down = to_local.to_3x3() @ Vector((0.0, 0.0, -1.0))
        up = obj.matrix_world.to_3x3().inverted_safe().transposed()
        z = high[2] + 1.0
        while z > low[2] - 1e-3:
            hit, point, normal, index = obj.ray_cast(to_local @ Vector((x, y, z)), down)
            if not hit:
                break
            z = (obj.matrix_world @ point).z
            found.append((z, (up @ normal).z > 0.0, obj, index))
            z -= 1e-3
    return sorted(found, key=lambda surface: -surface[0])


def _standing(surfaces):
    """The lowest surface one can stand on: it faces up, is not inside something solid, and leaves room above."""
    lowest = None
    for index, surface in enumerate(surfaces):
        if not surface[1]:
            continue
        above = surfaces[index - 1] if index else None
        if above is None or (not above[1] and above[0] - surface[0] >= HEADROOM_M):
            lowest = surface
    return lowest


def height_over(objects):
    """`ground(x, y)`: how high the ground of these objects is there; 0 where they have none."""
    measured = _measured(objects)
    known = {}

    def ground(x, y):
        key = (round(x, 3), round(y, 3))
        if key not in known:
            surface = _standing(_surfaces(measured, *key))
            known[key] = surface[0] if surface else 0.0
        return known[key]

    return ground


def _edge(measured):
    """The place's outline as one walks out from its middle: `[(x, y, surface)]` round the compass, empty without ground.

    Only what is reached without a leap counts, so a cloud or a cliff top is no part of the ground.
    """
    low = [min(entry[2][i] for entry in measured) for i in range(2)]
    high = [max(entry[3][i] for entry in measured) for i in range(2)]
    step = [(high[i] - low[i]) / CELLS for i in range(2)]
    leap = 0.5 + 1.2 * max(step)

    def surface_at(x, y):
        return _standing(_surfaces(measured, x, y))

    grid = {}
    for i in range(CELLS):
        for j in range(CELLS):
            surface = surface_at(low[0] + (i + 0.5) * step[0], low[1] + (j + 0.5) * step[1])
            if surface:
                grid[(i, j)] = surface
    if not grid:
        return []
    middle = (CELLS - 1) / 2.0
    start = min(grid, key=lambda cell: (math.hypot(cell[0] - middle, cell[1] - middle) > CELLS / 4.0, grid[cell][0]))
    reached, queue = {start}, deque([start])
    while queue:
        i, j = queue.popleft()
        for cell in ((i + 1, j), (i - 1, j), (i, j + 1), (i, j - 1)):
            if cell in grid and cell not in reached and abs(grid[cell][0] - grid[(i, j)][0]) <= leap:
                reached.add(cell)
                queue.append(cell)

    cx, cy = (low[0] + high[0]) / 2.0, (low[1] + high[1]) / 2.0
    far = math.hypot(high[0] - low[0], high[1] - low[1]) / 2.0
    stride = min(step) / 4.0
    edge = []
    for index in range(DIRECTIONS):
        turn = 2.0 * math.pi * index / DIRECTIONS
        dx, dy = math.cos(turn), math.sin(turn)
        last = None
        distance = far
        while distance > 0.0:
            x, y = cx + dx * distance, cy + dy * distance
            if (int((x - low[0]) / step[0]), int((y - low[1]) / step[1])) in reached:
                last = surface_at(x, y)
                if last:
                    edge.append((x, y, last))
                    break
            distance -= stride
    return edge if len(edge) == DIRECTIONS else []


def _plain(name):
    made = bpy.data.materials.new(name)
    if made.node_tree is None:
        made.use_nodes = True
    shader = made.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (*GROUND_COLOR, 1.0)
    shader.inputs["Roughness"].default_value = 0.95
    return made


def _look(surface):
    """A surface's material and the spot of its texture there, so the land goes on looking the same."""
    _z, _up, obj, index = surface
    polygon = obj.data.polygons[index]
    slots = obj.material_slots
    material = slots[min(polygon.material_index, len(slots) - 1)].material if slots else None
    layer = obj.data.uv_layers.active
    if layer is None:
        return material, (0.0, 0.0)
    spots = [layer.uv[loop].vector for loop in polygon.loop_indices]
    return material, (sum(s.x for s in spots) / len(spots), sum(s.y for s in spots) / len(spots))


def beyond(objects, collection):
    """The land past the place's edge out to the horizon, as one object: each stretch of the edge goes on in its own material.

    It keeps the edge's height at first and evens out farther away. Without a place it is plain ground.
    """
    measured = _measured(objects)
    edge = _edge(measured) if measured else []
    mesh = bpy.data.meshes.new("Land")
    if edge:
        heights = sorted(surface[0] for _x, _y, surface in edge)
        even = heights[len(heights) // 2]
        looks = [_look(surface) for _x, _y, surface in edge]
        rim = [(x, y, surface[0] - SEAM_M) for x, y, surface in edge]
    else:
        even = 0.0
        looks = [(_plain("Ground"), (0.0, 0.0))] * DIRECTIONS
        rim = [(0.01 * math.cos(2.0 * math.pi * i / DIRECTIONS), 0.01 * math.sin(2.0 * math.pi * i / DIRECTIONS), 0.0) for i in range(DIRECTIONS)]
    cx, cy = sum(p[0] for p in rim) / DIRECTIONS, sum(p[1] for p in rim) / DIRECTIONS
    verts, faces, face_looks = [], [], []
    for x, y, z in rim:
        length = math.hypot(x - cx, y - cy)
        ux, uy = (x - cx) / length, (y - cy) / length
        for out in RINGS_M:
            verts.append((x + ux * out, y + uy * out, even + (z - even) * math.exp(-out / EVEN_OUT_M)))
    rings = len(RINGS_M)
    for i in range(DIRECTIONS):
        after = (i + 1) % DIRECTIONS
        for ring in range(rings - 1):
            faces.append((i * rings + ring, i * rings + ring + 1, after * rings + ring + 1, after * rings + ring))
            face_looks.append(looks[i])
    mesh.from_pydata(verts, [], faces)
    slots = {}
    layer = mesh.uv_layers.new(name="UVMap")
    for polygon, (material, spot) in zip(mesh.polygons, face_looks):
        name = material.name if material else None
        if name not in slots:
            slots[name] = len(slots)
            mesh.materials.append(material)
        polygon.material_index = slots[name]
        polygon.use_smooth = True
        for loop in polygon.loop_indices:
            layer.uv[loop].vector = spot
    mesh.update()
    made = bpy.data.objects.new("Land", mesh)
    collection.objects.link(made)
    return made
