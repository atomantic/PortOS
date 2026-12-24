"""World scene film for a PortOS World Builder project.

PortOS made this workspace from the World Builder Scene tab. src/world.json
holds the world: the room (size, doors, windows and ceiling, or that it is
outdoors, the wide camera's height and field of view, and the environment's
own model when it has one), every asset with its real-world size, where each
one stands, and the named anchors that later stages aim at. Heights are
measured from the floor or ground right there. src/models/<slug>.glb are the
published asset models.

    describe(ctx)               the shots tiling the timeline: the directed ones, else shots that follow the beats,
                                else Wide, Plan, Hero
    build_shot(ctx, shot)       the room or the open air, its lights and every placed asset, for one of those
                                shots or for a look PortOS takes at the action (a shot that brings its `watch`)
    frame(ctx, shot, t, frame)  the cast and props as the beats have them at time `t`, and the shot's camera

world.json's `beats` say what the cast and props do over the timeline (walk to
an anchor, sit, pick up, read...); portos_film/actions.py poses them at each
frame from the rigs' actions. Its `direction` says how the scene is shot (each
shot's framing around a subject it follows, its lens and move) and lit (a mood
preset, its key, fill and rim, lamps on assets).

The layout is data: edit world.json (by hand, or with the Assembler on the
Scene tab) and the shots follow. kit/layout.py turns it into cameras with the
standard library only, and kit/view.py picks the side of its subject a camera
keeps for a shot; kit/stage.py builds the scene in Blender, on the ground that
kit/land.py finds there.
"""

from kit import layout, view

# What the shot being rendered needs; build_shot fills it.
current = {}

SUMMARIES = {
    "establishing": "The whole place from afar, out to the horizon in the open air.",
    "wide": "The whole scene from the front, at the environment's camera height and field of view.",
    "plan": "Straight down on the scene, every asset and anchor in view.",
    "hero": "A slow three-quarter push across the scene toward its center.",
    "full": "All of the subject, following it.",
    "medium": "A medium shot of the subject, following it.",
    "close_up": "A close-up of the subject's face, following it.",
    "over_shoulder": "Over one cast member's shoulder toward the subject.",
    "dolly": "Tracking beside the subject as it moves.",
}


def describe(ctx):
    data = layout.load(ctx.src)
    shots = []
    for entry in layout.shots(ctx, data):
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
    entry = layout.look(shot)
    if entry:
        # A look shows what happens, in plain light whatever the scene's own is.
        data = {**data, "direction": None}
    else:
        entry = next(item for item in layout.shots(ctx, data) if item["id"] == shot["id"])
    built = stage.build(ctx, data, entry["kind"])

    def at(t):
        now = stage.state(built, t)
        stage.act(built, now)
        return now

    entry = view.choose(data, {**entry, "start": shot["start"], "end": shot["end"]}, ctx.width / ctx.height, at, built.place)
    current.update(stage=built, stage_module=stage, data=data, entry=entry)


def frame(ctx, shot, t, frame):
    stage = current["stage_module"]
    now = stage.state(current["stage"], t)
    stage.act(current["stage"], now)
    stage.pose(current["stage"], layout.camera(current["data"], current["entry"], t, ctx.width / ctx.height, now, current["stage"].place))
