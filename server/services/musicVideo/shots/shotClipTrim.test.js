import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../../lib/mockPathsDataRoot.js';

// Real clips under a temp data root; the project record is an in-memory copy run through the real take transform.
vi.mock('../../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-shot-trim-') }));
afterAll(cleanupTempDataRoots);
vi.mock('../../instanceIdentity.js', async (importOriginal) => ({ ...(await importOriginal()), getInstanceId: async () => 'local-inst' }));

let stored = null;
vi.mock('../requireProject.js', () => ({ requireProject: async () => structuredClone(stored) }));
vi.mock('../projects/projects.js', async () => {
  const { attachTrimmedClipTake } = await import('../takes.js');
  return {
    attachTrimmedClipTake: async (_id, sceneId, input) => {
      const outcome = attachTrimmedClipTake(stored, sceneId, input);
      stored = outcome.project;
      return { scene: outcome.scene, take: outcome.take, selected: outcome.selected };
    },
  };
});

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
})();

const { trimShotClipToSpan } = await import('./shotClipTrim.js');
const { mutateVideoHistory } = await import('../../videoGen/history.js');
const { PATHS } = await import('../../../lib/fileUtils.js');
const { probeFrameCount } = await import('../../../lib/ffmpeg.js');

const SOURCE_ID = '33333333-3333-4333-8333-333333333333';

describe.skipIf(!hasFfmpeg)('trimShotClipToSpan (real ffmpeg)', () => {
  beforeEach(async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    // 4 s at 24 fps = 96 frames.
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=24:duration=4',
      '-pix_fmt', 'yuv420p', join(PATHS.videos, `${SOURCE_ID}.mp4`)]);
    writeFileSync(join(PATHS.data, 'video-history.json'), '[]');
    await mutateVideoHistory(() => [{ id: SOURCE_ID, filename: `${SOURCE_ID}.mp4`, prompt: 'a porch light', width: 64, height: 64, numFrames: 96, fps: 24 }]);
    // A 1 s shot playing from 0.5 s into the clip.
    stored = { id: 'mv-1', scenes: [{ sceneId: 's1', videoHistoryId: SOURCE_ID, startSec: 2, endSec: 3, sectionIndex: 0, offsetFrames: 12 }] };
  });

  // Uniquely catches a trim that keeps the wrong frames or leaves the offset pointing past the cut.
  it('cuts the selected clip to the frames the shot plays and plays the copy from its first frame', async () => {
    const result = await trimShotClipToSpan('mv-1', 's1', SOURCE_ID);
    expect(result).toMatchObject({ selected: true, keptFrames: 25, totalFrames: 96 });
    expect(result.video).toMatchObject({ trimmedFrom: SOURCE_ID, trimStartFrame: 12, trimEndFrame: 37 });
    expect(await probeFrameCount(join(PATHS.videos, result.video.filename))).toBe(25);
    expect(stored.scenes[0].videoHistoryId).toBe(result.video.id);
    expect(stored.scenes[0]).not.toHaveProperty('offsetFrames');
    expect(stored.scenes[0].takes.map((take) => take.assetId)).toEqual([SOURCE_ID, result.video.id]);
    // The copy is the whole window, so a second trim has nothing to cut.
    await expect(trimShotClipToSpan('mv-1', 's1', result.video.id)).rejects.toMatchObject({ status: 422 });
  });

  it('refuses a clip that is no longer the selected one', async () => {
    stored.scenes[0].videoHistoryId = 'another-clip';
    await expect(trimShotClipToSpan('mv-1', 's1', SOURCE_ID)).rejects.toMatchObject({ status: 409, code: 'TRIM_SHOT_CHANGED' });
  });
});
