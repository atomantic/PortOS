import { execFileSync } from 'node:child_process';
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BT709_CONTAINER_ARGS, findFfmpeg, findFfprobe, mediaNamesLocation, STRIP_METADATA_ARGS, stripMediaContainerMetadata, withoutLocationTag, withoutStoredLocation } from './ffmpeg.js';

const ffmpeg = await findFfmpeg();
const ffprobe = await findFfprobe();

const probeAllTags = (filePath) => {
  const stdout = execFileSync(ffprobe, [
    '-v', 'error',
    '-show_entries', 'format_tags:stream_tags:chapters',
    '-of', 'json',
    filePath,
  ], { encoding: 'utf8' });
  return JSON.parse(stdout);
};

let dir;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'portos-strip-media-meta-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe.skipIf(!ffmpeg || !ffprobe)('stripMediaContainerMetadata', () => {
  it('strips QuickTime/MP4 container, location, device, and stream tags losslessly into a 0o600 copy', async () => {
    const src = join(dir, 'phone-tagged.mp4');
    const dst = join(dir, 'stripped.mp4');
    execFileSync(ffmpeg, [
      '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=0.4:r=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-movflags', '+use_metadata_tags',
      '-metadata', 'location=+37.7749-122.4194/',
      '-metadata', 'com.apple.quicktime.location.ISO6709=+37.7749-122.4194+010.000/',
      '-metadata', 'com.apple.quicktime.make=ExamplePhone',
      '-metadata', 'com.apple.quicktime.model=ExampleModel',
      '-metadata', 'artist=Secret Author',
      '-metadata', 'comment=Private GPS Note',
      '-metadata:s:v:0', 'handler_name=SecretVideoHandler',
      '-y', src,
    ]);
    const originalBytes = await readFile(src);
    expect(originalBytes.includes(Buffer.from('Secret Author'))).toBe(true);
    expect(originalBytes.includes(Buffer.from('ExamplePhone'))).toBe(true);

    await stripMediaContainerMetadata(src, dst, { kind: 'video' });

    const outBytes = await readFile(dst);
    expect(outBytes.includes(Buffer.from('Secret Author'))).toBe(false);
    expect(outBytes.includes(Buffer.from('ExamplePhone'))).toBe(false);
    expect(outBytes.includes(Buffer.from('ExampleModel'))).toBe(false);
    expect(outBytes.includes(Buffer.from('37.7749'))).toBe(false);
    expect(outBytes.includes(Buffer.from('Private GPS Note'))).toBe(false);
    expect(outBytes.includes(Buffer.from('SecretVideoHandler'))).toBe(false);
    const probed = probeAllTags(dst);
    expect(probed.format?.tags?.location).toBeUndefined();
    expect(probed.format?.tags?.artist).toBeUndefined();
    expect(probed.format?.tags?.comment).toBeUndefined();
    expect(probed.chapters || []).toEqual([]);
    if (process.platform !== 'win32') {
      expect((await stat(dst)).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(src)).toEqual(originalBytes);
  });

  it('strips RIFF INFO tags from WAV audio into a 0o600 copy while leaving original untouched', async () => {
    const src = join(dir, 'tagged.wav');
    const dst = join(dir, 'stripped.wav');
    execFileSync(ffmpeg, [
      '-v', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4',
      '-c:a', 'pcm_s16le',
      '-metadata', 'artist=Studio Secret',
      '-metadata', 'title=Private Track',
      '-metadata', 'comment=Sensitive RIFF Comment',
      '-y', src,
    ]);
    const originalBytes = await readFile(src);
    expect(originalBytes.includes(Buffer.from('Studio Secret'))).toBe(true);
    expect(originalBytes.includes(Buffer.from('Sensitive RIFF Comment'))).toBe(true);

    await stripMediaContainerMetadata(src, dst, { kind: 'audio' });

    const outBytes = await readFile(dst);
    expect(outBytes.includes(Buffer.from('Studio Secret'))).toBe(false);
    expect(outBytes.includes(Buffer.from('Private Track'))).toBe(false);
    expect(outBytes.includes(Buffer.from('Sensitive RIFF Comment'))).toBe(false);
    const probed = probeAllTags(dst);
    expect(probed.format?.tags?.artist).toBeUndefined();
    expect(probed.format?.tags?.title).toBeUndefined();
    expect(probed.format?.tags?.comment).toBeUndefined();
    if (process.platform !== 'win32') {
      expect((await stat(dst)).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(src)).toEqual(originalBytes);
  });

  it('leaves an attached cover picture and its EXIF out of the copy', async () => {
    const cover = join(dir, 'cover.jpg');
    const src = join(dir, 'with-cover.mp4');
    const dst = join(dir, 'without-cover.mp4');
    await writeFile(cover, await sharp({ create: { width: 16, height: 16, channels: 3, background: '#224466' } })
      .withExif({ IFD0: { Make: 'CoverCamera' } }).jpeg().toBuffer());
    execFileSync(ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.3:r=10', '-i', cover,
      '-map', '0:v', '-map', '1:v', '-c:v:0', 'libx264', '-c:v:1', 'copy', '-disposition:v:1', 'attached_pic', '-y', src,
    ]);
    expect((await readFile(src)).includes('CoverCamera')).toBe(true);

    await stripMediaContainerMetadata(src, dst);

    expect((await readFile(dst)).includes('CoverCamera')).toBe(false);
    expect(probeAllTags(dst).streams).toHaveLength(1);
  });

  it('a re-encode carrying STRIP_METADATA_ARGS drops location and title tags and matches the unstripped encode otherwise', async () => {
    const plain = join(dir, 'encode-plain.mp4');
    const src = join(dir, 'encode-tagged.mp4');
    execFileSync(ffmpeg, [
      '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.5:r=10',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-metadata', 'location=+37.7749-122.4194/',
      '-metadata', 'title=Secret Title',
      '-y', plain,
    ]);
    // Rotation is an input option here, so it is applied by a stream copy into the tagged source.
    execFileSync(ffmpeg, ['-v', 'error', '-display_rotation', '90', '-i', plain, '-c', 'copy', '-y', src]);
    const encodeWith = (out, extra) => execFileSync(ffmpeg, [
      '-v', 'error', '-i', src,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...BT709_CONTAINER_ARGS, ...extra,
      '-y', out,
    ]);
    const stripped = join(dir, 'encode-stripped.mp4');
    const unstripped = join(dir, 'encode-unstripped.mp4');
    encodeWith(stripped, STRIP_METADATA_ARGS);
    encodeWith(unstripped, []);

    const bytes = await readFile(stripped);
    expect(bytes.includes(Buffer.from('Secret Title'))).toBe(false);
    expect(bytes.includes(Buffer.from('37.7749'))).toBe(false);
    expect((await readFile(unstripped)).includes(Buffer.from('Secret Title'))).toBe(true);

    const summary = (file) => {
      const probed = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], { encoding: 'utf8' }));
      const video = probed.streams.find((st) => st.codec_type === 'video');
      return {
        tags: probed.format.tags?.title ?? probed.format.tags?.location ?? null,
        color: [video.color_primaries, video.color_transfer, video.color_space],
        rotation: video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? null,
        size: [video.width, video.height],
        duration: Number(probed.format.duration),
      };
    };
    const kept = summary(stripped);
    const reference = summary(unstripped);
    expect(kept.tags).toBeNull();
    expect(reference.tags).not.toBeNull();
    expect(kept).toEqual({ ...reference, tags: null });
    expect(kept.color[2]).toBe('bt709');
  });

  it('fails closed with ServerError on corrupt/unremuxable input and leaves no output file', async () => {
    const bad = join(dir, 'corrupt.mp4');
    const dst = join(dir, 'corrupt-out.mp4');
    await writeFile(bad, Buffer.from('not a real media container'));
    await expect(stripMediaContainerMetadata(bad, dst, { kind: 'video' })).rejects.toMatchObject({
      status: 500,
      code: 'MEDIA_METADATA_STRIP_FAILED',
    });
    await expect(stat(dst)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe.skipIf(!ffmpeg || !ffprobe)('withoutLocationTag', () => {
  const make = (name, tag) => {
    const path = join(dir, name);
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=0.4:r=10', '-c:v', 'libx264', '-metadata', tag, '-y', path]);
    return path;
  };

  it('copies a clip with a location, and returns any other file as it is', async () => {
    const located = make('located.mp4', 'location=+12.3456-045.6789/');
    const before = await readFile(located);
    const out = join(dir, 'located-shared.mp4');
    expect(await withoutLocationTag(located, out)).toBe(out);
    expect(probeAllTags(located).format.tags).toHaveProperty('location');
    expect(probeAllTags(out).format.tags ?? {}).not.toHaveProperty('location');
    expect((await readFile(located)).equals(before)).toBe(true);

    const plain = make('plain.mp4', 'title=Example');
    expect(await withoutLocationTag(plain, join(dir, 'unused.mp4'))).toBe(plain);
  });

  it('finds each spot where a phone or editor writes the place, and copies picture, sound, length and rotation unchanged', async () => {
    const place = '+12.3456-045.6789/', plain = join(dir, 'phone-plain.mov'), rotated = ['-v', 'error', '-display_rotation', '90', '-i', plain, '-c', 'copy'];
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x32:r=10', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', plain]);
    const xyzAtom = join(dir, 'phone-xyz.mov'), appleKey = join(dir, 'phone-key.mov'), xmpPacket = join(dir, 'phone-xmp.mov');
    execFileSync(ffmpeg, [...rotated, '-metadata', `location=${place}`, '-y', xyzAtom]);
    execFileSync(ffmpeg, [...rotated, '-movflags', 'use_metadata_tags', '-metadata', `com.apple.quicktime.location.ISO6709=${place}`, '-y', appleKey]);
    execFileSync(ffmpeg, [...rotated, '-y', xmpPacket]);
    const xmp = Buffer.concat([Buffer.from('BE7ACFCB97A942E89C71999491E3AFAC', 'hex'), Buffer.from('<x:xmpmeta xmlns:x="adobe:ns:meta/" exif:GPSLatitude="12.3456N"/>')]);
    const header = Buffer.alloc(8); header.writeUInt32BE(xmp.length + 8); header.write('uuid', 4);
    await appendFile(xmpPacket, Buffer.concat([header, xmp]));

    const contents = (file) => {
      const { streams, format } = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], { encoding: 'utf8' }));
      return { duration: format.duration, rotation: streams[0].side_data_list?.map((d) => d.rotation), color: streams[0].color_space, codecs: streams.map((st) => st.codec_name),
        packets: execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-map', '0', '-c', 'copy', '-f', 'streamhash', '-'], { encoding: 'utf8' }) };
    };
    for (const source of [xyzAtom, appleKey, xmpPacket]) {
      const out = source.replace('.mov', '-clean.mov');
      expect((await readFile(source)).includes('12.3456'), source).toBe(true);
      expect(await withoutLocationTag(source, out), source).toBe(out);
      expect((await readFile(out)).includes('12.3456'), source).toBe(false);
      expect(contents(out)).toEqual(contents(source));
      expect(contents(out).rotation).toEqual([90]);
    }
  });

  it('refuses a file it cannot read instead of passing it on', async () => {
    const broken = join(dir, 'broken.mp4');
    await writeFile(broken, 'not a video');
    await expect(withoutLocationTag(broken, join(dir, 'broken-shared.mp4'))).rejects.toMatchObject({ code: 'MEDIA_METADATA_STRIP_FAILED' });
  });
});

