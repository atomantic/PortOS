"""A closed book lying flat whose cover opens: a room-and-book acceptance fixture (#25624)."""

from room_parts import boxes

WIDTH, LENGTH, PAGES, COVER = 0.16, 0.23, 0.024, 0.004
# The cover rests this far above the pages, so nothing touches as built.
GAP = 0.001


def describe(ctx):
    return {
        "title": "Book",
        "sizeMeters": {"x": WIDTH, "y": LENGTH, "z": PAGES + GAP + COVER},
        "triangleBudget": 100,
        "parts": [{"id": "pages", "label": "Pages"}, {"id": "cover", "label": "Cover", "parent": "pages"}],
        "controls": [{
            "id": "cover", "label": "Cover", "type": "hinge", "partId": "cover",
            "origin": [-WIDTH / 2, 0, PAGES + GAP], "axis": [0, -1, 0], "min": 0, "max": 170, "default": 0,
        }],
        "allowContact": [["pages", "cover"]],
        "actions": [{"id": "open", "label": "Open", "seconds": 1}],
    }


def pose(ctx, action, t):
    return {"cover": t}


def build(ctx):
    pages = boxes("pages", [((0, 0, PAGES / 2), (WIDTH, LENGTH, PAGES))])
    boxes("cover", [((0, 0, PAGES + GAP + COVER / 2), (WIDTH, LENGTH, COVER))], parent=pages)
