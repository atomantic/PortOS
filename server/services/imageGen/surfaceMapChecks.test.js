import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { checkSurfaceMap } from './depthMap.js';

// Synthetic stand-ins for what an image model returns, measured by the same
// code path the catalog attach hook runs on a freshly filed map.
const W = 96;
const H = 128;
let dir;
const paths = {};

function pixels(channels, fn) {
  const data = Buffer.alloc(W * H * channels);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) data.set(fn(x, y), (y * W + x) * channels);
  }
  return sharp(data, { raw: { width: W, height: H, channels } });
}

// A sphere in the middle of the frame: depth, normals and mask all agree on it.
const sphere = (x, y) => {
  const nx = (x - W / 2) / (W * 0.4);
  const ny = (y - H / 2) / (W * 0.4);
  const r2 = nx * nx + ny * ny;
  return r2 < 1 ? { nx, ny, nz: Math.sqrt(1 - r2) } : null;
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'surface-map-checks-'));
  paths.image = join(dir, 'image.png');
  paths.depth = join(dir, 'depth.png');
  paths.normals = join(dir, 'normals.png');
  paths.mask = join(dir, 'mask.png');
  paths.wide = join(dir, 'wide.png');
  // A colorful "photo": saturated stripes, not a map of anything.
  await pixels(3, (x, y) => [(x * 37) % 256, (y * 53) % 256, ((x + y) * 29) % 256]).png().toFile(paths.image);
  await pixels(1, (x, y) => { const s = sphere(x, y); return [s ? Math.round(80 + 175 * s.nz) : 20]; }).png().toFile(paths.depth);
  await pixels(3, (x, y) => {
    const s = sphere(x, y) || { nx: 0, ny: 0, nz: 1 };
    return [s.nx, -s.ny, s.nz].map((v) => Math.round((v * 0.5 + 0.5) * 255));
  }).png().toFile(paths.normals);
  await pixels(1, (x, y) => [sphere(x, y) ? 255 : 0]).png().toFile(paths.mask);
  await sharp(paths.mask).resize(256, 96, { fit: 'fill' }).png().toFile(paths.wide);
});

afterAll(() => rm(dir, { recursive: true, force: true }));

const check = (type, map) => checkSurfaceMap({ type, imagePath: paths.image, mapPath: paths[map] });

describe('surface map checks', () => {
  it('passes each map type only on a map of that type', async () => {
    expect((await check('depth', 'depth')).ok).toBe(true);
    expect((await check('normals', 'normals')).ok).toBe(true);
    expect((await check('mask', 'mask')).ok).toBe(true);
    expect((await check('normals', 'depth')).ok).toBe(false);
    expect((await check('mask', 'depth')).ok).toBe(false);
    expect((await check('depth', 'normals')).ok).toBe(false);
  });

  it('refuses the source photo returned unchanged as a map', async () => {
    const normals = await check('normals', 'image');
    expect(normals.ok).toBe(false);
    expect(normals.reasons.join(' ')).toMatch(/blue|surface directions/);
    expect((await check('mask', 'image')).ok).toBe(false);
  });

  it('names a different framing', async () => {
    const result = await check('mask', 'wide');
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/do not line up/);
  });

  it('reports an unreadable map instead of throwing', async () => {
    const result = await checkSurfaceMap({ type: 'mask', imagePath: paths.image, mapPath: join(dir, 'missing.png') });
    expect(result).toMatchObject({ ok: false });
    expect(result.reasons[0]).toMatch(/could not be read/);
  });
});
