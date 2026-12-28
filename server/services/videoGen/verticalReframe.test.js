import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

// Real files under a temp data root: the vertical copy writes a new clip and a history row.
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-vertical-') }));
afterAll(cleanupTempDataRoots);
vi.mock('../instanceIdentity.js', async (importOriginal) => ({ ...(await importOriginal()), getInstanceId: async () => 'local-inst' }));

// Failure injection: the encode can fail after writing a partial file, the history save can fail after the
// thumbnail exists, and the probe can report a clip with no readable size.
const faults = vi.hoisted(() => ({ encode: false, save: false, unreadableSize: false, missingFfmpeg: false, missingCodec: false }));
vi.mock('../../lib/ffmpeg.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    findFfmpeg: async (opts) => {
      if (faults.missingFfmpeg) return null;
      return actual.findFfmpeg(opts);
    },
    filterVideoFrames: async (src, out, opts) => {
      if (faults.missingCodec) {
        return { ok: false, reason: 'ffmpeg build does not support required encoder: libx264', code: 'FFMPEG_CODEC_MISSING', status: 503 };
      }
      if (!faults.encode) return actual.filterVideoFrames(src, out, opts);
      writeFileSync(out, 'partial encode');
      return { ok: false, reason: 'simulated encode failure' };
    },
    probeVideoStreamInfo: async (path) => (faults.unreadableSize || faults.missingFfmpeg
      ? { width: 0, height: 0 }
      : actual.probeVideoStreamInfo(path)),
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

const { verticalReframeHistoryItem } = await import('./verticalReframe.js');
const { loadHistory, mutateVideoHistory } = await import('./history.js');
const { PATHS } = await import('../../lib/fileUtils.js');
const { probeFrameCount, probeVideoStreamInfo } = await import('../../lib/ffmpeg.js');

const SOURCE_ID = '44444444-4444-4444-8444-444444444444';
const TALL_ID = '55555555-5555-4555-8555-555555555555';
const listFiles = (dir) => (existsSync(dir) ? readdirSync(dir).sort() : []);

describe.skipIf(!hasFfmpeg)('verticalReframeHistoryItem (real ffmpeg)', () => {
  beforeEach(async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    // A 16:9 landscape clip (2 s at 24 fps) and a clip already as tall as 9:16.
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x36:rate=24:duration=2',
      '-pix_fmt', 'yuv420p', join(PATHS.videos, `${SOURCE_ID}.mp4`)]);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=36x64:rate=24:duration=2',
      '-pix_fmt', 'yuv420p', join(PATHS.videos, `${TALL_ID}.mp4`)]);
    writeFileSync(join(PATHS.data, 'video-history.json'), '[]');
    await mutateVideoHistory(() => [
      { id: SOURCE_ID, filename: `${SOURCE_ID}.mp4`, prompt: 'a harbor', width: 64, height: 36, numFrames: 48, fps: 24 },
      { id: TALL_ID, filename: `${TALL_ID}.mp4`, prompt: 'a tower', width: 36, height: 64, numFrames: 48, fps: 24 },
    ]);
  });

  // Uniquely catches a copy that is cut from the source, re-sized wrongly, or that alters the source row.
  it('writes a tall 720-wide copy beside the unchanged landscape source', async () => {
    const entry = await verticalReframeHistoryItem(SOURCE_ID, '9:16');
    expect(entry).toMatchObject({ verticalFrom: SOURCE_ID, width: 720, height: 1280, numFrames: 48, vertical: { ratio: '9:16', fill: 'blur' } });
    expect(entry.id).not.toBe(SOURCE_ID);
    const info = await probeVideoStreamInfo(join(PATHS.videos, entry.filename));
    expect([info.width, info.height]).toEqual([720, 1280]);
    expect(await probeFrameCount(join(PATHS.videos, `${SOURCE_ID}.mp4`))).toBe(48);
    const history = await loadHistory();
    expect(history.map((h) => h.id)).toEqual([entry.id, SOURCE_ID, TALL_ID]);
    expect(history.find((h) => h.id === SOURCE_ID)).toMatchObject({ width: 64, height: 36 });
  });

  // Uniquely catches a clip with no readable size being re-framed on a guessed canvas.
  it('refuses a clip whose size cannot be read, writing nothing', async () => {
    const videosBefore = listFiles(PATHS.videos);
    faults.unreadableSize = true;
    try {
      await expect(verticalReframeHistoryItem(SOURCE_ID, '9:16')).rejects.toMatchObject({ status: 422, code: 'SIZE_UNKNOWN' });
    } finally {
      faults.unreadableSize = false;
    }
    expect(listFiles(PATHS.videos)).toEqual(videosBefore);
    expect((await loadHistory()).map((h) => h.id)).toEqual([SOURCE_ID, TALL_ID]);
  });

  // Uniquely catches a clip that is already tall enough being re-encoded with nothing to fill.
  it('refuses a clip that is already as tall as the ratio, writing nothing', async () => {
    const videosBefore = listFiles(PATHS.videos);
    await expect(verticalReframeHistoryItem(TALL_ID, '9:16')).rejects.toMatchObject({ status: 400, code: 'ALREADY_VERTICAL' });
    expect(listFiles(PATHS.videos)).toEqual(videosBefore);
  });

  // Uniquely catches a failed encode that leaves its partial copy on disk.
  it('leaves no clip, thumbnail or gallery row after a failed encode', async () => {
    const videosBefore = listFiles(PATHS.videos);
    const thumbsBefore = listFiles(PATHS.videoThumbnails);
    faults.encode = true;
    try {
      await expect(verticalReframeHistoryItem(SOURCE_ID, '9:16')).rejects.toMatchObject({ status: 500, code: 'FFMPEG_FAILED' });
    } finally {
      faults.encode = false;
    }
    expect(listFiles(PATHS.videos)).toEqual(videosBefore);
    expect(listFiles(PATHS.videoThumbnails)).toEqual(thumbsBefore);
    expect((await loadHistory()).map((h) => h.id)).toEqual([SOURCE_ID, TALL_ID]);
  });

  // Uniquely catches a failed history save that leaves the finished copy and its thumbnail behind.
  it('leaves no clip, thumbnail or gallery row after a failed save', async () => {
    const videosBefore = listFiles(PATHS.videos);
    const thumbsBefore = listFiles(PATHS.videoThumbnails);
    faults.save = true;
    try {
      await expect(verticalReframeHistoryItem(SOURCE_ID, '9:16')).rejects.toThrow('simulated save failure');
    } finally {
      faults.save = false;
    }
    expect(listFiles(PATHS.videos)).toEqual(videosBefore);
    expect(listFiles(PATHS.videoThumbnails)).toEqual(thumbsBefore);
    expect((await loadHistory()).map((h) => h.id)).toEqual([SOURCE_ID, TALL_ID]);
  });

  it('returns 503 FFMPEG_MISSING instead of 422 SIZE_UNKNOWN when ffmpeg is absent', async () => {
    faults.missingFfmpeg = true;
    try {
      await expect(verticalReframeHistoryItem(SOURCE_ID, '9:16'))
        .rejects.toMatchObject({ status: 503, code: 'FFMPEG_MISSING' });
    } finally {
      faults.missingFfmpeg = false;
    }
  });

  it('returns 503 FFMPEG_CODEC_MISSING when ffmpeg lacks libx264', async () => {
    faults.missingCodec = true;
    try {
      await expect(verticalReframeHistoryItem(SOURCE_ID, '9:16'))
        .rejects.toMatchObject({ status: 503, code: 'FFMPEG_CODEC_MISSING' });
    } finally {
      faults.missingCodec = false;
    }
  });
});
