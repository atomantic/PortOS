import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

// Real files under a temp data root: the shake writes a new clip and a history row.
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-handheld-') }));
afterAll(cleanupTempDataRoots);
vi.mock('../instanceIdentity.js', async (importOriginal) => ({ ...(await importOriginal()), getInstanceId: async () => 'local-inst' }));

// Failure injection: the shake can fail after writing a partial file, and the history save can fail after the thumbnail exists.
const faults = vi.hoisted(() => ({ encode: false, save: false, missingFfmpeg: false, missingCodec: false }));
vi.mock('../../lib/ffmpeg.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    findFfmpeg: async (opts) => {
      if (faults.missingFfmpeg) return null;
      return actual.findFfmpeg(opts);
    },
    probeVideoStreamInfo: async (path) => {
      if (faults.missingFfmpeg) return { width: null, height: null, fps: null, frameCount: null };
      return actual.probeVideoStreamInfo(path);
    },
    filterVideoFrames: async (src, out, opts) => {
      if (faults.missingCodec) {
        return { ok: false, reason: 'ffmpeg build does not support required encoder: libx264', code: 'FFMPEG_CODEC_MISSING', status: 503 };
      }
      if (!faults.encode) return actual.filterVideoFrames(src, out, opts);
      writeFileSync(out, 'partial encode');
      return { ok: false, reason: 'simulated encode failure' };
    },
  };
});
vi.mock('./history.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    mutateVideoHistory: (...args) => (faults.save
      ? Promise.reject(new Error('simulated save failure'))
      : actual.mutateVideoHistory(...args)),
  };
});

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
})();

const { handheldHistoryItem } = await import('./handheld.js');
const { loadHistory, mutateVideoHistory } = await import('./history.js');
const { PATHS } = await import('../../lib/fileUtils.js');
const { probeFrameCount, probeVideoStreamInfo } = await import('../../lib/ffmpeg.js');

const SOURCE_ID = '33333333-3333-4333-8333-333333333333';
const listFiles = (dir) => (existsSync(dir) ? readdirSync(dir).sort() : []);

describe.skipIf(!hasFfmpeg)('handheldHistoryItem (real ffmpeg)', () => {
  beforeEach(async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=128x72:rate=24:duration=2',
      '-pix_fmt', 'yuv420p', join(PATHS.videos, `${SOURCE_ID}.mp4`)]);
    writeFileSync(join(PATHS.data, 'video-history.json'), '[]');
    await mutateVideoHistory(() => [{ id: SOURCE_ID, filename: `${SOURCE_ID}.mp4`, prompt: 'a hallway', width: 128, height: 72, numFrames: 48, fps: 24 }]);
  });

  // Uniquely catches a shake that edits the source, drops frames or changes the size.
  it('writes a new same-size, same-length gallery clip and leaves the source intact', async () => {
    const entry = await handheldHistoryItem(SOURCE_ID, { shake: 0.6, steps: 0.5, seed: 12 });
    expect(entry).toMatchObject({ handheldFrom: SOURCE_ID, handheld: { shake: 0.6, steps: 0.5, seed: 12 }, numFrames: 48, prompt: 'a hallway' });
    const info = await probeVideoStreamInfo(join(PATHS.videos, entry.filename));
    expect([info.width, info.height]).toEqual([128, 72]);
    expect(await probeFrameCount(join(PATHS.videos, `${SOURCE_ID}.mp4`))).toBe(48);
    expect((await loadHistory()).map((h) => h.id)).toEqual([entry.id, SOURCE_ID]);
  });

  // Uniquely catches a second shake stacking on the first instead of re-shooting the steady original.
  it('re-shoots the steady original when given a handheld take', async () => {
    const first = await handheldHistoryItem(SOURCE_ID, { shake: 0.5, steps: 0, seed: 3 });
    const second = await handheldHistoryItem(first.id, { shake: 0.2, steps: 0.8, seed: 4 });
    expect(second.handheldFrom).toBe(SOURCE_ID);
  });

  it('refuses settings that move nothing, writing nothing', async () => {
    await expect(handheldHistoryItem(SOURCE_ID, { shake: 0, steps: 0 })).rejects.toMatchObject({ code: 'HANDHELD_STILL' });
    expect((await loadHistory()).map((h) => h.id)).toEqual([SOURCE_ID]);
  });

  // Uniquely catches a failed shake that leaves its partial clip on disk.
  it('leaves no clip, thumbnail or gallery row after a failed encode', async () => {
    const videosBefore = listFiles(PATHS.videos);
    const thumbsBefore = listFiles(PATHS.videoThumbnails);
    faults.encode = true;
    try {
      await expect(handheldHistoryItem(SOURCE_ID, { shake: 0.6, steps: 0.5, seed: 12 })).rejects.toMatchObject({ status: 500, code: 'FFMPEG_FAILED' });
    } finally {
      faults.encode = false;
    }
    expect(listFiles(PATHS.videos)).toEqual(videosBefore);
    expect(listFiles(PATHS.videoThumbnails)).toEqual(thumbsBefore);
    expect((await loadHistory()).map((h) => h.id)).toEqual([SOURCE_ID]);
  });

  // Uniquely catches a failed history save that leaves the finished clip and its thumbnail behind.
  it('leaves no clip, thumbnail or gallery row after a failed save', async () => {
    const videosBefore = listFiles(PATHS.videos);
    const thumbsBefore = listFiles(PATHS.videoThumbnails);
    faults.save = true;
    try {
      await expect(handheldHistoryItem(SOURCE_ID, { shake: 0.6, steps: 0.5, seed: 12 })).rejects.toThrow('simulated save failure');
    } finally {
      faults.save = false;
    }
    expect(listFiles(PATHS.videos)).toEqual(videosBefore);
    expect(listFiles(PATHS.videoThumbnails)).toEqual(thumbsBefore);
    expect((await loadHistory()).map((h) => h.id)).toEqual([SOURCE_ID]);
  });

  it('returns 503 FFMPEG_MISSING instead of 422 SIZE_UNKNOWN when ffmpeg is absent', async () => {
    faults.missingFfmpeg = true;
    try {
      await expect(handheldHistoryItem(SOURCE_ID, { shake: 0.6, steps: 0.5, seed: 12 }))
        .rejects.toMatchObject({ status: 503, code: 'FFMPEG_MISSING' });
    } finally {
      faults.missingFfmpeg = false;
    }
  });

  it('returns 503 FFMPEG_CODEC_MISSING when ffmpeg lacks libx264', async () => {
    faults.missingCodec = true;
    try {
      await expect(handheldHistoryItem(SOURCE_ID, { shake: 0.6, steps: 0.5, seed: 12 }))
        .rejects.toMatchObject({ status: 503, code: 'FFMPEG_CODEC_MISSING' });
    } finally {
      faults.missingCodec = false;
    }
  });
});
