/**
 * The world starter (py/world/, #25621): film.py describes three shots that tile
 * the scene timeline into a valid manifest, and kit/layout.py's cameras are pure
 * functions of time that frame the room from world.json (standard library only,
 * so this runs without Blender).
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
import { WORLD_SCENE_FPS, WORLD_SCENE_SECONDS } from '../../lib/worldBuilder/sceneLayout.js';

const PY = fileURLToPath(new URL('./py/', import.meta.url));
const WORLD = fileURLToPath(new URL('./py/world/', import.meta.url));

const SCRIPT = `
import json, sys, random
sys.path.insert(0, sys.argv[1]); sys.path.insert(0, sys.argv[2])
from types import SimpleNamespace
import film
from kit import layout
out = []
for duration in json.loads(sys.argv[4]):
    ctx = SimpleNamespace(src=sys.argv[3], fps=24, song={"durationSec": duration}, options={}, width=1920, height=1080)
    described = film.describe(ctx)
    data = layout.load(ctx.src)
    entries = layout.shots(ctx)
    frames = [(entry, f / 24.0) for entry in entries for f in range(round(entry["start"] * 24), round(entry["end"] * 24), 2)]
    forward = [json.dumps(layout.camera(data, e, t, 16 / 9), sort_keys=True) for e, t in frames]
    order = list(range(len(frames))); random.Random(3).shuffle(order)
    pure = all(json.dumps(layout.camera(data, frames[i][0], frames[i][1], 16 / 9), sort_keys=True) == forward[i] for i in order)
    first = {e["kind"]: layout.camera(data, e, e["start"], 16 / 9) for e in entries}
    out.append({"duration": duration, "described": described, "pure": pure, "first": first, "lens50": layout.lens_for_fov(50, 16 / 9)})
print(json.dumps(out))
`;

const world = {
  schema: 1, title: 'Study scene',
  room: { widthM: 4, depthM: 3, heightM: 2.5, cameraHeightM: 1.4, fovDeg: 50, shell: null },
  assets: [{ slug: 'desk', catalogId: 'cat-desk', name: 'Desk', type: 'object', sizeMeters: { x: 1.2, y: 0.6, z: 0.75 } }],
  placements: [{ slug: 'desk', position: [0, 1, 0], rotationDeg: 0 }],
  anchors: [{ id: 'desk_chair', label: 'Desk chair', position: [0, 0.4, 0], facingDeg: 180, slug: 'desk' }],
};

it('tiles the timeline into Wide, Plan and Hero and frames the room as a pure function of time', async () => {
  const src = await mkdtemp(join(tmpdir(), 'world-starter-'));
  try {
    await writeFile(join(src, 'world.json'), JSON.stringify(world));
    const durations = [WORLD_SCENE_SECONDS, 4.1, 30];
    const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', SCRIPT, PY, WORLD, src, JSON.stringify(durations)], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
    const runs = JSON.parse(stdout);
    expect(runs).toHaveLength(3);
    for (const run of runs) {
      const timeline = { durationSec: run.duration, fps: WORLD_SCENE_FPS };
      const checked = validateBlenderManifest(run.described, timeline);
      expect(checked.errors).toEqual([]);
      expect(blenderFilmProblems({ ...checked.manifest, fps: WORLD_SCENE_FPS }, timeline)).toEqual([]);
      expect(run.described.shots.map((s) => s.label)).toEqual(['Wide', 'Plan', 'Hero']);
      expect(run.described.title).toBe('Study scene');
      expect(run.pure).toBe(true);
      // The wide camera stands at the environment's camera height, outside the open front, at its field of view.
      expect(run.first.wide.location[2]).toBe(1.4);
      expect(run.first.wide.location[1]).toBeLessThan(-world.room.depthM / 2);
      expect(run.first.wide.lens).toBeCloseTo(run.lens50, 6);
      expect(run.first.plan.location[2]).toBeGreaterThan(world.room.heightM);
    }
    // 50 degrees across a 36 mm sensor.
    expect(runs[0].lens50).toBeCloseTo(18 / Math.tan((25 * Math.PI) / 180), 6);
  } finally {
    await rm(src, { recursive: true, force: true });
  }
}, PY_TEST_TIMEOUT_MS);

const SHELL_SCRIPT = `
import json, sys
sys.path.insert(0, sys.argv[1]); sys.path.insert(0, sys.argv[2])
from kit import layout
room = json.loads(sys.argv[3])
print(json.dumps({kind: layout.shell_boxes(room, kind) for kind in ("wide", "plan")}))
`;

it('builds the plain room as floor, three walls with each door and window cut out, and a ceiling the Plan shot leaves off', async () => {
  const room = {
    ...world.room, ceiling: true,
    openings: [
      { wall: 'back', kind: 'door', offsetM: 1, widthM: 0.9, heightM: 2.1, sillM: 0 },
      { wall: 'left', kind: 'window', offsetM: 0, widthM: 1.2, heightM: 1, sillM: 0.9 },
    ],
  };
  const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', SHELL_SCRIPT, PY, WORLD, JSON.stringify(room)], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
  const { wide, plan } = JSON.parse(stdout);
  const names = (boxes) => boxes.map((b) => b.name);
  expect(names(wide)).toContain('Ceiling');
  expect(names(plan)).not.toContain('Ceiling');
  expect(names(wide).filter((n) => n !== 'Ceiling')).toEqual(names(plan));
  // Wall area: the three full walls less the door and the window.
  const face = (b) => (b.name.startsWith('Back') ? b.size[0] : b.size[1]) * b.size[2];
  const area = wide.filter((b) => / wall /.test(b.name)).reduce((sum, b) => sum + face(b), 0);
  expect(area).toBeCloseTo(4 * 2.5 + 2 * 3 * 2.5 - 0.9 * 2.1 - 1.2 * 1, 6);
  // The door leaves nothing under it; the window keeps a sill piece below and a lintel above.
  const back = wide.filter((b) => b.name.startsWith('Back'));
  expect(back.filter((b) => b.location[0] > 0.55 && b.location[0] < 1.45).map((b) => [b.location[2], Number(b.size[2].toFixed(6))])).toEqual([[2.1, 0.4]]);
  const left = wide.filter((b) => b.name.startsWith('Left') && Math.abs(b.location[1]) < 1e-9);
  expect(left.map((b) => [b.location[2], Number(b.size[2].toFixed(6))])).toEqual([[0, 0.9], [1.9, 0.6]]);
}, PY_TEST_TIMEOUT_MS);

it('leaves both openings of a transom (a window right above a door) empty', async () => {
  const door = { wall: 'back', kind: 'door', offsetM: 1, widthM: 0.9, heightM: 2.1, sillM: 0 };
  const transom = { wall: 'back', kind: 'window', offsetM: 1, widthM: 0.9, heightM: 0.25, sillM: 2.2 };
  // A wider window over part of the door's span on the right wall, to cut slices of different holes.
  const right = [{ wall: 'right', kind: 'door', offsetM: 0, widthM: 0.8, heightM: 2, sillM: 0 }, { wall: 'right', kind: 'window', offsetM: 0.3, widthM: 1, heightM: 0.3, sillM: 2.1 }];
  const room = { ...world.room, openings: [door, transom, ...right] };
  const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', SHELL_SCRIPT, PY, WORLD, JSON.stringify(room)], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
  const walls = JSON.parse(stdout).wide.filter((b) => / wall /.test(b.name));
  const span = (b) => {
    const back = b.name.startsWith('Back');
    const centre = back ? b.location[0] : b.location[1];
    const half = (back ? b.size[0] : b.size[1]) / 2;
    return { wall: b.name.split(' ')[0].toLowerCase(), a0: centre - half, a1: centre + half, z0: b.location[2], z1: b.location[2] + b.size[2] };
  };
  for (const o of room.openings) {
    const hole = { a0: o.offsetM - o.widthM / 2, a1: o.offsetM + o.widthM / 2, z0: o.sillM, z1: o.sillM + o.heightM };
    const filling = walls.map(span).filter((w) => w.wall === o.wall
      && Math.min(w.a1, hole.a1) - Math.max(w.a0, hole.a0) > 1e-6 && Math.min(w.z1, hole.z1) - Math.max(w.z0, hole.z0) > 1e-6);
    expect(filling, `${o.kind} on the ${o.wall} wall`).toEqual([]);
  }
  const face = (b) => (b.name.startsWith('Back') ? b.size[0] : b.size[1]) * b.size[2];
  const holes = room.openings.reduce((sum, o) => sum + o.widthM * o.heightM, 0);
  expect(walls.reduce((sum, b) => sum + face(b), 0)).toBeCloseTo(4 * 2.5 + 2 * 3 * 2.5 - holes, 6);
}, PY_TEST_TIMEOUT_MS);
