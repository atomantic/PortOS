import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { findFfmpeg, findFfprobe } from '../ffmpeg.js';
import { createSharedCopyDir, removeSharedCopyDir, sweepSharedCopies } from './sharedCopies.js';
import { sharedMediaKind, withoutLocation } from './withoutLocation.js';

const dir = await createSharedCopyDir();
afterAll(() => removeSharedCopyDir(dir));
const picture = (options = {}) => sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).withExif({ IFD0: { Make: 'Example' }, ...options });
const GPS = { IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 34/1 56/1' } };

describe('withoutLocation for pictures', () => {
  it.each(['jpg', 'png', 'webp'])('copies a %s that names a place, and leaves the original alone', async (extension) => {
    const source = join(dir, `phone.${extension}`), out = join(dir, 'clean', `phone.${extension}`);
    await picture(GPS).toFile(source);
    const before = await readFile(source);
    expect(await withoutLocation(source, out, { kind: 'image' })).toBe(out);
    expect((await sharp(out).metadata()).exif).toBeUndefined();
    expect((await readFile(source)).equals(before)).toBe(true);
  });

  it('keeps a rotated photo upright', async () => {
    const source = join(dir, 'rotated.jpg'), out = join(dir, 'rotated-clean.jpg');
    await sharp({ create: { width: 8, height: 16, channels: 3, background: 'red' } }).withExif(GPS).withMetadata({ orientation: 6 }).toFile(source);
    await withoutLocation(source, out, { kind: 'image' });
    expect(await sharp(out).metadata()).toMatchObject({ width: 16, height: 8 });
  });

  it('returns a picture without a place as it is', async () => {
    const source = join(dir, 'camera.jpg');
    await picture().toFile(source);
    expect(await withoutLocation(source, join(dir, 'unused.jpg'), { kind: 'image' })).toBe(source);
  });

  it('refuses a picture it cannot read', async () => {
    const source = join(dir, 'broken.jpg');
    await writeFile(source, 'not a picture');
    await expect(withoutLocation(source, join(dir, 'unused.jpg'), { kind: 'image' })).rejects.toMatchObject({ code: 'IMAGE_LOCATION_UNCHECKED' });
  });
});

const ffmpeg = await findFfmpeg();
const ffprobe = await findFfprobe();
it.skipIf(!ffmpeg || !ffprobe)('drops a position track that no tag announces', async () => {
  const subtitles = join(dir, 'track.srt'), source = join(dir, 'drone.mp4'), out = join(dir, 'drone-clean.mp4');
  await writeFile(subtitles, '1\n00:00:00,000 --> 00:00:01,000\nGPS (12.3456, -45.6789)\n');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1:r=10', '-i', subtitles, '-c:v', 'libx264', '-c:s', 'mov_text', '-y', source]);
  expect((await readFile(source)).includes('12.3456')).toBe(true);
  expect(await withoutLocation(source, out, { kind: 'video' })).toBe(out);
  expect((await readFile(out)).includes('12.3456')).toBe(false);
});

it('names the kind of a media file and none for a document', () => {
  expect(['a.JPG', 'a.mov', 'a.wav', 'a.vtt', 'a'].map(sharedMediaKind)).toEqual(['image', 'video', 'audio', null, null]);
});

it('sweeps only sharing folders older than the limit', async () => {
  const root = await createSharedCopyDir();
  await writeFile(join(root, 'portos-share-a'), 'x');
  await writeFile(join(root, 'other'), 'x');
  expect(root.startsWith(tmpdir())).toBe(true);
  expect(await sweepSharedCopies({ root, maxAgeMs: 60_000 })).toBe(0);
  expect(await sweepSharedCopies({ root, maxAgeMs: 60_000, now: Date.now() + 120_000 })).toBe(1);
  expect((await readFile(join(root, 'other'), 'utf8'))).toBe('x');
  await removeSharedCopyDir(root);
});
