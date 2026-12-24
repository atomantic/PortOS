/**
 * The beats in Blender (portos_film/actions.py, #25622): its plan matches the
 * one PortOS checked (planBeats), and every frame's state is a pure function
 * of time. Standard library only, so this runs without Blender.
 */
import { expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from '../../lib/childProcess.js';
import { resolveTestPython, PY_SUBPROCESS_TIMEOUT_MS, PY_TEST_TIMEOUT_MS } from '../../lib/testHelper.js';
import { planBeats } from '../../lib/worldBuilder/sceneBeats.js';
import { beatScene } from '../../lib/worldBuilder/__fixtures__/beatScene.js';

const PY = fileURLToPath(new URL('./py/', import.meta.url));

const SCRIPT = `
import json, sys, random
sys.path.insert(0, sys.argv[1])
from portos_film import actions
data = json.loads(sys.argv[2])
timeline = actions.plan(data)
times = [i / 4.0 for i in range(0, 80)]
forward = [json.dumps(actions.state_at(data, timeline, t), sort_keys=True) for t in times]
order = list(range(len(times))); random.Random(7).shuffle(order)
pure = all(json.dumps(actions.state_at(data, timeline, times[i]), sort_keys=True) == forward[i] for i in order)
at = {str(t): actions.state_at(data, timeline, t) for t in json.loads(sys.argv[3])}
print(json.dumps({"timeline": timeline, "pure": pure, "at": at}))
`;

/** The scene's state at `times` as Blender plays it, after checking that its plan is the one PortOS checked. */
async function play(data, times) {
  const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', SCRIPT, PY, JSON.stringify(data), JSON.stringify(times)], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
  const { timeline, pure, at } = JSON.parse(stdout);
  const checked = planBeats(data);
  expect(checked.findings).toEqual([]);
  expect(timeline.beats.map((b) => [b.kind, b.start, b.end])).toEqual(checked.beats.map((b) => [b.kind, b.start, b.end]));
  expect(timeline.end).toBe(checked.end);
  expect(pure).toBe(true);
  return { checked, at };
}

it('plays the beats PortOS checked, the same way at any frame', async () => {
  const { checked, at } = await play(beatScene(), [1.25, 3.9, 6, 9, 17.9]);

  const firstWalk = checked.beats[0];
  const p = 1.25 / firstWalk.end;
  // Walking toward the book, a quarter into a stride, facing the way it goes.
  expect(at['1.25'].actors.reader.layers).toEqual([['walk', 0.25]]);
  expect(at['1.25'].actors.reader.position.map((n) => n.toFixed(6))).toEqual([-2 + 3 * p, -1 + 1.4 * p].map((n) => n.toFixed(6)));
  expect(at['1.25'].actors.reader.heading.toFixed(3)).toBe(((Math.atan2(3, -1.4) * 180) / Math.PI).toFixed(3));
  expect(at['1.25'].props.book.heldBy).toBeNull();
  // Past the turn of the reach the book is in hand, and the arm is coming back.
  expect(at['3.9'].props.book.heldBy).toBe('reader');
  expect(at['3.9'].actors.reader.layers.map(([id, v]) => [id, v.toFixed(3)])).toEqual([['reach', '0.500']]);
  // Sitting down at the chair, still carrying it; then seated and reading with the book open.
  expect(at['6'].actors.reader.layers.map(([id, v]) => [id, v.toFixed(3)])).toEqual([['sit', '0.333'], ['carry', '0.000']]);
  expect(at['6'].actors.reader.heading).toBe(90);
  expect(at['9'].actors.reader.layers).toEqual([['sit', 1], ['carry', 0]]);
  expect(at['9'].props.book.actions).toEqual({ open: 1 });
  // Put on the shelf, closed, standing where the shelf anchor says.
  expect(at['17.9'].props.book).toEqual({ heldBy: null, position: [-2, 2, 1], heading: 0, tip: null, actions: { open: 0 } });
  // At the shelf, not up on it.
  expect(at['17.9'].actors.reader).toMatchObject({ position: [-2, 2], up: 0, tip: null });
}, PY_TEST_TIMEOUT_MS);

it('turns the cast into the way it goes and faces, over a few frames', async () => {
  const frames = Array.from({ length: 80 }, (_, i) => i / 24);
  const { checked, at } = await play(beatScene(), [...frames, 6]);
  const headings = frames.map((t) => Object.entries(at).find(([key]) => Number(key) === t)[1].actors.reader.heading);
  const walking = (Math.atan2(3, -1.4) * 180) / Math.PI;
  // From the way they stood, into the walk, and to the way the anchor faces by the time the next beat starts.
  expect(headings[0]).toBeCloseTo(0, 3);
  expect(headings[24]).toBeCloseTo(walking, 3);
  expect(headings.at(-1)).toBeCloseTo(180, 3);
  expect(checked.beats[0].end).toBeLessThan(frames.at(-1));
  expect(Math.max(...headings.slice(1).map((heading, i) => Math.abs(heading - headings[i])))).toBeLessThan(35);
}, PY_TEST_TIMEOUT_MS);

it('plays a cast member\'s own action over its walk, again and again, then leaves its last pose under what comes next', async () => {
  const scene = beatScene();
  const { at } = await play({
    ...scene,
    assets: scene.assets.map((asset) => (asset.slug === 'reader' ? { ...asset, actions: ['walk', 'talk'] } : asset)),
    beats: [
      { kind: 'walk_to', actor: 'reader', anchor: 'book_spot', start: 0 },
      { kind: 'act', actor: 'reader', action: 'talk', start: 1, repeat: 2, seconds: 1 },
      { kind: 'use', prop: 'book', action: 'open', start: 0, repeat: 2, reverse: true },
    ],
  }, [0.5, 1.125, 1.75, 2.25, 5]);
  const layers = (t) => at[t].actors.reader.layers;
  expect(layers('0.5')).toEqual([['walk', 0.5]]);
  expect(layers('1.125')).toEqual([['walk', 0.125], ['talk', 0.25]]);
  expect(layers('1.75')).toEqual([['walk', 0.75], ['talk', 0.5]]);
  expect(layers('2.25')).toEqual([['talk', 1], ['walk', 0.25]]);
  expect(layers('5')).toEqual([['talk', 1]]);
  expect(['0.5', '1.75', '5'].map((t) => at[t].props.book.actions.open)).toEqual([0.5, 0.25, 0]);
}, PY_TEST_TIMEOUT_MS);

it('lies down and gets up again, through a seat when the rig can sit, on the bed and beside it', async () => {
  const scene = beatScene();
  const anchors = [...scene.anchors, { id: 'bed', label: 'On the bed', position: [2, 0, 0.5], facingDeg: 90, slug: null }];
  const beats = [
    { kind: 'lie', actor: 'reader', anchor: 'bed', start: 0 },
    { kind: 'stand', actor: 'reader', anchor: 'book_spot', start: 3, seconds: 2 },
    { kind: 'lie', actor: 'reader', toward: 'left', start: 6 },
    { kind: 'sit', actor: 'reader', start: 9, seconds: 1 },
  ];
  const times = [0, 1, 2, 4, 5, 8, 10];
  const { at } = await play({ ...scene, anchors, beats }, times);
  const reader = (t) => at[t].actors.reader;
  expect(reader(0)).toMatchObject({ position: [-2, -1], up: 0, tip: null, layers: [] });
  // Halfway they sit on the edge of the bed; then they lie on it.
  expect(reader(1)).toMatchObject({ up: 0.25, tip: null, layers: [['sit', 1]] });
  expect(reader(2)).toEqual({ position: [2, 0], up: 0.5, heading: 90, tip: { toward: 'back', deg: 90, share: 1, limp: 0 }, layers: [] });
  expect(reader(4)).toMatchObject({ tip: null, layers: [['sit', 1]] });
  expect(reader(5)).toEqual({ position: [1, 0.4], up: 0, heading: 180, tip: null, layers: [] });
  expect(reader(8)).toMatchObject({ position: [1, 0.4], tip: { toward: 'left', deg: 90, share: 1 } });
  expect(reader(10)).toMatchObject({ tip: null, layers: [['sit', 1]] });

  // A fish has no way to sit: it rolls over in one go.
  const fish = async (actions, moments) => {
    const assets = scene.assets.map((asset) => (asset.slug === 'reader' ? { ...asset, actions } : asset));
    const rolled = await play({ ...scene, assets, beats: [beats[2], { kind: 'stand', actor: 'reader', start: 9, seconds: 2 }] }, moments);
    return moments.map((t) => rolled.at[t].actors.reader);
  };
  for (const halfway of await fish(['walk'], [7, 10])) expect(halfway).toMatchObject({ tip: { toward: 'left', deg: 45, share: 0.5 }, layers: [] });
  // With a pose for lying in its rig it goes limp first, so that it does not turn over on a fin that still stands out.
  const limp = (await fish(['walk', 'lie'], [6.25, 7.25, 8, 9.75, 10.75])).map(({ tip, layers: [[action, value]] }) => [Math.round(tip.deg), action, Number(value.toFixed(2))]);
  expect(limp).toEqual([[0, 'lie', 0.13], [40, 'lie', 1], [90, 'lie', 1], [40, 'lie', 1], [0, 'lie', 0.13]]);
}, PY_TEST_TIMEOUT_MS);

it('starts as the scene was arranged: lying, leaning or in the water, and comes out of it onto the beach', async () => {
  const scene = beatScene();
  const placed = (reader, book = {}) => scene.placements.map((p) => ({ ...p, ...(p.slug === 'reader' ? reader : p.slug === 'book' ? book : {}) }));
  const waded = { ...scene.anchors[0], id: 'shallows', position: [-2, 2, -0.6] };
  const [down, leaning] = [{ toward: 'back', deg: 90 }, { toward: 'left', deg: 20 }];

  const wet = await play({
    ...scene, anchors: [...scene.anchors, waded], placements: placed({ position: [-2, -1, -0.4], tip: leaning }, { tip: down }),
    assets: scene.assets.map((asset) => (asset.slug === 'reader' ? { ...asset, actions: [...asset.actions, 'lie'] } : asset)),
    beats: [
      { kind: 'walk_to', actor: 'reader', anchor: 'book_spot', start: 1 },
      { kind: 'pick_up', actor: 'reader', prop: 'book', start: 4, seconds: 1 },
      { kind: 'place_on', actor: 'reader', prop: 'book', anchor: 'shelf', start: 6, seconds: 1 },
      { kind: 'walk_to', actor: 'reader', anchor: 'shallows', start: 8 },
    ],
  }, [0, 1.4, 3.9, 5, 7, 12]);
  const { reader } = wet.at[0].actors;
  // Leaning is not lying, so nobody goes limp.
  expect(reader).toMatchObject({ up: -0.4, tip: { ...leaning, share: 1 }, layers: [] });
  // They straighten as they set off, and are out of the water at an anchor on the sand.
  expect(wet.at['1.4'].actors.reader.tip).toBeNull();
  expect(wet.at['1.4'].actors.reader.up).toBeGreaterThan(-0.4);
  expect(wet.at['3.9'].actors.reader.up).toBe(0);
  expect(wet.at[12].actors.reader).toMatchObject({ position: [-2, 2], up: -0.6 });
  // The book lies as it was placed, is held upright and lies again where it is put down.
  expect([0, 5, 7].map((t) => wet.at[t].props.book.tip)).toEqual([down, null, down]);

  const table = await play({
    ...scene, placements: placed({ position: [-2, -1, 0.7], tip: down }),
    beats: [{ kind: 'stand', actor: 'reader', start: 1, seconds: 2 }],
  }, [0, 3]);
  expect(table.at[0].actors.reader).toMatchObject({ up: 0.7, tip: { ...down, share: 1 } });
  expect(table.at[3].actors.reader).toMatchObject({ position: [-2, -1], up: 0, tip: null });
}, PY_TEST_TIMEOUT_MS);

const RESTING_SCRIPT = `
import json, math, sys
sys.path.insert(0, sys.argv[1])
from portos_film import actions
# A body two meters from front (-Y) to back, half a meter up, on whatever reaches the ground.
on = lambda *feet: [(0.0, y / 10.0, z) for y in range(-10, 11) for z in (0.5, 0.8)] + [(0.0, y, 0.0) for y in feet]
bodies = {"seal": on(-0.7, -0.6), "backward": on(0.7), "bird": on(-0.1, -0.05), "dog": on(-0.7, 0.7), "snake": [(0.0, y / 10.0, z) for y in range(-10, 11) for z in (0.0, 0.2)]}
over = lambda points: actions.sag(lambda rise: min(z - rise * y for _x, y, z in points))
# The same body lying, as a beam around its middle: on its own, with a knob under its front end, with a fin out to its left.
beam = [(x, y, z) for x in (-0.2, 0.2) for y in (-1.0, 1.0) for z in (-0.2, 0.2)]
lying = {"beam": beam, "knob": beam + [(0.0, -0.8, -0.4)], "fin": beam + [(0.8, 0.0, -0.5)], "pole": beam + [(0.0, 0.0, -3.0)]}
down = lambda points: actions.settle(lambda left, back: min(z - left * x - back * y for x, y, z in points))
# Head, trunk, two thighs, two shins and the arms, hands and feet of a person; a statue in one piece; something made of ten equal ones.
builds = {"person": [10, 46, 10, 9.8, 5.2, 5, 3.1, 3, 1.7, 1.7, 0.5, 0.5, 2, 2], "statue": [7], "chain": [1] * 10, "nothing": []}
print(json.dumps({"light": {name: actions.light(sizes) for name, sizes in builds.items()},
                  "drags": {name: actions.drags(points) for name, points in bodies.items()}, "seal": over(bodies["seal"]), "backward": over(bodies["backward"]),
                  "lying": {name: down(points) for name, points in lying.items()}}))
`;

it('lets a body that stands on one end only go down at the other, and leaves the rest standing', async () => {
  const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', RESTING_SCRIPT, PY], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
  const out = JSON.parse(stdout);
  // A bird's feet are off its middle too, but near it.
  expect(out.drags).toEqual({ seal: true, backward: true, bird: false, dog: false, snake: false });
  // Over the hindmost of what it stands on, until the lower edge of its far end is on the ground as well.
  expect(out.seal).toBeCloseTo(-Math.atan(0.5 / 1.6), 3);
  expect(out.backward).toBeCloseTo(Math.atan(0.5 / 1.7), 3);
  // What lies comes down on the other side of its middle from whatever holds it up there, and stays level on a pole under it.
  const rises = { beam: [0, 0], knob: [0, 0.2 / 1.8], fin: [-0.3, 0], pole: [0, 0] };
  for (const [name, rise] of Object.entries(rises)) rise.forEach((n, i) => expect(out.lying[name][i], name).toBeCloseTo(n, 2));
  // Under a person who lies on them the arms, hands and feet give way; what is all of a piece does not.
  expect(out.light).toEqual({ person: [...Array(6).fill(false), ...Array(8).fill(true)], statue: [false], chain: Array(10).fill(false), nothing: [] });
}, PY_TEST_TIMEOUT_MS);

const SLOPE_SCRIPT = `
import json, math, sys
sys.path.insert(0, sys.argv[1])
from portos_film import actions
body = {"x": 1.0, "y": 2.0, "z": 0.5}
rising = lambda x, y: 3.0 + 0.1 * x + 0.2 * y
grounds = {
    "level": lambda x, y: 4.0,
    "hill": rising,
    # A tall stone under one corner of the box, and a hollow under its middle.
    "stone": lambda x, y: rising(x, y) + (5.0 if x > 0.4 and y > 0.9 else 0.0),
    "hollow": lambda x, y: 0.1 * (x * x + y * y),
}
print(json.dumps({"%s/%d" % (name, heading): actions.slope(ground, 0.0, 0.0, heading, body) for name, ground in grounds.items() for heading in (0, 90)}))
`;

it('finds the slope under something that lies on the ground, the way it is turned, and is not thrown by a stone', async () => {
  const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', SLOPE_SCRIPT, PY], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
  const out = JSON.parse(stdout);
  const close = (name, [left, back, over]) => out[name].forEach((n, i) => expect(n, name).toBeCloseTo([left, back, over][i], 6));
  close('level/0', [0, 0, 0]);
  // Up to its left (+X) and its back (+Y); a quarter turn on, its left is +Y and its back is -X.
  close('hill/0', [0.1, 0.2, 0]);
  close('hill/90', [0.2, -0.1, 0]);
  expect(out['stone/0'][0]).toBeLessThan(0.25);
  expect(out['stone/0'][1]).toBeLessThan(0.35);
  // In a hollow it rests on what is under its ends, over the ground in the middle.
  expect(out['hollow/0'][2]).toBeGreaterThan(0.03);
}, PY_TEST_TIMEOUT_MS);
