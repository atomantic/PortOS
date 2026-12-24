/**
 * Directed shots and lighting in the world starter (#25623): film.py describes
 * world.json's directed shots as a valid manifest, kit/layout.py's cameras
 * follow their subject as the beats move it (a pure function of time) from the
 * side kit/view.py found clear, and kit/layout.py's lights follow the mood
 * preset. Standard library only, so this runs without Blender.
 */
import { expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from '../../lib/childProcess.js';
import { resolveTestPython, PY_SUBPROCESS_TIMEOUT_MS, PY_TEST_TIMEOUT_MS } from '../../lib/testHelper.js';
import { blenderFilmProblems, validateBlenderManifest } from './manifest.js';
import { WORLD_SCENE_FPS } from '../../lib/worldBuilder/sceneLayout.js';
import { sceneShots } from '../../lib/worldBuilder/sceneCut.js';
import { checkDirection } from '../../lib/worldBuilder/sceneDirection.js';
import { beatScene } from '../../lib/worldBuilder/__fixtures__/beatScene.js';

const PY = fileURLToPath(new URL('./py/', import.meta.url));
const WORLD = fileURLToPath(new URL('./py/world/', import.meta.url));

const SCRIPT = `
import json, sys, random
sys.path.insert(0, sys.argv[1]); sys.path.insert(0, sys.argv[2])
from types import SimpleNamespace
import film
from kit import layout
from portos_film import actions
ctx = SimpleNamespace(src=sys.argv[3], fps=24, song={"durationSec": float(sys.argv[4])}, options={}, width=1920, height=1080)
data = layout.load(ctx.src)
timeline = actions.plan(data)
entries = layout.shots(ctx, data)
def cam(entry, t):
    return layout.camera(data, entry, t, 16 / 9, actions.state_at(data, timeline, t))
frames = [(e, f / 24.0) for e in entries for f in range(round(e["start"] * 24), round(e["end"] * 24), 3)]
forward = [json.dumps(cam(e, t), sort_keys=True) for e, t in frames]
order = list(range(len(frames))); random.Random(5).shuffle(order)
pure = all(json.dumps(cam(frames[i][0], frames[i][1]), sort_keys=True) == forward[i] for i in order)
samples = {}
for e in entries:
    for t in (e["start"], (e["start"] + e["end"]) / 2.0):
        samples["%s@%s" % (e["id"], t)] = {"camera": cam(e, t), "reader": actions.state_at(data, timeline, t)["actors"]["reader"]}
bare = dict(data); bare.pop("direction")
look = lambda framing, **more: {**layout.look({"id": "look-1", "watch": {"framing": framing, **more}}), "start": 0.0, "end": 2.0}
looks = {framing: cam(look(framing, subject="reader"), 0.0) for framing in ("full", "medium", "close_up")}
looks["wide"] = cam(look("wide"), 0.0)
print(json.dumps({"described": film.describe(ctx), "entries": entries, "pure": pure, "samples": samples,
                  "lights": layout.lights(data), "plain": layout.lights(bare), "k2700": layout.kelvin_rgb(2700), "k6500": layout.kelvin_rgb(6500),
                  "looks": looks, "film": layout.look(entries[0])}))
`;

const directed = () => ({
  ...beatScene(),
  direction: {
    lighting: { preset: 'warm_desk_lamp', key: 0.5, practicals: [{ slug: 'chair', watts: 90 }] },
    shots: [
      { id: 'open', label: 'Opening', start: 0, framing: 'wide' },
      { id: 'follow', label: 'Follow', start: 2, framing: 'medium', subject: 'reader', move: 'push_in' },
      { id: 'over', label: 'Over her shoulder', start: 8, framing: 'over_shoulder', over: 'reader', subject: 'book' },
      { id: 'close', label: 'Close', start: 12, framing: 'close_up', subject: 'reader', fovDeg: 30 },
      // Past the end of the timeline: left out.
      { id: 'late', label: 'Late', start: 40, framing: 'dolly', subject: 'reader' },
    ],
  },
});

it('shoots the directed shots, following the subject as the beats move it, and lights the scene by its preset', async () => {
  const data = directed();
  expect(checkDirection(data)).toEqual([]);
  const src = await mkdtemp(join(tmpdir(), 'world-direction-'));
  try {
    await writeFile(join(src, 'world.json'), JSON.stringify(data));
    const duration = 20;
    const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', SCRIPT, PY, WORLD, src, String(duration)], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
    const out = JSON.parse(stdout);
    const timeline = { durationSec: duration, fps: WORLD_SCENE_FPS };
    const checked = validateBlenderManifest(out.described, timeline);
    expect(checked.errors).toEqual([]);
    expect(blenderFilmProblems({ ...checked.manifest, fps: WORLD_SCENE_FPS }, timeline)).toEqual([]);
    expect(out.described.shots.map((s) => [s.id, s.label, s.start, s.end])).toEqual([
      ['open', 'Opening', 0, 2], ['follow', 'Follow', 2, 8], ['over', 'Over her shoulder', 8, 12], ['close', 'Close', 12, 20],
    ]);
    expect(out.pure).toBe(true);

    const room = data.room;
    for (const [key, { camera, reader }] of Object.entries(out.samples)) {
      const [x, y, z] = camera.location;
      expect(Math.abs(x), key).toBeLessThanOrEqual(room.widthM / 2);
      expect(y, key).toBeLessThanOrEqual(room.depthM / 2);
      expect(z, key).toBeLessThanOrEqual(room.heightM);
      if (key.startsWith('follow') || key.startsWith('close')) {
        // Aimed at the reader wherever the beats have her, chest or eye high.
        expect(camera.target[0], key).toBeCloseTo(reader.position[0], 6);
        expect(camera.target[1], key).toBeCloseTo(reader.position[1], 6);
      }
    }
    // The push-in closes on her: nearer at the middle of the shot than at its start.
    const near = (key) => {
      const { camera } = out.samples[key];
      return Math.hypot(...camera.location.map((v, i) => v - camera.target[i]));
    };
    expect(near('follow@5.0')).toBeLessThan(near('follow@2.0'));
    // Over her shoulder: the camera stands close behind her, aimed at the book in her hands.
    // The book is in her hands, so it is where she is: the camera still stands behind her (not in her head) and
    // looks past her the way she faces, at the book held in front of her.
    for (const key of ['over@8.0', 'over@10.0']) {
      const over = out.samples[key];
      const [fx, fy] = [Math.sin((over.reader.heading * Math.PI) / 180), -Math.cos((over.reader.heading * Math.PI) / 180)];
      const [cx, cy] = [over.camera.location[0] - over.reader.position[0], over.camera.location[1] - over.reader.position[1]];
      const [tx, ty] = [over.camera.target[0] - over.reader.position[0], over.camera.target[1] - over.reader.position[1]];
      expect(Math.hypot(cx, cy), key).toBeGreaterThan(0.3);
      expect(Math.hypot(cx, cy), key).toBeLessThan(1);
      expect(cx * fx + cy * fy, key).toBeLessThan(-0.3);
      expect(tx * fx + ty * fy, key).toBeGreaterThan(0.1);
    }
    // A look at the action has a camera of its own: on all of her, on her face, or on the whole scene. A shot of the film is none.
    const { reader } = out.samples['open@0.0'];
    const held = ({ location, target, lens }) => (2 * Math.hypot(...location.map((v, i) => v - target[i])) * 18) / lens / (16 / 9);
    for (const framing of ['full', 'close_up']) expect(Math.hypot(...out.looks[framing].target.slice(0, 2).map((v, i) => v - reader.position[i])), framing).toBeLessThan(0.7);
    expect(held(out.looks.full)).toBeGreaterThan(1.7);
    expect(out.looks.full.target[2]).toBeCloseTo(0.85, 6);
    expect(held(out.looks.medium)).toBeLessThan(1.7);
    expect(held(out.looks.close_up)).toBeLessThan(held(out.looks.medium));
    expect(out.looks.close_up.target[2]).toBeGreaterThan(1.4);
    expect(held(out.looks.wide)).toBeGreaterThan(held(out.looks.full));
    expect(out.film).toBeNull();
    // The close-up's 30 degree lens.
    expect(out.samples['close@12.0'].camera.lens).toBeCloseTo(18 / Math.tan((15 * Math.PI) / 180), 6);

    // Without direction the light is plain and white; with it, the preset's warm lights and a lamp on the chair.
    expect(out.plain.lights.map((l) => [l.name, l.color])).toEqual([['Key', [1, 1, 1]], ['Fill', [1, 1, 1]]]);
    expect(out.lights.world).toBeLessThan(out.plain.world);
    expect(out.lights.lights.map((l) => l.name)).toEqual(['Key', 'Fill', 'Rim', 'Lamp 1 chair']);
    // `key: 0.5` halves the preset's own.
    expect(out.lights.lights[0].energy).toBeCloseTo(0.05, 6);
    const lamp = out.lights.lights[3];
    expect(lamp).toMatchObject({ type: 'POINT', energy: 90 });
    expect(lamp.location[2]).toBeCloseTo(0.95, 6);
    // Warm light is redder than blue; 6500 K is near white.
    expect(out.k2700[0]).toBe(1);
    expect(out.k2700[2]).toBeLessThan(0.7);
    expect(out.k6500.every((c) => c > 0.95)).toBe(true);
  } finally {
    await rm(src, { recursive: true, force: true });
  }
}, PY_TEST_TIMEOUT_MS);

const CUT_SCRIPT = `
import json, sys
sys.path.insert(0, sys.argv[1]); sys.path.insert(0, sys.argv[2])
from types import SimpleNamespace
from kit import layout
print(json.dumps([layout.shots(SimpleNamespace(fps=24, song={"durationSec": seconds}), data) for data, seconds in json.load(open(sys.argv[3]))]))
`;

it('cuts a film nobody directed to what happens in it, in Blender as PortOS lists it', async () => {
  const scene = beatScene();
  const [reader, ...things] = scene.assets;
  const two = (beats) => ({
    ...scene, beats,
    assets: [{ ...reader, actions: [...reader.actions, 'wave'] }, { ...reader, slug: 'guest', catalogId: 'cast-2', name: 'Guest', actions: ['nod', 'talk'] }, ...things],
    placements: [...scene.placements, { slug: 'guest', position: [-1, 1, 0], rotationDeg: 0 }],
  });
  const act = (actor, action, start, seconds = 1, repeat = 1) => ({ kind: 'act', actor, action, start, seconds, repeat });
  const walk = { kind: 'walk_to', actor: 'reader', anchor: 'book_spot', start: 1, speedMps: 0.5 };
  const scenes = [
    [{ ...scene, beats: [] }, 9], [scene, 20], [scene, 26],
    // What she plays while she walks is seen beside her. The guest's nod is worth a cut and back; the wave that is over too soon is not.
    [two([walk, act('reader', 'wave', 1.2, 0.5, 4), act('guest', 'nod', 4), act('reader', 'wave', 9.5, 0.5), act('guest', 'talk', 9, 2, 5)]), 16],
    // Too short a film for anything but the whole scene.
    [two([act('guest', 'nod', 0)]), 3],
  ];
  const dir = await mkdtemp(join(tmpdir(), 'world-cut-'));
  try {
    const file = join(dir, 'scenes.json');
    await writeFile(file, JSON.stringify(scenes));
    const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', CUT_SCRIPT, PY, WORLD, file], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
    const cuts = JSON.parse(stdout);
    const onFrames = (t) => Math.round(t * WORLD_SCENE_FPS);
    const said = (shot) => [shot.label, shot.framing ?? shot.kind, shot.subject ?? null, onFrames(shot.start), onFrames(shot.end)];
    expect(cuts.map((cut) => cut.map(said))).toEqual(scenes.map(([data, seconds]) => sceneShots(data, seconds).map(said)));
    expect(cuts[0].map((shot) => shot.label)).toEqual(['Wide', 'Plan', 'Hero']);
    expect(cuts[3].map((shot) => [shot.label, shot.start])).toEqual([
      ['Wide', 0], ['Reader, alongside', 2], ['Guest', 4], ['Reader, alongside', 5.5], ['Guest, close up', 9], ['Wide', 12],
    ]);
    expect(cuts[4]).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, PY_TEST_TIMEOUT_MS);

it('finds direction that cannot be shot', () => {
  const data = directed();
  data.direction.shots = [
    { id: 'a', label: 'A', start: 1, framing: 'medium' },
    { id: 'a', label: 'B', start: 1.1, framing: 'over_shoulder', over: 'chair', subject: 'reader' },
    { id: 'c', label: 'C', start: 3, framing: 'close_up', subject: 'ghost', anchor: 'nowhere' },
  ];
  data.direction.lighting.practicals = [{ slug: 'lamp' }];
  expect(checkDirection(data).map((f) => f.code)).toEqual([
    'DIRECTION_SHOT_ORDER', 'DIRECTION_SUBJECT_NEEDED',
    'DIRECTION_SHOT_ORDER', 'DIRECTION_SHOT_ID', 'DIRECTION_OVER_NEEDED',
    'DIRECTION_UNKNOWN_ASSET', 'DIRECTION_UNKNOWN_ANCHOR',
    'DIRECTION_UNKNOWN_ASSET',
  ]);
});

const LIGHT_SCRIPT = `
import json, sys
sys.path.insert(0, sys.argv[1]); sys.path.insert(0, sys.argv[2])
from kit import layout
data = json.loads(sys.argv[3])
out = {}
for outdoors in (False, True):
    for mood in [None] + list(layout.LIGHTING):
        for scale in (1, 3):
            size = {"widthM": 6 * scale, "depthM": 5 * scale}
            scene = {**data, "room": {**data["room"], **size, "outdoors": outdoors}, "direction": {"lighting": {"preset": mood} if mood else {}}}
            out["%s/%s/%d" % ("out" if outdoors else "in", mood, scale)] = layout.lights(scene)
print(json.dumps(out))
`;

it('keeps every mood readable: enough light to see by and never so much that white burns out, in a room of any size and in the open air', async () => {
  const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', LIGHT_SCRIPT, WORLD, PY, JSON.stringify(beatScene())], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
  for (const [name, lit] of Object.entries(JSON.parse(stdout))) {
    const [where, mood, scale] = name.split('/');
    const floor = 30 * scale ** 2;
    // Watts on each square meter: a sun's strength as it is, an area light's spread over the floor.
    const watts = lit.lights.reduce((sum, light) => sum + (light.type === 'SUN' ? light.energy : light.energy / floor), 0);
    expect(watts, name).toBeLessThan(7.5);
    if (['None', 'daylight', 'studio'].includes(mood)) expect(watts, name).toBeGreaterThan(2);
    // Outdoors the sky lights everything and there is no ceiling to hang a lamp from; in a room the walls keep most of the sky out.
    if (where === 'out') expect([lit.share, ...new Set(lit.lights.map((l) => l.type))], name).toEqual([1, 'SUN']);
    else expect(lit.share, name).toBeLessThan(0.5);
  }
}, PY_TEST_TIMEOUT_MS);

const GROUND_SCRIPT = `
import json, sys
sys.path.insert(0, sys.argv[1]); sys.path.insert(0, sys.argv[2])
from kit import layout
from portos_film import actions
data = json.loads(sys.argv[3])
# Nobody goes there.
data["anchors"].append({"id": "far", "label": "Far away", "position": [25.0, 0.0, 0.0], "facingDeg": 0, "slug": None})
timeline = actions.plan(data)
hill = lambda x, y: 2.0 + 0.1 * x
low = layout.setting({**data["room"]}, hill, top=2.6, back=1.5)
out = {}
for name, room, place in (("room", {}, None), ("low", {}, low), ("out", {"outdoors": True}, None), ("hill", {"outdoors": True}, low)):
    scene = {**data, "room": {**data["room"], "widthM": 60, "depthM": 40, **room}}
    cams = {}
    for kind in ("establishing", "wide", "plan", "hero", "medium", "over_shoulder"):
        entry = {"kind": kind, "start": 0.0, "end": 4.0, "move": "static", "subject": "reader", "over": "reader"}
        cams[kind] = layout.camera(scene, entry, 0.0, 16 / 9, actions.state_at(scene, timeline, 0.0), place)
    out[name] = {"area": layout.stage_area(scene), "cams": cams, "lights": layout.lights(scene, place)["lights"]}
    out[name]["visited"] = layout.stage_area({**scene, "beats": scene["beats"] + [{"kind": "walk_to", "actor": "reader", "anchor": "far", "start": 30.0}]})
print(json.dumps(out))
`;

it('frames the open air around what stands there, and holds every camera and lamp to the ground and the inside of the place', async () => {
  const data = { ...beatScene(), direction: { lighting: { preset: 'warm_desk_lamp', practicals: [{ slug: 'chair' }] } } };
  const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', GROUND_SCRIPT, WORLD, PY, JSON.stringify(data)], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
  const out = JSON.parse(stdout);
  // The whole 60 m room, against the few meters of open air where the scene is.
  expect(out.room.area).toMatchObject({ width: 60, depth: 40 });
  expect(out.out.area.width).toBeLessThan(7);
  expect(out.out.visited.width).toBeGreaterThan(27);
  for (const kind of ['wide', 'plan', 'hero']) {
    const away = (name) => Math.hypot(...out[name].cams[kind].location.map((v, i) => v - out[name].cams[kind].target[i]));
    expect(away('out'), kind).toBeLessThan(away('room') / 2);
  }
  // Out there the land goes on for kilometers, so the cameras have to see that far.
  expect(out.out.cams.wide.clipEnd).toBeGreaterThan(5000);
  // An establishing shot holds the whole place from side to side, with the horizon and its middle in the frame. In a room it is the wide shot.
  expect(out.room.cams.establishing).toEqual(out.room.cams.wide);
  for (const name of ['out', 'hill']) {
    const { location: [x, y, z], target, lens } = out[name].cams.establishing;
    const [away, half] = [Math.hypot(x, y), Math.atan(18 / lens / (16 / 9))];
    const [down, middle] = [Math.atan2(z - target[2], away), Math.atan2(z - (name === 'hill' ? 2 : 0), away)];
    expect((2 * away * 18) / lens, name).toBeCloseTo(60, 6);
    expect(down, name).toBeLessThan(half);
    expect(middle - down, name).toBeLessThan(half);
    expect(z, name).toBeGreaterThan(out[name].cams.wide.location[2]);
  }
  const hill = (x) => 2 + 0.1 * x;
  for (const [kind, { location: [x, y, z] }] of Object.entries(out.hill.cams)) {
    expect(z - hill(x), kind).toBeGreaterThan(0.19);
    // On a hill each camera stands as high over it as it did over level ground, or higher where the hill is in the way.
    expect(z - out.out.cams[kind].location[2], kind).toBeGreaterThan(1);
    expect([x, y].map((n) => n.toFixed(3)), kind).toEqual(out.out.cams[kind].location.slice(0, 2).map((n) => n.toFixed(3)));
  }
  // A room model whose own ceiling and back wall end sooner than its size says: cameras and lights stay inside them.
  for (const kind of ['medium', 'over_shoulder']) {
    expect(out.low.cams[kind].location[1], kind).toBeLessThan(1.5);
  }
  // Straight down, the room is cut open just under that ceiling.
  expect(out.low.cams.plan.location[2] - out.low.cams.plan.clipStart).toBeCloseTo(2.58, 6);
  const lamp = (name, light) => out[name].lights.find((l) => l.name === light).location;
  expect(lamp('low', 'Fill')[2]).toBeLessThan(2.6);
  expect(lamp('low', 'Rim')[1]).toBeLessThan(1.5);
  const [x, , z] = lamp('low', 'Lamp 1 chair');
  expect(z - lamp('room', 'Lamp 1 chair')[2]).toBeCloseTo(hill(x), 6);
}, PY_TEST_TIMEOUT_MS);

const VIEW_SCRIPT = `
import json, sys
sys.path.insert(0, sys.argv[1]); sys.path.insert(0, sys.argv[2])
from kit import layout, view
from portos_film import actions

def crosses(start, end, box):
    near, far = 0.0, 1.0
    for a, b, low, high in zip(start, end, *box):
        if abs(b - a) < 1e-9:
            if not low <= a <= high: return False
            continue
        t0, t1 = sorted(((low - a) / (b - a), (high - a) / (b - a)))
        near, far = max(near, t0), min(far, t1)
    return near <= far

out = {}
for name, case in json.loads(sys.argv[3]).items():
    data, entry = case["data"], {"start": 0.0, "end": 4.0, "move": "static", **case["entry"]}
    timeline = actions.plan(data)
    at = lambda t: actions.state_at(data, timeline, t)
    place = layout.setting(data["room"])
    place.faces = case.get("faces", {})
    place.clear = lambda start, end, through=(): not any(crosses(start, end, box) for box in case.get("boxes", []))
    if "seen" in case: place.seen = lambda slug: case["seen"]
    kept = view.choose(data, entry, 16 / 9, at, place)
    times = [i / 8.0 for i in range(32)]
    headings = [((at(t) or {}).get("actors") or {}).get(entry.get("subject"), {}).get("heading") for t in times]
    shots = {which: [layout.camera(data, e, t, 16 / 9, at(t), place) for t in times] for which, e in (("asked", entry), ("kept", kept))}
    out[name] = {"headings": headings, "view": kept.get("view"), "same": kept == view.choose(data, entry, 16 / 9, at, place), **shots,
                 "sees": {which: all(place.clear(cam["target"], cam["location"]) for cam in cams) for which, cams in shots.items()}}
print(json.dumps(out))
`;

it('finds a side of its subject with a clear view and keeps it through the shot', async () => {
  const scene = beatScene();
  const field = { ...scene, room: { ...scene.room, outdoors: true }, beats: [] };
  const giant = { slug: 'giant', catalogId: 'cast-2', name: 'Giant', type: 'character', sizeMeters: { x: 6, y: 18, z: 11 } };
  const withGiant = { ...field, assets: [...field.assets, giant], placements: [...field.placements, { slug: 'giant', position: [20, 0, 0], rotationDeg: 0 }] };
  // A fish as tall as its fin, with its face low.
  const fish = { slug: 'fish', catalogId: 'cast-3', name: 'Fish', type: 'character', sizeMeters: { x: 1, y: 1.8, z: 1.14 } };
  const withFish = { ...field, assets: [...field.assets, fish], placements: [...field.placements, { slug: 'fish', position: [0, -3, 0], rotationDeg: 0 }] };
  // The reader stands at (-2, -1) and faces -Y: something tall right in front of them, and to one side of the scene.
  const shelf = [[-3, -2.2, 0], [-1, -1.4, 3]];
  const reader = (kind) => ({ kind, subject: 'reader' });
  // A room as small as this one leaves no 2.6 m for a 40 mm lens, whichever way the camera looks.
  const small = { ...scene, beats: [], room: { ...scene.room, widthM: 3, depthM: 3 }, placements: scene.placements.map((p) => (p.slug === 'reader' ? { ...p, position: [0, 0.3, 0], rotationDeg: 180 } : p)) };
  const laid = (slug, tip) => ({ ...field, placements: field.placements.map((p) => (p.slug === slug ? { ...p, tip } : p)) });
  const cases = {
    open: { data: field, entry: reader('medium') },
    asleep: { data: laid('reader', { toward: 'back', deg: 90 }), entry: reader('medium') },
    asleepFace: { data: laid('reader', { toward: 'back', deg: 90 }), entry: reader('close_up') },
    fallen: { data: laid('chair', { toward: 'left', deg: 90 }), entry: { kind: 'medium', subject: 'chair' } },
    lyingDown: { data: { ...field, beats: [{ kind: 'lie', actor: 'reader', start: 0.5 }] }, entry: reader('medium') },
    shelf: { data: field, entry: reader('medium'), boxes: [shelf] },
    shelfClose: { data: field, entry: reader('close_up'), boxes: [shelf] },
    fin: { data: withFish, entry: { kind: 'medium', subject: 'fish' }, faces: { fish: [0, -0.8, 0.5, 0.5] } },
    fishLyingDown: { data: { ...withFish, beats: [{ kind: 'lie', actor: 'fish', toward: 'right', start: 0.5 }] }, entry: { kind: 'full', subject: 'fish' } },
    alongside: { data: { ...field, beats: [{ kind: 'walk_to', actor: 'reader', anchor: 'book_spot', start: 0 }] }, entry: reader('dolly') },
    turning: { data: { ...field, beats: [{ kind: 'walk_to', actor: 'reader', anchor: 'book_spot', start: 0 }] }, entry: reader('medium') },
    over: { data: field, entry: { kind: 'over_shoulder', subject: 'chair', over: 'reader' }, boxes: [[[-2.2, -1.6, 0], [-1.6, -1.2, 3]]] },
    hero: { data: field, entry: { kind: 'hero' }, boxes: [[[-6, -6, 0], [-3.2, 6, 4]]] },
    // A low wall right across the front of the scene.
    wide: { data: field, entry: { kind: 'wide' }, boxes: [[[-9, -4, 0], [9, -3.8, 1.9]]] },
    // Something that hides nothing but the book.
    wideBook: { data: field, entry: { kind: 'wide' }, boxes: [[[0.7, 1.2, 0], [1.3, 1.3, 0.2]]] },
    wideRoom: { data: { ...scene, beats: [] }, entry: { kind: 'wide' }, boxes: [[[-9, -4, 0], [9, -3.8, 1.9]]] },
    giant: { data: withGiant, entry: { kind: 'medium', subject: 'giant' } },
    giantFace: { data: withGiant, entry: { kind: 'close_up', subject: 'giant' }, faces: { giant: [0, -8.4, 10.6, 1.6] } },
    small: { data: small, entry: reader('medium') },
    smallLens: { data: small, entry: { ...reader('medium'), fovDeg: 30 } },
    lying: { data: field, entry: reader('close_up'), seen: [-2, -1.8, 0.2] },
    nobody: { data: field, entry: { kind: 'over_shoulder', subject: 'reader' } },
  };
  const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', VIEW_SCRIPT, WORLD, PY, JSON.stringify(cases)], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
  const out = JSON.parse(stdout);
  expect(Object.values(out).every((result) => result.same)).toBe(true);
  const from = ({ location, target }) => location.map((n, i) => n - target[i]);
  const apart = (a, b) => Math.hypot(...a.map((n, i) => n - b[i]));

  // With nothing in the way the camera stands where the framing asks.
  expect(apart(out.open.kept[0].location, out.open.asked[0].location)).toBeLessThan(1e-9);
  for (const name of ['shelf', 'shelfClose', 'over', 'hero', 'wide']) {
    expect(out[name].sees, name).toEqual({ asked: false, kept: true });
  }
  // The whole scene is still seen from the front, only from higher up; a room is seen through its open front, as it is.
  expect(out.wide.kept[0].location[0]).toBeCloseTo(out.wide.asked[0].location[0], 6);
  expect(out.wideRoom.view).toBeNull();
  // One small thing out of sight is no reason to stand elsewhere.
  expect(apart(out.wideBook.kept[0].location, out.wideBook.asked[0].location)).toBeLessThan(1e-9);
  // As the reader walks and turns, it stays on its side of them instead of swinging round.
  const swing = (cams) => Math.max(...cams.map((cam) => apart(from(cam), from(cams[0]))));
  expect(swing(out.turning.asked)).toBeGreaterThan(1);
  expect(swing(out.turning.kept)).toBeLessThan(1e-6);
  // Alongside somebody who turns as they walk, it is on the side they turn to, never behind them.
  const off = ({ kept, headings }) => kept.map((cam, i) => {
    const [dx, dy] = from(cam);
    return Math.abs((((Math.atan2(dx, -dy) * 180) / Math.PI - headings[i] + 540) % 360) - 180);
  });
  expect(Math.max(...off(out.alongside))).toBeLessThan(95);
  // A shot aimed at the chest looks higher where something stands on top of the body, and keeps the face.
  const fin = out.fin.kept[0];
  const finHalf = (apart(fin.location, fin.target) * 36) / (16 / 9) / 2 / fin.lens;
  expect(fin.target[2] + finHalf).toBeGreaterThan(1.14);
  expect(fin.target[2] - finHalf).toBeLessThan(0.3);

  // A giant is framed as large as a person would be, from outside its body, and its close-up is of its face.
  for (const name of ['giant', 'giantFace']) {
    const [x, y, z] = out[name].kept[0].location;
    expect(Math.abs(x - 20) > 3 || Math.abs(y) > 9 || z > 11, name).toBe(true);
  }
  expect(out.giantFace.kept[0].target).toEqual([20, -8.4, 10.6]);
  // Where the walls leave no room, a wider lens holds more of the reader, and even the tighter frame keeps the head.
  const frame = ({ location, target, lens }) => {
    const half = (apart(location, target) * 36) / (16 / 9) / 2 / lens;
    return { held: 2 * half, top: target[2] + half };
  };
  expect(frame(out.small.asked[0]).held).toBeLessThan(1);
  expect(frame(out.small.kept[0]).held).toBeGreaterThan(1.1);
  expect(out.small.kept[0].lens).toBeLessThan(out.small.asked[0].lens);
  for (const cam of [out.small.asked[0], out.small.kept[0]]) {
    expect(frame(cam).top).toBeGreaterThan(1.7);
    expect(Math.abs(cam.location[0])).toBeLessThan(1.5);
    expect(cam.location[1]).toBeLessThan(1.5);
  }
  // A lens the scene chose stays.
  expect(out.smallLens.kept[0].lens).toBe(out.smallLens.asked[0].lens);
  // Someone who lies down is looked at where their face is now.
  expect(out.lying.kept[0].target.map((n) => n.toFixed(6))).toEqual(['-2.000000', '-1.800000', '0.200000']);
  // Someone on their back is filmed from beside them and from above, aimed along the body that lies there: the face
  // is where the head has come to (the reader faces -Y, so it is behind them), and the whole of them is off the ground by their depth.
  const [body, face] = [out.asleep.kept[0], out.asleepFace.kept[0]];
  expect(Math.abs(from(body)[0])).toBeGreaterThan(Math.abs(from(body)[1]));
  expect(from(body)[2]).toBeGreaterThan(0.3);
  expect(body.target[2]).toBeCloseTo(0.15, 6);
  expect(face.target[1] - body.target[1]).toBeGreaterThan(0.3);
  // As they lie down (in a second, looked at eight times) the camera looks down after them and does not rise.
  const rises = ({ kept }) => kept.map((cam) => (Math.asin(from(cam)[2] / Math.hypot(...from(cam))) * 180) / Math.PI);
  const steps = (values) => values.slice(1).map((value, i) => value - values[i]);
  expect(rises(out.lyingDown).at(-1)).toBeGreaterThan(15);
  expect(Math.max(...steps(rises(out.lyingDown)).map(Math.abs))).toBeLessThan(7);
  const heights = ({ kept }) => kept.map((cam) => cam.location[2]);
  expect(Math.max(...steps(heights(out.lyingDown)))).toBeLessThan(0.02);
  // Somebody low is looked down at from the first moment on, from where a person has their eyes.
  for (const height of heights(out.fishLyingDown)) expect(height).toBeCloseTo(1.5, 6);
  // A chair on its side is looked at where its middle is now, half its width off the ground.
  expect(out.fallen.kept[0].target).toEqual([2, 0.5, 0.25]);
  // No shoulder to look over: the wide view, as before.
  expect(out.nobody.view).toBeNull();
}, PY_TEST_TIMEOUT_MS);

const MOVE_SCRIPT = `
import json, sys
sys.path.insert(0, sys.argv[1]); sys.path.insert(0, sys.argv[2])
from kit import layout
data = json.loads(sys.argv[3])
out = {}
for kind in ("wide", "plan", "hero"):
    for move in (None, "static", "pull_out"):
        for fov in (None, 30):
            entry = {"kind": kind, "start": 0.0, "end": 4.0}
            if move: entry["move"] = move
            if fov: entry["fovDeg"] = fov
            out["%s/%s/%s" % (kind, move, fov)] = [layout.camera(data, entry, t, 16 / 9) for t in (0.0, 4.0)]
print(json.dumps(out))
`;

it('honors a directed lens and move on the whole-room framings, and keeps their own drift without one', async () => {
  const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', MOVE_SCRIPT, WORLD, PY, JSON.stringify(beatScene())], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
  const out = JSON.parse(stdout);
  const same = ([a, b]) => JSON.stringify(a.location) === JSON.stringify(b.location);
  const away = ([camera]) => Math.hypot(...camera.location.map((v, i) => v - camera.target[i]));
  const lens30 = 18 / Math.tan((15 * Math.PI) / 180);
  for (const kind of ['wide', 'plan', 'hero']) {
    // Without a move, the scene's own shots drift (Plan holds still); Static holds; Pull out ends farther away.
    expect(same(out[`${kind}/static/None`]), kind).toBe(true);
    expect(away(out[`${kind}/pull_out/None`].slice(1)), kind).toBeGreaterThan(away(out[`${kind}/pull_out/None`]));
    expect(out[`${kind}/None/30`][0].lens, kind).toBeCloseTo(lens30, 6);
  }
  expect(same(out['wide/None/None'])).toBe(false);
  expect(same(out['hero/None/None'])).toBe(false);
  // A narrower lens on the wide shot stands farther back to fit the room's width.
  expect(out['wide/static/30'][0].location[1]).toBeLessThan(out['wide/static/None'][0].location[1]);
}, PY_TEST_TIMEOUT_MS);
