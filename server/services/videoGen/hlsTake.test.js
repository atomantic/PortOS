import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { findFfmpeg, probeVideoDuration, runFfmpegProcess } from '../../lib/ffmpeg.js';
import { saveHlsTake } from './hlsTake.js';

const bin = await findFfmpeg();
const root = 'https://cdn.example.com/takes/1/';
let dir;

describe.skipIf(!bin)('saveHlsTake', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'portos-hls-fixture-'));
    const made = await runFfmpegProcess({ bin, timeoutMs: 30_000, args: [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x36:rate=10:duration=4', '-c:v', 'libx264', '-g', '10',
      '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0', join(dir, 'video.m3u8'),
    ] });
    expect(made.ok).toBe(true);
    await writeFile(join(dir, 'master.m3u8'), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=64x36\nvideo.m3u8?token=a%2Fb\n');
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const readFixture = (url) => {
    expect(url.startsWith(root)).toBe(true);
    return readFile(join(dir, new URL(url).pathname.split('/').at(-1)));
  };
  const save = (read, url = `${root}master.m3u8`) => saveHlsTake({ url, read, bin, outPath: join(dir, 'take.mp4'), timeoutMs: 30_000 });

  it('reads each file the playlist names once and saves the whole take', async () => {
    const read = vi.fn(readFixture);
    expect(await save(read)).toMatchObject({ ok: true });
    expect(await probeVideoDuration(join(dir, 'take.mp4'))).toBeCloseTo(4, 1);
    const segments = (await readdir(dir)).filter((name) => name.endsWith('.ts'));
    expect(segments.length).toBeGreaterThan(1);
    expect(read.mock.calls.map(([url]) => url)).toEqual([`${root}master.m3u8`, `${root}video.m3u8?token=a%2Fb`, ...segments.sort().map((name) => root + name)]);
  });

  it('fails rather than save a take with a segment missing', async () => {
    await expect(save(async (url) => {
      if (url.endsWith('video1.ts')) throw new Error('download failed: HTTP 404');
      return readFixture(url);
    })).rejects.toThrow('HTTP 404');
  });

  it('opens nothing but HTTPS files', async () => {
    await expect(save(async () => Buffer.from('#EXTM3U\n#EXTINF:1,\nfile:///etc/hosts\n'))).rejects.toThrow('not served over HTTPS');
  });
});
