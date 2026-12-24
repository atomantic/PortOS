/**
 * A composed excerpt's window, cut from the shot segments against real ffmpeg
 * on tiny generated clips (#21616): it renders only the shots it touches, with
 * their own look and color match, into the cache the final reuses; it lasts the
 * window to the frame, carries the song's audio for that window, and is the
 * final's picture over the same frames.
 */
import { describe, it, expect, vi, afterAll, beforeAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-segment-window-test-');
vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));

const fixture = { clips: [], audioPath: null };
vi.mock('./render/renderPlan.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    planMusicVideoRender: vi.fn(async () => ({
      ffmpeg: 'ffmpeg', audioPath: fixture.audioPath, composed: true, clips: fixture.clips.map((c) => ({ ...c })),
      audioDurationSec: 3, soundBed: null, aspect: null, coldOpen: null,
    })),
  };
});
// The look pass draws in a browser; here it keeps the base picture, which is
// enough to follow which look each segment is drawn with.
vi.mock('./filmLookFinish.js', () => ({ applyFilmLookFinish: vi.fn(async () => true) }));

const { planShotSegments } = await import('./render/shotSegmentPlan.js');
const { renderMissingSegments, stitchSegments } = await import('./render/shotSegmentRender.js');
const { cutSegmentWindow, segmentWindow } = await import('./segmentWindow.js');
const { applyFilmLookFinish } = await import('./filmLookFinish.js');
const { applyFrameHold } = await import('./frameHold.js');

afterAll(cleanupTempDataRoots);

