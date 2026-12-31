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
  let cover;
  const streamsOf = (filePath) => JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath], { encoding: 'utf8' })).streams;
  const flacPictureBlock = (jpeg) => {
    const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
    const mime = Buffer.from('image/jpeg');
    return Buffer.concat([u32(3), u32(mime.length), mime, u32(0), u32(16), u32(16), u32(24), u32(0), u32(jpeg.length), jpeg]);
  };
  // Each case muxes the same EXIF-tagged cover in its own container. The OGG case uses a base64 picture tag, not a stream.
  const covered = [
    { name: 'MP4 video', file: 'cover-video.mp4', kind: 'video', args: (out) => ['-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.3:r=10', '-i', 'COVER', '-map', '0:v', '-map', '1:v', '-c:v:0', 'libx264', '-pix_fmt', 'yuv420p', '-c:v:1', 'copy', '-disposition:v:1', 'attached_pic', '-y', out] },
    { name: 'M4A audio', file: 'cover-audio.m4a', kind: 'audio', args: (out) => ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-i', 'COVER', '-map', '0:a', '-map', '1:v', '-c:a', 'aac', '-c:v', 'copy', '-disposition:v', 'attached_pic', '-y', out] },
    { name: 'MP3 audio', file: 'cover-audio.mp3', kind: 'audio', args: (out) => ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-i', 'COVER', '-map', '0:a', '-map', '1:v', '-c:a', 'libmp3lame', '-c:v', 'copy', '-id3v2_version', '3', '-disposition:v', 'attached_pic', '-y', out] },
    { name: 'FLAC audio', file: 'cover-audio.flac', kind: 'audio', args: (out) => ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-i', 'COVER', '-map', '0:a', '-map', '1:v', '-c:a', 'flac', '-c:v', 'copy', '-disposition:v', 'attached_pic', '-y', out] },
  ];

  beforeAll(async () => {
    cover = join(dir, 'cover-exif.jpg');
    await writeFile(cover, await sharp({ create: { width: 16, height: 16, channels: 3, background: '#224466' } })
      .withExif({ IFD0: { Make: EXIF_MARKER }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '37/1 46/1 30/1' } }).jpeg().toBuffer());
  });

  it.each(covered)('$name with an EXIF cover and no container location names a location and is stripped of the cover', async ({ file, kind, args }) => {
    const src = join(dir, file);
    execFileSync(ffmpeg, ['-v', 'error', ...args(src).map((a) => (a === 'COVER' ? cover : a))]);
    expect((await readFile(src)).includes(EXIF_MARKER)).toBe(true);
    expect(streamsOf(src).some((st) => st.disposition?.attached_pic === 1)).toBe(true);
    expect(await mediaNamesLocation(src)).toBe(true);

    const viaTag = join(dir, `${file}.tag.${file.split('.').pop()}`);
    expect(await withoutLocationTag(src, viaTag, { kind })).toBe(viaTag);
    const viaStored = join(dir, `${file}.stored.${file.split('.').pop()}`);
    expect(await withoutStoredLocation(src, viaStored, { kind })).toEqual({ path: viaStored, checked: true });

    for (const out of [viaTag, viaStored]) {
      expect((await readFile(out)).includes(EXIF_MARKER)).toBe(false);
      expect(streamsOf(out).some((st) => st.disposition?.attached_pic === 1)).toBe(false);
      expect(streamsOf(out).map((st) => st.codec_type)).toEqual(streamsOf(src).filter((st) => st.disposition?.attached_pic !== 1).map((st) => st.codec_type));
    }
  });

  it('an OGG/Opus cover kept as a METADATA_BLOCK_PICTURE tag is stripped of the picture', async () => {
    const src = join(dir, 'cover-audio.ogg');
    const block = flacPictureBlock(await readFile(cover)).toString('base64');
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-c:a', 'libopus',
      '-metadata', `METADATA_BLOCK_PICTURE=${block}`, '-y', src]);
    expect(streamsOf(src).some((st) => st.disposition?.attached_pic === 1)).toBe(true);
    expect(await mediaNamesLocation(src)).toBe(true);

    const out = join(dir, 'cover-audio-stripped.ogg');
    expect(await withoutStoredLocation(src, out, { kind: 'audio' })).toEqual({ path: out, checked: true });
    expect(streamsOf(out).some((st) => st.disposition?.attached_pic === 1)).toBe(false);
    expect(execFileSync(ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', out], { encoding: 'utf8' })).not.toMatch(/METADATA_BLOCK_PICTURE/);
  });

  it('a plain video and a plain audio file name no location and are returned as they are', async () => {
    const plainVideo = join(dir, 'plain-video.mp4');
    const plainAudio = join(dir, 'plain-audio.mp3');
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=green:s=64x64:d=0.3:r=10', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', plainVideo]);
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-c:a', 'libmp3lame', '-y', plainAudio]);
    for (const [src, kind] of [[plainVideo, 'video'], [plainAudio, 'audio']]) {
      expect(await mediaNamesLocation(src)).toBe(false);
      expect(await withoutLocationTag(src, join(dir, 'unused-plain.out'), { kind })).toBe(src);
      expect(await withoutStoredLocation(src, join(dir, 'unused-plain.out'), { kind })).toEqual({ path: src, checked: true });
    }
  });
});
