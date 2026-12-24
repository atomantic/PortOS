import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { execFileSync } from '../../lib/childProcess.js';
import { BLENDER_MODEL_FIXED_VIEWS, reviewFrameMeters, reviewViews } from './reviewCameras.js';

const BLENDER = ['/Applications/Blender.app/Contents/MacOS/Blender', '/usr/bin/blender'].find((path) => existsSync(path));
const SIZE = { x: 0.4, y: 0.2, z: 0.6 };
const byId = (views) => Object.fromEntries(views.map((view) => [view.id, view]));
const dot = (a, b) => a.reduce((sum, value, axis) => sum + value * b[axis], 0);
// Where a world point lands in a view: across and up, in meters from its center.
const project = (view, point) => {
  const from = point.map((value, axis) => value - view.location[axis]);
  return [dot(from, view.right), dot(from, view.up), -dot(from, view.back)];
};

describe('review cameras', () => {
  it('looks from the named side, at one scale, with the whole declared box in frame', () => {
    const views = byId(reviewViews(SIZE));
    expect(Object.keys(views)).toEqual(Object.keys(BLENDER_MODEL_FIXED_VIEWS));
    // The front faces -Y and the camera's right is +X; the top view keeps the front at the bottom.
    expect(views.front).toMatchObject({ projection: 'ORTHO', right: [1, 0, 0], up: [0, 0, 1], back: [0, -1, 0] });
    expect(views.right).toMatchObject({ right: [0, 1, 0], back: [1, 0, 0] });
    expect(views.back.back).toEqual([0, 1, 0]);
    expect(views.left.back).toEqual([-1, 0, 0]);
    expect(views.top).toMatchObject({ right: [1, 0, 0], up: [0, 1, 0], back: [0, 0, 1] });
    expect(views.bottom).toMatchObject({ right: [1, 0, 0], up: [0, -1, 0], back: [0, 0, -1] });

    const half = reviewFrameMeters(SIZE) / 2;
    for (const view of Object.values(views)) {
      expect(view.orthoScale).toBe(views.front.orthoScale);
      for (const axes of [[view.right, view.up], [view.up, view.back], [view.back, view.right]]) expect(dot(...axes)).toBeCloseTo(0, 5);
      for (const x of [-SIZE.x / 2, SIZE.x / 2]) for (const y of [-SIZE.y / 2, SIZE.y / 2]) for (const z of [0, SIZE.z]) {
        const [across, up, depth] = project(view, [x, y, z]);
        expect(Math.max(Math.abs(across), Math.abs(up))).toBeLessThan(half);
        expect(depth).toBeGreaterThan(view.clipStart);
        expect(depth).toBeLessThan(view.clipEnd);
      }
    }
  });

  it('places a saved orbit on its aim point, and renders nothing extra for a camera on a fixed view', () => {
    const orbit = { azimuth: 90, elevation: 0, distance: 0.5, lens: 85, partId: 'hinge', target: [0.1, 0, 0.3] };
    const views = reviewViews(SIZE, [{ id: 'camera-a', view: 'front', orbit: null }, { id: 'camera-b', view: null, orbit }]);
    expect(views).toHaveLength(Object.keys(BLENDER_MODEL_FIXED_VIEWS).length + 1);
    expect(views.at(-1)).toMatchObject({ id: 'camera-b', projection: 'PERSP', location: [0.6, 0, 0.3], lens: 85 });
    // No part: the middle of the declared box.
    expect(reviewViews(SIZE, [{ id: 'camera-c', orbit: { ...orbit, target: null } }]).at(-1).location).toEqual([0.5, 0, 0.3]);
  });
});

it.skipIf(!BLENDER)('shows a flat glossy part that faces the camera in its own color', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blender-review-'));
  const run = (...args) => execFileSync(BLENDER, ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1', ...args], { timeout: 60_000 });
  try {
    const blend = join(dir, 'model.blend');
    writeFileSync(join(dir, 'plate.py'), `
import bpy
plate = bpy.data.objects["Cube"]
plate.location, plate.scale = (0, 0, 0.3), (0.2, 0.1, 0.3)
paint = bpy.data.materials.new("paint")
paint.use_nodes = True
shader = next(node for node in paint.node_tree.nodes if node.type == "BSDF_PRINCIPLED")
shader.inputs["Base Color"].default_value = (0.6, 0.02, 0.02, 1.0)
shader.inputs["Roughness"].default_value = 0.2
plate.data.materials.clear()
plate.data.materials.append(paint)
bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(blend)})
`);
    run('--python', join(dir, 'plate.py'));
    writeFileSync(join(dir, 'job.json'), JSON.stringify({ mode: 'review', blend, out: dir, size: 64, looks: ['textured'], views: [byId(reviewViews(SIZE)).front], actions: { ids: [] } }));
    run('--python', fileURLToPath(new URL('./py/portos_model_driver.py', import.meta.url)), '--', join(dir, 'job.json'));
    const { dominant } = await sharp(await sharp(join(dir, 'front-textured.png')).extract({ left: 28, top: 28, width: 8, height: 8 }).toBuffer()).stats();
    expect(dominant.r).toBeGreaterThan(150);
    expect(Math.max(dominant.g, dominant.b)).toBeLessThan(90);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 130_000);
