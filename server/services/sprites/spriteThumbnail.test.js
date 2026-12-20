import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-sprite-thumbnails-');
const sharpCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../lib/fileUtils.js', async (original) => makePathsProxy(await original(), { dataRoot: tempRoot }));
vi.mock('sharp', async (original) => {
  const real = (await original()).default;
  const wrapped = (...args) => { sharpCalls.count += 1; return real(...args); };
  wrapped.cache = (...args) => real.cache(...args);
  return { default: wrapped };
});

const { default: sharp } = await import('sharp');
const { ensureSpriteThumbnail } = await import('./spriteThumbnail.js');

afterAll(() => {
  sharp.cache({ files: 0 });
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
beforeEach(() => { sharpCalls.count = 0; });

async function writeAsset(id, rel, { width = 1200, height = 800, alpha = true } = {}) {
  const abs = join(tempRoot, 'sprites', id, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  const background = alpha ? { r: 10, g: 20, b: 30, alpha: 0.5 } : '#123456';
  await sharp({ create: { width, height, channels: alpha ? 4 : 3, background } }).png().toBuffer()
    .then((bytes) => writeFileSync(abs, bytes));
  return abs;
}

describe('sprite thumbnails', () => {
  it('builds one bounded alpha-preserving WebP for concurrent requests and keeps the source intact', async () => {
    await writeAsset('pioneer', 'reference/main.png');
    sharpCalls.count = 0;
    const results = await Promise.all(Array.from({ length: 6 }, () => ensureSpriteThumbnail('pioneer', 'reference/main.png')));
    expect(new Set(results).size).toBe(1);
    expect(sharpCalls.count).toBe(1);
    const info = await sharp(results[0]).metadata();
    expect(info.format).toBe('webp');
    expect(info.width).toBe(512);
    expect(info.height).toBe(341);
    expect(info.hasAlpha).toBe(true);
    expect((await sharp(join(tempRoot, 'sprites/pioneer/reference/main.png')).metadata()).width).toBe(1200);
  });

  it('never enlarges a small source', async () => {
    await writeAsset('pioneer', 'reference/tiny.png', { width: 64, height: 64 });
    const file = await ensureSpriteThumbnail('pioneer', 'reference/tiny.png');
    expect((await sharp(file).metadata()).width).toBe(64);
  });

  it('reuses a fresh derivative and regenerates after the source is overwritten', async () => {
    const abs = await writeAsset('pioneer', 'reference/redo.png');
    const file = await ensureSpriteThumbnail('pioneer', 'reference/redo.png');
    sharp.cache({ files: 0 });
    sharpCalls.count = 0;
    expect(await ensureSpriteThumbnail('pioneer', 'reference/redo.png')).toBe(file);
    expect(sharpCalls.count).toBe(0);

    const newer = new Date(statSync(file).mtimeMs + 2000);
    utimesSync(abs, newer, newer);
    expect(await ensureSpriteThumbnail('pioneer', 'reference/redo.png')).toBe(file);
    expect(sharpCalls.count).toBe(1);
  });

  it('refuses traversal and invalid ids with a 400', async () => {
    await expect(ensureSpriteThumbnail('pioneer', '../other/main.png')).rejects.toMatchObject({ status: 400 });
    await expect(ensureSpriteThumbnail('pioneer', '/etc/passwd')).rejects.toMatchObject({ status: 400 });
    await expect(ensureSpriteThumbnail('../pioneer', 'main.png')).rejects.toBeTruthy();
    expect(sharpCalls.count).toBe(0);
  });

  it('returns null for absent, animated-format, non-image and undecodable sources', async () => {
    expect(await ensureSpriteThumbnail('pioneer', 'reference/missing.png')).toBeNull();
    expect(await ensureSpriteThumbnail('pioneer', 'walk/anim.gif')).toBeNull();
    mkdirSync(join(tempRoot, 'sprites/pioneer/reference'), { recursive: true });
    writeFileSync(join(tempRoot, 'sprites/pioneer/reference/broken.png'), 'not a png');
    expect(await ensureSpriteThumbnail('pioneer', 'reference/broken.png')).toBeNull();
  });
});
