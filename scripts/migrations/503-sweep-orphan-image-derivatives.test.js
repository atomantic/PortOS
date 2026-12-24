import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './503-sweep-orphan-image-derivatives.js';

const DEV = `dev-${'a'.repeat(24)}`;

describe('migration 503 — sweep orphan image derivatives', () => {
  let rootDir;
  const touch = (dir, name) => {
    mkdirSync(join(rootDir, 'data', dir), { recursive: true });
    writeFileSync(join(rootDir, 'data', dir, name), 'x');
  };
  const has = (dir, name) => existsSync(join(rootDir, 'data', dir, name));

  beforeEach(() => { rootDir = mkdtempSync(join(tmpdir(), 'migration-503-')); });
  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

  it('does nothing on a fresh install', async () => {
    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 0 });
  });

  it('removes derivatives without a source and old development previews, keeping the rest', async () => {
    touch('images', 'kept.jpg');
    touch('images', 'shot.png');
    for (const dir of ['image-thumbnails', 'image-covers']) {
      touch(dir, 'kept.webp');
      touch(dir, 'shot.webp');
      touch(dir, 'gone.webp');
    }
    touch('image-thumbnails', `${DEV}.webp`);
    touch('image-thumbnails', `sprite-${'b'.repeat(24)}.webp`);
    touch('video-thumbnails', `${DEV}.jpg`);
    touch('video-thumbnails', 'poster.jpg');
    touch('video-poster-thumbnails', 'poster.webp');
    touch('video-poster-thumbnails', 'lost.webp');

    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 5 });

    for (const dir of ['image-thumbnails', 'image-covers']) {
      expect(has(dir, 'kept.webp')).toBe(true);
      expect(has(dir, 'shot.webp')).toBe(true);
      expect(has(dir, 'gone.webp')).toBe(false);
    }
    expect(has('image-thumbnails', `${DEV}.webp`)).toBe(false);
    expect(has('image-thumbnails', `sprite-${'b'.repeat(24)}.webp`)).toBe(true);
    expect(has('video-thumbnails', `${DEV}.jpg`)).toBe(false);
    expect(has('video-thumbnails', 'poster.jpg')).toBe(true);
    expect(has('video-poster-thumbnails', 'poster.webp')).toBe(true);
    expect(has('video-poster-thumbnails', 'lost.webp')).toBe(false);
    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 0 });
  });
});