// Runs against the installed ffmpeg; skipped where none is on PATH.
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const run = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args]);
const probe = (path, entries) => execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', entries, '-of', 'default=nw=1:nk=1', path]).toString().trim().split(/\r?\n/);
const level = (path, start, duration) => {
  const report = spawnSync('ffmpeg', ['-hide_banner', '-ss', String(start), '-t', String(duration), '-i', path, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  return Number(/mean_volume: (-?[0-9.]+) dB/.exec(report.stderr)?.[1] ?? -200);
};

// Each frame's mean luma, in order. ffprobe 6 leaves a trailing comma on a frame that carries side data.
const lumas = (path) => execFileSync('ffprobe', ['-v', 'error', '-f', 'lavfi', '-i', `movie=${path},signalstats`,
  '-show_entries', 'frame_tags=lavfi.signalstats.YAVG', '-of', 'csv=p=0']).toString().trim().split(/\r?\n/).map(line => Number.parseFloat(line));

const footage = (sceneId, path) => ({
  sceneId, videoPath: path, width: 320, height: 180, fps: 24, duration: 1, sourceSec: 2, inSec: 0, outSec: 1, loop: false, frameFit: 'fill',
});
// Shot b has its own film look and a color-matched take.
const project = (id) => ({
  id, name: 'Example', composition: { mode: 'composed' },
  scenes: [
    { sceneId: 'a', order: 0 },
    { sceneId: 'b', order: 1, videoHistoryId: 'take-b', filmLook: { preset: 'polaroid', grain: 0.2 },
      takes: [{ kind: 'video', assetId: 'take-b', colorMatch: { correction: { white: 1.2, saturation: 0.8 } } }] },
    { sceneId: 'c', order: 2 },
  ],
});

beforeAll(() => {
  if (!hasFfmpeg) return;
  const media = join(ROOT(), 'fixture');
  mkdirSync(media, { recursive: true });
  for (const [name, src] of [['a', 'testsrc2'], ['b', 'smptebars'], ['c', 'rgbtestsrc']]) {
    run(['-f', 'lavfi', '-i', `${src}=s=320x180:r=24`, '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', join(media, `${name}.mp4`)]);
  }
  // Silent until 1.5s, then a tone: where the excerpt's audio comes from is audible.
  fixture.audioPath = join(media, 'song.wav');
  run(['-f', 'lavfi', '-i', 'aevalsrc=if(gte(t\\,1.5)\\,0.5*sin(2*PI*440*t)\\,0):s=48000:d=3', '-y', fixture.audioPath]);
  fixture.clips = ['a', 'b', 'c'].map((name) => footage(name, join(media, `${name}.mp4`)));
  // Every frame a different grey, so a frame shown one too early or late is measurable.
  run(['-f', 'lavfi', '-i', "color=c=gray:s=320x180:r=24,format=yuv420p,geq=lum='16+mod(N*9\\,200)':cb=128:cr=128", '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', join(media, 'ramp.mp4')]);
});

describe('segmentWindow', () => {
  const plan = { fps: 24, segments: [
    { sceneId: 'booth', coldOpen: true, frames: 12 },
    { sceneId: 'a', frames: 24 }, { sceneId: 'b', frames: 24 }, { sceneId: 'c', frames: 24 },
  ] };
  it('finds the run of song shots a window touches on the song clock, leaving the cold open out', () => {
    expect(segmentWindow(plan, { startSec: 0.5, endSec: 1.5 })).toMatchObject({ fromFrame: 0, startFrame: 12, endFrame: 36, segments: [{ sceneId: 'a' }, { sceneId: 'b' }] });
    expect(segmentWindow(plan, { startSec: 1, endSec: 2 })).toMatchObject({ fromFrame: 24, startFrame: 24, endFrame: 48, segments: [{ sceneId: 'b' }] });
    expect(segmentWindow(plan, { startSec: 2.5, endSec: 9 })).toMatchObject({ fromFrame: 48, startFrame: 60, endFrame: 72, segments: [{ sceneId: 'c' }] });
  });
  it('is null for a window with no frame of the song', () => {
    expect(segmentWindow(plan, { startSec: 3, endSec: 4 })).toBeNull();
    expect(segmentWindow(plan, { startSec: 1, endSec: 1.01 })).toBeNull();
  });
});

describe.skipIf(!hasFfmpeg)('cutSegmentWindow', () => {
  it("cuts the window from its shots' segments, which the final then finds cached", async () => {
    const draft = await planShotSegments(project('mv-window-test'), { draft: true });
    const b = draft.segments[1];
    expect(b).toMatchObject({ sceneId: 'b', look: expect.objectContaining({ preset: 'polaroid' }), match: expect.any(Object) });
    const out = join(ROOT(), 'excerpt.mp4');
    expect(await cutSegmentWindow(draft, out, { startSec: 1.25, endSec: 1.75, jobId: 'job-window' }))
      .toMatchObject({ width: 320, height: 180, fps: 24, startSec: 1.25, endSec: 1.75, durationSec: 0.5 });
    // Only shot b rendered, through its color match and then its own look, on song time.
    expect(draft.segments.map((s) => existsSync(s.path))).toEqual([false, true, false]);
    expect(existsSync(b.matchPath)).toBe(true);
    expect(applyFilmLookFinish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ look: b.look, offsetSec: 1 }));
    expect(readdirSync(ROOT()).filter((name) => name.startsWith('excerpt.mp4.'))).toEqual([]);

    // Exactly the window's twelve frames, with the song's audio for it.
    expect(probe(out, 'stream=codec_type').sort()).toEqual(['audio', 'video']);
    expect(probe(out, 'stream=nb_read_frames')).toContain('12');
    expect(Number(probe(out, 'format=duration')[0])).toBeCloseTo(0.5, 1);
    expect(level(out, 0, 0.2)).toBeLessThan(-60);
    expect(level(out, 0.3, 0.2)).toBeGreaterThan(-30);

    // The final plans the same shot and finds it cached.
    const final = await planShotSegments(project('mv-window-test'));
    expect(final.segments.map((s) => existsSync(s.path))).toEqual([false, true, false]);
    await renderMissingSegments(final, { concurrency: 2 });
    expect(applyFilmLookFinish).toHaveBeenCalledOnce();
    // The excerpt is the final's picture over the same frames.
    const whole = join(ROOT(), 'final.mp4');
    await stitchSegments(final, whole);
    const tags = 'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709';
    const lavfi = `[0:v]${tags}[a];[1:v]trim=start_frame=30:end_frame=42,setpts=PTS-STARTPTS,${tags}[b];[a][b]psnr`;
    const report = spawnSync('ffmpeg', ['-hide_banner', '-i', out, '-i', whole, '-lavfi', lavfi, '-f', 'null', '-'], { encoding: 'utf8' });
    const average = /average:([0-9.inf]+)/.exec(`${report.stderr}`)?.[1];
    expect(average === 'inf' || Number(average) > 35).toBe(true);
  }, 60000);

  it("pairs a stepped window's frames as the final does when it starts on the second frame of a pair", async () => {
    const saved = fixture.clips;
    fixture.clips = [footage('a', join(ROOT(), 'fixture', 'ramp.mp4')), saved[1], saved[2]];
    try {
      const stepped = { ...project('mv-window-stepped-test'), productionMedium: 'stepped' };
      const plan = await planShotSegments(stepped);
      const out = join(ROOT(), 'stepped-excerpt.mp4');
      // Song frames 7..16: frame 7 shows frame 6 in the final, which is before the window.
      await cutSegmentWindow(plan, out, { startSec: 7 / 24, endSec: 17 / 24, jobId: 'job-stepped' });
      expect(probe(out, 'stream=nb_read_frames')).toContain('10');
      await renderMissingSegments(plan, { concurrency: 2 });
      const whole = join(ROOT(), 'stepped-final.mp4');
      await stitchSegments(plan, whole);
      await applyFrameHold({ path: whole, sections: plan.sections, leadSec: 0, ffmpeg: 'ffmpeg', performanceSceneIds: [] });
      const final = lumas(whole).slice(7, 17);
      // Held: the final shows each source frame twice, starting from song frame 6.
      expect(final[0]).toBeLessThan(final[1] - 4);
      expect(Math.abs(final[1] - final[2])).toBeLessThan(2);
      lumas(out).forEach((luma, i) => expect(Math.abs(luma - final[i])).toBeLessThan(2));
    } finally {
      fixture.clips = saved;
    }
  }, 60000);

  it('leaves no partial segment in the cache when cancelled mid-shot', async () => {
    const plan = await planShotSegments(project('mv-window-cancel-test'), { draft: true });
    const controller = new AbortController();
    // Shot b's look pass is under way when the excerpt is cancelled.
    applyFilmLookFinish.mockImplementationOnce(({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      controller.abort(new Error('Render cancelled'));
    }));
    const out = join(ROOT(), 'cancelled.mp4');
    await expect(cutSegmentWindow(plan, out, { startSec: 1.25, endSec: 1.75, jobId: 'job-cancel', signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELED' });
    await vi.waitFor(() => expect(readdirSync(plan.dir).filter((name) => name.includes('.partial.'))).toEqual([]));
    expect(existsSync(plan.segments[1].path)).toBe(false);
    expect(existsSync(out)).toBe(false);
  }, 60000);
});
