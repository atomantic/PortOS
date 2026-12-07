import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findFfmpeg, findFfprobe, stripMediaContainerMetadata } from './ffmpeg.js';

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
