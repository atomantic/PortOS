/**
 * Directed shots and lighting in the world starter (#25623): film.py describes
 * world.json's directed shots as a valid manifest, kit/layout.py's cameras
 * follow their subject as the beats move it (a pure function of time), and
 * kit/layout.py's lights follow the mood preset. Standard library only, so
 * this runs without Blender.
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
print(json.dumps({"described": film.describe(ctx), "entries": entries, "pure": pure, "samples": samples,
                  "lights": layout.lights(data), "plain": layout.lights(bare), "k2700": layout.kelvin_rgb(2700), "k6500": layout.kelvin_rgb(6500),
                  "undirected": [e["kind"] for e in layout.shots(ctx, bare)]}))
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
    expect(out.undirected).toEqual(['wide', 'plan', 'hero']);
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
sys.path.insert(0, sys.argv[1])
from kit import layout
data = json.loads(sys.argv[2])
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
  const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', LIGHT_SCRIPT, WORLD, JSON.stringify(beatScene())], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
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
timeline = actions.plan(data)
hill = lambda x, y: 2.0 + 0.1 * x
low = layout.setting({**data["room"]}, hill, top=2.6, back=1.5)
out = {}
for name, room, place in (("room", {}, None), ("low", {}, low), ("out", {"outdoors": True}, None), ("hill", {"outdoors": True}, low)):
    scene = {**data, "room": {**data["room"], "widthM": 60, "depthM": 40, **room}}
    cams = {}
    for kind in ("wide", "plan", "hero", "medium", "over_shoulder"):
        entry = {"kind": kind, "start": 0.0, "end": 4.0, "move": "static", "subject": "reader", "over": "reader"}
        cams[kind] = layout.camera(scene, entry, 0.0, 16 / 9, actions.state_at(scene, timeline, 0.0), place)
    out[name] = {"area": layout.stage_area(scene), "cams": cams, "lights": layout.lights(scene, place)["lights"]}
print(json.dumps(out))
`;

it('frames the open air around what stands there, and holds every camera and lamp to the ground and the inside of the place', async () => {
  const data = { ...beatScene(), direction: { lighting: { preset: 'warm_desk_lamp', practicals: [{ slug: 'chair' }] } } };
  const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', GROUND_SCRIPT, WORLD, PY, JSON.stringify(data)], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
  const out = JSON.parse(stdout);
  // The whole 60 m room, against the few meters of open air where the scene is.
  expect(out.room.area).toMatchObject({ width: 60, depth: 40 });
  expect(out.out.area.width).toBeLessThan(12);
  for (const kind of ['wide', 'plan', 'hero']) {
    const away = (name) => Math.hypot(...out[name].cams[kind].location.map((v, i) => v - out[name].cams[kind].target[i]));
    expect(away('out'), kind).toBeLessThan(away('room') / 2);
  }
  // Out there the land goes on for kilometers, so the cameras have to see that far.
  expect(out.out.cams.wide.clipEnd).toBeGreaterThan(5000);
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

const MOVE_SCRIPT = `
import json, sys
sys.path.insert(0, sys.argv[1])
from kit import layout
data = json.loads(sys.argv[2])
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
  const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', MOVE_SCRIPT, WORLD, JSON.stringify(beatScene())], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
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
