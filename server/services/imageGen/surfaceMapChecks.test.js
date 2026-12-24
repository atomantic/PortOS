import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  paths.copy = join(dir, 'copy.png');
  paths.depth = join(dir, 'depth.png');
  paths.normals = join(dir, 'normals.png');
  paths.mask = join(dir, 'mask.png');
  paths.wide = join(dir, 'wide.png');
  paths.balanced = join(dir, 'balanced.png');
  paths.smallDepth = join(dir, 'small-depth.png');
  // A color render whose red, green and blue regions balance out in channel means.
  await pixels(3, (x, y) => {
    const band = Math.floor((x / W) * 3);
    const shade = Math.round(60 + (y / H) * 190);
    return band === 0 ? [shade, 0, 0] : band === 1 ? [0, shade, 0] : [0, 0, shade];
  }).png().toFile(paths.balanced);
  // A small subject on a far (black) background that fills most of the frame.
  await pixels(1, (x, y) => {
    const d = Math.hypot(x - W / 2, y - H / 2) / (W * 0.25);
    return [d < 1 ? Math.round(120 + 120 * Math.sqrt(1 - d * d)) : 0];
  }).png().toFile(paths.smallDepth);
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

  it('fails a color render as depth even when its channels balance out, but passes a far black background', async () => {
    const color = await check('depth', 'balanced');
    expect(color.ok).toBe(false);
    expect(color.reasons.join(' ')).toMatch(/in color/);
    const small = await check('depth', 'smallDepth');
    expect(small.stats.clippedFraction).toBe(0);
    expect(small.ok, small.reasons.join(' ')).toBe(true);
  });

  it('refuses a larger grayscale copy of the source as depth and as normals', async () => {
    const copy = join(dir, 'copy.png');
    await sharp(paths.image).resize(W * 2, H * 2).greyscale().png().toFile(copy);
    const depth = await check('depth', 'copy');
    expect(depth.reasons).toEqual([expect.stringMatching(/copies the image's surface detail/)]);
    // Normals need no content comparison: a gray image is already not one.
    expect((await checkSurfaceMap({ type: 'normals', imagePath: paths.image, mapPath: copy })).ok).toBe(false);
  });

  it('still judges a map by its pixels when the source pixels will not decode', async () => {
    const truncated = join(dir, 'truncated.png');
    const bytes = await readFile(paths.image);
    await writeFile(truncated, bytes.subarray(0, Math.floor(bytes.length / 2)));
    await expect(checkSurfaceMap({ type: 'depth', imagePath: truncated, mapPath: paths.depth })).resolves.toMatchObject({ ok: true });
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
