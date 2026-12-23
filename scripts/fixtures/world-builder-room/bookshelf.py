"""A low bookcase whose top holds the book: a room-and-book acceptance fixture (#25624)."""

from room_parts import boxes

WIDTH, DEPTH, HEIGHT, BOARD = 0.9, 0.3, 0.9, 0.02


def describe(ctx):
    return {"title": "Low bookcase", "sizeMeters": {"x": WIDTH, "y": DEPTH, "z": HEIGHT}, "triangleBudget": 200,
            "parts": [{"id": "case", "label": "Case"}]}


def build(ctx):
    inner = WIDTH - 2 * BOARD
    boxes("case", [
        ((-(WIDTH - BOARD) / 2, 0, HEIGHT / 2), (BOARD, DEPTH, HEIGHT)),
        (((WIDTH - BOARD) / 2, 0, HEIGHT / 2), (BOARD, DEPTH, HEIGHT)),
        ((0, 0, HEIGHT - BOARD / 2), (inner, DEPTH, BOARD)),
        ((0, 0, BOARD / 2), (inner, DEPTH, BOARD)),
        ((0, 0, HEIGHT / 2), (inner, DEPTH - BOARD, BOARD)),
        ((0, (DEPTH - BOARD) / 2, HEIGHT / 2), (inner, BOARD, HEIGHT - 2 * BOARD)),
    ])
