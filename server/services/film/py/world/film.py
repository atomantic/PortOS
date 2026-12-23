"""World scene film for a PortOS World Builder project.

PortOS made this workspace from the World Builder Scene tab. src/world.json
holds the world: the room (size, doors, windows and ceiling, the wide
camera's height and field of view, and the environment's own model when it
has one), every asset with
its real-world size, where each one stands, and the named anchors that later
stages aim at. src/models/<slug>.glb are the published asset models.

    describe(ctx)               three shots tiling the timeline: Wide, Plan, Hero
    build_shot(ctx, shot)       the room, its lights and every placed asset
    frame(ctx, shot, t, frame)  the shot's camera, and the cast and props as the beats have them, at time `t`

world.json's `beats` say what the cast and props do over the timeline (walk to
an anchor, sit, pick up, read...); portos_film/actions.py poses them at each
frame from the rigs' actions.

The layout is data: edit world.json (by hand, or with the Assembler on the
Scene tab) and the shots follow. kit/layout.py turns it into cameras with the
standard library only; kit/stage.py builds it in Blender.
"""

from kit import layout

# What the shot being rendered needs; build_shot fills it.
current = {}

SUMMARIES = {
    "wide": "The room from its open front, at the environment's camera height and field of view.",
    "plan": "Straight down on the floor plan, every asset and anchor in view.",
    "hero": "A slow three-quarter push across the room toward its center.",
}


def describe(ctx):
    data = layout.load(ctx.src)
    shots = []
    for entry in layout.shots(ctx):
        shots.append({
            "id": entry["id"],
            "label": entry["label"],
            "start": entry["start"],
            "end": entry["end"],
            "set": "world",
            "summary": SUMMARIES[entry["kind"]],
            "transition": "Cut",
            # The models are tracked on their own (portos_film.models records each one it loads).
            "deps": ["film.py", "kit", "world.json"],
        })
    return {"title": data.get("title") or "World", "shots": shots}


def build_shot(ctx, shot):
    from kit import stage

    data = layout.load(ctx.src)
    entry = next(item for item in layout.shots(ctx) if item["id"] == shot["id"])
    current.update(stage=stage.build(ctx, data, entry["kind"]), stage_module=stage, data=data, entry={**entry, "start": shot["start"], "end": shot["end"]})


def frame(ctx, shot, t, frame):
    cam = layout.camera(current["data"], current["entry"], t, ctx.width / ctx.height)
    current["stage_module"].pose(current["stage"], cam)
    current["stage_module"].act(current["stage"], t)
