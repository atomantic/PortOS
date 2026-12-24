import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { decodeAudioToPcm } from '../../lib/audioBeatDsp.js';
import { PATHS } from '../../lib/paths.js';
import { MAX_VIDEO_SCENE_CUTS } from '../../lib/video/videoSceneCuts.js';
import { inspectMusicVideoReference, referenceTimeline } from './referenceBreakdown.js';

vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-mv-reference-'),
}));
afterAll(cleanupTempDataRoots);

describe('reference timeline', () => {
  const record = (status, timestampsSec, audioStatus = 'reliable_grid') => ({
    media: { durationSec: 200 },
    cuts: { status, timestampsSec, count: timestampsSec?.length },
    audio: { status: audioStatus, beats: [2.05, 3.88, 12] },
  });

  it('keeps an inconclusive cut scan distinct from a clip with no detected cuts', () => {
    expect(referenceTimeline(record('failed', null)).segments).toEqual([]);
    expect(referenceTimeline(record('none', [])).segments).toEqual([{ startSec: 0, endSec: 200, beatOffsetMs: null }]);
  });

  it('aligns detected cuts only to a reliable and nearby beat', () => {
    const expected = [
      { startSec: 0, endSec: 2, beatOffsetMs: null },
      { startSec: 2, endSec: 4, beatOffsetMs: 50 },
      { startSec: 4, endSec: 200, beatOffsetMs: -120 },
    ];
    expect(referenceTimeline(record('detected', [2, 4])).segments).toEqual(expected);
    expect(referenceTimeline(record('detected', [2, 4], 'unreliable_grid')).segments).toEqual(
      expected.map(row => ({ ...row, beatOffsetMs: null })),
    );
  });

  it('does not claim the tail is one shot at the detector limit', () => {
    const cuts = Array.from({ length: MAX_VIDEO_SCENE_CUTS }, (_, i) => i + 1);
    const result = referenceTimeline(record('detected', cuts));
    expect(result.cutLimitReached).toBe(true);
    expect(result.segments.at(-1).endSec).toBe(MAX_VIDEO_SCENE_CUTS);
  });
});

const hasFfmpeg = ['ffmpeg', 'ffprobe'].every((bin) => spawnSync(bin, ['-version']).status === 0);

describe.skipIf(!hasFfmpeg)('local gallery reference analysis', () => {
  it('finds a short insert and supplies playable audio evidence without changing the source', async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    const file = join(PATHS.videos, 'short-insert.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:s=160x90:d=2:r=25',
      '-f', 'lavfi', '-i', 'color=white:s=160x90:d=0.32:r=25',
      '-f', 'lavfi', '-i', 'color=blue:s=160x90:d=2:r=25',
      '-f', 'lavfi', '-i', "aevalsrc=0.5*if(between(t\\,2\\,2.32)\\,sin(2*PI*880*t)\\,0):s=24000:d=4.32",
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1[v]',
      '-map', '[v]', '-map', '3:a', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file,
    ]);
    const before = readFileSync(file);
    const result = await inspectMusicVideoReference('short-insert.mp4');
    expect(result.cutStatus).toBe('detected');
    expect(result.segments).toContainEqual({ startSec: 2, endSec: 2.32, beatOffsetMs: null });
    expect(result.contactSheet.url).toMatch(/^\/data\/video-thumbnails\/reference-analysis-/);
    expect(result.audioPreviews.status).toBe('ready');
    expect(result.audioPreviews.clips[0].startSec).toBeCloseTo(2, 1);
    expect(Math.abs(result.audioPreviews.clips[0].endSec - 2.32)).toBeLessThan(0.08);
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(PATHS.videos);
  }, 30_000);

  it('keeps a delayed audio stream on the picture clock when measuring beats', async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    const file = join(PATHS.videos, 'delayed.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=blue:s=160x90:d=3:r=25',
      '-itsoffset', '1', '-f', 'lavfi', '-i', 'sine=f=440:d=1:r=24000',
      '-map', '0:v', '-map', '1:a', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file,
    ]);
    const pcm = await decodeAudioToPcm(file, { inputFormat: 'mov', sampleRate: 48000, alignToInputTimeline: true });
    expect(pcm.samples.subarray(0, 38_400).every((x) => Math.abs(x) < 0.001)).toBe(true);
    expect(pcm.samples.subarray(52_800, 57_600).some((x) => Math.abs(x) > 0.02)).toBe(true);
  });

  it('rejects a renamed playlist and a gallery symlink before analysis', async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    const file = join(PATHS.videos, 'renamed.mp4');
    writeFileSync(file, '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nhttp://127.0.0.1:1/never\n');
    await expect(inspectMusicVideoReference('renamed.mp4')).rejects.toMatchObject({ status: 422 });
    if (process.platform === 'win32') return;
    symlinkSync(file, join(PATHS.videos, 'linked.mp4'));
    await expect(inspectMusicVideoReference('linked.mp4')).rejects.toMatchObject({ status: 404 });
  });
});
