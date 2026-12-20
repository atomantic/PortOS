/**
 * A Film cut's look on a real Video Timeline render (#24565): real ffmpeg
 * encodes the timeline and real Chrome runs the footage film-look pass, so the
 * graded MP4's frame must differ from the same timeline rendered without the
 * look. The stubbed suite (local.filmLook.test.js) covers ordering, skip and
 * cancellation.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { browserSuiteCanRun, resolveTestChrome } from '../../lib/browserSuiteGate.js';

const chrome = resolveTestChrome();
const isolated = { dataRoot: () => lazyTempDataRoot('portos-timeline-film-look-browser-') };
// The pass launches its own headless browser: point that launch at the suite's Chrome.
vi.mock('../browserService.js', () => ({
  loadConfig: async () => ({ chromePath: chrome }),
  cdpRequest: async () => { throw new Error('the finishing pass owns its browser'); },
}));
vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), isolated));
// The file storage backend cannot read a real maintenance journal.
vi.mock('../../lib/databaseMaintenanceJournal.js', async (importOriginal) => ({ ...await importOriginal(), assertDatabaseAdmission: () => {} }));

const { PATHS } = await import('../../lib/paths.js');
const { findFfmpeg } = await import('../../lib/ffmpeg.js');
const { mutateVideoHistory, loadHistory } = await import('../videoGen/history.js');
const { createProject, getRenderJobStatus, renderProject } = await import('./local.js');
const ffmpeg = await findFfmpeg();
const canRun = browserSuiteCanRun('video timeline film look', { Chrome: chrome, ffmpeg }, { onUnavailable: cleanupTempDataRoots });

const [W, H] = [320, 180];
/** The luma plane of the render's third frame. */
const lumaFrame = (path) => execFileSync(ffmpeg, ['-v', 'error', '-i', path, '-vf', 'select=eq(n\\,2)', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 16 * 1024 * 1024 });
const mean = (frame, [x0, y0, x1, y1]) => {
  let sum = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) sum += frame[y * W + x];
  return sum / ((x1 - x0) * (y1 - y0));
};

// Render the timeline and return its output path, or the job's terminal error.
async function render(projectId) {
  const { jobId } = await renderProject(projectId);
  let status;
  await vi.waitFor(() => {
    status = getRenderJobStatus(jobId);
    expect(status?.status).not.toBe('running');
  }, { timeout: 110000, interval: 250 });
  if (status.status !== 'complete') return { error: status.error };
  const entry = (await loadHistory()).find((item) => item.id === jobId);
  return { path: join(PATHS.videos, entry.filename) };
}

describe.skipIf(!canRun)('Video Timeline film look with real Chrome and ffmpeg', () => {
  afterAll(cleanupTempDataRoots);

  it('grades a Film cut render so its frame differs from the neutral render', async ({ skip }) => {
    await mkdir(PATHS.videos, { recursive: true });
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=0x909090:s=${W}x${H}:r=24:d=0.5`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-color_primaries', 'bt709', '-color_trc', 'bt709',
      '-colorspace', 'bt709', '-color_range', 'tv', '-y', join(PATHS.videos, 'gray.mp4')]);
    await mutateVideoHistory((history) => [{ id: 'upload-0a1b2c3d', filename: 'gray.mp4', numFrames: 12, fps: 24, width: W, height: H }, ...history]);
    const segments = [{ type: 'clip', clipId: 'upload-0a1b2c3d', inSec: 0, outSec: 0.5 }];
    const neutral = await createProject('Neutral cut', { segments });
    const graded = await createProject('Graded cut', { segments, finishing: { filmLook: { version: 2, vignette: 0.95 }, scenes: [] } });

    const plain = await render(neutral.id);
    expect(plain.error).toBeUndefined();
    const finished = await render(graded.id);
    if (/cannot decode H\.264/.test(finished.error || '') && !process.env.PORTOS_REQUIRE_BROWSER_SUITES) skip();
    expect(finished.error).toBeUndefined();

    const before = lumaFrame(plain.path), after = lumaFrame(finished.path);
    const corner = [0, 0, 24, 24], center = [W / 2 - 12, H / 2 - 12, W / 2 + 12, H / 2 + 12];
    // The vignette darkens the graded render, its corners far more than its middle.
    const cornerDrop = mean(before, corner) - mean(after, corner), centerDrop = mean(before, center) - mean(after, center);
    expect(cornerDrop).toBeGreaterThan(centerDrop + 20);
  }, 120000);
});