describe.skipIf(!ffmpeg || !ffprobe)('attached cover pictures and location', () => {
  const EXIF_MARKER = 'CoverCamera';
  const VIDEO = ['-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.3:r=10'];
  const AUDIO = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3'];
  const encode = (args, out) => execFileSync(ffmpeg, ['-v', 'error', ...args, '-y', out]);
  const streamsOf = (file) => JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_streams', '-of', 'json', file], { encoding: 'utf8' })).streams;
  const isCover = (stream) => stream.disposition.attached_pic === 1;
  let cover;

  beforeAll(async () => {
    cover = join(dir, 'cover-exif.jpg');
    await writeFile(cover, await sharp({ create: { width: 16, height: 16, channels: 3, background: '#224466' } })
      .withExif({ IFD0: { Make: EXIF_MARKER }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '37/1 46/1 30/1' } }).jpeg().toBuffer());
  });

  // Both helpers must hand over a copy that kept the picture and sound and lost only the cover.
  const expectCoverStripped = async (src, kind) => {
    const kept = streamsOf(src).filter((stream) => !isCover(stream)).map((stream) => stream.codec_name);
    expect(streamsOf(src).some(isCover)).toBe(true);
    expect(await mediaNamesLocation(src)).toBe(true);

    const shared = src.replace('cover-', 'shared-'), stored = src.replace('cover-', 'stored-');
    expect(await withoutLocationTag(src, shared, { kind })).toBe(shared);
    expect(await withoutStoredLocation(src, stored, { kind })).toEqual({ path: stored, checked: true });
    for (const out of [shared, stored]) {
      expect((await readFile(out)).includes(EXIF_MARKER)).toBe(false);
      expect(streamsOf(out).map((stream) => stream.codec_name)).toEqual(kept);
      expect(await mediaNamesLocation(out)).toBe(false);
    }
  };

  it.each([
    ['mp4', 'video', VIDEO, ['-c:v:0', 'libx264', '-pix_fmt:v:0', 'yuv420p', '-c:v:1', 'copy', '-disposition:v:1', 'attached_pic']],
    ['m4a', 'audio', AUDIO, ['-c:a', 'aac', '-c:v', 'copy', '-disposition:v', 'attached_pic']],
    ['mp3', 'audio', AUDIO, ['-c:a', 'libmp3lame', '-c:v', 'copy', '-disposition:v', 'attached_pic']],
    ['flac', 'audio', AUDIO, ['-c:a', 'flac', '-c:v', 'copy', '-disposition:v', 'attached_pic']],
  ])('strips a cover with EXIF from an %s file without a location tag', async (ext, kind, input, codecs) => {
    const src = join(dir, `cover-song.${ext}`);
    encode([...input, '-i', cover, '-map', '0', '-map', '1', ...codecs], src);
    expect((await readFile(src)).includes(EXIF_MARKER)).toBe(true);
    await expectCoverStripped(src, kind);
  });

  it('strips a cover that an ogg file holds as a base64 picture tag', async () => {
    const u32 = (value) => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; };
    const mime = Buffer.from('image/jpeg'), jpeg = await readFile(cover);
    // FLAC picture block: front cover, type, no description, 16x16 at 24 bits, no palette, data.
    const picture = Buffer.concat([u32(3), u32(mime.length), mime, u32(0), u32(16), u32(16), u32(24), u32(0), u32(jpeg.length), jpeg]);
    const src = join(dir, 'cover-song.ogg');
    encode([...AUDIO, '-c:a', 'libopus', '-metadata', `METADATA_BLOCK_PICTURE=${picture.toString('base64')}`], src);
    await expectCoverStripped(src, 'audio');
    expect((await readFile(src.replace('cover-', 'stored-'))).includes('METADATA_BLOCK_PICTURE')).toBe(false);
  });

  it.each([['mp4', 'video', VIDEO], ['mp3', 'audio', AUDIO]])('returns a plain %s file as it is', async (ext, kind, input) => {
    const src = join(dir, `plain-song.${ext}`), unused = join(dir, `unused-song.${ext}`);
    encode(input, src);
    expect(await mediaNamesLocation(src)).toBe(false);
    expect(await withoutLocationTag(src, unused, { kind })).toBe(src);
    expect(await withoutStoredLocation(src, unused, { kind })).toEqual({ path: src, checked: true });
  });
});
