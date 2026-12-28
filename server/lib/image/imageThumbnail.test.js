import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTempDataRoot, makePathsProxy } from '../mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-image-thumbnails-');
const sharpCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock('../fileUtils.js', async (original) => makePathsProxy(await original(), { dataRoot: tempRoot }));
vi.mock('sharp', async (original) => {
  const real = (await original()).default;
  const wrapped = (...args) => { sharpCalls.count += 1; return real(...args); };
  wrapped.cache = (...args) => real.cache(...args);
  return { default: wrapped };
});

const { default: sharp } = await import('sharp');
const { ensureImageCover, ensureImageThumbnail, ensureVideoPosterThumbnail } = await import('./imageThumbnail.js');
const discovery = await import('../ffmpeg/discovery.js');
const ffmpeg = await discovery.findFfmpeg();
afterAll(() => {
  sharp.cache({ files: 0 });
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
beforeEach(() => { sharpCalls.count = 0; });

async function source(name) {
  const dir = join(tempRoot, 'images');
  mkdirSync(dir, { recursive: true });
  const bytes = await sharp({ create: { width: 1024, height: 768, channels: 3, background: '#123456' } }).png().toBuffer();
  writeFileSync(join(dir, name), bytes);
}

describe('image thumbnails', () => {
  it('builds one derivative for concurrent requests and refreshes after a source edit', async () => {
    await source('example.png');
    sharpCalls.count = 0;
    expect(await Promise.all(Array.from({ length: 8 }, () => ensureImageThumbnail('example.webp'))))
      .toEqual(Array(8).fill(true));
    expect(sharpCalls.count).toBe(1);
    const target = join(tempRoot, 'image-thumbnails/example.webp');
    const info = await sharp(target).metadata();
    expect(info.format).toBe('webp');
    expect(info.width).toBe(683);
    // libvips may keep a metadata-read input file open in its cache. Release it
    // before testing a Windows rewrite of that same derivative.
    sharp.cache({ files: 0 });
    sharpCalls.count = 0;
    expect(await ensureImageThumbnail('example.webp')).toBe(true);
    expect(sharpCalls.count).toBe(0);
    const newer = new Date(statSync(target).mtimeMs + 2000);
    utimesSync(join(tempRoot, 'images/example.png'), newer, newer);
    expect(await ensureImageThumbnail('example.webp')).toBe(true);
    expect(sharpCalls.count).toBe(1);
  });

  it('builds thumbnails from JPEG and WebP gallery originals', async () => {
    const dir = join(tempRoot, 'images');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'photo.jpg'), await sharp({ create: { width: 1024, height: 768, channels: 3, background: '#654321' } }).jpeg().toBuffer());
    writeFileSync(join(dir, 'clip.webp'), await sharp({ create: { width: 1024, height: 768, channels: 3, background: '#abcdef' } }).webp().toBuffer());
    expect(await ensureImageThumbnail('photo.webp')).toBe(true);
    expect(await ensureImageThumbnail('clip.webp')).toBe(true);
    expect(await sharp(join(tempRoot, 'image-thumbnails/photo.webp')).metadata()).toMatchObject({ format: 'webp', width: 683 });
    expect(await ensureImageCover('clip.webp')).toBe(true);
    expect(await sharp(join(tempRoot, 'image-covers/clip.webp')).metadata()).toMatchObject({ format: 'webp', width: 1024 });
  });

  it('refuses absent sources, paths, and non-image names', async () => {
    for (const name of ['missing.webp', '../example.webp', 'example.png', 'nested/example.webp', '.webp']) {
      expect(await ensureImageThumbnail(name)).toBe(false);
    }
    expect(sharpCalls.count).toBe(0);
  });

  it('generates multiple distinct thumbnails concurrently within the bounded gate', async () => {
    const names = Array.from({ length: 6 }, (_, i) => `batch-${i}`);
    await Promise.all(names.map((name) => source(`${name}.png`)));
    sharpCalls.count = 0;
    const results = await Promise.all(names.map((name) => ensureImageThumbnail(`${name}.webp`)));
    expect(results).toEqual(Array(6).fill(true));
    expect(sharpCalls.count).toBe(6);
  });
});

