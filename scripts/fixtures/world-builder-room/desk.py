"""A plain writing desk: a room-and-book acceptance fixture (#25624)."""

from room_parts import boxes

WIDTH, DEPTH, HEIGHT, TOP, LEG = 1.2, 0.6, 0.75, 0.03, 0.05


def describe(ctx):
    return {"title": "Writing desk", "sizeMeters": {"x": WIDTH, "y": DEPTH, "z": HEIGHT}, "triangleBudget": 200,
            "parts": [{"id": "desk", "label": "Desk"}]}


def build(ctx):
    legs = [((sx * (WIDTH - LEG) / 2, sy * (DEPTH - LEG) / 2, (HEIGHT - TOP) / 2), (LEG, LEG, HEIGHT - TOP))
            for sx in (-1, 1) for sy in (-1, 1)]
    boxes("desk", [((0, 0, HEIGHT - TOP / 2), (WIDTH, DEPTH, TOP))] + legs)
