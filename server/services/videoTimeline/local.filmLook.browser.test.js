/**
 * A Film cut's look on a real Video Timeline render (#24565): real ffmpeg
 * encodes the timeline and real Chrome runs the footage film-look pass, so the
 * graded MP4's frame must differ from the same timeline rendered without the
 * look. Cuts, shot looks and music stay on their planned frames through both
 * encodes (#28050). The stubbed suite (local.filmLook.test.js) covers ordering,
 * skip and cancellation.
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
const { findFfmpeg, findFfprobe } = await import('../../lib/ffmpeg.js');
const { mutateVideoHistory, loadHistory } = await import('../videoGen/history.js');
const { createProject, getRenderJobStatus, renderProject } = await import('./local.js');
const [ffmpeg, ffprobe] = await Promise.all([findFfmpeg(), findFfprobe()]);
const canRun = browserSuiteCanRun('video timeline film look', { Chrome: chrome, ffmpeg, ffprobe }, { onUnavailable: cleanupTempDataRoots });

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

  it('previews a Film shot with the look, text and in-shot effect of the same frames in the whole film', async ({ skip }) => {
    const { createWork, saveDraftBody, saveDraftFinishing } = await import('../writersRoom/local.js');
    const { createFilmChapterCut } = await import('../writersRoom/filmChapterCut.js');
    const { previewFilmShots } = await import('../writersRoom/film/preview.js');
    await mkdir(PATHS.videos, { recursive: true });
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=0x606060:s=${W}x${H}:r=24:d=1`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', join(PATHS.videos, 'plain.mp4')]);
    await mutateVideoHistory((history) => [{ id: 'upload-plain', filename: 'plain.mp4', numFrames: 24, fps: 24, width: W, height: H }, ...history]);
    const work = await createWork({ title: 'Example preview film', kind: 'screenplay' });
    const { manifest } = await saveDraftBody(work.id, '[[SHOT open 1s]]\n[[TAKE plain.mp4]]\nWait.\n[[SHOT title 0.75s]]\n[[TAKE plain.mp4]]\nLater.');
    const draft = manifest.drafts.find((item) => item.id === manifest.activeDraftVersionId);
    const finishing = await saveDraftFinishing(work.id, draft.id, {
      baseRevision: null, frame: { aspect: '16:9', height: 720 }, filmLook: { version: 2, grain: 0.3 }, shots: {
        title: {
          filmLook: { version: 2, vignette: 0.95 }, glitches: [{ atSec: 0.5, style: 'camera-flash' }],
          textEffect: { text: 'LATER', position: 'center', size: 200, entrance: 'cut' },
        },
      },
    });
    const version = { draftId: draft.id, contentHash: draft.contentHash, finishingRevision: finishing.revision };
    const cut = await createFilmChapterCut(work.id, { ...version, target: 'film', soundtrackRevision: null });
    const whole = await render(cut.id);
    if (/cannot decode H\.264/.test(whole.error || '') && !process.env.PORTOS_REQUIRE_BROWSER_SUITES) skip();
    expect(whole.error).toBeUndefined();
    const preview = await previewFilmShots(work.id, { ...version, startShotId: 'title' });
    expect(preview.notes).toEqual([]);

    const frames = (path) => {
      const pixels = execFileSync(ffmpeg, ['-v', 'error', '-i', path, '-vf', `scale=${W}:${H}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 64 * 1024 * 1024 });
      return Array.from({ length: pixels.length / (W * H) }, (_, i) => pixels.subarray(i * W * H, (i + 1) * W * H));
    };
    const [film, shown] = [frames(whole.path), frames(preview.files.video)];
    expect([film.length, shown.length]).toEqual([42, 30]);
    // The preview starts half a second before the shot's cut, on film frame 12.
    for (const [i, frame] of shown.entries()) {
      const off = frame.reduce((sum, value, at) => sum + Math.abs(value - film[12 + i][at]), 0) / frame.length;
      expect(off, `film frame ${12 + i}`).toBeLessThan(4);
    }
    // `middle` is above the text. Frame 24 is half a second into the shot, where its flash starts.
    const all = [0, 0, W, H], corner = [0, 0, 24, 24], middle = [W / 2 - 12, 36, W / 2 + 12, 54];
    const [before, inShot, flash] = [shown[6], shown[18], shown[25]];
    expect(mean(before, corner)).toBeGreaterThan(mean(before, middle) * 0.8);
    expect(mean(inShot, corner)).toBeLessThan(mean(inShot, middle) * 0.7);
    expect(Math.max(...inShot)).toBeGreaterThan(Math.max(...before) + 60);
    expect(mean(flash, all)).toBeGreaterThan(mean(inShot, all) + 20);
  }, 120000);

  it('keeps cuts, a shot look and music on their planned frames after a reversed muted clip and speed changes', async ({ skip }) => {
    const FPS = 24, RATE = 48000;
    for (const dir of [PATHS.videos, PATHS.music]) await mkdir(dir, { recursive: true });
    const make = (path, ...args) => execFileSync(ffmpeg, ['-v', 'error', ...args.flatMap((source) => ['-f', 'lavfi', '-i', source]),
      ...(args.length > 1 ? ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest'] : []), '-y', path]);
    const takes = Object.entries({ dim: '0x404040', bright: '0xc0c0c0' }).map(([name, color]) => {
      make(join(PATHS.videos, `${name}.mp4`), `color=c=${color}:s=${W}x${H}:r=${FPS}:d=2`, `sine=frequency=330:sample_rate=${RATE}:duration=2`);
      return { id: `upload-${name}`, filename: `${name}.mp4`, numFrames: 2 * FPS, fps: FPS, width: W, height: H };
    });
    await mutateVideoHistory((history) => [...takes, ...history]);
    // Half a second of silence, then a tone.
    make(join(PATHS.music, 'beat.wav'), `sine=frequency=880:sample_rate=${RATE}:duration=0.25,adelay=500,apad=whole_dur=1`);

    const clip = (name, inSec, outSec, extra = {}) => ({ type: 'clip', clipId: `upload-${name}`, inSec, outSec, ...extra });
    const segments = [
      clip('dim', 0.1, 0.933, { speedFps: -8, reverse: true, volume: 0 }),
      // It ends 47.27 frames in, so its cut is on frame 47 and its look must not reach the next shot's first frame.
      clip('bright', 0.3, 1.38, { speedFps: 12, filmLook: { version: 2, vignette: 0.95 } }),
      clip('dim', 0, 0.5, { reverse: true, volume: 0, speedFps: -8 }),
      clip('bright', 0, 0.47),
    ];
    const seconds = segments.map(({ inSec, outSec, speedFps = 0 }) => (outSec - inSec) * 24 / (24 + speedFps));
    const ends = seconds.map((_, index) => seconds.slice(0, index + 1).reduce((sum, sec) => sum + sec, 0));
    const planned = ends.map((sec) => Math.round(sec * FPS));
    const { id } = await createProject('Example retimed cut', {
      segments, finishing: { filmLook: { version: 2, vignette: 0.1 }, scenes: [] },
      audio: { clipVolume: 0, tracks: [{ assetKind: 'music', assetFile: 'beat.wav', startSec: ends[1] - 0.5, durationSec: 1 }] },
    });
    const finished = await render(id);
    if (/cannot decode H\.264/.test(finished.error || '') && !process.env.PORTOS_REQUIRE_BROWSER_SUITES) skip();
    expect(finished.error).toBeUndefined();

    const times = execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', finished.path])
      .toString().split('\n').filter(Boolean).map(parseFloat).sort((a, b) => a - b);
    expect(times).toHaveLength(planned.at(-1));
    times.forEach((time, frame) => expect(Math.abs(time - frame / FPS), `frame ${frame}`).toBeLessThan(0.001));

    const pixels = execFileSync(ffmpeg, ['-v', 'error', '-i', finished.path, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 64 * 1024 * 1024 });
    const at = (frame, box) => mean(pixels.subarray(frame * W * H, (frame + 1) * W * H), box);
    const center = [W / 2 - 12, H / 2 - 12, W / 2 + 12, H / 2 + 12], corner = [0, 0, 12, 12];
    const frames = times.map((_, frame) => frame);
    const isBright = (frame) => at(frame, center) > 128;
    expect(frames.filter((frame) => frame > 0 && isBright(frame) !== isBright(frame - 1))).toEqual(planned.slice(0, -1));
    // The strong vignette covers its own shot's frames and no others.
    const isGraded = (frame) => at(frame, corner) < at(frame, center) / 2;
    expect(frames.filter(isGraded)).toEqual(frames.slice(planned[0], planned[1]));

    const pcm = execFileSync(ffmpeg, ['-v', 'error', '-i', finished.path, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'], { maxBuffer: 64 * 1024 * 1024 });
    const onset = Array.from({ length: pcm.length / 2 }, (_, sample) => sample).find((sample) => Math.abs(pcm.readInt16LE(sample * 2)) > 800) / RATE;
    expect(Math.abs(onset - times[planned[1]])).toBeLessThan(0.5 / FPS + 0.005);
  }, 120000);
});