describe('image covers', () => {
  it('bounds the longest side to 1920 px and never enlarges a smaller source', async () => {
    const dir = join(tempRoot, 'images');
    mkdirSync(dir, { recursive: true });
    const png = (width, height) => sharp({ create: { width, height, channels: 3, background: '#123456' } }).png().toBuffer();
    writeFileSync(join(dir, 'wide.png'), await png(3000, 1000));
    writeFileSync(join(dir, 'tall.png'), await png(900, 2400));
    writeFileSync(join(dir, 'small.png'), await png(640, 480));
    expect(await Promise.all(['wide', 'tall', 'small'].map((name) => ensureImageCover(`${name}.webp`)))).toEqual([true, true, true]);
    const size = async (name) => sharp(join(tempRoot, `image-covers/${name}.webp`)).metadata();
    expect(await size('wide')).toMatchObject({ format: 'webp', width: 1920, height: 640 });
    expect(await size('tall')).toMatchObject({ format: 'webp', width: 720, height: 1920 });
    expect(await size('small')).toMatchObject({ width: 640, height: 480 });
    expect(await ensureImageCover('nothing.webp')).toBe(false);
  });
});

describe('timed video posters', () => {
  it.skipIf(!ffmpeg)('seeks into a shared MP4 and caches one 512px WebP per requested time', async () => {
    const dir = join(tempRoot, 'videos');
    mkdirSync(dir, { recursive: true });
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=720x540:d=1:r=10',
      '-f', 'lavfi', '-i', 'color=blue:s=720x540:d=1:r=10', '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0',
      '-c:v', 'mpeg4', join(dir, 'shared.clip.mp4')]);

    const early = 'shared.clip.at-5.webp';
    const late = 'shared.clip.at-15.webp';
    expect(await Promise.all([early, late, late].map(ensureVideoPosterThumbnail))).toEqual([true, true, true]);
    expect(sharpCalls.count).toBe(2);
    for (const [name, dominantChannel] of [[early, 'r'], [late, 'b']]) {
      const image = sharp(join(tempRoot, 'video-poster-thumbnails', name));
      expect(await image.metadata()).toMatchObject({ format: 'webp', height: 512 });
      const [r, g, b] = (await image.stats()).channels.map((channel) => channel.mean);
      expect(dominantChannel === 'r' ? r : b).toBeGreaterThan(230);
      expect(Math.max(g, dominantChannel === 'r' ? b : r)).toBeLessThan(20);
    }
    expect(await ensureVideoPosterThumbnail(late)).toBe(true);
    expect(sharpCalls.count).toBe(4);
    expect(await ensureVideoPosterThumbnail('shared.clip.at-30.webp')).toBe(false);
  });

  it('refuses malformed names, absent clips and uncached frames without ffmpeg', async () => {
    const dir = join(tempRoot, 'videos');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'without-ffmpeg.mp4'), '');
    const find = vi.spyOn(discovery, 'findFfmpeg').mockResolvedValue(null);
    try {
      for (const name of ['missing.at-1.webp', 'nested/without-ffmpeg.at-1.webp', 'without-ffmpeg.at-invalid.webp',
        'without-ffmpeg.at-1.5.webp', 'without-ffmpeg.at--1.webp', 'without-ffmpeg.at-.webp']) {
        expect(await ensureVideoPosterThumbnail(name)).toBe(false);
      }
      expect(find).not.toHaveBeenCalled();
      expect(await ensureVideoPosterThumbnail('without-ffmpeg.at-1.webp')).toBe(false);
      expect(find).toHaveBeenCalledTimes(1);
    } finally {
      find.mockRestore();
    }
  });
});
