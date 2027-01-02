import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

// Real files under a temp data root: the trim writes a new clip and a history
// row, and the install's data/ is the developer's live gallery.
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-trim-') }));
// clipRefinement.js reads the PATHS leaf directly.
vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-trim-') }));
afterAll(cleanupTempDataRoots);
vi.mock('../instanceIdentity.js', async (importOriginal) => ({ ...(await importOriginal()), getInstanceId: async () => 'local-inst' }));

// Failure injection: the encode can fail after writing a partial file, and the history save can fail after the thumbnail exists.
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
    probeFrameCount: async (path) => {
      if (faults.missingFfmpeg) return null;
      return actual.probeFrameCount(path);
    },
    trimVideoFromFrame: async (src, out, opts) => {
      if (faults.missingFfmpeg) {
        return { ok: false, reason: 'ffmpeg is not installed. Install it in Settings → Software, then try again.', code: 'FFMPEG_MISSING', status: 503 };
      }
      if (faults.missingCodec) {
        return { ok: false, reason: 'ffmpeg build does not support required encoder: libx264', code: 'FFMPEG_CODEC_MISSING', status: 503 };
      }
      if (!faults.encode) return actual.trimVideoFromFrame(src, out, opts);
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

const { trimHistoryItem } = await import('./trim.js');
const { refinementSource } = await import('./clipRefinement.js');
const { loadHistory, mutateVideoHistory } = await import('./history.js');
const { PATHS } = await import('../../lib/fileUtils.js');
const { probeFrameCount } = await import('../../lib/ffmpeg.js');

const SOURCE_ID = '22222222-2222-4222-8222-222222222222';
const listFiles = (dir) => (existsSync(dir) ? readdirSync(dir).sort() : []);

describe.skipIf(!hasFfmpeg)('trimHistoryItem (real ffmpeg)', () => {
  beforeEach(async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    // 2 s at 24 fps = 48 frames.
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=24:duration=2',
      '-pix_fmt', 'yuv420p', join(PATHS.videos, `${SOURCE_ID}.mp4`)]);
    writeFileSync(join(PATHS.data, 'video-history.json'), '[]');
    await mutateVideoHistory(() => [{
      id: SOURCE_ID, filename: `${SOURCE_ID}.mp4`, prompt: 'a lighthouse', modelId: 'ltx23_distilled_q4',
      width: 64, height: 64, numFrames: 48, fps: 24, posterSec: 0.2, renderMs: 90000,
    }]);
  });

  // Uniquely catches a trim that edits the source in place, keeps the wrong
  // frames, or leaves the new clip out of the gallery.
  it('writes a new gallery clip from the chosen frame and leaves the source intact', async () => {
    const entry = await trimHistoryItem(SOURCE_ID, { startSec: 0.5 });
    expect(entry).toMatchObject({
      trimmedFrom: SOURCE_ID, trimStartFrame: 12, trimStartSec: 0.5, numFrames: 36, fps: 24, prompt: 'a lighthouse',
    });
    expect(entry.id).not.toBe(SOURCE_ID);
    expect(entry.posterSec).toBeUndefined();
    expect(await probeFrameCount(join(PATHS.videos, entry.filename))).toBe(36);
    expect(await probeFrameCount(join(PATHS.videos, `${SOURCE_ID}.mp4`))).toBe(48);
    const history = await loadHistory();
    expect(history.map((h) => h.id)).toEqual([entry.id, SOURCE_ID]);
  });

  // Uniquely catches a trim that keeps the source's saved length, which the library card and Edit clip read.
  it('saves the new file length on the row and in the Edit clip source', async () => {
    await mutateVideoHistory((h) => [{ ...h[0], duration: 2, durationSec: 2 }]);
    const entry = await trimHistoryItem(SOURCE_ID, { endSec: 0.5 });
    expect(entry.durationSec).toBeCloseTo(0.5, 2);
    expect(entry.duration).toBe(entry.durationSec);
    expect((await refinementSource(entry)).durationSec).toBe(entry.durationSec);
  });

  // Uniquely catches a derived clip that inherits a peer source row's origin and
  // machine-local supplier, which would make the peer its owner here.
  it('stamps a trim of a peer-supplied clip with the local origin and no supplier', async () => {
    await mutateVideoHistory((h) => { Object.assign(h[0], { originInstanceId: 'peer-o', suppliedByInstanceId: 'peer-o' }); return h; }, { stampOrigin: false });
    const entry = await trimHistoryItem(SOURCE_ID, { startSec: 0.5 });
    const stored = (await loadHistory()).find((h) => h.id === entry.id);
    expect(stored.originInstanceId).toBe('local-inst');
    expect(stored).not.toHaveProperty('suppliedByInstanceId');
  });

  // Uniquely catches an end cut that keeps the wrong frames or drops the start.
  it('keeps only a middle range when both start and end are given', async () => {
    const entry = await trimHistoryItem(SOURCE_ID, { startSec: 0.5, endSec: 1.5 });
    expect(entry).toMatchObject({ trimStartFrame: 12, trimEndFrame: 36, trimEndSec: 1.5, numFrames: 24 });
    expect(await probeFrameCount(join(PATHS.videos, entry.filename))).toBe(24);
    const tail = await trimHistoryItem(SOURCE_ID, { endSec: 1 });
    expect(tail).toMatchObject({ trimStartFrame: 0, trimEndFrame: 24, numFrames: 24 });
  });

  it('keeps a shot window when just one edge snaps to a file boundary at the source fps', async () => {
    const prefix = await trimHistoryItem(SOURCE_ID, { startSec: 0.01, endSec: 1.25 });
    expect(prefix).toMatchObject({ trimStartFrame: 0, trimEndFrame: 30, numFrames: 30 });
    const suffix = await trimHistoryItem(SOURCE_ID, { startSec: 0.75, endSec: 1.99 });
    expect(suffix).toMatchObject({ trimStartFrame: 18, trimEndFrame: 48, numFrames: 30 });
  });

  it('refuses an unchanged window, an end past the clip or too close to the start, writing nothing', async () => {
    await expect(trimHistoryItem(SOURCE_ID, { startSec: 0.01, endSec: 1.99 })).rejects.toMatchObject({ code: 'TRIM_AT_END' });
    await expect(trimHistoryItem(SOURCE_ID, { startSec: 0.5, endSec: 2.5 })).rejects.toMatchObject({ code: 'TRIM_AT_END' });
    await expect(trimHistoryItem(SOURCE_ID, { endSec: 2 })).rejects.toMatchObject({ code: 'TRIM_AT_END' });
    await expect(trimHistoryItem(SOURCE_ID, { startSec: 0.5, endSec: 0.52 })).rejects.toMatchObject({ code: 'TRIM_TOO_SHORT' });
    expect((await loadHistory()).map((h) => h.id)).toEqual([SOURCE_ID]);
  });

  it('refuses a start at the first frame or past the end, writing nothing', async () => {
    await expect(trimHistoryItem(SOURCE_ID, { startSec: 0.01 })).rejects.toMatchObject({ code: 'TRIM_AT_START' });
    await expect(trimHistoryItem(SOURCE_ID, { startSec: 1.99 })).rejects.toMatchObject({ code: 'TRIM_PAST_END' });
    expect((await loadHistory()).map((h) => h.id)).toEqual([SOURCE_ID]);
  });

  // Uniquely catches a failed encode that leaves its partial clip on disk.
  it('leaves no clip, thumbnail or gallery row after a failed encode', async () => {
    const videosBefore = listFiles(PATHS.videos);
    const thumbsBefore = listFiles(PATHS.videoThumbnails);
    faults.encode = true;
    try {
      await expect(trimHistoryItem(SOURCE_ID, { startSec: 0.5 })).rejects.toMatchObject({ status: 500, code: 'FFMPEG_FAILED' });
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
      await expect(trimHistoryItem(SOURCE_ID, { startSec: 0.5 })).rejects.toThrow('simulated save failure');
    } finally {
      faults.save = false;
    }
    expect(listFiles(PATHS.videos)).toEqual(videosBefore);
    expect(listFiles(PATHS.videoThumbnails)).toEqual(thumbsBefore);
    expect((await loadHistory()).map((h) => h.id)).toEqual([SOURCE_ID]);
  });

  it('returns 503 FFMPEG_MISSING when ffmpeg is absent, including for uploads without recorded fps', async () => {
    faults.missingFfmpeg = true;
    try {
      await expect(trimHistoryItem(SOURCE_ID, { startSec: 0.5 }))
        .rejects.toMatchObject({ status: 503, code: 'FFMPEG_MISSING' });
      await mutateVideoHistory((h) => [{ ...h[0], fps: undefined }]);
      await expect(trimHistoryItem(SOURCE_ID, { startSec: 0.5 }))
        .rejects.toMatchObject({ status: 503, code: 'FFMPEG_MISSING' });
    } finally {
      faults.missingFfmpeg = false;
    }
  });

  it('returns 503 FFMPEG_CODEC_MISSING when ffmpeg lacks libx264', async () => {
    faults.missingCodec = true;
    try {
      await expect(trimHistoryItem(SOURCE_ID, { startSec: 0.5 }))
        .rejects.toMatchObject({ status: 503, code: 'FFMPEG_CODEC_MISSING' });
    } finally {
      faults.missingCodec = false;
    }
  });
});
