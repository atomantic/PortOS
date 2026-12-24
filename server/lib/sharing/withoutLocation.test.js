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

  const cityXmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" photoshop:City="Exampleville"/></rdf:RDF></x:xmpmeta>';
  const PLACES_SHARP_DOES_NOT_SHOW = {
    'a PNG with its EXIF behind the pixels': ['late.png', async () => {
      const png = await picture(GPS).png().toBuffer(), at = png.indexOf('eXIf') - 4, end = at + 12 + png.readUInt32BE(at);
      return Buffer.concat([png.subarray(0, at), png.subarray(end, -12), png.subarray(at, end), png.subarray(-12)]);
    }],
    'a JPEG with a city name': ['city.jpg', () => picture().jpeg().withXmp(cityXmp).toBuffer()],
    'a JPEG with a located picture behind it': ['second.jpg', async () => Buffer.concat([await picture().jpeg().toBuffer(), await picture(GPS).jpeg().toBuffer()]), 'refused'],
    'a TIFF with a GPS record': ['scan.tiff', async () => {
      const tiff = await picture().tiff().toBuffer(), ifd = tiff.readUInt32LE(4);
      tiff.writeUInt16LE(0x8825, ifd + 2 + (tiff.readUInt16LE(ifd) - 1) * 12);
      return tiff;
    }, 'refused'],
    'a GIF with an XMP position': ['loop.gif', async () => Buffer.concat([await picture().gif().toBuffer(), Buffer.from('exif:GPSLatitude="12,34.5N"')]), 'refused'],
  };
  it.each(Object.entries(PLACES_SHARP_DOES_NOT_SHOW))('finds the place in %s', async (_name, [filename, build, refused]) => {
    const source = join(dir, filename), out = join(dir, 'found', filename);
    await writeFile(source, await build());
    const shared = withoutLocation(source, out, { kind: 'image' });
    if (refused) return expect(shared).rejects.toMatchObject({ code: 'IMAGE_LOCATION_UNCHECKED' });
    expect(await shared).toBe(out);
    expect(await withoutLocation(out, join(dir, 'unused'), { kind: 'image' })).toBe(out);
    for (const place of ['eXIf', 'Exampleville']) expect((await readFile(out)).includes(place)).toBe(false);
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

it.skipIf(!ffmpeg || !ffprobe)('drops the place a sound recorder writes into a WAV', async () => {
  const source = join(dir, 'recorder.wav'), out = join(dir, 'recorder-clean.wav');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.2', '-y', source]);
  expect(await withoutLocation(source, out, { kind: 'audio' })).toBe(source);
  const text = '<BWFXML><LOCATION><LOCATION_GPS>12.3456, -45.6789</LOCATION_GPS></LOCATION></BWFXML>', header = Buffer.alloc(8);
  header.write('iXML'); header.writeUInt32LE(text.length, 4);
  const wav = Buffer.concat([await readFile(source), header, Buffer.from(text)]);
  wav.writeUInt32LE(wav.length - 8, 4);
  await writeFile(source, wav);
  expect(await withoutLocation(source, out, { kind: 'audio' })).toBe(out);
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
