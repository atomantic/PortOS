"""A desk chair, its back toward +Y: a room-and-book acceptance fixture (#25624)."""

from room_parts import boxes

WIDTH, DEPTH, SEAT, HEIGHT, LEG, BOARD = 0.45, 0.45, 0.45, 0.9, 0.04, 0.03


def describe(ctx):
    return {"title": "Desk chair", "sizeMeters": {"x": WIDTH, "y": DEPTH, "z": HEIGHT}, "triangleBudget": 200,
            "parts": [{"id": "chair", "label": "Chair"}]}


def build(ctx):
    legs = [((sx * (WIDTH - LEG) / 2, sy * (DEPTH - LEG) / 2, (SEAT - BOARD) / 2), (LEG, LEG, SEAT - BOARD))
            for sx in (-1, 1) for sy in (-1, 1)]
    seat = ((0, 0, SEAT - BOARD / 2), (WIDTH, DEPTH, BOARD))
    back = ((0, (DEPTH - BOARD) / 2, (SEAT + HEIGHT) / 2), (WIDTH, BOARD, HEIGHT - SEAT))
    boxes("chair", legs + [seat, back])
